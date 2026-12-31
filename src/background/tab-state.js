// 每个标签页的分析状态，以及它在 chrome.storage.session 中的持久化。
//
// 为什么要持久化：MV3 的 service worker 空闲约 30 秒就会被浏览器回收，全局变量随之丢失。
// 状态写进 storage.session 后：
//   - service worker 被回收再唤醒时能恢复；
//   - popup 只读取目标标签页的存储项，后台通过独立通道通知变更。
// storage.session 在内存中、浏览器关闭即清除，符合"数据只在本地、不长期留存"的预期。
//
// 内存中的结构用 Map/Set 方便操作；toJSON()/fromJSON() 负责与可序列化的普通对象互转。

import { MSG, tabKey, TAB_KEY_PREFIX } from '../shared/messages.js';
import { findingKey, mergeFindings } from '../core/findings.js';
import { hasPrivateOrigin, sanitizeSnapshot } from '../core/privacy.js';
import { safeURL } from '../core/domain.js';
import { SCOPE_REASON_TEXT } from '../core/scope.js';
import { hasReport } from '../core/report.js';

export const MAX_FILES_PER_TAB = 2000;
export const MAX_FINDINGS_PER_TAB = 5000;
export const MAX_SOURCES_PER_FINDING = 3;
const PERSIST_DELAY_MS = 400;
const REPORT_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const INLINE_ID = /^inline:[a-f0-9-]{1,64}:[a-f0-9]{1,8}:\d{1,7}$/;

function cleanScope(scope, pageUrl) {
  const reason = scope?.reason;
  return {
    enabled: scope?.enabled === true,
    active: scope?.active === true,
    reason: typeof reason === 'string' && Object.hasOwn(SCOPE_REASON_TEXT, reason) ? reason : 'unknown',
    host: safeURL(pageUrl)?.hostname || '',
  };
}

// 浏览器存储可能调整对象键的顺序并省略 undefined。按清洗后的字段核对，
// 确保仅在旧数据有额外内容或需要迁移时才重写大快照。
function matchesSnapshot(raw, clean) {
  if (raw === clean) return true;
  if (!raw || !clean || typeof raw !== 'object' || typeof clean !== 'object') return false;
  if (Array.isArray(clean)) {
    return Array.isArray(raw) && raw.length === clean.length &&
      clean.every((value, i) => matchesSnapshot(raw[i], value));
  }
  if (Array.isArray(raw)) return false;
  return Object.keys(raw).every((key) => Object.hasOwn(clean, key)) &&
    Object.keys(clean).every((key) => matchesSnapshot(raw[key], clean[key]));
}

export class TabState {
  constructor(tabId) {
    this.tabId = tabId;
    this.generation = 0;
    // 内存重置后仍需记住浏览器实际保存的旧编号，直至覆盖或删除成功。
    this.savedReportId = null;
    this.reset();
  }

  /** 清空，开始一个新页面。generation 递增，旧页面排队中的任务据此作废。 */
  reset({ token = null, documentId = null, pageUrl = '', scope = null, paused = false, expired = false } = {}) {
    if (this.generation && (hasReport(this) || this.storageError || this.cleanupFailed)) invalidateSessions(this);
    this.generation++;
    this.token = token;
    this.reportId = crypto.randomUUID();
    this.documentId = documentId;
    this.paused = paused;
    this.expired = expired;
    this.frozen = false;
    this.privacyLimited = false;
    this.slim = false;
    this.restoredSlim = false;
    this.interrupted = false;
    this.storageError = false;
    this.cleanupFailed = false;
    this.cleanupRetryAt = 0;
    this.frameOrigins = new Set();
    this.activeOrigins = new Set();
    this.pageUrl = pageUrl;
    this.savedOrigin = '';
    this.scope = scope || { enabled: false, active: false, reason: 'unknown', host: '' };
    this.startedAt = Date.now();
    this.deadline = 0;
    this.updatedAt = Date.now();
    this.findings = new Map(); // key → finding
    this.files = []; // 文件记录（见 addFile）
    this.fileIndex = new Map(); // id → 文件记录
    this.seen = new Set(); // 已排队/处理过的 URL 与内联脚本哈希
    this.chunkTemplates = []; // [{ parts（已序列化）, baseUrl, key }]
    this.chunkIds = new Set();
    this.inlineCount = 0;
    this.inlineChars = 0;
    this.stats = { loaded: 0, active: 0, pending: 0, droppedFiles: 0, droppedFindings: 0 };
  }

  /**
   * 新增一条文件记录：
   * { id, url, kind: 'inline'|'loaded'|'chunk'|'sourcemap', status: 'queued'|'running'|'ok'|'cached'|'error'|'skipped'|'blocked',
   *   reason?, bytes?, findings?, from?, depth?, frame?, sources?, sourcesWithContent?, truncated? }
   */
  addFile(rec) {
    if (this.fileIndex.has(rec.id)) return this.fileIndex.get(rec.id);
    if (this.files.length >= MAX_FILES_PER_TAB) {
      this.stats.droppedFiles++;
      return { ...rec, detached: true }; // 不记录，但调用方仍可正常更新这个对象
    }
    const r = { ...rec, at: Date.now() };
    this.files.push(r);
    this.fileIndex.set(r.id, r);
    return r;
  }

  touch() {
    this.updatedAt = Date.now();
  }

  get originHidden() {
    return this.privacyLimited || hasPrivateOrigin(this.pageUrl, this.findings.values());
  }

  toJSON() {
    const clean = sanitizeSnapshot({ ...this, findings: [...this.findings.values()] });
    return {
      ...clean,
      v: 3,
      token: this.token,
      reportId: this.reportId,
      scope: cleanScope(this.scope, clean.pageUrl),
      // URL、模板和来源片段可能含有参数或凭据。恢复时仅按脱敏后的文件地址去重。
      seen: clean.privacyLimited ? [] : [...this.seen].filter((key) => INLINE_ID.test(key)),
      inlineCount: this.inlineCount,
      inlineChars: this.inlineChars,
    };
  }

  static fromJSON(raw) {
    const t = new TabState(raw.tabId);
    const obj = sanitizeSnapshot(raw);
    if (typeof raw.reportId === 'string' && REPORT_ID.test(raw.reportId)) {
      t.reportId = raw.reportId;
      t.savedReportId = raw.reportId;
    }
    t.token = typeof raw.token === 'string' && /^[\w-]{1,128}$/.test(raw.token) ? raw.token : null;
    t.documentId = obj.documentId || null;
    t.paused = !!obj.paused;
    t.expired = !!obj.expired;
    t.slim = !!obj.slim;
    t.restoredSlim = t.slim;
    t.storageError = !!obj.storageError;
    t.privacyLimited = obj.privacyLimited;
    t.frameOrigins = new Set(obj.frameOrigins || []);
    t.activeOrigins = new Set(obj.activeOrigins || []);
    t.pageUrl = obj.pageUrl || '';
    t.savedOrigin = t.pageUrl;
    t.scope = cleanScope(raw.scope, t.pageUrl);
    t.startedAt = obj.startedAt || 0;
    t.updatedAt = obj.updatedAt || Date.now();
    for (const f of obj.findings || []) {
      // 去掉查询参数后，两条本来不同的记录可能显示成相同的路径。恢复不能改变原统计。
      const key = findingKey(f.category, f.value);
      if (f.redacted || t.findings.has(key)) {
        t.findings.set(f.key, f);
      } else {
        mergeFindings(t.findings, [{ ...f, key }]);
      }
    }
    // 恢复后无法用已删除的敏感原文核对后续批次。只读保留脱敏报告，防止间接回显。
    t.frozen = !!obj.frozen || t.privacyLimited || (obj.findings || []).some((f) => f.category === 'secret' || f.category === 'pii');
    const seen = raw.v === 3 && Array.isArray(raw.seen) ? raw.seen : [];
    t.seen = new Set(seen.filter((key) => typeof key === 'string' && INLINE_ID.test(key)).slice(0, 500));
    t.files = obj.files || [];
    for (const f of t.files) {
      // service worker 被回收时还没完成的任务已经丢了
      if (f.status === 'queued' || f.status === 'running') {
        f.status = 'error';
        f.reason = '后台被浏览器回收，任务中断（可点"重新扫描"）';
      }
      t.fileIndex.set(f.id, f);
      if (f.kind !== 'inline' && !f.redacted && (f.frame || t.pageUrl)) {
        t.seen.add(`${f.frame || t.pageUrl} ${f.url}`);
      }
    }
    t.stats = { ...t.stats, ...(obj.stats || {}), pending: 0 };
    t.inlineCount = Number.isSafeInteger(raw.inlineCount) && raw.inlineCount > 0 ? raw.inlineCount : 0;
    t.inlineChars = Number.isSafeInteger(raw.inlineChars) && raw.inlineChars > 0 ? raw.inlineChars : 0;
    t.interrupted = !matchesSnapshot(raw, t.toJSON());
    return t;
  }
}

// —— 内存缓存 + 持久化 ——

const tabs = new Map();
const loading = new Map();
const persistTimers = new Map();
const storageQueues = new Map();
const pendingRemovals = new Map();

// 同一标签页按发起顺序读写。即使前一次写入失败，后续清空和删除也必须执行。
function withStorage(tabId, operation) {
  const previous = storageQueues.get(tabId) || Promise.resolve();
  const result = previous.then(operation);
  const finished = result.catch(() => {}).finally(() => {
    if (storageQueues.get(tabId) === finished) storageQueues.delete(tabId);
  });
  storageQueues.set(tabId, finished);
  return result;
}

export function isLoaded(tab) {
  return tabs.get(tab.tabId) === tab;
}

// 事件处理失败也必须继续清理。扩展页面只收到标签页编号或空通知。
export function notifyPages(type, tabId = null) {
  if (tabId !== null && (!Number.isSafeInteger(tabId) || tabId < 0)) return;
  let channel;
  try {
    channel = new BroadcastChannel(type);
    channel.postMessage(tabId);
  } catch {
    console.warn('[JSFerret] 无法通知扩展页面');
  } finally {
    channel?.close();
  }
}

export function invalidateSessions(tab) {
  if (!isLoaded(tab)) return;
  notifyPages(MSG.TAB_INVALIDATED, tab.tabId);
  notifyPages(MSG.SESSIONS_INVALIDATED);
}

export function isTracked(tabId) {
  return tabs.has(tabId) || loading.has(tabId);
}

// 同步终止已超期的后台任务。浏览器可能延迟投递闹钟，在分析边界和写入前也要核验。
export function expireIfDue(tab) {
  if (!tab.deadline || Date.now() < tab.deadline) return false;
  const { token, documentId } = tab;
  tab.reset({ documentId, paused: true, expired: true });
  if (isLoaded(tab)) onAutoPause?.(tab, token);
  return true;
}

/** 取得（必要时从 storage.session 恢复）某个标签页的状态。 */
export async function getTab(tabId) {
  if (tabs.has(tabId)) return tabs.get(tabId);
  if (loading.has(tabId)) return loading.get(tabId);
  const p = withStorage(tabId, async () => {
    // 已进入清理队列的旧快照，即使读取先恢复也不能再装载。
    if (pendingRemovals.has(tabId)) throw new Error('标签页清理尚未完成');
    const key = tabKey(tabId);
    // 在同一条读写队列中重试，避免关页后重新发起一轮加载。
    const r = await chrome.storage.session.get(key).catch((error) => {
      if (loading.get(tabId) !== p) throw error;
      return chrome.storage.session.get(key);
    });
    if (loading.get(tabId) !== p) throw new Error('标签页已关闭');
    const state = r[key]?.tabId === tabId ? TabState.fromJSON(r[key]) : new TabState(tabId);
    tabs.set(tabId, state);
    return state;
  });
  loading.set(tabId, p);
  try {
    return await p;
  } finally {
    if (loading.get(tabId) === p) loading.delete(tabId);
  }
}

/** 延迟合并写入（短时间内多次修改只写一次）。 */
export function schedulePersist(tab) {
  if (!isLoaded(tab)) return;
  tab.touch();
  if (persistTimers.has(tab.tabId)) return;
  persistTimers.set(
    tab.tabId,
    setTimeout(() => {
      persistTimers.delete(tab.tabId);
      persistNow(tab).catch(() => console.warn('[JSFerret] 保存结果失败'));
    }, PERSIST_DELAY_MS),
  );
}

// 在原有的单标签页存储队列内重试，避免迟到的删除影响新报告。
async function removeStored(key) {
  const storage = chrome.storage.session;
  await storage.remove(key).catch(() => storage.remove(key));
}

function pauseAfterStorageFailure(tab) {
  const { token, documentId, paused, expired } = tab;
  tab.reset({ documentId, paused: true, expired });
  tab.storageError = !paused;
  if (!paused) onAutoPause?.(tab, token);
}

export async function persistNow(tab) {
  if (!isLoaded(tab)) return;
  const { tabId, generation } = tab;
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  const current = () => isLoaded(tab) && tab.generation === generation;
  return withStorage(tabId, async () => {
    if (!current()) return;
    const key = tabKey(tabId);
    const storage = chrome.storage.session;
    async function save(snapshot) {
      await storage.set({ [key]: snapshot });
      // 写入期间若发生重置，这次成功写入的仍是旧快照。
      tab.savedReportId = snapshot.reportId;
    }
    async function saveExpired() {
      const expiredGeneration = tab.generation;
      try {
        await save(tab.toJSON());
      } catch {
        try {
          await removeStored(key);
          tab.savedReportId = null;
        } catch (error) {
          if (isLoaded(tab) && tab.generation === expiredGeneration) await onCleanupFailure?.(tab);
          throw error;
        }
      }
    }
    if (expireIfDue(tab)) return saveExpired();
    // 之前可能因配额不足只写入了精简版本，释放空间后尝试恢复完整快照。
    const data = tab.toJSON();
    if (tab.savedOrigin && !data.pageUrl) invalidateSessions(tab);
    data.slim = tab.restoredSlim;
    for (const slim of [false, true]) {
      if (!current()) return;
      if (expireIfDue(tab)) return saveExpired();
      try {
        await save(slim ? slimSnapshot(data) : data);
      } catch {
        continue;
      }
      if (!current()) return;
      if (expireIfDue(tab)) return saveExpired();
      tab.savedOrigin = data.pageUrl;
      tab.slim = slim || data.slim;
      return;
    }
    if (!current()) return;
    // 全局配额可能已满。移除旧数据，明确告知弹窗本页结果无法保存。
    try {
      await removeStored(key);
      tab.savedReportId = null;
    } catch (error) {
      if (!current()) return;
      // 删除也失败时先移除内存和界面的旧报告。主动清空由 clearAndPause 负责重试。
      if (!tab.paused) {
        if (!expireIfDue(tab)) pauseAfterStorageFailure(tab);
        await onCleanupFailure?.(tab);
      }
      throw error;
    }
    if (!current()) return;
    if (expireIfDue(tab)) return saveExpired();
    pauseAfterStorageFailure(tab);
    await save(tab.toJSON());
  });
}

let onAutoPause, onCleanupFailure;
export function setAutoPauseHandler(handler, cleanupFailure) {
  onAutoPause = handler;
  onCleanupFailure = cleanupFailure;
}

/** 精简快照：每条发现只留 1 个来源，去掉代码片段和 sourcemap 源码列表。 */
export function slimSnapshot(data) {
  return {
    ...data,
    slim: true,
    findings: data.findings.map((f) => ({ ...f, sources: (f.sources || []).slice(0, 1).map((s) => ({ ...s, snippet: undefined })) })),
    files: data.files.map((f) => ({ ...f, sources: undefined })),
  };
}

export async function deleteTab(tabId) {
  tabs.get(tabId)?.reset();
  tabs.delete(tabId);
  loading.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  const removal = Symbol();
  pendingRemovals.set(tabId, removal);
  await withStorage(tabId, () => removeStored(tabKey(tabId)));
  if (pendingRemovals.get(tabId) === removal) pendingRemovals.delete(tabId);
}

export function pendingRemovalIds() {
  return [...pendingRemovals.keys()];
}

export async function storedTabIds() {
  const storage = chrome.storage.session;
  const keys = await storage.getKeys?.().catch(() => null) ?? Object.keys(await storage.get(null));
  return tabIdsFromKeys(keys);
}

export function tabIdsFromKeys(keys) {
  return keys.filter((key) => key.startsWith(TAB_KEY_PREFIX))
    .map((key) => key.slice(TAB_KEY_PREFIX.length))
    .filter((id) => /^(0|[1-9]\d*)$/.test(id))
    .map(Number)
    .filter(Number.isSafeInteger);
}

export function allLoadedTabs() {
  return [...tabs.values()];
}

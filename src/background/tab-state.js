// 每个标签页的分析状态，以及它在 chrome.storage.session 中的持久化。
//
// 为什么要持久化：MV3 的 service worker 空闲约 30 秒就会被浏览器回收，全局变量随之丢失。
// 状态写进 storage.session 后：
//   - service worker 被回收再唤醒时能恢复；
//   - popup 直接读 storage.session 并监听变化即可显示结果，不依赖 service worker 是否醒着。
// storage.session 在内存中、浏览器关闭即清除，符合"数据只在本地、不长期留存"的预期。
//
// 内存中的结构用 Map/Set 方便操作；toJSON()/fromJSON() 负责与可序列化的普通对象互转。

import { tabKey, TAB_KEY_PREFIX } from '../shared/messages.js';

export const MAX_FILES_PER_TAB = 2000;
export const MAX_FINDINGS_PER_TAB = 5000;
export const MAX_SOURCES_PER_FINDING = 3;
const PERSIST_DELAY_MS = 400;

export class TabState {
  constructor(tabId) {
    this.tabId = tabId;
    this.generation = 0;
    this.reset();
  }

  /** 清空，开始一个新页面。generation 递增，旧页面排队中的任务据此作废。 */
  reset({ token = null, documentId = null, pageUrl = '', scope = null } = {}) {
    this.generation++;
    this.token = token;
    this.documentId = documentId;
    this.pageUrl = pageUrl;
    this.scope = scope || { enabled: false, active: false, reason: 'unknown', host: '' };
    this.startedAt = Date.now();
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

  toJSON() {
    return {
      v: 1,
      tabId: this.tabId,
      token: this.token,
      documentId: this.documentId,
      pageUrl: this.pageUrl,
      scope: this.scope,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      findings: [...this.findings.values()],
      files: this.files,
      stats: this.stats,
      chunkTemplates: this.chunkTemplates,
      chunkIds: [...this.chunkIds],
      seen: [...this.seen],
      inlineCount: this.inlineCount,
      inlineChars: this.inlineChars,
    };
  }

  static fromJSON(obj) {
    const t = new TabState(obj.tabId);
    t.token = obj.token || null;
    t.documentId = obj.documentId || null;
    t.pageUrl = obj.pageUrl || '';
    t.scope = obj.scope || t.scope;
    t.startedAt = obj.startedAt || Date.now();
    t.updatedAt = obj.updatedAt || Date.now();
    for (const f of obj.findings || []) t.findings.set(f.key, f);
    t.files = obj.files || [];
    for (const f of t.files) {
      // service worker 被回收时还没完成的任务已经丢了
      if (f.status === 'queued' || f.status === 'running') {
        f.status = 'error';
        f.reason = '后台被浏览器回收，任务中断（可点"重新扫描"）';
      }
      t.fileIndex.set(f.id, f);
    }
    t.stats = { ...t.stats, ...(obj.stats || {}), pending: 0 };
    t.chunkTemplates = obj.chunkTemplates || [];
    t.chunkIds = new Set(obj.chunkIds || []);
    t.seen = new Set(obj.seen || []);
    t.inlineCount = obj.inlineCount || 0;
    t.inlineChars = obj.inlineChars || 0;
    return t;
  }
}

// —— 内存缓存 + 持久化 ——

const tabs = new Map();
const loading = new Map();
const persistTimers = new Map();

/** 取得（必要时从 storage.session 恢复）某个标签页的状态。 */
export async function getTab(tabId) {
  if (tabs.has(tabId)) return tabs.get(tabId);
  if (loading.has(tabId)) return loading.get(tabId);
  const p = (async () => {
    const key = tabKey(tabId);
    let state;
    try {
      const r = await chrome.storage.session.get(key);
      state = r[key] ? TabState.fromJSON(r[key]) : new TabState(tabId);
    } catch {
      state = new TabState(tabId);
    }
    // 可能在 await 期间已被别人创建
    if (!tabs.has(tabId)) tabs.set(tabId, state);
    loading.delete(tabId);
    return tabs.get(tabId);
  })();
  loading.set(tabId, p);
  return p;
}

/** 延迟合并写入（短时间内多次修改只写一次）。 */
export function schedulePersist(tab) {
  tab.touch();
  if (persistTimers.has(tab.tabId)) return;
  persistTimers.set(
    tab.tabId,
    setTimeout(() => {
      persistTimers.delete(tab.tabId);
      persistNow(tab);
    }, PERSIST_DELAY_MS),
  );
}

export async function persistNow(tab) {
  if (tabs.get(tab.tabId) !== tab) return; // 已被删除/替换
  const key = tabKey(tab.tabId);
  let data = tab.toJSON();
  try {
    await chrome.storage.session.set({ [key]: data });
  } catch (e) {
    // 超出 storage.session 配额（默认 10MB）：精简后重试
    data = slimSnapshot(data);
    try {
      await chrome.storage.session.set({ [key]: data });
    } catch (e2) {
      console.warn('[JSFerret] 结果过大，无法保存到 storage.session', e2);
    }
  }
}

/** 精简快照：每条发现只留 1 个来源、片段截短，去掉 sourcemap 源码列表。 */
export function slimSnapshot(data) {
  return {
    ...data,
    slim: true,
    findings: data.findings.map((f) => ({ ...f, sources: (f.sources || []).slice(0, 1).map((s) => ({ ...s, snippet: (s.snippet || '').slice(0, 80) })) })),
    files: data.files.map((f) => ({ ...f, sources: undefined })),
    seen: [],
  };
}

export async function deleteTab(tabId) {
  tabs.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  try {
    await chrome.storage.session.remove(tabKey(tabId));
  } catch {
    /* ignore */
  }
}

/** 清理已关闭标签页留下的数据（service worker 启动时调用）。 */
export async function cleanupClosedTabs() {
  try {
    const all = await chrome.storage.session.get(null);
    const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
    const stale = Object.keys(all).filter((k) => k.startsWith(TAB_KEY_PREFIX) && !open.has(Number(k.slice(TAB_KEY_PREFIX.length))));
    if (stale.length) await chrome.storage.session.remove(stale);
  } catch {
    /* ignore */
  }
}

export function allLoadedTabs() {
  return [...tabs.values()];
}

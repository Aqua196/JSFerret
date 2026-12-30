// Service worker 入口：消息路由、标签页生命周期、设置与提取引擎的加载。
//
// 职责划分（详见 DESIGN.md）：
//   content script  只收集脚本（文本 / URL），不分析、不请求
//   service worker  作用域判断、拉取、分析、去重、存储、角标（本文件 + pipeline.js 等）
//   popup / options 展示与配置，直接读写 chrome.storage
//
// MV3 要求所有事件监听器在顶层同步注册，否则 service worker 被唤醒时会错过事件。

import { MSG, tabKey } from '../shared/messages.js';
import { loadSettings, saveSettings, onSettingsChanged } from '../shared/storage.js';
import { SETTINGS_KEY, ENGINE_FIELDS } from '../core/settings.js';
import { evaluateFrameScope, evaluateScope, lostAccess } from '../core/scope.js';
import { createEngine } from '../core/extractor.js';
import { parseCustomRules } from '../core/rules.js';
import { safeURL } from '../core/domain.js';
import { expiresAt, isExpired } from '../core/retention.js';
import { hasReport, incomplete } from '../core/report.js';
import { exportSummary } from '../core/export.js';
import {
  allLoadedTabs, getTab, isLoaded, isTracked, invalidateSessions, schedulePersist,
  persistNow, deleteTab, pendingRemovalIds, storedTabIds, tabIdsFromKeys, notifyPages, setAutoPauseHandler,
} from './tab-state.js';
import { createPipeline } from './pipeline.js';
import { applyBadge, cancelBadge } from './badge.js';

// 页面收集器通过消息获取必要的布尔选项，无需访问完整设置。
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
  .catch(() => console.warn('[JSFerret] 限制设置读取范围失败'));

// —— 设置（缓存，变化时更新） ——
let settingsPromise = null;
async function getSettings() {
  if (!settingsPromise) settingsPromise = loadSettings();
  const pending = settingsPromise;
  try {
    const settings = await pending;
    return pending === settingsPromise ? settings : getSettings();
  } catch (e) {
    if (pending !== settingsPromise) return getSettings();
    settingsPromise = null;
    throw e;
  }
}

// —— 提取引擎（规则在扩展包内，用 fetch 读取） ——
let enginePromise = null;
async function fetchJson(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  return res.json();
}
function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [rulesJson, filters, settings] = await Promise.all([fetchJson('rules/rules.json'), fetchJson('rules/filters.json'), getSettings()]);
      const custom = parseCustomRules(settings.customRules);
      const engine = createEngine({
        rules: rulesJson.rules, filters, customRules: custom.rules, disabledRules: settings.disabledRules, snippets: false,
      });
      // 规则错误和浏览器异常可能包含自定义内容、文件路径或页面地址。
      const errorCount = engine.errors.length + custom.errors.length;
      if (errorCount) console.warn('[JSFerret] 规则配置错误，请在设置页检查。错误数', errorCount);
      return engine;
    })().catch((e) => {
      enginePromise = null;
      throw e;
    });
  }
  return enginePromise;
}

async function getFrame(tabId, frameId) {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    return frame?.documentLifecycle === 'active' ? frame : null;
  } catch {
    return null;
  }
}

async function currentFrames(tabId, frameId) {
  const top = getFrame(tabId, 0);
  return Promise.all([top, frameId === 0 ? top : getFrame(tabId, frameId)]);
}

async function isCurrentDocument(tabId, { frameId, documentId, topDocumentId }) {
  const [top, frame] = await currentFrames(tabId, frameId);
  return top?.documentId === topDocumentId && frame?.documentId === documentId;
}

const pipeline = createPipeline({ getSettings, getEngine, isCurrentDocument });
const POLICY_FIELDS = ['enabled', 'scopeMode', 'whitelist', 'blacklist', 'localOnly', 'analyzeInline', 'analyzeExternal',
  'fetchChunks', 'parseSourcemap', 'guessSourcemap', 'sourcemapNodeModules', 'minConfidence', 'retentionMinutes'];

// 只为所有标签页中最早的期限注册一个一次性闹钟，后台休眠时仍能被浏览器唤醒。
const EXPIRY_ALARM = 'jsferret.expire';
const CLEANUP_PREFIX = 'jsferret.cleanup.';
const RETRY_MS = 60000;
let restoreRetryAt = 0;
let removalRetryAt = 0;
let scheduledExpiry;
let alarmQueue = Promise.resolve();
const cleanupMarkers = new Set();
let restoring = false;

function updateExpiryAlarm() {
  // 同名闹钟的创建与删除都可能异步完成。每次轮到执行时按最新状态重新计算。
  alarmQueue = alarmQueue.then(syncExpiryAlarm).catch(() => {
    scheduledExpiry = undefined;
    return syncExpiryAlarm();
  }).catch(() => {
    scheduledExpiry = undefined;
    console.warn('[JSFerret] 无法更新会话清理时间');
  });
  return alarmQueue;
}

async function syncExpiryAlarm() {
  let when = restoreRetryAt;
  // 尚未读取成功就删除失败时，无法判断该项对应哪份报告。保留标记直到删除完成。
  if (pendingRemovalIds().length) {
    removalRetryAt ||= Date.now() + RETRY_MS;
    if (!when || removalRetryAt < when) when = removalRetryAt;
  } else {
    removalRetryAt = 0;
  }
  const tabs = allLoadedTabs();
  for (const tab of tabs) {
    const deadline = tab.cleanupRetryAt || tab.deadline;
    if (deadline && (!when || deadline < when)) when = deadline;
  }
  if (scheduledExpiry !== when) {
    scheduledExpiry = when;
    if (when) await chrome.alarms.create(EXPIRY_ALARM, { when });
    else await chrome.alarms.clear(EXPIRY_ALARM);
  }
  // 写入和删除都失败时，后台重启后仍要拒绝原报告。只保留最后成功写入的随机编号。
  // 正常重试由上面的一次性闹钟安排，标记本身仅作兜底，触发时也要能在冷启动时读到。
  for (const tab of tabs) {
    const id = tab.savedReportId;
    if (!tab.cleanupFailed || !id || cleanupMarkers.has(id)) continue;
    await chrome.alarms.create(CLEANUP_PREFIX + id, { periodInMinutes: 60 });
    cleanupMarkers.add(id);
  }
  if (restoring || restoreRetryAt || removalRetryAt || !cleanupMarkers.size) return;
  const saved = new Set(tabs.map((tab) => tab.savedReportId));
  for (const id of cleanupMarkers) {
    if (saved.has(id)) continue;
    await chrome.alarms.clear(CLEANUP_PREFIX + id);
    cleanupMarkers.delete(id);
  }
}

async function expireSessions() {
  if (restoreRetryAt && restoreRetryAt <= Date.now()) await restoreTabs();
  if (removalRetryAt && removalRetryAt <= Date.now()) {
    removalRetryAt = 0;
    await settleUpdates(pendingRemovalIds().map(deleteTab));
  }
  // 设置暂时不可读时仍执行已安排的删除，避免一次性闹钟触发后丢失重试。
  const settings = await getSettings().catch(() => null);
  const now = Date.now();
  const due = allLoadedTabs().filter((tab) => (tab.cleanupRetryAt && tab.cleanupRetryAt <= now) ||
    (settings ? isExpired(tab, settings, now) : tab.deadline && tab.deadline <= now));
  await settleUpdates(due.map((tab) => clearAndPause(tab, settings || {}, tab.documentId, tab.expired || !tab.cleanupFailed)));
  await updateExpiryAlarm();
}

function retryCleanup(tab) {
  tab.cleanupFailed = true;
  tab.cleanupRetryAt = Date.now() + RETRY_MS;
  return updateExpiryAlarm();
}

function stopCollectors(tabId, token) {
  pipeline.cancelTab(tabId);
  // 页面已离开或没有接收方时，后台仍要完成清理。
  return chrome.tabs.sendMessage(tabId, { type: MSG.STOP, token }).catch(() => {});
}

setAutoPauseHandler((tab, token) => {
  stopCollectors(tab.tabId, token);
  applyBadge(tab, {});
  updateExpiryAlarm();
}, retryCleanup);

async function clearAndPause(tab, settings, documentId = tab.documentId, expired = false) {
  const { tabId, token } = tab;
  tab.reset({ documentId, paused: true, expired });
  const { generation } = tab;
  try {
    await Promise.all([stopCollectors(tabId, token), persistNow(tab), applyBadge(tab, settings)]);
  } catch (error) {
    if (isLoaded(tab) && tab.generation === generation) await retryCleanup(tab);
    throw error;
  }
}

async function applyPolicy(tab, next, prev) {
  if (!isLoaded(tab)) return;
  if (tab.paused || !tab.pageUrl) {
    if (tab.interrupted || tab.token || tab.files.length || tab.findings.size) return clearAndPause(tab, next);
    return;
  }
  if (isExpired(tab, next) || isExpired(tab, prev)) return clearAndPause(tab, next, tab.documentId, true);
  if (lostAccess(tab, next, prev)) return clearAndPause(tab, next);
  tab.deadline = expiresAt(tab, next);
  const scope = evaluateScope(tab.pageUrl, next);
  if (scope.active !== tab.scope.active || scope.reason !== tab.scope.reason) {
    tab.scope = scope;
    schedulePersist(tab);
  }
  if (tab.interrupted) {
    await persistNow(tab);
    tab.interrupted = false;
  }
  await applyBadge(tab, next);
}

async function settleUpdates(tasks) {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') console.warn('[JSFerret] 更新标签页状态失败');
  }
}

// 后台可能因设置变更而被唤醒。先核对上次保存的标签页，再接受本轮消息。
async function restoreTabs() {
  restoring = true;
  try {
    const alarms = await chrome.alarms.getAll().catch(() => chrome.alarms.getAll()).catch(() => null);
    if (!alarms) {
      restoreRetryAt = Date.now() + RETRY_MS;
      return;
    }
    for (const { name } of alarms) {
      if (name.startsWith(CLEANUP_PREFIX)) cleanupMarkers.add(name.slice(CLEANUP_PREFIX.length));
    }
    await restoreStoredTabs();
  } finally {
    restoring = false;
  }
}

async function restoreStoredTabs() {
  const stored = await storedTabIds().catch(() => null);
  restoreRetryAt = 0;
  if (stored?.length === 0) return;
  const browserTabs = await chrome.tabs.query({}).catch(() => chrome.tabs.query({})).catch(() => null);
  const open = browserTabs && new Set(browserTabs.filter((tab) => !tab.discarded).map((tab) => tab.id));
  // 浏览器无法枚举存储时逐页读取仍打开的标签页。
  const ids = stored ?? (open && [...open]);
  if (!ids) {
    restoreRetryAt = Date.now() + RETRY_MS;
    return;
  }
  await settleUpdates(ids.map(async (id) => {
    if (open && !open.has(id)) return deleteTab(id);
    let tab;
    try {
      tab = await getTab(id);
    } catch {
      // 连续读取失败或记录损坏时，不能保留未经核验的旧快照。
      return deleteTab(id);
    }
    const top = await getFrame(id, 0);
    if (!isLoaded(tab)) return;
    if (!stored && !tab.documentId && !tab.token && !hasReport(tab)) return deleteTab(id);
    if (!top || top.documentId !== tab.documentId ||
        (tab.pageUrl && safeURL(top.url)?.origin !== safeURL(tab.pageUrl)?.origin)) {
      tab.reset();
      await applyBadge(tab, {});
      return deleteTab(id);
    }
    if (cleanupMarkers.has(tab.savedReportId)) return clearAndPause(tab, {});
    if (tab.frozen && tab.token) {
      const token = tab.token;
      tab.token = null;
      tab.interrupted = true;
      await stopCollectors(id, token);
    }
    // 短暂读取错误可以恢复。连续失败时无法核验旧授权，先终止这一轮并清理。
    const settings = await getSettings().catch(() => getSettings()).catch(() => null);
    if (!isLoaded(tab)) return;
    if (!settings) return clearAndPause(tab, {});
    await applyPolicy(tab, settings);
  }));
}

let ready = restoreTabs().then(updateExpiryAlarm).catch(() => console.warn('[JSFerret] 恢复标签页状态失败'));

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name !== EXPIRY_ALARM && !name.startsWith(CLEANUP_PREFIX)) return;
  scheduledExpiry = undefined;
  ready = ready.then(expireSessions).catch(() => console.warn('[JSFerret] 会话清理失败'));
});

// 只有后台接收存储事件中的完整报告。顶层注册可覆盖后台休眠期间的变更。
chrome.storage.session.onChanged.addListener((changes) => {
  for (const tabId of tabIdsFromKeys(Object.keys(changes))) notifyPages(MSG.SESSION_CHANGED, tabId);
  if (cleanupMarkers.size) updateExpiryAlarm();
});

onSettingsChanged((next, prev) => {
  settingsPromise = Promise.resolve(next);
  notifyPages(MSG.SESSIONS_INVALIDATED);
  notifyPages(MSG.SETTINGS_CHANGED);
  if (ENGINE_FIELDS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) {
    enginePromise = null;
  }
  if (!POLICY_FIELDS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) return;
  const loaded = allLoadedTabs();
  const changes = loaded.map((tab) => applyPolicy(tab, next, prev));
  const restored = ready.then(() => settleUpdates(allLoadedTabs()
    .filter((tab) => !loaded.includes(tab))
    .map((tab) => applyPolicy(tab, next, prev))));
  ready = settleUpdates([...changes, restored]).then(updateExpiryAlarm);
});

function setTopDocument(tab, { url, documentId }, settings) {
  if (tab.documentId === documentId && tab.paused) return;
  const scope = evaluateScope(url, settings);
  if (tab.documentId !== documentId) {
    pipeline.cancelTab(tab.tabId);
    const origin = safeURL(url)?.origin;
    const keep = settings.accumulateAcrossPages && !tab.frozen && !isExpired(tab, settings) &&
      tab.scope.enabled && scope.enabled && origin === safeURL(tab.pageUrl)?.origin;
    if (keep) {
      if (hasResults(tab)) invalidateSessions(tab);
      tab.generation++;
      tab.token = null;
      tab.stats.pending = 0;
      for (const file of tab.files) {
        if (file.status === 'queued' || file.status === 'running') file.status = 'skipped';
      }
    } else {
      tab.reset();
    }
  }
  tab.pageUrl = scope.enabled ? url : '';
  tab.documentId = documentId;
  tab.scope = scope.enabled ? scope : { ...scope, host: '' };
  tab.deadline = expiresAt(tab, settings);
  if (settings.retentionMinutes) updateExpiryAlarm();
}

async function senderContext(sender) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0 || !sender.documentId || !Number.isInteger(sender.frameId)) return null;
  const [top, frame] = await currentFrames(tabId, sender.frameId);
  if (!top || frame?.documentId !== sender.documentId) return null;
  return { tabId, top, context: { frameId: sender.frameId, documentId: frame.documentId, topDocumentId: top.documentId, frameUrl: frame.url } };
}

function hasResults(tab) {
  return hasReport(tab) || tab.storageError || tab.cleanupFailed;
}

async function sessionOverview() {
  await expireSessions();
  const storage = chrome.storage.session;
  const entries = allLoadedTabs().filter(hasResults).map((tab) => ({ tab, generation: tab.generation }));
  const [totalBytes, ...sizes] = await Promise.all([
    storage.getBytesInUse(null),
    ...entries.map(({ tab }) => storage.getBytesInUse(tabKey(tab.tabId))),
  ]);
  // 最后一次异步读取完成后统一复核，防止返回已关闭、清空或换页的站点。
  const settings = await getSettings();
  const sessions = [];
  for (const [index, { tab, generation }] of entries.entries()) {
    if (!isLoaded(tab) || generation !== tab.generation || !hasResults(tab) || isExpired(tab, settings)) continue;
    if (!tab.storageError && !tab.cleanupFailed && lostAccess(tab, settings)) continue;
    sessions.push({
      tabId: tab.tabId, documentId: tab.documentId, reportId: tab.reportId,
      origin: tab.originHidden ? '' : tab.savedOrigin, bytes: sizes[index],
      findings: tab.findings.size, files: tab.files.length, updatedAt: tab.updatedAt,
      incomplete: incomplete(tab), pending: !!tab.stats.pending,
      expiresAt: expiresAt(tab, settings),
      frozen: tab.frozen, slim: tab.slim, storageError: tab.storageError,
      cleanupFailed: tab.cleanupFailed,
    });
  }
  return { ok: true, totalBytes, quotaBytes: storage.QUOTA_BYTES, sessions };
}

// —— 消息处理 ——
let clearRevision = 0;

const handlers = {
  /** 后台签发本轮标识。清空后，即使同一文档中新建 frame，也不能恢复收集。 */
  async [MSG.PAGE_INIT](_msg, sender, revision) {
    const initial = await getSettings();
    if (sender.url && !evaluateScope(sender.url, initial).enabled) return { enabled: false };
    const source = await senderContext(sender);
    if (!source) return { enabled: false };
    const { tabId, top, context } = source;
    if (!evaluateFrameScope(top.url, context.frameUrl, initial).enabled) return { enabled: false };
    const tab = await getTab(tabId);
    const generation = tab.generation;
    if (!await isCurrentDocument(tabId, context)) return { enabled: false };
    const settings = await getSettings();
    const committed = navigating.get(tabId);
    if (revision !== clearRevision || !isLoaded(tab) || (committed && committed !== top.documentId) ||
        (generation !== tab.generation && tab.documentId !== top.documentId)) return { enabled: false };
    setTopDocument(tab, top, settings);
    if (isExpired(tab, settings)) {
      await clearAndPause(tab, settings, top.documentId, true);
      return { enabled: false };
    }
    if (tab.paused || tab.frozen) return { enabled: false };
    const { enabled } = evaluateFrameScope(top.url, context.frameUrl, settings);
    if (enabled) {
      tab.token ??= crypto.randomUUID();
      tab.frameOrigins.add(new URL(context.frameUrl).origin);
    }
    schedulePersist(tab);
    applyBadge(tab, settings);
    if (!enabled) return { enabled: false };
    return { enabled, token: tab.token, analyzeInline: settings.analyzeInline, analyzeExternal: !settings.localOnly && settings.analyzeExternal };
  },

  async [MSG.SCRIPTS](msg, sender) {
    if (!isTracked(sender.tab?.id)) return { ok: false, reason: 'stale' };
    const source = await senderContext(sender);
    if (!source) return { ok: false, reason: 'stale' };
    const { tabId, top, context } = source;
    const tab = await getTab(tabId);
    const settings = await getSettings();
    if (tab.documentId !== top.documentId || !evaluateFrameScope(top.url, context.frameUrl, settings).enabled) return { ok: false, reason: 'out-of-scope' };
    if (!tab.token || msg.token !== tab.token || tab.paused || tab.frozen || !isLoaded(tab)) return { ok: false, reason: 'stale' };
    if (isExpired(tab, settings)) {
      await clearAndPause(tab, settings, tab.documentId, true);
      return { ok: false, reason: 'expired' };
    }
    pipeline
      .handleScripts(tab, {
        inline: Array.isArray(msg.inline) ? msg.inline : [],
        external: Array.isArray(msg.external) ? msg.external : [],
        droppedFiles: msg.droppedFiles,
        context,
      })
      .catch(() => console.warn('[JSFerret] 处理脚本失败'));
    return { ok: true };
  },

  /** 弹窗"重新扫描"：清空结果，让页面里的 collector 重新发送；没有 collector 的旧页面就注入一个。 */
  async [MSG.RESCAN](msg, _sender, revision) {
    const tabId = Number(msg.tabId);
    const tab = await getTab(tabId);
    const previous = tab.generation;
    const top = await getFrame(tabId, 0);
    const settings = await getSettings();
    if (!top || revision !== clearRevision || !isLoaded(tab) || previous !== tab.generation || (msg.documentId && msg.documentId !== top.documentId)) {
      return { ok: false, error: '当前页面已离开' };
    }
    const scope = evaluateScope(top.url, settings);
    if (!scope.enabled) return { ok: false, error: '当前页面未获授权' };
    pipeline.cancelTab(tabId);
    tab.reset({ documentId: top.documentId, pageUrl: top.url, scope });
    tab.deadline = expiresAt(tab, settings);
    const { generation } = tab;
    await Promise.all([persistNow(tab), applyBadge(tab, settings), updateExpiryAlarm()]);
    if (tab.generation !== generation) return { ok: false, error: '页面或授权已改变' };
    try {
      await chrome.tabs.sendMessage(tabId, { type: MSG.RESEND });
    } catch {
      if (tab.generation !== generation) return { ok: false, error: '页面或授权已改变' };
      try {
        await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['src/content/collector.js'] });
      } catch {
        return { ok: false, error: '无法在该页面运行，请检查扩展的站点访问权限。' };
      }
    }
    if (tab.generation !== generation) return { ok: false, error: '页面或授权已改变' };
    return { ok: true };
  },

  async [MSG.CLEAR](msg) {
    const tabId = Number(msg.tabId);
    const tab = await getTab(tabId);
    const generation = tab.generation;
    const top = await getFrame(tabId, 0);
    const settings = await getSettings();
    if (!isLoaded(tab)) return { ok: false, error: '标签页已关闭' };
    if (generation !== tab.generation || (msg.reportId && msg.reportId !== tab.reportId) ||
        (msg.documentId && top?.documentId !== msg.documentId) ||
        (tab.documentId && top && tab.documentId !== top.documentId)) {
      return { ok: false, error: '当前页面已离开' };
    }
    await clearAndPause(tab, settings, top?.documentId);
    await updateExpiryAlarm();
    return { ok: true, cleared: 1 };
  },

  [MSG.SESSIONS]: sessionOverview,

  async [MSG.SESSION_SUMMARY]({ tabId, documentId, reportId }) {
    if (!isTracked(tabId)) return { ok: false };
    const tab = await getTab(tabId);
    const top = await getFrame(tabId, 0);
    const settings = await getSettings();
    const committed = navigating.get(tabId);
    if (!isLoaded(tab) || !hasReport(tab) || tab.paused || tab.storageError || tab.cleanupFailed ||
        tab.reportId !== reportId || tab.documentId !== documentId || top?.documentId !== documentId ||
        (committed && committed !== documentId) || safeURL(top.url)?.origin !== safeURL(tab.pageUrl)?.origin ||
        isExpired(tab, settings) || lostAccess(tab, settings)) return { ok: false };
    // 对比与会话导出只接收固定格式的计数，来源标识仅用于本次请求的核验。
    const summary = exportSummary(tab.toJSON(), { minConfidence: settings.minConfidence });
    return { ok: true, summary };
  },

  async [MSG.VERIFY_REPORT]({ tabId, documentId, reportId, token }) {
    if (!isTracked(tabId)) return { ok: false };
    const tab = await getTab(tabId);
    const top = await getFrame(tabId, 0);
    const settings = await getSettings();
    const committed = navigating.get(tabId);
    if (!isLoaded(tab) || tab.paused || tab.storageError || tab.cleanupFailed ||
        !documentId || tab.documentId !== documentId || top?.documentId !== documentId ||
        (committed && committed !== documentId) || safeURL(top.url)?.origin !== safeURL(tab.pageUrl)?.origin ||
        isExpired(tab, settings) || lostAccess(tab, settings)) return { ok: false };
    // 旧弹窗仅凭 token 核对匿名报告。普通报告必须匹配本轮编号，且后台仍允许显示来源。
    if (token !== undefined) {
      return { ok: !!token && tab.token === token && tab.originHidden &&
        (reportId === undefined || reportId === tab.reportId) };
    }
    return { ok: reportId === tab.reportId && !tab.originHidden };
  },

  async [MSG.CLEAR_ALL]({ expectedReports }) {
    const settings = await getSettings().catch(() => ({}));
    const stored = await storedTabIds().catch(() => null);
    const loaded = new Set(allLoadedTabs().map((tab) => tab.tabId));
    const stale = (stored || []).filter((id) => !loaded.has(id));
    const tabs = allLoadedTabs().filter((tab) =>
      hasResults(tab) || tab.token || (tab.documentId && tab.scope.enabled && !tab.paused));
    const reports = tabs.filter(hasResults);
    if (expectedReports !== undefined) {
      const expected = new Set(Array.isArray(expectedReports) ? expectedReports : []);
      if (!Array.isArray(expectedReports) || expected.size !== expectedReports.length ||
          expected.size !== reports.length || reports.some((tab) => !expected.has(tab.reportId))) {
        return { ok: false, reason: 'stale', error: '报告列表已变化，请刷新后重新确认。' };
      }
    }
    const results = await Promise.allSettled([
      ...tabs.map((tab) => clearAndPause(tab, settings)),
      ...stale.map(deleteTab),
    ]);
    await updateExpiryAlarm();
    if (!stored) {
      // 无法确认剩余空间全部来自已暂停的记录时，避免误报清空成功。
      const storage = chrome.storage.session;
      const total = await storage.getBytesInUse(null);
      const sizes = await Promise.all([...loaded].map((id) => storage.getBytesInUse(tabKey(id))));
      if (total > sizes.reduce((a, b) => a + b, 0)) {
        return { ok: false, error: '无法核对全部存储记录，请稍后重试。' };
      }
    }
    if (results.some((r) => r.status === 'rejected')) {
      return { ok: false, error: '部分页面清理失败，请刷新会话列表后重试。' };
    }
    return { ok: true, cleared: reports.length };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (typeof msg?.type !== 'string' || !Object.hasOwn(handlers, msg.type) || sender.id !== chrome.runtime.id) return false;
  const handler = handlers[msg.type];
  const source = sender.url?.split(/[?#]/)[0];
  const fromSessions = source === chrome.runtime.getURL('src/sessions/sessions.html');
  const fromCompare = source === chrome.runtime.getURL('src/compare/compare.html');
  if (msg.type === MSG.SESSIONS) {
    if (!fromSessions && !fromCompare) return false;
  } else if (msg.type === MSG.SESSION_SUMMARY) {
    if ((!fromCompare && !fromSessions) || !Number.isInteger(msg.tabId) || msg.tabId < 0 ||
        typeof msg.documentId !== 'string' || !msg.documentId || typeof msg.reportId !== 'string' || !msg.reportId) return false;
  } else if (msg.type === MSG.CLEAR_ALL) {
    if (!fromSessions) return false;
  } else if (msg.type === MSG.RESCAN || msg.type === MSG.CLEAR || msg.type === MSG.VERIFY_REPORT) {
    if (source !== chrome.runtime.getURL('src/popup/popup.html') && !(fromSessions && msg.type === MSG.CLEAR)) return false;
    if (!Number.isInteger(msg.tabId) || msg.tabId < 0) return false;
    if (fromSessions && (!msg.documentId || typeof msg.reportId !== 'string' || !msg.reportId)) return false;
  }
  if (msg.type === MSG.CLEAR_ALL) clearRevision++;
  const revision = clearRevision;
  const response = ready.then(() => {
    if (restoreRetryAt && msg.type !== MSG.CLEAR_ALL && msg.type !== MSG.CLEAR) {
      if (msg.type === MSG.PAGE_INIT) return { enabled: false };
      return { ok: false, error: '会话暂时不可用，后台将在一分钟后重试。' };
    }
    return handler(msg, sender, revision);
  });
  if (msg.type === MSG.CLEAR_ALL) ready = response.then(() => {}, () => {});
  response.then(
    (r) => sendResponse(r === undefined ? { ok: true } : r),
    () => {
      console.warn('[JSFerret] 操作失败', msg.type);
      sendResponse({ ok: false, error: '操作失败，请稍后重试。' });
    },
  );
  return true; // 异步回复
});

const navigating = new Map();
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, documentLifecycle, url }) => {
  if (documentLifecycle !== 'active') return;
  pipeline.abortRequests((request) => request.tabId === tabId &&
    (frameId === 0 ? request.context.topDocumentId !== documentId :
      request.context.frameId === frameId && request.context.documentId !== documentId));
  if (frameId !== 0) return;
  notifyPages(MSG.TAB_NAVIGATED, tabId);
  navigating.set(tabId, documentId);
  (async () => {
    await ready;
    if (restoreRetryAt || navigating.get(tabId) !== documentId) return;
    if (!isTracked(tabId) && url && !evaluateScope(url, await getSettings()).enabled) return;
    if (navigating.get(tabId) !== documentId) return;
    const tab = await getTab(tabId);
    const top = await getFrame(tabId, 0);
    const settings = await getSettings();
    if (!isLoaded(tab) || navigating.get(tabId) !== documentId || (top && top.documentId !== documentId) || tab.documentId === documentId) return;
    if (!top || !evaluateScope(top.url, settings).enabled) {
      pipeline.cancelTab(tabId);
      tab.reset();
      await Promise.all([applyBadge(tab, settings), deleteTab(tabId)]).finally(updateExpiryAlarm);
      return;
    }
    setTopDocument(tab, top, settings);
    applyBadge(tab, settings);
    await persistNow(tab);
  })().catch(() => console.warn('[JSFerret] 无法更新导航状态')).finally(() => {
    if (navigating.get(tabId) === documentId) navigating.delete(tabId);
  });
});

function closeTab(tabId) {
  navigating.delete(tabId);
  pipeline.cancelTab(tabId);
  cancelBadge(tabId);
  deleteTab(tabId).finally(updateExpiryAlarm).catch(() => console.warn('[JSFerret] 清理标签页失败'));
}
chrome.tabs.onRemoved.addListener(closeTab);
chrome.tabs.onReplaced?.addListener((_newId, oldId) => closeTab(oldId));
chrome.tabs.onUpdated?.addListener((tabId, change) => {
  if (change.discarded) closeTab(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const r = await chrome.storage.local.get(SETTINGS_KEY);
    if (!r[SETTINGS_KEY]) await saveSettings({});
  } catch {
    console.warn('[JSFerret] 初始化设置失败');
  }
});

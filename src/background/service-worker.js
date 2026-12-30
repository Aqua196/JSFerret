// Service worker 入口：消息路由、标签页生命周期、设置与提取引擎的加载。
//
// 职责划分（详见 DESIGN.md）：
//   content script  只收集脚本（文本 / URL），不分析、不请求
//   service worker  作用域判断、拉取、分析、去重、存储、角标（本文件 + pipeline.js 等）
//   popup / options 展示与配置，直接读写 chrome.storage
//
// MV3 要求所有事件监听器在顶层同步注册，否则 service worker 被唤醒时会错过事件。

import { MSG } from '../shared/messages.js';
import { loadSettings, onSettingsChanged } from '../shared/storage.js';
import { SETTINGS_KEY, normalizeSettings, ENGINE_FIELDS } from '../core/settings.js';
import { evaluateFrameScope, evaluateScope } from '../core/scope.js';
import { createEngine } from '../core/extractor.js';
import { parseCustomRules } from '../core/rules.js';
import { safeURL } from '../core/domain.js';
import { allLoadedTabs, getTab, schedulePersist, persistNow, deleteTab, cleanupClosedTabs } from './tab-state.js';
import { createPipeline } from './pipeline.js';
import { applyBadge } from './badge.js';

// —— 设置（缓存，变化时更新） ——
let settingsPromise = null;
function getSettings() {
  if (!settingsPromise) settingsPromise = loadSettings();
  return settingsPromise;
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
      const engine = createEngine({ rules: rulesJson.rules, filters, customRules: custom.rules, disabledRules: settings.disabledRules });
      if (engine.errors.length || custom.errors.length) console.warn('[JSFerret] 规则错误：', [...custom.errors, ...engine.errors]);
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
const POLICY_FIELDS = ['enabled', 'scopeMode', 'whitelist', 'blacklist', 'analyzeExternal', 'fetchChunks', 'parseSourcemap'];

onSettingsChanged((next, prev) => {
  settingsPromise = Promise.resolve(next);
  if (ENGINE_FIELDS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) {
    enginePromise = null;
  }
  if (!POLICY_FIELDS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) return;
  pipeline.abortRequests(() => true);
  for (const tab of allLoadedTabs()) {
    tab.scope = evaluateScope(tab.pageUrl, next);
    schedulePersist(tab);
    applyBadge(tab, next);
  }
});

function setTopDocument(tab, { url, documentId }, settings) {
  const scope = evaluateScope(url, settings);
  if (tab.documentId !== documentId) {
    pipeline.cancelTab(tab.tabId);
    const origin = safeURL(url)?.origin;
    const keep = settings.accumulateAcrossPages && tab.scope.enabled && scope.enabled && origin === safeURL(tab.pageUrl)?.origin;
    if (keep) {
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
  tab.pageUrl = url;
  tab.documentId = documentId;
  tab.scope = scope;
}

async function senderContext(sender) {
  const tabId = sender.tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0 || !sender.documentId || !Number.isInteger(sender.frameId)) return null;
  const [top, frame] = await currentFrames(tabId, sender.frameId);
  if (!top || frame?.documentId !== sender.documentId) return null;
  return { tabId, top, context: { frameId: sender.frameId, documentId: frame.documentId, topDocumentId: top.documentId, frameUrl: frame.url } };
}

// —— 消息处理 ——
const handlers = {
  /** 每个 frame 的 content script 启动时调用。顶层 frame 的新 token 意味着新页面。 */
  async [MSG.PAGE_INIT](msg, sender) {
    const source = await senderContext(sender);
    if (!source || typeof msg.token !== 'string' || msg.token.length > 64) return { enabled: false };
    const { tabId, top, context } = source;
    const tab = await getTab(tabId);
    if (!await isCurrentDocument(tabId, context)) return { enabled: false };
    const settings = await getSettings();
    setTopDocument(tab, top, settings);
    if (sender.frameId === 0) tab.token = msg.token;
    schedulePersist(tab);
    applyBadge(tab, settings);
    const { enabled } = evaluateFrameScope(top.url, context.frameUrl, settings);
    return { enabled, analyzeInline: settings.analyzeInline, analyzeExternal: settings.analyzeExternal };
  },

  async [MSG.SCRIPTS](msg, sender) {
    const source = await senderContext(sender);
    if (!source) return { ok: false, reason: 'stale' };
    const { tabId, top, context } = source;
    const tab = await getTab(tabId);
    const settings = await getSettings();
    if (tab.documentId !== top.documentId || !evaluateFrameScope(top.url, context.frameUrl, settings).enabled) return { ok: false, reason: 'out-of-scope' };
    if (sender.frameId === 0 && msg.token !== tab.token) return { ok: false, reason: 'stale' };
    pipeline
      .handleScripts(tab, {
        inline: Array.isArray(msg.inline) ? msg.inline : [],
        external: Array.isArray(msg.external) ? msg.external : [],
        context,
      })
      .catch((e) => console.warn('[JSFerret] 处理脚本失败', e));
    return { ok: true };
  },

  /** 弹窗"重新扫描"：清空结果，让页面里的 collector 重新发送；没有 collector 的旧页面就注入一个。 */
  async [MSG.RESCAN](msg) {
    const tabId = Number(msg.tabId);
    const settings = await getSettings();
    const tab = await getTab(tabId);
    pipeline.cancelTab(tabId);
    let pageUrl = tab.pageUrl;
    try {
      pageUrl = (await chrome.tabs.get(tabId)).url || pageUrl;
    } catch {
      /* ignore */
    }
    tab.reset({ documentId: tab.documentId, pageUrl, scope: evaluateScope(pageUrl, settings) });
    await persistNow(tab);
    await applyBadge(tab, settings);
    try {
      await chrome.tabs.sendMessage(tabId, { type: MSG.RESEND });
    } catch {
      try {
        await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['src/content/collector.js'] });
      } catch (e) {
        return { ok: false, error: `无法在该页面运行：${e.message}` };
      }
    }
    return { ok: true };
  },

  async [MSG.CLEAR](msg) {
    const tabId = Number(msg.tabId);
    const settings = await getSettings();
    const tab = await getTab(tabId);
    pipeline.cancelTab(tabId);
    tab.reset({ token: tab.token, documentId: tab.documentId, pageUrl: tab.pageUrl, scope: tab.scope });
    await persistNow(tab);
    await applyBadge(tab, settings);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && typeof msg.type === 'string' ? handlers[msg.type] : null;
  if (!Object.hasOwn(handlers, msg?.type) || sender.id !== chrome.runtime.id) return false;
  if ((msg.type === MSG.RESCAN || msg.type === MSG.CLEAR) && !sender.url?.startsWith(chrome.runtime.getURL('src/popup/popup.html'))) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (r) => sendResponse(r === undefined ? { ok: true } : r),
      (e) => {
        console.warn('[JSFerret]', msg.type, e);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      },
    );
  return true; // 异步回复
});

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, documentLifecycle }) => {
  if (documentLifecycle !== 'active') return;
  pipeline.abortRequests((request) => request.tabId === tabId &&
    (frameId === 0 ? request.context.topDocumentId !== documentId :
      request.context.frameId === frameId && request.context.documentId !== documentId));
  if (frameId !== 0) return;
  (async () => {
    const tab = await getTab(tabId);
    const settings = await getSettings();
    const top = await getFrame(tabId, 0);
    if (top?.documentId !== documentId || tab.documentId === documentId) return;
    setTopDocument(tab, top, settings);
    schedulePersist(tab);
    applyBadge(tab, settings);
  })().catch((e) => console.warn('[JSFerret] 无法更新导航状态', e));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pipeline.cancelTab(tabId);
  deleteTab(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  if (!r[SETTINGS_KEY]) await chrome.storage.local.set({ [SETTINGS_KEY]: normalizeSettings({}) });
});

cleanupClosedTabs();

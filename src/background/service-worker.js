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
import { evaluateScope } from '../core/scope.js';
import { createEngine } from '../core/extractor.js';
import { parseCustomRules } from '../core/rules.js';
import { isSameSite, safeURL } from '../core/domain.js';
import { getTab, schedulePersist, persistNow, deleteTab, cleanupClosedTabs } from './tab-state.js';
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

const pipeline = createPipeline({ getSettings, getEngine });

onSettingsChanged((next, prev) => {
  settingsPromise = Promise.resolve(next);
  if (ENGINE_FIELDS.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) {
    enginePromise = null;
    pipeline.clearCache();
  }
});

const hostOf = (u) => safeURL(u)?.hostname || '';

// —— 消息处理 ——
const handlers = {
  /** 每个 frame 的 content script 启动时调用。顶层 frame 的新 token 意味着新页面。 */
  async [MSG.PAGE_INIT](msg, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId !== 'number' || tabId < 0) return { enabled: false };
    const settings = await getSettings();
    const tab = await getTab(tabId);
    const reply = (enabled) => ({ enabled, analyzeInline: settings.analyzeInline, analyzeExternal: settings.analyzeExternal });

    if (sender.frameId === 0) {
      const url = String(msg.url || sender.tab.url || '');
      const scope = evaluateScope(url, settings);
      if (tab.token && tab.token !== msg.token) {
        const keep = settings.accumulateAcrossPages && tab.scope.enabled && scope.enabled && isSameSite(hostOf(tab.pageUrl), hostOf(url));
        if (keep) {
          tab.token = msg.token;
          tab.pageUrl = url;
          tab.scope = scope;
        } else {
          pipeline.cancelTab(tabId);
          tab.reset({ token: msg.token, pageUrl: url, scope });
        }
      } else {
        // 首次（或重新扫描后）：直接采用
        tab.token = msg.token;
        tab.pageUrl = url;
        tab.scope = scope;
      }
      schedulePersist(tab);
      applyBadge(tab, settings);
      return reply(scope.enabled);
    }

    // 子 frame：沿用顶层页面的作用域（iframe 里的脚本算在所属标签页上）
    if (!tab.pageUrl) {
      tab.pageUrl = sender.tab.url || '';
      tab.scope = evaluateScope(tab.pageUrl, settings);
    }
    return reply(!!tab.scope.enabled);
  },

  async [MSG.SCRIPTS](msg, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId !== 'number' || tabId < 0) return { ok: false };
    const tab = await getTab(tabId);
    if (!tab.scope.enabled) return { ok: false, reason: 'out-of-scope' };
    if (sender.frameId === 0 && msg.token !== tab.token) return { ok: false, reason: 'stale' };
    pipeline
      .handleScripts(tab, {
        inline: Array.isArray(msg.inline) ? msg.inline : [],
        external: Array.isArray(msg.external) ? msg.external : [],
        frameUrl: typeof msg.frameUrl === 'string' ? msg.frameUrl : '',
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
    pipeline.clearCache();
    let pageUrl = tab.pageUrl;
    try {
      pageUrl = (await chrome.tabs.get(tabId)).url || pageUrl;
    } catch {
      /* ignore */
    }
    tab.reset({ token: null, pageUrl, scope: evaluateScope(pageUrl, settings) });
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
    tab.reset({ token: tab.token, pageUrl: tab.pageUrl, scope: tab.scope });
    await persistNow(tab);
    await applyBadge(tab, settings);
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = msg && typeof msg.type === 'string' ? handlers[msg.type] : null;
  if (!handler || sender.id !== chrome.runtime.id) return false;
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

chrome.tabs.onRemoved.addListener((tabId) => {
  pipeline.cancelTab(tabId);
  deleteTab(tabId);
});

chrome.runtime.onInstalled.addListener(async () => {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  if (!r[SETTINGS_KEY]) await chrome.storage.local.set({ [SETTINGS_KEY]: normalizeSettings({}) });
});

cleanupClosedTabs();

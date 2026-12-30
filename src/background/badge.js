// 图标角标：显示当前标签页的发现数量；有中高置信度的密钥时变红。

import { badgeText, confidenceAtLeast } from '../core/findings.js';

const COLOR_NORMAL = '#1a73e8';
const COLOR_SECRET = '#d93025';
const THROTTLE_MS = 300;
const timers = new Map();

export function cancelBadge(tabId) {
  clearTimeout(timers.get(tabId));
  timers.delete(tabId);
}

export function updateBadge(tab, settings) {
  if (timers.has(tab.tabId)) return;
  timers.set(
    tab.tabId,
    setTimeout(() => {
      timers.delete(tab.tabId);
      applyBadge(tab, settings);
    }, THROTTLE_MS),
  );
}

export async function applyBadge(tab, settings) {
  cancelBadge(tab.tabId);
  let count = 0;
  let hasSecret = false;
  for (const f of tab.findings.values()) {
    if (confidenceAtLeast(f.confidence, settings.minConfidence)) count++;
    if (f.category === 'secret' && confidenceAtLeast(f.confidence, 'medium')) hasSecret = true;
  }
  const text = tab.scope && tab.scope.enabled ? badgeText(count) : '';
  try {
    await chrome.action.setBadgeText({ tabId: tab.tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId: tab.tabId, color: hasSecret ? COLOR_SECRET : COLOR_NORMAL });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ tabId: tab.tabId, color: '#ffffff' });
  } catch {
    // 标签页已关闭
  }
}

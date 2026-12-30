// chrome.storage 的薄封装：设置存在 storage.local（持久），每个标签页的结果存在 storage.session（内存，浏览器关闭即清除）。

import { SETTINGS_KEY, normalizeSettings } from '../core/settings.js';
import { tabKey } from './messages.js';

export async function loadSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(r[SETTINGS_KEY]);
}

/** 比较 loadSettings 和 onSettingsChanged 返回的规范化设置（字段顺序固定）。 */
export function sameSettings(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 同一扩展的所有窗口共用写锁。整页编辑时用 expected 防止旧表单恢复刚撤销的授权。 */
export async function saveSettings(patch, { expected } = {}) {
  return navigator.locks.request('jsferret.settings', async () => {
    const current = await loadSettings();
    if (expected && !sameSettings(current, expected)) {
      const error = new Error('其他页面已更新设置，请重新载入后再保存。');
      error.name = 'SettingsConflictError';
      throw error;
    }
    const next = normalizeSettings({ ...current, ...patch });
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  });
}

/** 监听设置变化，回调参数为 (新设置, 旧设置)。 */
export function onSettingsChanged(callback) {
  const listener = (changes) => {
    const change = changes[SETTINGS_KEY];
    if (!change) return;
    const next = normalizeSettings(change.newValue);
    const previous = normalizeSettings(change.oldValue);
    if (!sameSettings(next, previous)) callback(next, previous);
  };
  chrome.storage.local.onChanged.addListener(listener);
  return () => chrome.storage.local.onChanged.removeListener(listener);
}

/** 读取某个标签页的结果快照（popup 用）。 */
export async function loadTabSnapshot(tabId) {
  const key = tabKey(tabId);
  const r = await chrome.storage.session.get(key);
  return r[key] || null;
}

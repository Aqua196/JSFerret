// chrome.storage 的薄封装：设置存在 storage.local（持久），每个标签页的结果存在 storage.session（内存，浏览器关闭即清除）。

import { SETTINGS_KEY, normalizeSettings } from '../core/settings.js';
import { tabKey } from './messages.js';

export async function loadSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(r[SETTINGS_KEY]);
}

/** 合并保存：只传要改的字段。返回保存后的完整设置。 */
export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/** 监听设置变化，回调参数为 (新设置, 旧设置)。 */
export function onSettingsChanged(callback) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    callback(normalizeSettings(changes[SETTINGS_KEY].newValue), normalizeSettings(changes[SETTINGS_KEY].oldValue));
  });
}

/** 读取某个标签页的结果快照（popup 用）。 */
export async function loadTabSnapshot(tabId) {
  const key = tabKey(tabId);
  const r = await chrome.storage.session.get(key);
  return r[key] || null;
}

/** 监听某个标签页结果的变化（popup 用）。返回取消监听的函数。 */
export function onTabSnapshotChanged(tabId, callback) {
  const key = tabKey(tabId);
  const listener = (changes, area) => {
    if (area === 'session' && changes[key]) callback(changes[key].newValue || null);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

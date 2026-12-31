import { safeURL } from '../core/domain.js';
import { parseSummary } from '../core/summary.js';
import { h } from '../shared/dom.js';
import { MSG, onNotification } from '../shared/messages.js';
import { originMask, watchOriginMask } from '../shared/origin-mask.js';
import { readSummaries } from './compare.js';

const $ = (id) => document.getElementById(id);
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
const dialog = $('session-picker');
let picker = null;

function closePicker() {
  if (!picker) return;
  clearTimeout(picker.timer);
  picker.unsubscribe?.();
  picker = null;
  $('picker-list').replaceChildren();
  $('picker-status').textContent = '';
  dialog.close();
}

function sessionStats(session, hideTime) {
  if (session.cleanupFailed) return '清理失败';
  if (session.storageError) return '存储空间不足';
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : '—';
  const stats = [`${count(session.findings)} 条发现`, `${count(session.files)} 个文件`];
  if (session.pending) stats.push('处理中');
  else if (session.incomplete) stats.push('不完整');
  if (session.frozen) stats.push('只读');
  if (session.slim) stats.push('已精简');
  if (!hideTime && Number.isFinite(session.updatedAt) && Number.isFinite(new Date(session.updatedAt).getTime())) {
    stats.push(dates.format(session.updatedAt));
  }
  return stats.join(' · ');
}

function sessionButton(view, session) {
  const { tabId, documentId, reportId, expiresAt } = session;
  const url = !view.masked && safeURL(session.origin);
  const validTab = Number.isSafeInteger(tabId) && tabId >= 0;
  const origin = url && /^https?:$/.test(url.protocol) ? url.origin : '标签页 ' + (validTab ? tabId : '—');
  const valid = validTab && typeof documentId === 'string' && documentId.length > 0 &&
    typeof reportId === 'string' && reportId.length > 0;
  const disabled = !valid || session.storageError || session.cleanupFailed;

  const choose = () => {
    if (picker !== view || disabled) return;
    closePicker();
    readSummaries(view.side, async () => {
      const reply = await chrome.runtime.sendMessage({ type: MSG.SESSION_SUMMARY, tabId, documentId, reportId });
      // 选择后列表计时器已取消，回复送达时会话可能刚好到期。
      if (expiresAt && expiresAt <= Date.now()) return null;
      const summary = reply?.ok === true && parseSummary(reply.summary);
      return summary ? { summaries: [summary] } : null;
    }, '无法读取这份摘要，会话可能已变更或到期。请重新选择。');
  };
  return h('button', { type: 'button', class: 'candidate', disabled, onclick: choose },
    h('span', { class: 'candidate-details' }, h('strong', {}, origin), h('small', {}, sessionStats(session, view.hideTime))),
    h('span', { class: 'candidate-action' }, disabled ? '不可用' : '选择'),
  );
}

async function openPicker(side) {
  if (picker) return;
  const hideTime = $('hide-time').checked;
  const view = { side, hideTime, masked: hideTime || originMask().hidden };
  picker = view;
  $('picker-title').textContent = side === 'a' ? '选择基准 A' : '选择对比 B';
  const status = $('picker-status');
  status.textContent = '正在读取会话…';
  dialog.showModal();
  try {
    // 只在选择期间接收失效信号，避免通过通用消息监听器接触页面脚本。
    view.unsubscribe = onNotification(MSG.SESSIONS_INVALIDATED, () => {
      if (picker === view) closePicker();
    });
    const reply = await chrome.runtime.sendMessage({ type: MSG.SESSIONS });
    if (picker !== view) return;
    if (!view.masked && originMask().hidden) return closePicker();
    if (reply?.ok !== true || !Array.isArray(reply.sessions)) throw new Error();
    const now = Date.now();
    const sessions = reply.sessions.filter((s) => !s.expiresAt || s.expiresAt > now);
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const deadline = sessions.reduce((time, s) => Math.min(time, s.expiresAt || Infinity), Infinity);
    if (Number.isFinite(deadline)) view.timer = setTimeout(closePicker, Math.min(deadline - now, 2147483647));
    status.textContent = sessions.length ? '' : '当前没有可选会话，可取消后导入摘要文件。';
    const list = $('picker-list');
    list.replaceChildren(...sessions.map((session) => sessionButton(view, session)));
    list.scrollTop = 0;
  } catch {
    if (picker === view) status.textContent = '读取会话失败，请取消后重试。';
  }
}

dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closePicker();
});
$('picker-cancel').addEventListener('click', closePicker);
$('btn-clear').addEventListener('click', closePicker, true);
$('hide-time').addEventListener('input', closePicker);
watchOriginMask(({ hidden }) => {
  if (picker && hidden && !picker.masked) closePicker();
});
window.addEventListener('beforeprint', closePicker);
window.addEventListener('pagehide', closePicker);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) closePicker();
});

for (const side of ['a', 'b']) {
  $(`session-${side}`).addEventListener('click', () => openPicker(side));
}

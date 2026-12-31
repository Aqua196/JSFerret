import { MSG, onNotification } from '../shared/messages.js';
import { downloadText, h, highlight } from '../shared/dom.js';
import { exportSummaryFile, MAX_SUMMARIES, parseSummary } from '../core/summary.js';
import { sendSummaries, transferFailure } from '../shared/report-transfer.js';
import { formatBytes } from '../shared/format.js';
import { originMask, rememberOriginMask, watchOriginMask } from '../shared/origin-mask.js';
import { safeURL } from '../core/domain.js';

const $ = (id) => document.getElementById(id);
const list = $('session-list');
const refreshButton = $('btn-refresh');
const clearAllButton = $('btn-clear-all');
const clearSelectedButton = $('btn-clear-selected');
const summaryButton = $('btn-summary');
const previewButton = $('btn-preview-selected');
const compareButton = $('btn-compare-selected');
const trendsButton = $('btn-trends-selected');
const summaryStatus = $('summary-status');
const hideOrigins = $('hide-origins');
const omitTime = $('omit-time');
const selectVisible = $('select-visible');
const search = $('site-search');
const statusFilters = [...$('status-filters').querySelectorAll('input')];
const resetFilters = $('btn-reset-filters');
const sortOrder = $('sort-order');
const REPORTS_CHANGED = '报告列表已变化，请核对最新列表后重新确认。';
const dates = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
let revision = 0;
let subscriptions = [];
let refreshTimer;
let expiryTimer;
let sessions = [];
let selectable = [];
const selected = new Map();
let confirming = null;
let confirmedReportIds = null;
let clearing = false;
let exporting = null;

function status(session) {
  const flags = [];
  if (session.cleanupFailed) flags.push(h('span', { class: 'chip high' }, '清理失败'));
  if (session.storageError) flags.push(h('span', { class: 'chip high' }, '存储不足'));
  if (session.frozen) flags.push(h('span', { class: 'chip accent' }, '只读'));
  if (session.slim) flags.push(h('span', { class: 'chip medium' }, '已精简'));
  if (session.pending) flags.push(h('span', { class: 'chip accent' }, '处理中'));
  if (session.incomplete) flags.push(h('span', { class: 'chip medium' }, '不完整'));
  return flags.length ? flags : h('span', { class: 'chip ok' }, '已保存');
}

function timestamp(value) {
  const date = new Date(value);
  return date.getTime() > 0
    ? h('time', { datetime: date.toISOString() }, dates.format(date))
    : '未知';
}

function clearMessage({ tabId, documentId, reportId }) {
  return { type: MSG.CLEAR, tabId, documentId, reportId };
}

function cancelExport() {
  exporting?.abort();
  exporting = null;
}

function selectionChanged(reason = '所选报告已变化，请重新核对后取样。') {
  summaryStatus.classList.toggle('error', !!exporting);
  summaryStatus.textContent = exporting ? reason : '';
  cancelExport();
}

function showOrder() {
  const positions = new Map(Array.from(selected.keys(), (tabId, index) => [tabId, index + 1]));
  for (const row of list.rows) {
    const position = positions.get(Number(row.dataset.tabId));
    const order = row.querySelector('.order');
    order.hidden = !position;
    order.textContent = position || '';
    row.querySelector('.select-session').setAttribute('aria-description', position ? `取样顺序第 ${position} 份` : '');
  }
}

function updateSelection() {
  const count = selected.size;
  const items = selectable.filter((item) => selected.has(item.tabId));
  const usage = formatBytes(items.reduce((sum, item) => sum + item.bytes, 0));
  selectVisible.checked = count > 0 && count === selectable.length;
  selectVisible.indeterminate = count > 0 && count < selectable.length;
  $('selection').hidden = !selectable.length;
  $('selected-count').textContent = count ? `已选 ${count} 项，占用 ${usage || '未知'}` : '';
  clearSelectedButton.disabled = clearing || !count;
  const unavailable = items.some((item) => item.storageError || item.cleanupFailed);
  const tooMany = count > MAX_SUMMARIES;
  $('summary-help').hidden = !count;
  const help = count > 1
    ? '按勾选顺序取样，全选按列表顺序。默认对比首尾两份。'
    : '预览可打印或下载 CSV。选择两份以上可查看趋势。';
  const timing = omitTime.checked ? '导出和转交均省略时间。' : '导出和转交均含本次取样时间。';
  $('summary-help').textContent = tooMany ? '一次最多取样 30 份摘要。'
    : unavailable ? '可清空所选会话。取样前请取消勾选存储不足或清理失败的会话。'
    : help + '按已保存的最低置信度统计。' + timing;
  summaryButton.disabled = !!exporting || clearing || !count || tooMany || unavailable;
  previewButton.disabled = summaryButton.disabled;
  compareButton.disabled = summaryButton.disabled;
  compareButton.textContent = count === 1 ? '用作基准' : '对比所选';
  trendsButton.disabled = summaryButton.disabled || count < 2;
}

async function readSelection(items, signal, hideTime) {
  const summaries = [];
  for (const { tabId, documentId, reportId } of items) {
    summaryStatus.textContent = `正在生成第 ${summaries.length + 1} / ${items.length} 份摘要…`;
    const reply = await chrome.runtime.sendMessage({ type: MSG.SESSION_SUMMARY, tabId, documentId, reportId });
    if (signal.aborted) return null;
    // 后台标签页的到期定时器可能被浏览器推迟。交付前也要核对时间和存储状态。
    if (removeExpired()) {
      refresh();
      if (signal.aborted) return null;
    }
    if (selectable.some((item) => selected.has(item.tabId) && (item.cleanupFailed || item.storageError))) return null;
    const summary = reply?.ok && parseSummary(reply.summary);
    if (!summary) return null;
    summaries.push(summary);
  }
  return exportSummaryFile(summaries, { hideTime });
}

async function exportSelected(button, destination) {
  if (button.disabled) return;
  showConfirmation(null);
  const items = [...selected.values()];
  const hideTime = omitTime.checked;
  const controller = new AbortController();
  exporting = controller;
  updateSelection();
  summaryStatus.classList.remove('error');
  summaryStatus.textContent = '正在准备匿名摘要…';
  let message;
  async function read() {
    try {
      const text = await readSelection(items, controller.signal, hideTime);
      if (!text) message = '所选报告已变化或无法读取，请刷新并重新选择。';
      return text;
    } catch {
      message = '无法读取会话，请刷新后重试。';
      return null;
    }
  }
  try {
    if (destination) {
      const received = await sendSummaries(destination, read, controller.signal);
      if (!received) message ||= transferFailure;
    } else {
      const text = await read();
      if (!text || controller.signal.aborted) return;
      const name = hideTime ? 'jsferret-sequence.json'
        : items.length > 1 ? 'jsferret-collection.json' : 'jsferret-summary.json';
      downloadText(name, text, 'application/json');
    }
  } catch {
    message = '导出失败，请刷新后重试。';
  } finally {
    if (exporting === controller) {
      cancelExport();
      updateSelection();
      summaryStatus.classList.toggle('error', !!message);
      const action = destination ? '已在新标签页打开' : '已请求下载';
      summaryStatus.textContent = message || `${action} ${items.length} 份匿名摘要${hideTime ? '，已省略取样时间' : ''}。`;
      if (document.activeElement === document.body && !button.disabled) button.focus();
    }
  }
}

// 重新扫描可复用文档 ID。勾选和键盘焦点都只跟随同一份报告。
function sameReport(previous, current) {
  return current && previous.tabId === current.tabId &&
    previous.documentId === current.documentId && previous.reportId === current.reportId;
}

function reconcileSelection(visible) {
  selectable = visible.filter((item) => item.documentId && item.reportId);
  // 保持手动勾选的先后顺序，排序和后台更新不能改变对比基准。
  const current = new Map(selectable.map((item) => [item.tabId, item]));
  const previous = selected.size;
  for (const [tabId, old] of selected) {
    if (!sameReport(old, current.get(tabId))) selected.delete(tabId);
  }
  const changed = previous !== selected.size;
  if (changed) selectionChanged();
  updateSelection();
  // 清空全部还会影响筛选外的报告。只要集合变了就要重新确认，排序和进度更新除外。
  const allChanged = confirmedReportIds && (confirmedReportIds.size !== sessions.length ||
    sessions.some((item) => !confirmedReportIds.has(item.reportId)));
  if (allChanged || (confirming === 'selected' && changed)) {
    if ($('confirm').contains(document.activeElement)) cancel();
    else showConfirmation(null);
    $('feedback').textContent = allChanged ? REPORTS_CHANGED : '所选报告已变化，请核对最新列表后重新确认。';
  }
}

function row(session, query) {
  const { tabId, documentId, reportId, updatedAt, expiresAt } = session;
  const origin = hideOrigins.checked ? '标签页 ' + tabId : session.origin || '来源已隐藏';
  const accessibleName = hideOrigins.checked ? origin : `${origin} 标签页 ${tabId}`;
  const disabled = !documentId || !reportId;
  const checkbox = h('input', {
    type: 'checkbox', class: 'select-session', disabled, checked: selected.has(tabId),
    'aria-label': `选择 ${accessibleName} 的结果`,
    onchange(event) {
      const follow = visibleFocus(event.target);
      showConfirmation(null);
      selectionChanged();
      if (event.target.checked) selected.set(tabId, clearMessage(session));
      else selected.delete(tabId);
      updateSelection();
      showOrder();
      if (follow) event.target.scrollIntoView({ block: 'nearest' });
    },
  });
  const button = h('button', {
    type: 'button', class: 'clear-session', disabled,
    'aria-label': `清空 ${accessibleName} 的结果`,
    onclick(event) {
      // 首次清空后下一行会移到原位置，忽略双击或连击的后续点击。
      if (event.detail > 1) return;
      clearResults([clearMessage(session)], { keepSelection: true });
    },
  }, '清空');
  return h('tr', { dataset: { tabId } },
    h('th', { scope: 'row' }, h('label', {}, checkbox,
      h('span', { class: 'order', hidden: true, 'aria-hidden': 'true' }),
      h('code', { class: 'origin' }, highlight(origin, query)))),
    h('td', { 'data-label': '存储占用' }, formatBytes(session.bytes)),
    h('td', { 'data-label': '发现' }, Number.isInteger(session.findings) ? session.findings : '—'),
    h('td', { 'data-label': '文件' }, Number.isInteger(session.files) ? session.files : '—'),
    h('td', { class: 'updated', 'data-label': '最近更新' },
      timestamp(updatedAt),
      expiresAt > 0 && h('span', { class: 'expires' }, '清理于 ', timestamp(expiresAt)),
    ),
    h('td', { class: 'state' }, status(session)),
    h('td', { class: 'action' }, button),
  );
}

function showConfirmation(mode) {
  confirming = mode;
  confirmedReportIds = mode === 'all' ? new Set(sessions.map((item) => item.reportId)) : null;
  $('confirm').hidden = !mode;
  clearAllButton.setAttribute('aria-expanded', String(mode === 'all'));
  clearSelectedButton.setAttribute('aria-expanded', String(mode === 'selected'));
  if (!mode) return;
  $('feedback').textContent = '';
  $('confirm-text').textContent = mode === 'all'
    ? `清空全部 ${confirmedReportIds.size} 份报告并暂停收集？包括被筛选隐藏的标签页。此操作无法撤销。`
    : `清空所选 ${selected.size} 个标签页的结果并暂停收集？此操作无法撤销。`;
  $('btn-confirm').textContent = mode === 'all' ? '确认清空全部' : '确认清空所选';
  $('btn-cancel').focus();
}

function render({ sessions: entries, totalBytes, quotaBytes }) {
  sessions = entries.map((entry) => {
    const url = safeURL(entry.origin);
    const origin = url && /^https?:$/.test(url.protocol) ? url.origin : '';
    return { ...entry, origin };
  });
  $('usage').textContent = quotaBytes
    ? `已用 ${formatBytes(totalBytes)} / ${formatBytes(quotaBytes)}，剩余 ${formatBytes(Math.max(0, quotaBytes - totalBytes))}`
    : `已用 ${formatBytes(totalBytes)}`;
  const meter = $('meter');
  meter.hidden = !quotaBytes;
  meter.value = quotaBytes ? totalBytes / quotaBytes : 0;
  meter.setAttribute('aria-valuetext', $('usage').textContent);
  renderRows();
}

// 只跟随原本可见的键盘焦点。用户已经滚到别处时，后台重排保留阅读位置。
function visibleFocus(control) {
  if (!control.matches(':focus-visible')) return false;
  const { top, bottom } = control.getBoundingClientRect();
  return bottom > 0 && top < innerHeight;
}

function compareSessions(a, b) {
  if (sortOrder.value === 'expires') {
    const first = a.expiresAt || Infinity;
    const second = b.expiresAt || Infinity;
    if (first !== second) return first - second;
  }
  const field = sortOrder.value === 'bytes' ? 'bytes' : 'updatedAt';
  return b[field] - a[field] || a.tabId - b.tabId;
}

function clearFilters() {
  search.value = '';
  for (const input of statusFilters) input.checked = false;
}

function renderRows() {
  const active = document.activeElement;
  const focusedTab = active.closest('[data-tab-id]')?.dataset.tabId;
  const focused = focusedTab && selectable.find((item) => item.tabId === Number(focusedTab));
  const batchAction = $('selection').contains(active) || active === clearAllButton;
  const hadSelection = selected.size > 0;
  const follow = (focused || batchAction) && visibleFocus(active);
  const filtering = $('filters').contains(active);
  const now = Date.now();
  clearTimeout(expiryTimer);
  const previousCount = sessions.length;
  sessions = sessions.filter((item) => !item.expiresAt || item.expiresAt > now);
  // 后台清理可能尚未完成，旧用量仍包含这些到期记录。
  if (sessions.length !== previousCount) clearUsage();
  const next = sessions.reduce((at, item) => Math.min(at, item.expiresAt || Infinity), Infinity);
  if (Number.isFinite(next)) {
    expiryTimer = setTimeout(checkExpiry, Math.min(next - now, 2147483647));
  }

  if (!sessions.length) clearFilters();
  else if (hideOrigins.checked) search.value = '';
  search.hidden = hideOrigins.checked;
  const query = search.value.trim().toLowerCase();
  const states = statusFilters.filter((input) => input.checked).map((input) => input.value);
  const filtered = !!query || states.length > 0;
  const visible = sessions.filter((item) => item.origin.toLowerCase().includes(query) &&
    (!states.length || states.some((key) => item[key])));
  visible.sort(compareSessions);
  clearAllButton.disabled = clearing || !sessions.length;
  reconcileSelection(visible);
  const count = filtered ? `${visible.length} / ${sessions.length}` : sessions.length;
  $('session-count').textContent = `标签页结果（${count}）`;
  $('filters').hidden = !sessions.length;
  resetFilters.disabled = !search.value && !states.length;
  $('empty').hidden = !!visible.length;
  $('empty').textContent = filtered ? '没有符合筛选条件的会话。请调整或清除筛选。' : '本次会话暂无分析结果';
  $('results').hidden = !visible.length;
  list.replaceChildren(...visible.map((item) => row(item, query)));
  showOrder();
  if (focused) {
    const current = list.rows[visible.findIndex((item) => sameReport(focused, item))];
    const target = current?.querySelector(active.matches('.select-session') ? 'input' : 'button');
    (target || refreshButton).focus({ preventScroll: !follow });
  } else if (batchAction && !clearing && (active.disabled || active.closest('[hidden]'))) {
    // 后台移除所选报告后可重新勾选。隐私切换已提前清空选择，沿用刷新按钮作为落点。
    const target = hadSelection && selectable.length ? selectVisible : refreshButton;
    target.focus({ preventScroll: !follow });
  }
  if (!sessions.length && (confirming || filtering)) {
    showConfirmation(null);
    refreshButton.focus();
  }
}

// 到期计时器和取样回包共享同一逻辑。刷新列表会取消包含到期报告的整次取样。
function removeExpired() {
  const now = Date.now();
  if (!sessions.some((item) => item.expiresAt && item.expiresAt <= now)) return false;
  const sampling = exporting;
  renderRows();
  if (sampling && !exporting) {
    summaryStatus.textContent = '所选报告中有已到期的项目，已取消本次取样。';
    if (document.activeElement === document.body) (selectable.length ? selectVisible : refreshButton).focus();
  }
  return true;
}

function checkExpiry() {
  removeExpired();
  refresh();
}

function clearUsage() {
  $('meter').hidden = true;
  $('meter').value = 0;
  $('meter').removeAttribute('aria-valuetext');
  $('usage').textContent = '';
}

// 撤销授权或后台读取失败时，先清除页面和辅助功能树中的旧站点与用量。
function resetOverview() {
  sessions = [];
  cancelExport();
  summaryStatus.textContent = '';
  // 先让列表更新时的焦点恢复逻辑处理仍在确认区内的用户。
  renderRows();
  showConfirmation(null);
  $('confirm-text').textContent = '';
  $('empty').hidden = true;
  clearUsage();
  $('session-count').textContent = '标签页结果';
  $('feedback').textContent = '';
}

async function refresh({ manual = false } = {}) {
  if (clearing || !subscriptions.length) return;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  const current = ++revision;
  try {
    const response = await chrome.runtime.sendMessage({ type: MSG.SESSIONS });
    if (current !== revision) return;
    if (!response?.ok) throw new Error();
    if (manual) $('feedback').textContent = '已刷新';
    render(response);
    $('error').textContent = '';
  } catch {
    if (current !== revision) return;
    resetOverview();
    $('error').textContent = '读取会话失败，请点击刷新重试。';
  } finally {
    if (current === revision) $('loading').hidden = true;
  }
}

async function clearResults(messages, { keepSelection = false } = {}) {
  if (clearing || !messages.length) return;
  const trigger = document.activeElement;
  const follow = visibleFocus(trigger);
  clearing = true;
  cancelExport();
  summaryStatus.textContent = '';
  revision++;
  showConfirmation(null);
  // 行内清空后由 reconcileSelection 按报告标识移除失效项，保留其余勾选的原顺序。
  if (!keepSelection) selected.clear();
  updateSelection();
  clearAllButton.disabled = true;
  list.inert = true;
  $('filters').inert = true;
  hideOrigins.disabled = true;
  $('selection').inert = true;
  refreshButton.disabled = true;
  $('feedback').textContent = '正在清空…';
  let count = 0;
  let failed = 0;
  let stale = false;
  try {
    // 分批发送，避免大量标签页同时触发存储写入和角标更新。
    const batchSize = 8;
    for (let offset = 0; offset < messages.length; offset += batchSize) {
      const batch = messages.slice(offset, offset + batchSize);
      const results = await Promise.allSettled(batch.map(async (message) => chrome.runtime.sendMessage(message)));
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value?.ok) {
          count += result.value.cleared ?? 1;
        } else {
          failed++;
          if (result.value?.reason === 'stale') stale = true;
        }
      }
    }
  } finally {
    clearing = false;
    await refresh();
    refreshButton.disabled = false;
    if (document.activeElement === trigger || document.activeElement === document.body) {
      refreshButton.focus({ preventScroll: !follow });
    }
    list.inert = false;
    $('filters').inert = false;
    hideOrigins.disabled = Boolean(originMask().reason);
    $('selection').inert = false;
  }
  // 刷新失败会移除列表中的旧数据，清理结果仍须单独告知用户。
  if (stale && !count) $('feedback').textContent = REPORTS_CHANGED;
  else if (failed && !count) $('feedback').textContent = '清空未完成，请核对最新列表后重试。';
  else if (failed) $('feedback').textContent = `已清空 ${count} 个标签页的结果，另有 ${failed} 个清空失败。请核对最新列表后重试。`;
  else $('feedback').textContent = count ? `已清空 ${count} 个标签页的结果` : '当前没有需要清空的结果';
  if (follow && document.activeElement === refreshButton) $('feedback').scrollIntoView({ block: 'nearest' });
}

function cancel() {
  const opener = confirming === 'selected' ? clearSelectedButton : clearAllButton;
  showConfirmation(null);
  (opener.disabled ? refreshButton : opener).focus();
}

clearAllButton.addEventListener('click', () => showConfirmation(confirming === 'all' ? null : 'all'));
summaryButton.addEventListener('click', () => exportSelected(summaryButton));
previewButton.addEventListener('click', () => exportSelected(previewButton, 'redact'));
compareButton.addEventListener('click', () => exportSelected(compareButton, 'compare'));
trendsButton.addEventListener('click', () => exportSelected(trendsButton, 'trends'));
omitTime.addEventListener('change', () => {
  showConfirmation(null);
  selectionChanged('时间选项已变化，已取消本次取样。请重新操作。');
  updateSelection();
});
function resetSelection() {
  showConfirmation(null);
  selectionChanged();
  selected.clear();
  renderRows();
}
watchOriginMask(({ hidden, reason }) => {
  const locked = Boolean(reason);
  const changed = hideOrigins.checked !== hidden || (locked && $('privacy-hint').hidden);
  const active = document.activeElement;
  const follow = changed && visibleFocus(active);
  hideOrigins.checked = hidden;
  hideOrigins.disabled = clearing || locked;
  $('privacy-hint').textContent = reason;
  $('privacy-hint').hidden = !locked;
  if (changed && sessions.length) resetSelection();
  if (changed && (active.disabled || active.closest('[hidden]'))) {
    refreshButton.focus({ preventScroll: !follow });
  }
});
hideOrigins.addEventListener('change', () => {
  if (originMask().reason) hideOrigins.checked = true;
  rememberOriginMask(hideOrigins.checked);
  resetSelection();
});
clearSelectedButton.addEventListener('click', () => showConfirmation(confirming === 'selected' ? null : 'selected'));
selectVisible.addEventListener('change', () => {
  showConfirmation(null);
  selectionChanged();
  selected.clear();
  if (selectVisible.checked) {
    for (const item of selectable) selected.set(item.tabId, clearMessage(item));
  }
  renderRows();
});
search.addEventListener('input', resetSelection);
$('status-filters').addEventListener('change', resetSelection);
resetFilters.addEventListener('click', () => {
  clearFilters();
  resetSelection();
  (search.hidden ? statusFilters[0] : search).focus();
});
sortOrder.addEventListener('change', renderRows);
$('btn-cancel').addEventListener('click', cancel);
$('btn-confirm').addEventListener('click', () => {
  if (confirming === 'selected') clearResults([...selected.values()]);
  else if (confirming === 'all') clearResults([{ type: MSG.CLEAR_ALL, expectedReports: [...confirmedReportIds] }]);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('confirm').hidden) cancel();
});
refreshButton.addEventListener('click', () => refresh({ manual: true }));
$('btn-options').addEventListener('click', async () => {
  try {
    await chrome.runtime.openOptionsPage();
  } catch {
    $('error').textContent = '无法打开设置，请在浏览器的扩展管理页重试。';
  }
});

function scheduleRefresh() {
  if (clearing || refreshTimer) return;
  refreshTimer = setTimeout(refresh, 200);
}

// 通知不含设置或报告。先移除失效项，合并短时间内的写入后再读取后台统计。
function watchOverview() {
  if (subscriptions.length) return;
  subscriptions = [
    onNotification(MSG.SESSION_CHANGED, scheduleRefresh),
    onNotification(MSG.TAB_INVALIDATED, (tabId) => {
      if (clearing) return;
      revision++;
      if (sessions.some((item) => item.tabId === tabId)) {
        sessions = sessions.filter((item) => item.tabId !== tabId);
        clearUsage();
        renderRows();
      }
      scheduleRefresh();
    }),
    onNotification(MSG.SETTINGS_CHANGED, () => {
      resetOverview();
      $('loading').hidden = false;
      refresh();
    }),
  ];
  refresh();
}

window.addEventListener('pagehide', () => {
  revision++;
  omitTime.checked = false;
  for (const unsubscribe of subscriptions) unsubscribe();
  subscriptions = [];
  clearTimeout(refreshTimer);
  refreshTimer = null;
  resetOverview();
  $('loading').hidden = false;
});
window.addEventListener('pageshow', watchOverview);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkExpiry();
});
watchOverview();

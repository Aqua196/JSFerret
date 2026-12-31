// 弹窗：展示当前标签页的结果，支持搜索、筛选、复制、导出。
//
// 数据来源：直接读取 chrome.storage.session 中 service worker 写入的快照（tab:<id>），
// 只在目标标签页发生变更时重新读取，避免接收其他页面的完整报告和导航地址。
//
// 也可以作为独立页面打开：popup.html?tabId=123（"新标签页"按钮），此时 body 带 .full 样式。
//
// 安全：所有来自网页的数据都通过 h()/文本节点渲染，绝不使用 innerHTML。

import { h, highlight, toast, downloadText } from '../shared/dom.js';
import { MSG, onNotification } from '../shared/messages.js';
import { loadSettings, saveSettings, onSettingsChanged, loadTabSnapshot } from '../shared/storage.js';
import { formatBytes, timeAgo, shortUrl, CONFIDENCE_TEXT, FILE_KIND_TEXT, FILE_STATUS_TEXT } from '../shared/format.js';
import { evaluateScope, lostAccess, parsePattern, SCOPE_REASON_TEXT } from '../core/scope.js';
import { sanitizeSnapshot } from '../core/privacy.js';
import { fileCounts, matchesFileStatus, incomplete, hasReport } from '../core/report.js';
import { expiresAt, isExpired } from '../core/retention.js';
import { CATEGORIES, CATEGORY_LABELS, CONFIDENCE_RANK, countByCategory, sortFindings, confidenceAtLeast } from '../core/findings.js';
import { filterFindings, exportSummary, exportJSON, exportTXT, exportApiPaths, exportFullUrls, exportFileName } from '../core/export.js';
import { exportSummaryFile } from '../core/summary.js';
import { exportReportHTML } from '../shared/report-html.js';
import { rootDomain, safeURL } from '../core/domain.js';

const PAGE_SIZE = 300;
const TABS = [...CATEGORIES, 'files'];
const TAB_LABELS = { ...CATEGORY_LABELS, files: 'JS 文件' };
const LOCAL_ONLY_TEXT = '仅在本地分析页面内联脚本，扩展不会向站点发送网络请求。';
const TAB_STATS_KEY = 'jsferret.keepStatsOnly';

const ui = {
  tabId: null,
  origin: '',
  documentId: null,
  hiddenOriginDocument: null,
  statsOnly: false,
  busy: false,
  message: '',
  snapshot: null,
  reportId: null,
  deadline: 0,
  settings: null,
  category: 'api',
  search: '',
  minConf: 'low',
  expanded: new Set(),
  limit: PAGE_SIZE,
};

const $ = (id) => document.getElementById(id);

// —— 小工具 ——

function originHidden() {
  return !!ui.documentId && ui.hiddenOriginDocument === ui.documentId;
}

function displayOrigin() {
  if (ui.statsOnly || originHidden()) return '';
  const snap = ui.snapshot;
  return snap && !snap.paused && !snap.storageError ? snap.pageUrl : ui.origin;
}

function pageHost() {
  return safeURL(displayOrigin())?.hostname || '';
}

/** 发现是否与当前页面同根域（SRC 范围相关）。 */
function sameRoot(f, root = rootDomain(pageHost())) {
  if (!root) return false;
  if (f.category === 'domain') return (f.root || rootDomain(f.value)) === root;
  if (f.category === 'url') {
    const host = safeURL(f.value.startsWith('//') ? `https:${f.value}` : f.value.replace(/\{[^}]*\}/g, 'x'))?.hostname;
    return !!host && rootDomain(host) === root;
  }
  return false;
}

function savePref(key, value) {
  try {
    localStorage.setItem(`jsferret.${key}`, value);
    return true;
  } catch {
    return false;
  }
}
function loadPref(key, fallback, unavailable = fallback) {
  try {
    return localStorage.getItem(`jsferret.${key}`) ?? fallback;
  } catch {
    return unavailable;
  }
}

// 全局开关决定新窗口的默认值。此页已经遮蔽时，刷新仍需等用户在本页主动恢复明细。
function initialStatsOnly() {
  if (loadPref('statsOnly', '0', '1') === '1') return true;
  try {
    return sessionStorage.getItem(TAB_STATS_KEY) === '1';
  } catch {
    return true;
  }
}

function rememberTabStatsOnly(enabled) {
  try {
    if (enabled) sessionStorage.setItem(TAB_STATS_KEY, '1');
    else sessionStorage.removeItem(TAB_STATS_KEY);
  } catch {
    // 存储被禁用时，当前窗口仍可手动切换；重新载入时默认遮蔽。
  }
}

function allFindings() {
  return ui.snapshot?.findings || [];
}

/** 当前分类下、经过置信度与搜索筛选并排序后的列表。 */
function visibleFindings() {
  const list = filterFindings(allFindings(), { category: ui.category, minConfidence: ui.minConf, search: ui.search });
  if (ui.category === 'domain' || ui.category === 'url') {
    // 排序比较器会被反复调用，同一条 URL 只需解析一次。
    const root = rootDomain(pageHost());
    const related = new Set(list.filter((f) => sameRoot(f, root)));
    return list.sort((a, b) =>
      (Number(related.has(b)) - Number(related.has(a))) ||
      (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) ||
      (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  }
  return sortFindings(list);
}

function visibleFiles() {
  const q = ui.search.trim().toLowerCase();
  const status = $('file-status').value;
  const files = ui.snapshot?.files || [];
  return files.filter((f) => {
    if (!matchesFileStatus(f, status)) return false;
    if (!q) return true;
    return [f.url, f.reason, f.from, ...(f.sources || [])].some((v) => v?.toLowerCase().includes(q));
  });
}

// —— 渲染 ——

// 其他窗口也能开启统计视图。先移回开关，避免当前控件隐藏后键盘焦点丢失。
function hideForStatistics(control, hidden) {
  if (hidden && document.activeElement === control) $('btn-stats-only').focus();
  control.hidden = hidden;
}

// 原标签页关闭或报告到期时，先移走即将停用的按钮上的焦点。
function setHeaderDisabled(button, disabled) {
  if (disabled && document.activeElement === button) {
    $(ui.statsOnly ? 'btn-stats-only' : 'scope-pill').focus();
  }
  button.disabled = disabled;
}

function renderHeader() {
  const origin = displayOrigin();
  $('site-host').textContent = !ui.statsOnly && originHidden() ? '来源已隐藏' : pageHost();
  $('site-host').title = origin;
  $('site-host').hidden = ui.statsOnly;
  $('btn-stats-only').setAttribute('aria-pressed', String(ui.statsOnly));
  hideForStatistics($('btn-rescan'), ui.statsOnly);
  hideForStatistics($('btn-expand'), ui.statsOnly);
  hideForStatistics($('btn-sessions'), ui.statsOnly && loadPref('statsOnly', '0') !== '1');
  const scope = currentScope();
  const pill = $('scope-pill');
  if (scope.enabled && ui.snapshot?.frozen) {
    pill.textContent = '只读';
    pill.className = 'chip accent';
  } else if (scope.enabled && ui.snapshot?.paused) {
    pill.textContent = '已暂停';
    pill.className = 'chip medium';
  } else if (scope.enabled && ui.statsOnly) {
    pill.textContent = '明细已隐藏';
    pill.className = 'chip accent';
  } else if (scope.enabled && ui.settings.localOnly) {
    pill.textContent = '仅本地';
    pill.className = 'chip ok';
  } else if (scope.enabled && scope.active) {
    pill.textContent = '白名单';
    pill.className = 'chip ok';
  } else if (scope.enabled) {
    pill.textContent = '仅被动';
    pill.className = 'chip accent';
  } else {
    pill.textContent = '未运行';
    pill.className = 'chip';
  }
  pill.title = SCOPE_REASON_TEXT[scope.reason] || '';
  if (scope.enabled && ui.settings.localOnly) pill.title = LOCAL_ONLY_TEXT;
  if (scope.enabled && (ui.snapshot?.paused || ui.snapshot?.frozen)) pill.title = '刷新页面或重新扫描后恢复';
  if (ui.statsOnly) pill.title = '';
  setHeaderDisabled($('btn-rescan'), ui.statsOnly || ui.busy || !scope.enabled);
  const clearDisabled = ui.busy || !scope.enabled || !ui.snapshot ||
    (ui.snapshot.paused && !ui.snapshot.storageError && !ui.snapshot.frozen);
  setHeaderDisabled($('btn-clear'), clearDisabled);
  setHeaderDisabled($('btn-expand'), ui.statsOnly || !ui.documentId);
}

function currentScope() {
  if (!ui.settings) return { enabled: false, active: false, reason: 'unknown' };
  return evaluateScope(ui.origin, ui.settings);
}

function renderNotice() {
  const box = $('notice');
  const scope = currentScope();
  if (ui.statsOnly) {
    let text = ui.message;
    if (!text && ui.settings) {
      if (!scope.enabled) text = '当前页面未运行。';
      else if (ui.snapshot?.storageError) text = '会话空间不足，无法显示统计。';
      else if (ui.snapshot?.expired) text = '报告已到期，当前页面已暂停。';
      else if (ui.snapshot?.paused) text = '结果已清空，当前页面已暂停。';
      else if (!hasReport(ui.snapshot)) text = '等待本页统计。';
    }
    box.hidden = !text;
    box.textContent = text;
    return;
  }
  const host = pageHost();
  const s = ui.settings;
  const withWhitelistButton = (message) => {
    if (originHidden()) return [h('span', { class: 'text' }, '来源已隐藏，请在设置中核对白名单。')];
    // 根域分组使用精简后缀表。快捷授权只保存浏览器当前显示的精确主机。
    const exact = parsePattern(host);
    if (!exact || exact.wildcard || exact.host !== host.replace(/\.$/, '')) {
      return [h('span', { class: 'text' }, '无法为当前地址创建精确的白名单规则，请核对主机名。')];
    }
    return [h('span', { class: 'text' }, message), h('button', {
      type: 'button', class: 'primary', disabled: ui.busy,
      onclick: () => runAction(MSG.RESCAN, exact.host),
    }, `加入白名单：${exact.host}`)];
  };
  let content = null;
  if (ui.message) content = [h('span', { class: 'text' }, ui.message)];
  else if (!s) content = null;
  else if (scope.reason === 'protocol' || scope.reason === 'invalid-url') {
    content = [h('span', { class: 'text' }, '请在 HTTP 或 HTTPS 网页上使用 JSFerret。')];
  } else if (scope.reason === 'disabled') {
    content = [h('span', { class: 'text' }, '插件已停用，可在设置中重新启用。')];
  } else if (scope.reason === 'blacklist') {
    content = [h('span', { class: 'text' }, `${host || '当前站点'} 在黑名单中，插件不会在这里运行。`)];
  } else if (scope.reason === 'not-whitelisted') {
    content = withWhitelistButton('当前站点不在白名单中。请确认授权范围后再加入。');
  } else if (ui.snapshot?.storageError) {
    content = [h('span', { class: 'text' }, '会话存储空间不足，无法保存本页结果。请清空其他页面的结果后重新扫描。')];
  } else if (ui.snapshot?.expired) {
    content = [h('span', { class: 'text' }, '报告已到期，当前页面已暂停。刷新页面或点击“重新扫描”即可恢复。')];
  } else if (ui.snapshot?.paused) {
    content = [h('span', { class: 'text' }, '结果已清空，当前页面已暂停。刷新页面或点击“重新扫描”即可恢复。')];
  } else if (ui.snapshot?.privacyLimited) {
    content = [h('span', { class: 'text' }, '为保护隐私，已隐藏本次报告的站点、路径、标签和来源详情。')];
  } else if (ui.snapshot?.frozen) {
    const slim = ui.snapshot.slim ? '存储空间有限，部分来源已省略。' : '';
    content = [h('span', { class: 'text' }, `已恢复脱敏报告，刷新页面或重新扫描可继续更新。${slim}`)];
  } else if (ui.snapshot?.slim) {
    content = [h('span', { class: 'text' }, '受会话存储空间限制，仅显示精简结果，部分来源信息已省略。')];
  } else if (scope.enabled && !s.localOnly && !scope.active && (s.fetchChunks || s.parseSourcemap)) {
    content = withWhitelistButton('当前仅做被动分析。拉取分包和远程 sourcemap 需要白名单授权。');
  } else if (scope.enabled && !ui.snapshot?.token && !hasReport(ui.snapshot)) {
    content = [h('span', { class: 'text' }, '尚未收到当前页面的数据。请刷新页面或点击“重新扫描”。')];
  }
  const children = content || [];
  if (children.length === box.childNodes.length && children.every((child, i) => child.isEqualNode(box.childNodes[i]))) return;
  box.hidden = !content;
  box.replaceChildren(...children);
}

function renderStatus() {
  const { snapshot, settings, deadline } = ui;
  const report = $('report');
  report.hidden = $('list').hidden;
  $('status').replaceChildren();
  $('report-info').replaceChildren();
  $('retention').textContent = '';
  if (report.hidden) return;

  const counts = fileCounts(snapshot.files);
  const { stats } = snapshot;
  const pending = counts.pending || stats.pending;
  const partial = incomplete(snapshot);
  const quality = pending ? '处理中' : partial ? '结果不完整' : '已处理';
  const status = $('status');
  status.append(h('span', { class: 'chip ' + (pending ? 'accent' : partial ? 'medium' : 'ok') }, quality));
  for (const option of $('file-status').options) {
    const key = option.value;
    if (key !== 'all') status.append(h('span', { dataset: { status: key } }, option.textContent, ' ', h('strong', null, counts[key])));
  }
  const masked = snapshot.findings.filter(isRedacted).length;
  if (masked) status.append(h('span', null, `已脱敏 ${masked} 条`));
  if (snapshot.updatedAt) status.append(h('span', { id: 'updated' }, `更新于 ${timeAgo(snapshot.updatedAt)}`));

  const info = $('report-info');
  const limit = [];
  if (stats.droppedFindings) limit.push(`${stats.droppedFindings} 条发现`);
  if (stats.droppedFiles) limit.push(`${stats.droppedFiles} 个文件`);
  if (limit.length) info.append(h('p', { class: 'warning' }, `已达到处理上限，至少有 ${limit.join('、')}未保留。`));
  if (counts.truncated) info.append(h('p', null, '被截断的文件只完成了部分分析，截断数与文件状态可重叠。'));
  if (counts.skipped || counts.error || counts.blocked) info.append(h('p', null, '在「JS 文件」中按状态筛选，展开文件可查看处理原因。'));
  info.append(h('p', null, '密钥、个人信息和敏感路径已脱敏，省略了 URL 查询参数、片段和源码上下文。'));
  const mode = settings.localOnly
    ? LOCAL_ONLY_TEXT + (settings.parseSourcemap ? '已开启内联 Sourcemap。' : '')
    : `主动拉取 ${stats.active}/${settings.maxActiveFetches} · 分包${settings.fetchChunks ? '开启' : '关闭'} · Sourcemap ${settings.parseSourcemap ? '开启' : '关闭'}`;
  info.append(h('p', null, mode));
  $('retention').textContent = deadline
    ? `${new Date(deadline).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })} 自动清理`
    : '关闭标签页或浏览器后清理';
}

function selectCategory(cat) {
  ui.category = cat;
  ui.limit = PAGE_SIZE;
  savePref('category', cat);
  renderTabs();
  renderList();
  $('list').scrollTop = 0;
  $(`tab-${cat}`).focus();
}

function renderTabs() {
  const nav = $('tabs');
  if (ui.statsOnly) return;
  for (const cat of TABS) {
    let tab = $(`tab-${cat}`);
    if (!tab) {
      tab = h('button', {
        type: 'button',
        id: `tab-${cat}`,
        role: 'tab',
        'aria-controls': 'list',
        onclick: () => selectCategory(cat),
      }, TAB_LABELS[cat], h('span', { class: 'count' }));
      nav.append(tab);
    }
    const selected = ui.category === cat;
    tab.tabIndex = selected ? 0 : -1;
    tab.setAttribute('aria-selected', String(selected));
    const count = tab.lastElementChild;
    if (cat === 'files') {
      count.textContent = ui.snapshot?.files.length || 0;
    } else {
      const items = allFindings().filter((f) => f.category === cat && confidenceAtLeast(f.confidence, ui.minConf));
      count.textContent = items.length;
      count.classList.toggle('alert', cat === 'secret' && items.some((f) => f.confidence !== 'low'));
    }
  }
  $('list').setAttribute('aria-labelledby', `tab-${ui.category}`);
  revealSelectedTab();
}

function revealSelectedTab() {
  const tab = $(`tab-${ui.category}`);
  const nav = $('tabs');
  if (!tab || nav.hidden) return;
  const left = tab.offsetLeft - 4;
  const right = tab.offsetLeft + tab.offsetWidth + 4;
  if (left < nav.scrollLeft) nav.scrollLeft = left;
  else if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth;
}

function disclosure(item, ...children) {
  const key = item.key || item.id;
  return h('button', {
    type: 'button', class: 'row-main',
    'aria-expanded': String(ui.expanded.has(key)),
    onclick: (event) => {
      if (ui.expanded.has(key)) ui.expanded.delete(key);
      else ui.expanded.add(key);
      const row = resultRow(item);
      event.currentTarget.closest('.row').replaceWith(row);
      row.querySelector('.row-main').focus({ preventScroll: true });
    },
  }, ...children);
}

function isRedacted(f) {
  return f.redacted || f.category === 'secret' || f.category === 'pii';
}

function findingRow(f) {
  const open = ui.expanded.has(f.key);
  const masked = isRedacted(f);
  const row = h('div', { class: open ? 'row open' : 'row' },
    disclosure(f,
      h('span', { class: `chip ${f.confidence}`, 'aria-label': `置信度${CONFIDENCE_TEXT[f.confidence]}` }, CONFIDENCE_TEXT[f.confidence]),
      h('code', { class: masked ? 'value masked' : 'value' }, highlight(f.value, ui.search)),
      h('span', { class: 'meta' },
        sameRoot(f) ? h('span', { class: 'chip accent', title: '与当前页面同根域' }, '同根域') : null,
        f.label ? h('span', { class: 'chip' }, f.label) : null,
        h('span', { class: 'count-x', title: '出现次数' }, `×${f.count}`),
      ),
    ),
    h('button', {
      type: 'button', class: 'copy', disabled: masked,
      title: masked ? '已脱敏的结果无法复制' : '复制这一条',
      onclick: () => { if (!masked) copyText(f.value, '已复制'); },
    }, '复制'),
  );
  if (open) {
    const detail = h('div', { class: 'row-detail' });
    if (f.ruleId) detail.append(kv('规则', f.ruleId));
    if (f.category === 'domain' && f.root) detail.append(kv('根域名', f.root));
    for (const s of f.sources || []) {
      const file = shortUrl(s.file, ui.origin) || '来源已隐藏';
      detail.append(h('div', { class: 'src-file' }, file, s.line ? h('span', { class: 'line' }, `第 ${s.line} 行`) : null,
        s.via ? h('span', { class: 'chip via' }, `来自 ${shortUrl(s.via, ui.origin)}`) : null));
    }
    if (f.count > (f.sources || []).length) detail.append(h('div', null, `共出现 ${f.count} 次，保留 ${(f.sources || []).length} 处来源`));
    if (!detail.childElementCount) detail.append('暂无更多可显示的信息');
    row.append(detail);
  }
  return row;
}

function kv(k, v) {
  return h('div', { class: 'kv' }, h('span', null, `${k}：`), h('span', null, v));
}

function fileRow(f) {
  const key = f.id;
  const open = ui.expanded.has(key);
  const statusClass = { ok: 'ok', cached: 'ok', error: 'high', blocked: 'medium', skipped: 'low', queued: 'low', running: 'accent' }[f.status] || '';
  const row = h('div', { class: open ? 'row open' : 'row' },
    disclosure(f,
      h('span', { class: `chip ${statusClass}` }, FILE_STATUS_TEXT[f.status] || f.status),
      h('span', { class: 'chip' }, FILE_KIND_TEXT[f.kind] || f.kind),
      h('code', { class: f.redacted ? 'value masked' : 'value' }, highlight(shortUrl(f.url, ui.origin), ui.search)),
      h('span', { class: 'meta' },
        f.bytes ? h('span', { class: 'count-x' }, formatBytes(f.bytes)) : null,
        f.findings !== undefined ? h('span', { class: 'chip', title: '本文件的发现数' }, `${f.findings} 条`) : null,
        f.truncated ? h('span', { class: 'chip medium', title: '文件过大或超时，分析不完整' }, '不完整') : null,
      ),
    ),
  );
  if (open) {
    const d = h('div', { class: 'row-detail' });
    d.append(kv('地址', f.url));
    if (f.reason) d.append(kv('说明', f.reason));
    else if (['error', 'blocked', 'skipped'].includes(f.status)) d.append(kv('说明', '未保留具体处理原因'));
    if (f.truncated) d.append(kv('截断', '文件仅完成部分分析，结果可能有遗漏'));
    if (f.from) d.append(kv('引用自', f.from));
    if (f.frame) d.append(kv('所在 frame', f.frame));
    if (f.depth) d.append(kv('递归深度', String(f.depth)));
    if (f.guessed) d.append(kv('备注', '没有 sourceMappingURL 注释，按 xxx.js.map 猜测的地址'));
    if (f.sources || f.sourcesTotal) {
      d.append(kv('源码文件', `${f.sourcesTotal ?? f.sources.length} 个（含源码 ${f.sourcesWithContent ?? '?'} 个，已分析 ${f.analyzedSources ?? '?'} 个）`));
      if (f.sources?.length) d.append(h('ul', { class: 'source-list', tabindex: 0 }, f.sources.slice(0, 500).map((p) => h('li', null, p))));
    }
    row.append(d);
  }
  return row;
}

function resultRow(item) {
  const row = ui.category === 'files' ? fileRow(item) : findingRow(item);
  row.dataset.key = item.key || item.id;
  return row;
}

const EMPTY_TEXT = {
  api: '没有发现接口路径',
  url: '没有发现 URL',
  domain: '没有发现域名',
  ip: '没有发现内网 IP',
  secret: '没有发现密钥 / Token',
  pii: '没有发现个人信息',
  files: '还没有分析任何文件',
};

function appendRows(items, start) {
  const list = $('list');
  const rows = document.createDocumentFragment();
  for (const item of items.slice(start, ui.limit)) rows.append(resultRow(item));
  if (items.length > ui.limit) {
    rows.append(h('button', {
      type: 'button',
      class: 'more',
      onclick: (event) => {
        if (expireIfDue()) return;
        event.currentTarget.remove();
        const next = ui.limit;
        ui.limit += PAGE_SIZE;
        appendRows(items, next);
        list.children[next].querySelector('.row-main').focus();
      },
    }, `显示更多（还有 ${items.length - ui.limit} 条）`));
  }
  list.append(rows);
}

function renderList() {
  if (ui.statsOnly) return;
  const list = $('list');
  const scrollTop = list.scrollTop;
  const focus = document.activeElement;
  const focusKey = focus.closest('.row')?.dataset.key;
  list.replaceChildren();
  const files = ui.category === 'files';
  const byStatus = files && $('file-status').value !== 'all';
  const items = files ? visibleFiles() : visibleFindings();
  if (!items.length) {
    let empty = EMPTY_TEXT[ui.category];
    if (byStatus) empty = '没有符合当前筛选条件的文件，可切换到“全部状态”。';
    else if (ui.search.trim()) empty = '没有匹配结果，请更改搜索词。';
    else if (!ui.snapshot?.files.length && ui.snapshot?.stats?.droppedFiles) empty = '所有文件均超过处理上限。展开处理概况可查看遗漏数量。';
    else if (!files && allFindings().some((f) => f.category === ui.category)) empty = '此置信度下没有结果，可降低筛选条件。';
    if (!list.hidden) list.append(h('div', { class: 'empty' }, empty));
  } else {
    appendRows(items, 0);
  }
  if (focusKey || focus.matches('.more')) {
    const index = items.findIndex((item) => (item.key || item.id) === focusKey);
    const row = list.children[index];
    let target = focus.matches('.more') ? list.querySelector('.more') : row?.querySelector('.row-main');
    if (focus.matches('.copy')) target = row?.querySelector('.copy:enabled') || target;
    if (focus.matches('.source-list')) target = row?.querySelector('.source-list') || target;
    (target || list).focus({ preventScroll: true });
  }
  list.scrollTop = scrollTop;
  const total = allFindings().length;
  const count = ui.snapshot?.files.length || 0;
  let summary = `共 ${total} 条发现，${count} 个文件`;
  if (files && (byStatus || ui.search.trim())) summary = `匹配 ${items.length} / ${count} 个文件`;
  else if (ui.search.trim()) summary = `匹配 ${items.length} 条`;
  $('foot-info').textContent = list.hidden ? '' : summary;
  const restricted = items.some(isRedacted);
  $('btn-copy').disabled = !items.length || restricted;
  $('btn-copy').title = restricted ? '列表中包含脱敏项，无法整批复制' : '复制当前筛选结果';
  $('btn-export').disabled = !hasReport(ui.snapshot);
  $('min-conf').hidden = files;
  $('file-status').hidden = !files;
  $('search').placeholder = files ? '搜索文件、处理原因或来源' : '搜索结果、标签或来源文件';
  const confidence = $('min-conf').selectedOptions[0].textContent;
  $('export-hint').textContent = `导出已脱敏，使用“${confidence}”。搜索和文件状态筛选仅影响列表与复制。`;
}

// 统计视图只留计算计数和匿名摘要所需的字段。恢复明细必须重读并核验原文档。
function statisticsSnapshot(snapshot) {
  const { documentId, startedAt, token, paused, expired, frozen, slim, storageError, privacyLimited, stats } = snapshot;
  return {
    documentId, startedAt, token, paused, expired, frozen, slim, storageError, privacyLimited, stats,
    findings: snapshot.findings.map(({ category, confidence }) => ({ category, confidence })),
    files: snapshot.files.map(({ status, truncated }) => ({ status, truncated })),
  };
}

function statsGroup(title, labels, counts) {
  return h('section', { class: 'stats-group' },
    h('h2', {}, title),
    h('dl', {}, Object.entries(labels).map(([key, label]) =>
      h('div', {}, h('dt', {}, label), h('dd', { dataset: { count: key } }, counts[key])))),
  );
}

function renderStatistics() {
  const snap = ui.snapshot;
  const visible = ui.statsOnly && !snap?.paused && !snap?.storageError && hasReport(snap);
  $('statistics').hidden = !visible;
  $('btn-summary').disabled = !visible;
  $('btn-sequence').disabled = !visible;
  $('btn-html').disabled = !visible;
  if (!visible) {
    $('stats-counts').replaceChildren();
    $('stats-note').textContent = '';
    return;
  }
  const categories = countByCategory(snap.findings, ui.minConf);
  const total = Object.values(categories).reduce((sum, count) => sum + count, 0);
  const files = fileCounts(snap.files);
  const status = files.pending || snap.stats.pending ? '处理中' : incomplete(snap) ? '结果不完整' : '已处理';
  const statuses = $('file-status').querySelectorAll('option:not([value="all"])');
  const labels = Object.fromEntries(Array.from(statuses, (option) => [option.value, option.textContent]));
  $('stats-note').textContent = `${status} · 最低置信度为${CONFIDENCE_TEXT[ui.minConf]}`;
  $('stats-counts').replaceChildren(
    statsGroup(`发现 · ${total} 条`, CATEGORY_LABELS, categories),
    statsGroup(`文件 · ${files.all} 个`, labels, files),
  );
}

function render() {
  renderHeader();
  renderNotice();
  const hidden = ui.statsOnly || !ui.snapshot || ui.snapshot.paused || ui.snapshot.storageError ||
    (!ui.snapshot.token && !hasReport(ui.snapshot));
  $('tabs').hidden = hidden;
  $('toolbar').hidden = hidden;
  $('list').hidden = hidden;
  for (const field of $('export-menu').querySelectorAll('[data-export="paths"], [data-export="urls"], .base-row')) {
    field.hidden = originHidden();
  }
  renderStatus();
  renderStatistics();
  if (ui.statsOnly) {
    $('tabs').replaceChildren();
    $('list').replaceChildren();
    $('list').removeAttribute('aria-labelledby');
    $('foot-info').textContent = '';
    $('export-hint').textContent = '';
    $('btn-copy').disabled = true;
    $('btn-export').disabled = true;
    return;
  }
  renderTabs();
  renderList();
  positionExportMenu();
}

// —— 操作 ——

// 浏览器会延迟后台标签页的计时器。恢复显示和读出结果时也要同步核对截止时间。
let expiryTimer;
let expiredReport;

function expireReport(snapshot) {
  // 后台的清理写入可能稍晚到达。延长保留时间也不能重新显示已过期的同一份报告。
  expiredReport = { documentId: ui.documentId, startedAt: snapshot.startedAt };
  ui.hiddenOriginDocument = ui.documentId;
  resetResults();
  ui.snapshot = { paused: true, expired: true, findings: [], files: [] };
  $('toast')?.remove();
  render();
}

function expireIfDue() {
  if (!ui.deadline || Date.now() < ui.deadline) return false;
  expireReport(ui.snapshot);
  return true;
}

function scheduleExpiry() {
  clearTimeout(expiryTimer);
  if (ui.deadline && !expireIfDue()) {
    expiryTimer = setTimeout(scheduleExpiry, Math.min(2147483647, ui.deadline - Date.now()));
  }
}

async function copyText(text, message) {
  if (expireIfDue() || $('list').hidden) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('复制失败，请检查剪贴板权限', { error: true });
  }
}

function copyList() {
  const items = ui.category === 'files' ? visibleFiles() : visibleFindings();
  if (!items.length || items.some(isRedacted)) return;
  const values = items.map((f) => ui.category === 'files' ? f.url : f.value);
  copyText(values.join('\n') + '\n', `已复制 ${items.length} 条`);
}

function doExport(kind) {
  if (expireIfDue()) return;
  const isSummary = kind === 'summary' || kind === 'sequence' || kind === 'html';
  if (ui.statsOnly ? !isSummary || $('statistics').hidden : $('list').hidden) return;
  const snap = ui.snapshot;
  if (!hasReport(snap)) return toast('没有可导出的数据', { error: true });
  const pageUrl = snap.pageUrl;
  const options = { minConfidence: ui.minConf };
  let text;
  if (isSummary) {
    text = exportSummary(snap, options);
    if (kind === 'sequence') text = exportSummaryFile([JSON.parse(text)], { hideTime: true });
    if (kind === 'html') text = exportReportHTML([JSON.parse(text)]);
    if (!text) return toast('无法生成匿名摘要，请重试', { error: true });
  } else if (kind === 'json') text = exportJSON(snap, options);
  else if (kind === 'txt') text = exportTXT(snap, options);
  else if (kind === 'paths') {
    text = exportApiPaths(snap.findings, options);
    if (!text) return toast('没有接口路径', { error: true });
  } else if (kind === 'urls') {
    const base = $('export-base').value.trim() || safeURL(pageUrl)?.origin;
    text = exportFullUrls(snap.findings, { ...options, base });
    if (!text) return toast('没有可导出的 URL（检查前缀是否是合法 URL）', { error: true });
  } else return;
  if (expireIfDue()) return;
  if (kind === 'html') downloadText('jsferret-report.html', text, 'text/html');
  else if (kind === 'sequence') downloadText('jsferret-sequence.json', text, 'application/json');
  else {
    const ext = { summary: 'summary.json', paths: 'paths.txt', urls: 'urls.txt' }[kind] || kind;
    downloadText(exportFileName(pageUrl, ext), text, ext.endsWith('json') ? 'application/json' : 'text/plain');
  }
  closeExportMenu();
  $(ui.statsOnly ? 'btn-' + kind : 'btn-export').focus();
  toast('已开始下载');
}

// 小窗口优先向空间充足的一侧展开，避免第二次点击“导出”落到下载选项上。
function positionExportMenu() {
  const menu = $('export-menu');
  if (menu.hidden) return;
  const button = $('btn-export').getBoundingClientRect();
  const below = window.innerHeight - button.bottom;
  const above = button.top > below && below < menu.scrollHeight + 12;
  menu.classList.toggle('above', above);
  menu.style.maxHeight = `${Math.max(64, (above ? button.top : below) - 12)}px`;
}

function closeExportMenu() {
  $('export-menu').hidden = true;
  $('btn-export').setAttribute('aria-expanded', 'false');
}

function resetResults() {
  if (document.activeElement.closest('#report, #tabs, #toolbar, #list, #notice, #statistics')) {
    $(ui.statsOnly ? 'btn-stats-only' : 'scope-pill').focus();
  }
  clearTimeout(expiryTimer);
  ui.deadline = 0;
  ui.snapshot = null;
  ui.reportId = null;
  ui.expanded.clear();
  ui.limit = PAGE_SIZE;
  ui.search = '';
  $('search').value = '';
  $('file-status').value = 'all';
  $('report').open = false;
  $('export-base').value = '';
  $('list').scrollTop = 0;
  closeExportMenu();
}

async function runAction(type, pattern) {
  if (ui.busy || !ui.documentId || (ui.statsOnly && type !== MSG.CLEAR)) return;
  const trigger = document.activeElement.closest('#btn-clear, #btn-rescan, #notice button');
  const status = $('scope-pill');
  // 清空或授权后，触发按钮可能被禁用或移除。先把键盘焦点放到操作区之前。
  if (trigger) status.focus();
  const { tabId, documentId, settings } = ui;
  const action = type === MSG.CLEAR ? '清空' : '重新扫描';
  let phase = pattern ? '保存白名单' : action;
  ui.busy = true;
  renderHeader();
  renderNotice();
  try {
    if (pattern) {
      await saveSettings({ whitelist: [...settings.whitelist, pattern] }, { expected: settings });
      phase = action;
    }
    const result = await chrome.runtime.sendMessage({ type, tabId, documentId });
    if (!result?.ok) throw new Error();
    if (ui.documentId !== documentId) return;
    resetResults();
    render();
    await refresh();
    if (ui.documentId === documentId) toast(type === MSG.CLEAR ? '已清空并暂停' : '已开始重新扫描');
  } catch (error) {
    const message = error.name === 'SettingsConflictError'
      ? '设置已在其他页面更新，请确认后重试'
      : `${phase}失败，请确认页面和授权状态后重试`;
    toast(message, { error: true, ms: 3500 });
  } finally {
    ui.busy = false;
    renderHeader();
    renderNotice();
    if (document.activeElement === status && trigger?.isConnected && !trigger.disabled) trigger.focus();
  }
}

// —— 初始化与页面生命周期 ——

// 工具栏弹窗先按 CSS 请求默认尺寸。浏览器空间不足时再用实际可用像素约束布局。
// 直接使用 100vw 会让 Chromium 自动测量弹窗时反复缩小窗口。
function fitActionPopup() {
  if (!window.innerWidth || !window.innerHeight) return;
  document.body.style.maxWidth = `${window.innerWidth}px`;
  document.body.style.maxHeight = `${window.innerHeight}px`;
}

async function resolveTab() {
  const param = new URLSearchParams(location.search).get('tabId');
  if (param !== null) {
    document.body.classList.add('full');
    const id = Number(param);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  window.addEventListener('resize', fitActionPopup);
  requestAnimationFrame(fitActionPopup);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

// 扩展独立窗口可能长时间打开。先核对当前文档和授权，再将脱敏结果交给界面。
async function showSnapshot(raw, previousSettings) {
  let snap = null;
  ui.message = '';
  const current = raw?.tabId === ui.tabId && raw.documentId === ui.documentId;
  const clean = current && currentScope().enabled ? sanitizeSnapshot(raw) : null;
  // 核验、清空和暂停都会暂时没有报告。此时也不能把用于授权判断的来源回填到界面。
  const removed = !raw && ui.snapshot?.documentId === ui.documentId;
  if (removed || (current && (!clean?.pageUrl || raw.paused || raw.storageError))) {
    ui.hiddenOriginDocument = ui.documentId;
  }
  if (clean) {
    let available = raw.paused || raw.storageError;
    const wasExpired = expiredReport?.documentId === raw.documentId && expiredReport.startedAt === raw.startedAt;
    if (!available && (wasExpired || raw.expired || isExpired(raw, previousSettings) || isExpired(raw, ui.settings))) {
      expireReport(raw);
      return;
    }
    if (!available) {
      // 写入和删除均失败时，存储仍可读到已清空的旧报告。核验通过前不显示新来源。
      const anonymous = clean.privacyLimited;
      if (anonymous || !ui.snapshot || ui.reportId !== raw.reportId) {
        resetResults();
        ui.hiddenOriginDocument = ui.documentId;
        ui.message = anonymous ? '正在核验匿名报告…' : '正在核验报告…';
        render();
      }
      const version = readVersion;
      const reply = await chrome.runtime.sendMessage({
        type: MSG.VERIFY_REPORT, tabId: ui.tabId, documentId: ui.documentId, reportId: raw.reportId,
        ...(anonymous ? { token: raw.token } : {}),
      });
      if (version !== readVersion) return;
      available = reply?.ok && (anonymous ||
        (safeURL(raw.pageUrl)?.origin === ui.origin && !lostAccess(raw, ui.settings, previousSettings)));
      if (!available) ui.hiddenOriginDocument = ui.documentId;
      ui.message = available ? '' : ui.statsOnly
        ? '报告核验失败，请刷新原页面后重试。'
        : '报告核验失败，请刷新页面或点击“重新扫描”。';
    }
    if (available) snap = ui.statsOnly ? statisticsSnapshot(clean) : clean;
  }
  const recovered = originHidden() && snap?.pageUrl && hasReport(snap);
  if (recovered) ui.hiddenOriginDocument = null;
  if (recovered || !snap || !ui.snapshot || snap.paused || snap.storageError ||
    snap.startedAt !== ui.snapshot.startedAt || snap.pageUrl !== ui.snapshot.pageUrl) {
    resetResults();
    if (!ui.statsOnly && snap && !snap.paused && !snap.storageError && !originHidden()) $('export-base').value = snap.pageUrl;
  }
  ui.snapshot = snap;
  ui.reportId = snap ? raw.reportId : null;
  ui.deadline = snap ? expiresAt(raw, ui.settings) : 0;
  scheduleExpiry();
  if (ui.snapshot === snap) render();
}

let readVersion = 0;
let suspended = false;
let subscriptions = [];

function invalidateReport(message = '') {
  readVersion++;
  ui.message = message;
  if (ui.documentId) ui.hiddenOriginDocument = ui.documentId;
  $('toast')?.remove();
  resetResults();
  render();
}

function invalidate(error) {
  ui.origin = '';
  ui.documentId = null;
  invalidateReport(error);
}

async function refresh(previousSettings) {
  if (suspended || ui.tabId === null) return;
  const version = ++readVersion;
  try {
    const [frame, settings, raw] = await Promise.all([
      chrome.webNavigation.getFrame({ tabId: ui.tabId, frameId: 0 }),
      loadSettings(),
      loadTabSnapshot(ui.tabId),
    ]);
    if (version !== readVersion) return;
    if (!frame?.documentId || frame.documentLifecycle !== 'active') {
      invalidate('无法访问此页面，请在 HTTP 或 HTTPS 网页上打开扩展。');
      return;
    }
    const url = safeURL(frame.url);
    ui.origin = url && /^https?:$/.test(url.protocol) ? url.origin : '';
    ui.documentId = frame.documentId;
    if (!ui.settings || settings.minConfidence !== ui.settings.minConfidence) {
      ui.minConf = settings.minConfidence;
      $('min-conf').value = ui.minConf;
    }
    ui.settings = settings;
    await showSnapshot(raw, previousSettings);
  } catch {
    if (version === readVersion) invalidate('读取页面状态失败，请确认原标签页仍在打开并重新打开扩展。');
  }
}

function stopWatching() {
  for (const unsubscribe of subscriptions) unsubscribe();
  subscriptions = [];
}

function watchTab() {
  if (suspended || ui.tabId === null || subscriptions.length) return;
  function closeTab(id) {
    if (id !== ui.tabId) return;
    ui.tabId = null;
    stopWatching();
    invalidate('原标签页已关闭。');
  }
  const replaceTab = (added, removed) => closeTab(removed);
  chrome.tabs.onRemoved.addListener(closeTab);
  chrome.tabs.onReplaced.addListener(replaceTab);
  const timer = setInterval(() => {
    if (!expireIfDue() && $('updated')) $('updated').textContent = `更新于 ${timeAgo(ui.snapshot.updatedAt)}`;
  }, 5000);
  subscriptions = [
    () => chrome.tabs.onRemoved.removeListener(closeTab),
    () => chrome.tabs.onReplaced.removeListener(replaceTab),
    () => clearInterval(timer),
    onNotification(MSG.SESSION_CHANGED, (id) => {
      if (id === ui.tabId) refresh();
    }),
    onNotification(MSG.TAB_INVALIDATED, (id) => {
      if (id === ui.tabId) invalidateReport();
    }),
    onNotification(MSG.TAB_NAVIGATED, (id) => {
      if (id !== ui.tabId) return;
      invalidate();
      refresh();
    }),
    onSettingsChanged((next, previous) => {
      invalidate();
      refresh(previous);
    }),
  ];
  return refresh();
}

async function init() {
  ui.statsOnly = initialStatsOnly();
  if (ui.statsOnly) rememberTabStatsOnly(true);
  renderHeader();
  ui.tabId = await resolveTab();
  const pref = loadPref('category', 'api');
  if (TABS.includes(pref)) ui.category = pref;
  if (ui.tabId === null) return invalidate('找不到原标签页。');
  await watchTab();
}

function setStatsOnly(enabled) {
  if (ui.statsOnly === enabled) return;
  rememberTabStatsOnly(enabled);
  ui.statsOnly = enabled;
  document.getSelection()?.removeAllRanges();
  invalidateReport(ui.tabId === null ? ui.message : '');
  refresh();
}

$('btn-stats-only').addEventListener('click', () => {
  const enabled = !ui.statsOnly;
  const saved = savePref('statsOnly', enabled ? '1' : '0');
  setStatsOnly(enabled);
  if (!saved) toast('无法记住此选择，本次切换只对当前窗口生效。', { error: true });
});

// 其他窗口可以立即遮住本页。恢复明细需要在本页主动关闭统计模式。
function syncStatsOnly() {
  const enabled = loadPref('statsOnly', '0') === '1';
  if (enabled) setStatsOnly(true);
  if (ui.statsOnly) hideForStatistics($('btn-sessions'), !enabled);
}

window.addEventListener('storage', (event) => {
  if (event.key !== 'jsferret.statsOnly' && event.key !== null) return;
  // 连续切换可能先于事件送达，即使当前偏好已恢复也要执行遮蔽。
  if (event.newValue === '1') setStatsOnly(true);
  syncStatsOnly();
});

window.addEventListener('pagehide', () => {
  suspended = true;
  stopWatching();
  ui.settings = null;
  invalidate();
});
window.addEventListener('pageshow', () => {
  if (!suspended) return;
  syncStatsOnly();
  suspended = false;
  watchTab();
});
document.addEventListener('visibilitychange', () => {
  syncStatsOnly();
  expireIfDue();
});
window.addEventListener('resize', revealSelectedTab);
window.addEventListener('resize', positionExportMenu);
window.addEventListener('focus', expireIfDue);
document.addEventListener('copy', (event) => {
  if (expireIfDue() || ui.statsOnly) event.preventDefault();
});

$('tabs').addEventListener('keydown', (e) => {
  const index = TABS.indexOf(ui.category);
  const positions = {
    ArrowRight: (index + 1) % TABS.length,
    ArrowLeft: (index + TABS.length - 1) % TABS.length,
    Home: 0, End: TABS.length - 1,
  };
  if (!Object.hasOwn(positions, e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  selectCategory(TABS[positions[e.key]]);
});

$('search').addEventListener('input', (e) => {
  ui.search = e.target.value;
  ui.limit = PAGE_SIZE;
  renderList();
  $('list').scrollTop = 0;
});
$('min-conf').addEventListener('change', (e) => {
  ui.minConf = e.target.value;
  ui.limit = PAGE_SIZE;
  render();
  $('list').scrollTop = 0;
});
$('file-status').addEventListener('change', () => {
  ui.limit = PAGE_SIZE;
  renderList();
  $('list').scrollTop = 0;
});
$('btn-copy').addEventListener('click', copyList);
$('skip-results').addEventListener('click', () => $('btn-sessions').focus());
$('btn-export').addEventListener('click', (e) => {
  e.stopPropagation();
  if (expireIfDue()) return;
  const menu = $('export-menu');
  menu.hidden = !menu.hidden;
  $('btn-export').setAttribute('aria-expanded', String(!menu.hidden));
  if (!menu.hidden) {
    positionExportMenu();
    menu.querySelector('button').focus();
  }
});
function downloadReport(kind) {
  try {
    doExport(kind);
  } catch {
    toast('导出失败，请检查导出设置后重试', { error: true });
  }
}
$('btn-summary').addEventListener('click', () => downloadReport('summary'));
$('btn-sequence').addEventListener('click', () => downloadReport('sequence'));
$('btn-html').addEventListener('click', () => downloadReport('html'));
$('export-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  const kind = e.target.closest('button')?.dataset.export;
  if (kind) downloadReport(kind);
});
document.addEventListener('click', closeExportMenu);
document.addEventListener('focusin', (e) => {
  if (!e.target.closest('.menu')) closeExportMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.repeat && e.target.matches('.menu button, .actions button, #notice button, .stats-exports button, #btn-sessions')) {
    e.preventDefault();
    return;
  }
  if (e.key === 'Escape' && !$('export-menu').hidden) {
    e.preventDefault();
    closeExportMenu();
    $('btn-export').focus();
  }
  if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !$('toolbar').hidden && !(e.target instanceof HTMLInputElement)) {
    e.preventDefault();
    $('search').focus();
  }
});
$('btn-rescan').addEventListener('click', () => runAction(MSG.RESCAN));
$('btn-clear').addEventListener('click', () => runAction(MSG.CLEAR));
$('btn-expand').addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL(`src/popup/popup.html?tabId=${ui.tabId}`) });
    if (!document.body.classList.contains('full')) window.close();
  } catch {
    toast('打开新标签页失败，请重试', { error: true });
  }
});
$('btn-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage().catch(() => toast('打开设置失败，请重新加载扩展', { error: true }));
});

init().catch(() => invalidate('无法读取当前标签页，请重新打开扩展。'));

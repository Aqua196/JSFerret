// 弹窗：展示当前标签页的结果，支持搜索、筛选、复制、导出。
//
// 数据来源：直接读取 chrome.storage.session 中 service worker 写入的快照（tab:<id>），
// 并监听其变化实时刷新。这样即使 service worker 正在休眠，弹窗也能立刻显示结果。
//
// 也可以作为独立页面打开：popup.html?tabId=123（"新标签页"按钮），此时 body 带 .full 样式。
//
// 安全：所有来自网页的数据都通过 h()/文本节点渲染，绝不使用 innerHTML。

import { h, highlight, toast, downloadText } from '../shared/dom.js';
import { MSG } from '../shared/messages.js';
import { loadSettings, saveSettings, loadTabSnapshot, onTabSnapshotChanged } from '../shared/storage.js';
import { formatBytes, timeAgo, shortUrl, CONFIDENCE_TEXT, FILE_KIND_TEXT, FILE_STATUS_TEXT } from '../shared/format.js';
import { evaluateScope, SCOPE_REASON_TEXT } from '../core/scope.js';
import { CATEGORIES, CATEGORY_LABELS, CONFIDENCE_RANK, sortFindings, confidenceAtLeast } from '../core/findings.js';
import { filterFindings, exportJSON, exportTXT, exportApiPaths, exportFullUrls, exportFileName } from '../core/export.js';
import { rootDomain, safeURL } from '../core/domain.js';

const PAGE_SIZE = 300;
const TABS = [...CATEGORIES, 'files'];
const TAB_LABELS = { ...CATEGORY_LABELS, files: 'JS 文件' };

const ui = {
  tabId: null,
  tabUrl: '',
  tabTitle: '',
  snapshot: null,
  settings: null,
  category: 'api',
  search: '',
  minConf: 'low',
  expanded: new Set(),
  limit: PAGE_SIZE,
};

const $ = (id) => document.getElementById(id);

// —— 小工具 ——

function pageHost() {
  return safeURL(ui.snapshot?.pageUrl || ui.tabUrl)?.hostname || '';
}

function pageRoot() {
  return rootDomain(pageHost());
}

/** 发现是否与当前页面同根域（SRC 范围相关）。 */
function sameRoot(f) {
  const root = pageRoot();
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
  } catch {
    /* 隐私模式等情况下不可用，忽略 */
  }
}
function loadPref(key, fallback) {
  try {
    return localStorage.getItem(`jsferret.${key}`) ?? fallback;
  } catch {
    return fallback;
  }
}

function allFindings() {
  return ui.snapshot?.findings || [];
}

/** 当前分类下、经过置信度与搜索筛选并排序后的列表。 */
function visibleFindings() {
  const list = filterFindings(allFindings(), { category: ui.category, minConfidence: ui.minConf, search: ui.search });
  if (ui.category === 'domain' || ui.category === 'url') {
    return list.slice().sort((a, b) =>
      (Number(sameRoot(b)) - Number(sameRoot(a))) ||
      (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) ||
      (a.value < b.value ? -1 : 1));
  }
  return sortFindings(list);
}

function visibleFiles() {
  const q = ui.search.trim().toLowerCase();
  const files = ui.snapshot?.files || [];
  if (!q) return files;
  return files.filter((f) => `${f.url}\n${f.reason || ''}\n${f.from || ''}\n${(f.sources || []).join('\n')}`.toLowerCase().includes(q));
}

// —— 渲染 ——

function renderHeader() {
  $('site-host').textContent = pageHost() || '（无页面）';
  $('site-host').title = ui.snapshot?.pageUrl || ui.tabUrl;
  const scope = currentScope();
  const pill = $('scope-pill');
  if (scope.enabled && scope.active) {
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
}

function currentScope() {
  if (!ui.settings) return { enabled: false, active: false, reason: 'unknown' };
  return evaluateScope(ui.tabUrl || ui.snapshot?.pageUrl || '', ui.settings);
}

function renderNotice() {
  const box = $('notice');
  box.replaceChildren();
  const scope = currentScope();
  const host = safeURL(ui.tabUrl)?.hostname || '';
  const s = ui.settings;
  const addButtons = () => {
    const root = rootDomain(host);
    const btns = [h('button', { type: 'button', class: 'primary', onclick: () => addToWhitelist(host) }, `加入白名单：${host}`)];
    if (root && root !== host) btns.push(h('button', { type: 'button', onclick: () => addToWhitelist(`*.${root}`) }, `*.${root}`));
    return btns;
  };
  let content = null;
  if (!s) content = null;
  else if (scope.reason === 'protocol' || scope.reason === 'invalid-url') {
    content = [h('span', { class: 'text' }, '这个页面不是 http/https 网页，插件不会在这里运行。')];
  } else if (scope.reason === 'disabled') {
    content = [h('span', { class: 'text' }, '插件总开关已关闭。'), h('button', { type: 'button', onclick: () => chrome.runtime.openOptionsPage() }, '打开设置')];
  } else if (scope.reason === 'blacklist') {
    content = [h('span', { class: 'text' }, `${host} 在黑名单中，插件不会在这里运行。`)];
  } else if (scope.reason === 'not-whitelisted') {
    content = [h('span', { class: 'text' }, '当前站点不在白名单中，插件未运行。请确认目标在授权范围内后再加入：'), ...addButtons()];
  } else if (scope.enabled && !scope.active && (s.fetchChunks || s.parseSourcemap)) {
    content = [h('span', { class: 'text' }, '"全部站点"模式只做被动分析；拉取分包 / 远程 sourcemap 需要站点在白名单中：'), ...addButtons()];
  } else if (scope.enabled && !ui.snapshot?.token && !(ui.snapshot?.files || []).length) {
    content = [
      h('span', { class: 'text' }, '还没有收到这个页面的数据（可能是在插件安装/启用之前打开的页面）。'),
      h('button', { type: 'button', class: 'primary', onclick: rescan }, '立即扫描'),
    ];
  }
  box.hidden = !content;
  if (content) box.append(...content);
}

function renderStatus() {
  const box = $('status');
  box.replaceChildren();
  const snap = ui.snapshot;
  const s = ui.settings;
  if (!snap || !s) return;
  const files = snap.files || [];
  const done = files.filter((f) => ['ok', 'cached'].includes(f.status)).length;
  const failed = files.filter((f) => f.status === 'error').length;
  const pending = snap.stats?.pending || 0;
  const parts = [
    `已分析 ${done} 个文件`,
    pending ? `进行中 ${pending}` : null,
    failed ? `失败 ${failed}` : null,
    `主动拉取 ${snap.stats?.active || 0}/${s.maxActiveFetches}`,
    `分包：${s.fetchChunks ? '开' : '关'}`,
    `Sourcemap：${s.parseSourcemap ? '开' : '关'}`,
    snap.updatedAt ? `更新于 ${timeAgo(snap.updatedAt)}` : null,
  ].filter(Boolean);
  parts.forEach((p, i) => {
    if (i) box.append(h('span', { class: 'sep' }, '·'));
    box.append(h('span', null, p));
  });
  if (snap.stats?.droppedFindings) box.append(h('span', { class: 'sep' }, '·'), h('span', null, `超出上限丢弃 ${snap.stats.droppedFindings} 条`));
}

function renderTabs() {
  const nav = $('tabs');
  nav.replaceChildren();
  for (const cat of TABS) {
    let count;
    let alert = false;
    if (cat === 'files') count = (ui.snapshot?.files || []).length;
    else {
      const list = allFindings().filter((f) => f.category === cat && confidenceAtLeast(f.confidence, ui.minConf));
      count = list.length;
      alert = cat === 'secret' && list.some((f) => f.confidence !== 'low');
    }
    nav.append(
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(ui.category === cat),
        onclick: () => {
          ui.category = cat;
          ui.limit = PAGE_SIZE;
          savePref('category', cat);
          render();
          $('list').scrollTop = 0;
        },
      }, TAB_LABELS[cat], h('span', { class: alert ? 'count alert' : 'count' }, count)),
    );
  }
}

function findingRow(f) {
  const open = ui.expanded.has(f.key);
  const tags = [];
  if (sameRoot(f)) tags.push(h('span', { class: 'chip accent', title: '与当前页面同根域' }, '同根域'));
  const row = h('div', { class: open ? 'row open' : 'row' },
    h('div', { class: 'row-main', onclick: () => toggle(f.key) },
      h('span', { class: `chip ${f.confidence}`, title: `置信度：${CONFIDENCE_TEXT[f.confidence]}` }, CONFIDENCE_TEXT[f.confidence]),
      h('code', { class: 'value', title: f.value.length > 200 ? '' : f.value }, highlight(f.value, ui.search)),
      h('span', { class: 'meta' },
        ...tags,
        h('span', { class: 'chip', title: f.ruleId ? `规则：${f.ruleId}` : '' }, f.label || ''),
        h('span', { class: 'count-x', title: '出现次数' }, `×${f.count}`),
        h('button', {
          type: 'button',
          class: 'copy',
          title: '复制这一条',
          onclick: (e) => {
            e.stopPropagation();
            copyText(f.value, '已复制');
          },
        }, '复制'),
      ),
    ),
  );
  if (open) {
    const detail = h('div', { class: 'row-detail' });
    if (f.note) detail.append(kv('说明', f.note));
    if (f.ruleId) detail.append(kv('规则', f.ruleId));
    if (f.category === 'domain' && f.root) detail.append(kv('根域名', f.root));
    for (const s of f.sources || []) {
      detail.append(
        h('div', { class: 'src-file' }, `${shortUrl(s.file, ui.snapshot?.pageUrl)}${s.line ? `:${s.line}` : ''}`, s.via ? h('span', { class: 'chip via' }, `来自 ${shortUrl(s.via, ui.snapshot?.pageUrl)}`) : null),
        s.snippet ? h('div', { class: 'snippet' }, highlight(s.snippet, f.value.length <= 200 ? f.value : f.value.slice(0, 40))) : null,
      );
    }
    if (f.count > (f.sources || []).length) detail.append(h('div', null, `共出现 ${f.count} 次，只保留前 ${(f.sources || []).length} 处来源`));
    row.append(detail);
  }
  return row;
}

function kv(k, v) {
  return h('div', { class: 'kv' }, h('span', null, `${k}：`), h('span', null, v));
}

function fileRow(f) {
  const key = `file:${f.id}`;
  const open = ui.expanded.has(key);
  const statusClass = { ok: 'ok', cached: 'ok', error: 'high', blocked: 'medium', skipped: 'low', queued: 'low', running: 'accent' }[f.status] || '';
  const row = h('div', { class: open ? 'row open' : 'row' },
    h('div', { class: 'row-main', onclick: () => toggle(key) },
      h('span', { class: `chip ${statusClass}` }, FILE_STATUS_TEXT[f.status] || f.status),
      h('span', { class: 'chip' }, FILE_KIND_TEXT[f.kind] || f.kind),
      h('code', { class: 'value', title: f.url }, highlight(shortUrl(f.url, ui.snapshot?.pageUrl), ui.search)),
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
    if (f.from) d.append(kv('引用自', f.from));
    if (f.via) d.append(kv('发现方式', f.via));
    if (f.frame) d.append(kv('所在 frame', f.frame));
    if (f.depth) d.append(kv('递归深度', String(f.depth)));
    if (f.guessed) d.append(kv('备注', '没有 sourceMappingURL 注释，按 xxx.js.map 猜测的地址'));
    if (f.sources) {
      d.append(kv('源码文件', `${f.sourcesTotal ?? f.sources.length} 个（含源码 ${f.sourcesWithContent ?? '?'} 个，已分析 ${f.analyzedSources ?? '?'} 个）`));
      d.append(h('ul', { class: 'source-list' }, f.sources.slice(0, 500).map((p) => h('li', null, p))));
    }
    row.append(d);
  }
  return row;
}

function toggle(key) {
  if (ui.expanded.has(key)) ui.expanded.delete(key);
  else ui.expanded.add(key);
  renderList();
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

function renderList() {
  const list = $('list');
  const scrollTop = list.scrollTop;
  list.replaceChildren();
  const items = ui.category === 'files' ? visibleFiles() : visibleFindings();
  if (!items.length) {
    list.append(h('div', { class: 'empty' }, ui.search ? `没有匹配"${ui.search}"的结果` : EMPTY_TEXT[ui.category]));
  } else {
    const frag = document.createDocumentFragment();
    for (const item of items.slice(0, ui.limit)) frag.append(ui.category === 'files' ? fileRow(item) : findingRow(item));
    list.append(frag);
    if (items.length > ui.limit) {
      list.append(h('button', {
        type: 'button',
        class: 'more',
        onclick: () => {
          ui.limit += PAGE_SIZE;
          renderList();
        },
      }, `显示更多（还有 ${items.length - ui.limit} 条）`));
    }
  }
  list.scrollTop = scrollTop;
  const total = allFindings().length;
  $('foot-info').textContent = ui.snapshot ? `共 ${total} 条发现 · ${(ui.snapshot.files || []).length} 个文件` : '';
  const disableTools = ui.category === 'files';
  $('min-conf').disabled = disableTools;
}

function render() {
  renderHeader();
  renderNotice();
  renderStatus();
  renderTabs();
  renderList();
}

let renderTimer = 0;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = 0;
    render();
  }, 250);
}

// —— 操作 ——

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch (e) {
    toast(`复制失败：${e.message}`, { error: true });
  }
}

function copyList() {
  const items = ui.category === 'files' ? visibleFiles().map((f) => f.url) : visibleFindings().map((f) => f.value);
  if (!items.length) return toast('列表为空', { error: true });
  copyText(items.join('\n') + '\n', `已复制 ${items.length} 条`);
}

function doExport(kind) {
  const snap = ui.snapshot;
  if (!snap || !(snap.findings || []).length) return toast('没有可导出的数据', { error: true });
  const state = { ...snap, title: ui.tabTitle };
  const pageUrl = snap.pageUrl || ui.tabUrl;
  if (kind === 'json') downloadText(exportFileName(pageUrl, 'json'), exportJSON(state, { minConfidence: ui.minConf }), 'application/json');
  else if (kind === 'txt') downloadText(exportFileName(pageUrl, 'txt'), exportTXT(state, { minConfidence: ui.minConf }));
  else if (kind === 'paths') {
    const text = exportApiPaths(snap.findings, { minConfidence: ui.minConf });
    if (!text) return toast('没有接口路径', { error: true });
    downloadText(exportFileName(pageUrl, 'paths.txt'), text);
  } else if (kind === 'urls') {
    const base = $('export-base').value.trim() || safeURL(pageUrl)?.origin;
    const text = exportFullUrls(snap.findings, { base, minConfidence: ui.minConf });
    if (!text) return toast('没有可导出的 URL（检查前缀是否是合法 URL）', { error: true });
    downloadText(exportFileName(pageUrl, 'urls.txt'), text);
  }
  closeExportMenu();
  toast('已导出');
}

function closeExportMenu() {
  $('export-menu').hidden = true;
  $('btn-export').setAttribute('aria-expanded', 'false');
}

async function rescan() {
  const r = await chrome.runtime.sendMessage({ type: MSG.RESCAN, tabId: ui.tabId }).catch((e) => ({ ok: false, error: e.message }));
  if (r && r.ok) toast('已重新扫描');
  else toast(`重新扫描失败：${(r && r.error) || '未知错误'}`, { error: true });
}

async function addToWhitelist(pattern) {
  const s = await loadSettings();
  if (!s.whitelist.includes(pattern)) s.whitelist.push(pattern);
  ui.settings = await saveSettings({ whitelist: s.whitelist });
  toast(`已加入白名单：${pattern}`);
  await rescan();
  render();
}

// —— 初始化 ——

async function resolveTab() {
  const param = new URLSearchParams(location.search).get('tabId');
  if (param) {
    document.body.classList.add('full');
    return Number(param);
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}

async function refreshTabInfo() {
  try {
    const tab = await chrome.tabs.get(ui.tabId);
    ui.tabUrl = tab.url || '';
    ui.tabTitle = tab.title || '';
    if (document.body.classList.contains('full')) document.title = `JSFerret · ${safeURL(ui.tabUrl)?.hostname || ''}`;
  } catch {
    ui.tabUrl = ui.snapshot?.pageUrl || '';
  }
}

async function init() {
  ui.tabId = await resolveTab();
  ui.category = TABS.includes(loadPref('category', 'api')) ? loadPref('category', 'api') : 'api';
  ui.settings = await loadSettings();
  ui.minConf = ui.settings.minConfidence;
  $('min-conf').value = ui.minConf;
  if (ui.tabId === null) {
    $('list').replaceChildren(h('div', { class: 'empty' }, '找不到当前标签页'));
    return;
  }
  ui.snapshot = await loadTabSnapshot(ui.tabId);
  await refreshTabInfo();
  $('export-base').value = safeURL(ui.snapshot?.pageUrl || ui.tabUrl)?.origin || '';
  render();

  onTabSnapshotChanged(ui.tabId, (snap) => {
    ui.snapshot = snap;
    refreshTabInfo().then(scheduleRender);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) loadSettings().then((s) => {
      ui.settings = s;
      scheduleRender();
    });
  });
  // "更新于 x 秒前"每隔几秒刷新一次
  setInterval(renderStatus, 5000);
}

$('search').addEventListener('input', (e) => {
  ui.search = e.target.value;
  ui.limit = PAGE_SIZE;
  renderList();
});
$('min-conf').addEventListener('change', (e) => {
  ui.minConf = e.target.value;
  render();
});
$('btn-copy').addEventListener('click', copyList);
$('btn-export').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('export-menu');
  menu.hidden = !menu.hidden;
  $('btn-export').setAttribute('aria-expanded', String(!menu.hidden));
});
$('export-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  const kind = e.target.closest('button')?.dataset.export;
  if (kind) doExport(kind);
});
document.addEventListener('click', closeExportMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeExportMenu();
  if (e.key === '/' && document.activeElement !== $('search') && !(e.target instanceof HTMLInputElement)) {
    e.preventDefault();
    $('search').focus();
  }
});
$('btn-rescan').addEventListener('click', rescan);
$('btn-clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: MSG.CLEAR, tabId: ui.tabId }).catch(() => {});
  ui.expanded.clear();
  toast('已清空');
});
$('btn-expand').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL(`src/popup/popup.html?tabId=${ui.tabId}`) });
  if (!document.body.classList.contains('full')) window.close();
});
$('btn-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

init();

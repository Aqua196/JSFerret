import { compareSummaries, exportSummaryFile, hasUndatedSummary, inspectSummaryFile } from '../core/summary.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { downloadText, h } from '../shared/dom.js';
import { bindMarkdown } from '../shared/markdown-dialog.js';
import { bindFileInput, cancelFilePicker } from '../shared/file-input.js';
import { readReportFiles, reportInputError } from '../shared/summary-input.js';
import { reportTimeParts, setDownloadLabel, setTimePrivacy, summaryOptions } from '../shared/report-time.js';
import { exportComparisonCSV } from '../shared/report-csv.js';
import { exportComparisonHTML } from '../shared/report-html.js';
import { comparisonPreview } from '../shared/report-markdown.js';
import { REPORT_GROUPS, reportStatus, signedChange } from '../shared/report-metrics.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const entries = { a: null, b: null };
const pairHint = $('pair-hint').textContent;
let pendingPair = null;
let pairScope = new AbortController();
const changesOnly = $('changes-only');
const hideTime = $('hide-time');
const closeMarkdown = bindMarkdown($('btn-markdown'), {
  title: '当前对比', filename: 'jsferret-compare',
  render: () => comparisonPreview(entries.a.summary, entries.b.summary, { changesOnly: changesOnly.checked }),
});

// 双选需要一起交付。单侧导入可并行，替换一侧时继续读取另一侧。
function cancelReads(...sides) {
  pendingPair?.abort();
  pendingPair = null;
  for (const side of sides) entries[side]?.loading?.abort();
}

function sortIfDated(items) {
  if (hasUndatedSummary(items)) return;
  items.sort((a, b) => Date.parse(a.exportedAt) - Date.parse(b.exportedAt));
}

function summaryDetails({ summary, collection }) {
  const position = collection
    ? h('span', { class: 'position' }, `第 ${collection.indexOf(summary) + 1} / ${collection.length} 份 · `)
    : '';
  const status = h('span', {}, `最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]} · ${reportStatus(summary)}`);
  if (hideTime.checked) return [position, status];
  const { dateTime, zone } = reportTimeParts(summary.exportedAt);
  const local = h('span', { class: collection && 'position' }, dateTime + ' ');
  return [h('time', { datetime: summary.exportedAt }, position, local, zone), status];
}

function renderSource(side) {
  const entry = entries[side];
  const loading = pendingPair || entry?.loading;
  const select = $(`collection-${side}`);
  const items = entry?.collection || [];
  select.hidden = !items.length;
  select.disabled = !!loading;
  select.replaceChildren(...summaryOptions(items, hideTime.checked));
  if (items.length) select.selectedIndex = items.indexOf(entry.summary);
  const label = side === 'a' ? '基准 A' : '对比 B';
  const pick = $(`pick-${side}`);
  pick.textContent = entry?.summary ? '更换 JSON' : '导入 JSON';
  pick.setAttribute('aria-label', `${pick.textContent} 作为${label}`);
  $(`error-${side}`).textContent = entry?.error ? `${label} · ${entry.error}` : '';
  const meta = $(`meta-${side}`);
  if (entry?.summary && !loading) meta.replaceChildren(...summaryDetails(entry));
  else meta.textContent = loading ? '正在读取…' : '';
}

function table(title, group, values, labels) {
  const wide = values.some(([, { a, b, delta }]) =>
    [a, b, delta].some((value) => value !== null && Math.abs(value) >= 100000));
  const rows = values.map(([key, { a, b, delta }]) => {
    const metric = group === 'losses' ? key : `${group}.${key}`;
    return h('tr', { dataset: { metric }, class: key === 'total' && 'total' },
      h('th', { scope: 'row' }, key === 'total' ? '合计' : labels[key]),
      h('td', { 'data-label': '基准 A' }, a ?? '—'),
      h('td', { 'data-label': '对比 B' }, b ?? '—'),
      h('td', { 'data-label': '差值', class: delta ? 'delta changed' : 'delta' }, signedChange(delta)),
    );
  });
  return h('table', { 'aria-label': title, class: wide && 'wide' },
    h('thead', {}, h('tr', {}, [title, 'A', 'B', '差值'].map((label) => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, rows),
  );
}

function renderTables(diff) {
  closeMarkdown();
  const metrics = REPORT_GROUPS.flatMap(([group]) => Object.values(diff[group]));
  const same = metrics.filter(({ delta }) => delta === 0).length;
  const unknown = metrics.filter(({ delta }) => delta === null).length;
  const changed = metrics.length - same - unknown;
  let text;
  if (same === metrics.length) {
    text = `全部 ${same} 项指标均无变化`;
    if (changesOnly.checked) text += '，筛选结果为空';
  } else {
    text = `共 ${metrics.length} 项指标，${changed} 项有变化`;
    if (unknown) text += `，${unknown} 项无法比较`;
    if (changesOnly.checked) text += `，已隐藏 ${same} 项相同的指标`;
  }
  $('change-summary').textContent = text + '。';

  const tables = [];
  for (const [group, title, labels] of REPORT_GROUPS) {
    // 旧版摘要的未知差值是 null，筛选时只隐藏明确为零的差值。
    const rows = Object.entries(diff[group]).filter(([, item]) => !changesOnly.checked || item.delta !== 0);
    if (rows.length) tables.push(table(title, group, rows, labels));
  }
  $('tables').replaceChildren(...tables);
}

function renderSources() {
  pairScope.abort();
  pairScope = new AbortController();
  const undated = hasUndatedSummary([entries.a?.summary, entries.b?.summary]);
  const wasHidden = hideTime.checked;
  const hidden = setTimePrivacy(hideTime, undated);
  // 文件读取期间可能已打开会话列表。自动隐藏时间时也要清除其中的日期和来源。
  if (hidden && !wasHidden) hideTime.dispatchEvent(new Event('input'));
  renderSource('a');
  renderSource('b');
  $('btn-clear').disabled = !entries.a && !entries.b && !pendingPair && !hidden &&
    !$('error-pair').textContent && !$('error').textContent;
  $('btn-collection').disabled = $('comparison').hidden;
  $('save-pair').hidden = $('comparison').hidden;
  setDownloadLabel($('btn-csv'), '下载全部指标 CSV', hidden);
  setDownloadLabel($('btn-collection'), hidden ? '保存序列 JSON' : '保存匿名合集 JSON', hidden);
  $('collection-hint').textContent = hidden
    ? '再次导入保留 A、B 顺序。'
    : '保存当前 A、B，再次导入按时间排序。';
}

function render(pairError = '', converted = 0) {
  $('error-pair').textContent = pairError;
  $('error').textContent = '';
  $('feedback').classList.toggle('visually-hidden', !converted);
  $('feedback').textContent = converted ? `已在本机脱敏 ${converted} 份完整报告。` : '';
  const a = entries.a?.summary;
  const b = entries.b?.summary;
  const loading = pendingPair || entries.a?.loading || entries.b?.loading;
  const ready = Boolean(a && b) && !loading;
  if (ready && $('comparison').hidden) $('pair-guide').open = false;
  $('pick-pair').textContent = a || b ? '同时更换' : '同时导入';
  $('pair-hint').textContent = a || b ? '拖入文件替换 A、B' : pairHint;
  $('btn-swap').disabled = !ready;
  $('btn-csv').disabled = !ready;
  $('btn-current-csv').disabled = !ready;
  $('btn-html').disabled = !ready;
  $('btn-markdown').disabled = !ready;
  $('btn-print').disabled = !ready;
  $('comparison').hidden = !ready;
  renderSources();
  if (!ready) {
    closeMarkdown();
    if (!loading) changesOnly.checked = false;
    $('change-summary').textContent = '';
    $('tables').replaceChildren();
    $('warnings').replaceChildren();
    $('warnings').hidden = true;
    return;
  }

  const diff = compareSummaries(a, b);
  const warnings = [];
  if (diff.thresholdMismatch) warnings.push('两份摘要的最低置信度不同。请使用相同阈值生成摘要后再比较发现数量。');
  if (diff.incomplete) warnings.push('部分结果不完整，处理中、截断或丢弃的内容可能影响差值。');
  if (diff.losses.truncatedFiles.delta === null) {
    const reason = diff.unknownCompleteness ? '旧版报告缺少部分统计，完整性未知。' : '旧版报告缺少部分统计。';
    warnings.push(reason + '「—」表示计数或差值未知，勾选「仅看变化」时仍保留这些项。');
  }
  $('warnings').hidden = !warnings.length;
  $('warnings').replaceChildren(...warnings.map((message) => h('p', {}, message)));
  renderTables(diff);
}

hideTime.addEventListener('change', renderSources);
changesOnly.addEventListener('change', () => {
  renderTables(compareSummaries(entries.a.summary, entries.b.summary));
});

export async function readSummaries(side, read, failure, { replaceFile = false } = {}) {
  cancelReads(side);
  // 文件替换先校验新内容。只有主动清空或会话核验失败时才丢弃已有取样。
  const previous = replaceFile ? entries[side] : null;
  const entry = { loading: new AbortController(), summary: previous?.summary, collection: previous?.collection };
  entries[side] = entry;
  render();
  let result;
  try {
    result = await read(entry.loading.signal);
  } catch {
    result = replaceFile ? { error: 'read' } : null;
  }
  if (entries[side] !== entry) return false;
  const items = result?.summaries;
  if (!items) {
    const error = result?.error ? '文件' + reportInputError(result.error) : failure;
    entries[side] = entry.summary
      ? { summary: entry.summary, collection: entry.collection, error: error + ' 已保留原摘要。' }
      : { error };
    render();
    return false;
  }
  changesOnly.checked = false;
  if (items.length === 1) {
    entries[side] = { summary: items[0] };
  } else {
    // 单侧导入只看该文件的顺序规则，避免默认选择取决于另一侧何时读完。
    sortIfDated(items);
    // 合集仅自动补齐空白侧，保留另一侧的选择、读取进度或错误提示。
    if (side === 'a' || !entries.a) entries.a = { collection: items, summary: items[0] };
    if (side === 'b' || !entries.b) entries.b = { collection: items, summary: items.at(-1) };
  }
  render('', result.converted);
  return true;
}

export function importSummaryText(text) {
  return readSummaries('a', () => inspectSummaryFile(text), '摘要无效，请重新导入。', { replaceFile: true });
}

function focusComparison(button) {
  if ($('comparison').hidden || document.activeElement !== button) return;
  changesOnly.focus({ preventScroll: true });
  changesOnly.scrollIntoView({ block: 'center' });
}

async function readPair(files, keyboard) {
  // 使两侧之前挂起的读取失效，只保留已经校验过的选择。
  cancelReads('a', 'b');
  for (const side of ['a', 'b']) {
    const entry = entries[side];
    entries[side] = entry?.summary ? { summary: entry.summary, collection: entry.collection } : null;
  }
  const retained = entries.a || entries.b ? ' 已保留原摘要。' : '';
  if (files.length > 2) return render('一次可选两份完整报告或摘要。合集或无时间序列请单独导入。' + retained);
  const singleFile = files.length === 1;
  const request = new AbortController();
  pendingPair = request;
  render();
  const result = await readReportFiles(files, { signal: request.signal, singlePerFile: !singleFile });
  // 读取期间清空、重新选择任意一侧或再次导入，都应放弃这次整组替换。
  if (pendingPair !== request) return;
  pendingPair = null;
  if (result.error) return render(`第 ${result.fileNumber} 个文件${reportInputError(result.error)}${retained}`);
  const items = result.summaries;
  if (items.length < 2) return render('文件只有一份摘要，请在下方 A 或 B 单独导入。' + retained);
  sortIfDated(items);
  // 单文件的两侧共享候选列表，各自保存当前选择。
  const collection = singleFile ? items : null;
  entries.a = { summary: items[0], collection };
  entries.b = { summary: items.at(-1), collection };
  changesOnly.checked = false;
  render('', result.converted);
  if (keyboard) focusComparison($('pick-pair'));
}

bindFileInput($('file-pair'), $('pick-pair'), readPair);

for (const side of ['a', 'b']) {
  const input = $(`file-${side}`);
  const pick = $(`pick-${side}`);
  bindFileInput(input, pick, async (files, keyboard) => {
    const success = await readSummaries(side, (signal) => files.length === 1 ? readReportFiles(files, { signal }) : null,
      '每侧一次只能导入一份完整报告、摘要、合集或无时间序列。', { replaceFile: true });
    if (success && keyboard) focusComparison(pick);
  });
  const select = $(`collection-${side}`);
  select.addEventListener('change', () => {
    const entry = entries[side];
    const summary = entry?.collection?.[select.selectedIndex];
    if (!summary) return;
    entry.summary = summary;
    entry.error = '';
    render();
  });
}

$('btn-swap').addEventListener('click', () => {
  // 导入错误属于当时的操作，交换摘要时清除，避免提示指向另一侧。
  entries.a.error = '';
  entries.b.error = '';
  [entries.a, entries.b] = [entries.b, entries.a];
  render();
  $('feedback').textContent = '已交换基准和对比摘要';
});

function download(filename, type, serialize) {
  if ($('comparison').hidden) return;
  try {
    const text = serialize(entries.a.summary, entries.b.summary);
    if (!text) throw new Error();
    downloadText(filename, text, type);
    $('error').textContent = '';
  } catch {
    $('error').textContent = '下载失败，请重试。';
  }
}
$('btn-csv').addEventListener('click', () => {
  download('jsferret-compare.csv', 'text/csv', (a, b) => exportComparisonCSV(a, b, { hideTime: hideTime.checked }));
});
$('btn-current-csv').addEventListener('click', () => {
  download('jsferret-compare-current.csv', 'text/csv', (a, b) =>
    exportComparisonCSV(a, b, { hideTime: true, changesOnly: changesOnly.checked }));
});
$('btn-html').addEventListener('click', () => {
  download('jsferret-compare.html', 'text/html', (a, b) => exportComparisonHTML(a, b, { changesOnly: changesOnly.checked }));
});
$('btn-collection').addEventListener('click', () => {
  const filename = hideTime.checked ? 'jsferret-sequence.json' : 'jsferret-collection.json';
  download(filename, 'application/json', summaryText);
});
$('btn-print').addEventListener('click', () => window.print());

// 整理与保存均保留当前 A、B 顺序。“仅看变化”是对比表的显示选项。
export function summaryText() {
  if ($('comparison').hidden) return null;
  return exportSummaryFile([entries.a.summary, entries.b.summary], { hideTime: hideTime.checked });
}

export function summarySignal() {
  return pairScope.signal;
}

export function clear() {
  cancelFilePicker();
  cancelReads('a', 'b');
  entries.a = null;
  entries.b = null;
  $('pair-guide').open = true;
  hideTime.checked = false;
  render();
}

$('btn-clear').addEventListener('click', () => {
  clear();
  $('feedback').textContent = '已清空摘要';
  $('pick-a').focus();
});
window.addEventListener('pagehide', clear);

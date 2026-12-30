import { compareSummaries, parseSummary, parseSummaryFile, SUMMARY_MAX_BYTES } from '../core/summary.js';
import { CATEGORY_LABELS } from '../core/findings.js';
import { CONFIDENCE_TEXT, FILE_STATUS_TEXT } from '../shared/format.js';
import { downloadText, h } from '../shared/dom.js';
import { bindFileInput } from '../shared/file-input.js';
import { formatReportTime } from '../shared/report-time.js';
import { exportComparisonCSV, LOSS_LABELS, reportStatus } from '../shared/report-csv.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const entries = { a: null, b: null };
let pendingPair = null;
const changesOnly = $('changes-only');
const byExportTime = (a, b) => Date.parse(a.exportedAt) - Date.parse(b.exportedAt);
const groups = [
  ['发现类别', 'counts', CATEGORY_LABELS],
  ['文件状态', 'files', FILE_STATUS_TEXT],
  ['置信度', 'confidence', CONFIDENCE_TEXT],
  ['截断与丢弃', 'losses', LOSS_LABELS],
];

function summaryDetails({ summary, collection }) {
  return [
    h('time', { datetime: summary.exportedAt },
      collection && h('span', { class: 'position' }, `第 ${collection.indexOf(summary) + 1} / ${collection.length} 份 · `),
      formatReportTime(summary.exportedAt)),
    h('span', {}, `最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]} · ${reportStatus(summary)}`),
  ];
}

function renderSource(side) {
  const entry = entries[side];
  const loading = pendingPair || entry?.loading;
  const select = $(`collection-${side}`);
  const items = entry?.collection || [];
  select.hidden = !items.length;
  select.disabled = !!loading;
  select.replaceChildren(...items.map((item, index) =>
    h('option', { value: index }, `${index + 1}/${items.length} · ${formatReportTime(item.exportedAt)}`)));
  if (items.length) select.selectedIndex = items.indexOf(entry.summary);
  $(`error-${side}`).textContent = entry?.error || '';
  const meta = $(`meta-${side}`);
  if (entry?.summary && !loading) meta.replaceChildren(...summaryDetails(entry));
  else meta.textContent = loading ? '正在读取…' : '';
}

function table(title, group, values, labels) {
  const wide = values.some(([, { a, b, delta }]) =>
    [a, b, delta].some((value) => value !== null && Math.abs(value) >= 100000));
  const rows = values.map(([key, { a, b, delta }]) => {
    const metric = group === 'losses' ? key : `${group}.${key}`;
    const change = delta > 0 ? `+${delta}` : delta ?? '—';
    return h('tr', { dataset: { metric }, class: key === 'total' && 'total' },
      h('th', { scope: 'row' }, key === 'total' ? '合计' : labels[key]),
      h('td', { 'data-label': '基准 A' }, a ?? '—'),
      h('td', { 'data-label': '对比 B' }, b ?? '—'),
      h('td', { 'data-label': '差值', class: delta ? 'delta changed' : 'delta' }, change),
    );
  });
  return h('table', { 'aria-label': title, class: wide && 'wide' },
    h('thead', {}, h('tr', {}, [title, 'A', 'B', '差值'].map((label) => h('th', { scope: 'col' }, label)))),
    h('tbody', {}, rows),
  );
}

function renderTables(diff) {
  const metrics = groups.flatMap(([, group]) => Object.values(diff[group]));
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
  for (const [title, group, labels] of groups) {
    // 旧版摘要的未知差值是 null，筛选时只隐藏明确为零的差值。
    const rows = Object.entries(diff[group]).filter(([, item]) => !changesOnly.checked || item.delta !== 0);
    if (rows.length) tables.push(table(title, group, rows, labels));
  }
  $('tables').replaceChildren(...tables);
}

function render(pairError = '') {
  $('error-pair').textContent = pairError;
  $('error').textContent = '';
  $('feedback').textContent = '';
  renderSource('a');
  renderSource('b');
  const a = entries.a?.summary;
  const b = entries.b?.summary;
  const loading = pendingPair || entries.a?.loading || entries.b?.loading;
  const ready = Boolean(a && b) && !loading;
  $('btn-clear').disabled = !entries.a && !entries.b && !pendingPair && !pairError;
  $('btn-swap').disabled = !ready;
  $('btn-csv').disabled = !ready;
  $('btn-print').disabled = !ready;
  $('comparison').hidden = !ready;
  if (!ready) {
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

changesOnly.addEventListener('change', () => {
  renderTables(compareSummaries(entries.a.summary, entries.b.summary));
});

export async function readSummaries(side, read, failure, { replaceFile = false } = {}) {
  pendingPair = null;
  // 文件替换先校验新内容。只有主动清空或会话核验失败时才丢弃已有取样。
  const previous = replaceFile ? entries[side] : null;
  const entry = { loading: true, summary: previous?.summary, collection: previous?.collection };
  entries[side] = entry;
  render();
  let items;
  try {
    items = await read();
  } catch {
    items = null;
  }
  if (entries[side] !== entry) return;
  if (!items) {
    entries[side] = entry.summary
      ? { summary: entry.summary, collection: entry.collection, error: failure + ' 已保留原摘要。' }
      : { error: failure };
    render();
    return;
  }
  changesOnly.checked = false;
  if (items.length === 1) {
    entries[side] = { summary: items[0] };
  } else {
    // 两侧独立选择，保留另一侧已选或正在读取的摘要。
    items.sort(byExportTime);
    if (side === 'a' || (!entries.a?.summary && !entries.a?.loading)) entries.a = { collection: items, summary: items[0] };
    if (side === 'b' || (!entries.b?.summary && !entries.b?.loading)) entries.b = { collection: items, summary: items.at(-1) };
  }
  render();
}

export function importSummaryText(text) {
  return readSummaries('a', () => parseSummaryFile(text), '摘要无效，请重新导入。');
}

async function readText(file) {
  // 拖放结束后浏览器会清空文件列表，在第一次等待前取得数据片段。
  const bytes = await file.slice().arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function readPair(files) {
  // 使两侧之前挂起的读取失效，只保留已经校验过的选择。
  pendingPair = null;
  for (const side of ['a', 'b']) {
    const entry = entries[side];
    entries[side] = entry?.summary ? { summary: entry.summary, collection: entry.collection } : null;
  }
  const retained = entries.a || entries.b ? ' 已保留原摘要。' : '';
  if (files.length !== 2) return render('请一次选择两个单独的摘要 JSON 文件。' + retained);
  const inputs = [...files];
  if (inputs.some((file) => file.size > SUMMARY_MAX_BYTES)) {
    return render('每个摘要文件最多 32 KiB。' + retained);
  }

  const request = Promise.all(inputs.map(async (file) => parseSummary(await readText(file))));
  pendingPair = request;
  render();
  const pair = await request.catch(() => null);
  // 读取期间清空、重新选择任意一侧或再次双选，都应放弃这次整组替换。
  if (pendingPair !== request) return;
  pendingPair = null;
  if (!pair || pair.includes(null)) {
    return render('请检查两份匿名摘要的格式。合集请在下方单独导入。' + retained);
  }
  pair.sort(byExportTime);
  entries.a = { summary: pair[0] };
  entries.b = { summary: pair[1] };
  changesOnly.checked = false;
  render();
}

bindFileInput($('file-pair'), $('pick-pair'), readPair);

for (const side of ['a', 'b']) {
  const input = $(`file-${side}`);
  bindFileInput(input, $(`pick-${side}`), (files) => {
    const failure = files.length !== 1 ? '每侧一次只能导入一份摘要或合集。'
      : files[0].size > SUMMARY_MAX_BYTES ? '文件超过 32 KiB，请选择较小的摘要或合集。' : '';
    readSummaries(side, async () => failure ? null : parseSummaryFile(await readText(files[0])),
      failure || '读取失败或格式无效，请选择 JSFerret 导出的统计摘要或合集 JSON。', { replaceFile: true });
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
  [entries.a, entries.b] = [entries.b, entries.a];
  render();
  $('feedback').textContent = '已交换基准和对比摘要';
});

$('btn-csv').addEventListener('click', () => {
  const a = entries.a?.summary;
  const b = entries.b?.summary;
  if (!a || !b) return;
  try {
    downloadText('jsferret-compare.csv', exportComparisonCSV(a, b), 'text/csv');
    $('error').textContent = '';
  } catch {
    $('error').textContent = '下载失败，请重试。';
  }
});
$('btn-print').addEventListener('click', () => window.print());

export function clear() {
  pendingPair = null;
  entries.a = null;
  entries.b = null;
  render();
}

$('btn-clear').addEventListener('click', () => {
  clear();
  $('feedback').textContent = '已清空摘要';
  $('pick-a').focus();
});
window.addEventListener('pagehide', clear);

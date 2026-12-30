import { MAX_REPORT_BYTES, STRUCTURE_LIMIT_MESSAGE } from '../core/anonymize.js';
import { exportFileName } from '../core/export.js';
import { CATEGORY_LABELS } from '../core/findings.js';
import { exportSummaryCollection, MAX_SUMMARIES, parseSummary, summaryCompleteness } from '../core/summary.js';
import { downloadText, h } from '../shared/dom.js';
import { bindFileInput } from '../shared/file-input.js';
import { CONFIDENCE_TEXT, FILE_STATUS_TEXT } from '../shared/format.js';
import { LOSS_LABELS } from '../shared/report-csv.js';
import { formatReportTime } from '../shared/report-time.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const input = $('file');
const preview = $('summary');
const printAll = $('print-all');
let worker = null;
let reader = null;
let summaries = [];
let resultScope = new AbortController();

function table(title, labels, counts, total = false) {
  const rows = Object.entries(labels).map(([key, label]) =>
    h('tr', {}, h('th', { scope: 'row' }, label), h('td', {}, counts[key] ?? '—')));
  if (total) {
    const sum = Object.values(counts).reduce((a, b) => a + b, 0);
    rows.unshift(h('tr', { class: 'total' }, h('th', { scope: 'row' }, '合计'), h('td', {}, sum)));
  }
  return h('table', { 'aria-label': title },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, title), h('th', { scope: 'col' }, '数量'))),
    h('tbody', {}, rows),
  );
}

function summaryContent(summary) {
  const flags = [`最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]}`];
  if (summary.frozen) flags.push('只读');
  if (summary.slim) flags.push('已精简');
  const meta = [
    h('span', {}, '原导出时间 ', h('time', { datetime: summary.exportedAt }, formatReportTime(summary.exportedAt))),
    h('span', {}, flags.join(' · ')),
  ];
  const completeness = summaryCompleteness(summary);
  let warning = '';
  if (summary.version === 0) {
    warning = completeness === 'unknown'
      ? '旧版报告完整性未知，也未记录只读和精简状态。'
      : '旧版报告中有文件未成功处理，结果不完整。';
    warning += '缺失的截断与丢弃计数以「—」表示。';
  } else if (completeness === 'incomplete') {
    warning = '原报告结果不完整，处理中、截断或丢弃的内容可能影响计数。';
  }
  const tables = [
    table('发现类别', CATEGORY_LABELS, summary.counts, true),
    table('文件状态', FILE_STATUS_TEXT, summary.files, true),
    table('置信度', CONFIDENCE_TEXT, summary.confidence),
    table('截断与丢弃', LOSS_LABELS, summary),
  ];
  return { meta, warning, tables };
}

function renderSummary() {
  const summary = summaries[preview.selectedIndex];
  if (!summary) return;
  const { meta, warning, tables } = summaryContent(summary);
  $('meta').replaceChildren(...meta);
  $('warning').textContent = warning;
  $('warning').hidden = !warning;
  $('tables').replaceChildren(...tables);
}

function renderPrintBatch() {
  const batch = $('print-batch');
  batch.replaceChildren();
  const all = printAll.checked && summaries.length > 1;
  $('btn-print').textContent = all ? `打印全部 ${summaries.length} 份 / 保存 PDF` : '打印 / 保存 PDF';
  if (!all) return;
  for (const [index, summary] of summaries.entries()) {
    const { meta, warning, tables } = summaryContent(summary);
    batch.append(h('article', {},
      h('h2', {}, `JSFerret 匿名统计摘要 · 第 ${index + 1} / ${summaries.length} 份`),
      h('p', { class: 'summary-meta' }, meta),
      warning && h('p', { class: 'summary-warning' }, warning),
      h('div', { class: 'summary-tables' }, tables),
    ));
  }
}

function showResults(results) {
  summaries = results;
  const batch = summaries.length > 1;
  preview.replaceChildren(...summaries.map((item, i) =>
    h('option', { value: i }, `${i + 1} · ${formatReportTime(item.exportedAt)}`)));
  preview.selectedIndex = 0;
  $('preview').hidden = !batch;
  $('btn-trends').hidden = !batch;
  $('btn-pick').textContent = '更换报告';
  $('btn-pick').classList.remove('primary');
  $('btn-collection').hidden = !batch;
  $('btn-download').classList.toggle('primary', !batch);
  $('btn-download').textContent = batch ? '下载本份 JSON' : '下载摘要 JSON';
  $('btn-download').disabled = false;
  $('btn-print').disabled = false;
  renderSummary();
  $('result').hidden = false;
  $('feedback').textContent = batch ? `已生成 ${summaries.length} 份匿名摘要，按选择顺序排列。` : '已生成匿名摘要';
}

function stopWorker() {
  reader?.abort();
  reader = null;
  worker?.terminate();
  worker = null;
}

export function clear() {
  stopWorker();
  resultScope.abort();
  resultScope = new AbortController();
  summaries = [];
  printAll.checked = false;
  renderPrintBatch();
  preview.replaceChildren();
  $('preview').hidden = true;
  $('btn-collection').hidden = true;
  input.value = '';
  $('result').hidden = true;
  $('tables').replaceChildren();
  $('meta').replaceChildren();
  $('warning').textContent = '';
  $('feedback').textContent = '';
  $('error').textContent = '';
  $('btn-print').disabled = true;
  $('btn-download').disabled = true;
  $('btn-clear').disabled = true;
  $('btn-pick').textContent = '选择完整报告';
  $('btn-pick').classList.add('primary');
}

function fail(message) {
  stopWorker();
  $('feedback').textContent = '';
  $('error').textContent = message;
}

// 独立 HTML 将同一份 Worker 代码内嵌为数据，浏览器扩展从自己的模块加载。
function createWorker() {
  const source = document.getElementById('offline-worker');
  if (!source) return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const url = URL.createObjectURL(new Blob([source.textContent], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function readReports(selected) {
  // 隐藏文件名，只保留本轮需要的 Blob。校验完数量与单份大小后再读正文。
  const files = selected.length <= MAX_SUMMARIES ? Array.from(selected, (file) => file.slice()) : [];
  clear();
  $('btn-clear').disabled = false;
  if (!files.length) return fail('一次最多处理 30 份完整报告。');
  const large = files.findIndex((file) => file.size > MAX_REPORT_BYTES);
  if (large >= 0) return fail(`第 ${large + 1} 份报告超过 16 MiB，请选择较小的文件。`);
  const unavailable = '暂时无法处理报告，请重新选择文件或刷新页面。';
  const results = [];

  // 逐份读取，上一份完成后才分配下一份的缓冲区。整批成功前不开放预览和下载。
  function readNext() {
    $('feedback').textContent = `正在本地处理第 ${results.length + 1} / ${files.length} 份报告…`;
    try {
      reader = new FileReader();
      reader.onload = () => {
        if (worker !== task) return;
        const bytes = reader.result;
        reader = null;
        try {
          // WebKit 的本地文件页中 Worker 无法直接读取跨上下文的 Blob。
          task.postMessage(bytes, [bytes]);
        } catch {
          fail(unavailable);
        }
      };
      reader.onerror = () => {
        if (worker === task) fail(`第 ${results.length + 1} 份文件读取失败，请重新选择报告。`);
      };
      reader.readAsArrayBuffer(files[results.length]);
    } catch {
      fail(unavailable);
    }
  }

  let task;
  try {
    task = createWorker();
  } catch {
    return fail(unavailable);
  }
  worker = task;
  task.onmessage = ({ data }) => {
    if (worker !== task) return;
    if (data?.error === 'structure') return fail(`第 ${results.length + 1} 份报告的 ${STRUCTURE_LIMIT_MESSAGE}`);
    const summary = parseSummary(JSON.stringify(data));
    if (!summary) return fail(`第 ${results.length + 1} 份报告无效，请重新选择 JSFerret 完整 JSON 报告。`);
    results.push(summary);
    if (results.length < files.length) return readNext();
    stopWorker();
    showResults(results);
  };
  task.onerror = task.onmessageerror = (event) => {
    event.preventDefault();
    if (worker === task) fail(unavailable);
  };
  readNext();
}

bindFileInput(input, $('btn-pick'), readReports);
preview.addEventListener('change', renderSummary);
$('btn-clear').addEventListener('click', () => {
  clear();
  $('feedback').textContent = '已清空';
  $('btn-pick').focus();
});
function download(filename, text) {
  if (!text) {
    $('error').textContent = '未能生成摘要文件，请重新选择报告。';
    return;
  }
  try {
    downloadText(filename, text, 'application/json');
    $('error').textContent = '';
  } catch {
    $('error').textContent = '下载失败，请重试。';
  }
}
$('btn-download').addEventListener('click', () => {
  const summary = summaries[preview.selectedIndex];
  if (summary) download(exportFileName('', 'summary.json'), JSON.stringify(summary, null, 2));
});
$('btn-collection').addEventListener('click', () => {
  if (summaries.length >= 2) download('jsferret-collection.json', exportSummaryCollection(summaries));
});
// 供扩展页和离线工具的显式跳转使用。仅交接通过校验的摘要。
export function summaryText() {
  if (summaries.length === 1) return JSON.stringify(summaries[0]);
  return exportSummaryCollection(summaries);
}
// 即使下次选取完全相同的文件，前一批的交接也已结束。
export function summarySignal() {
  return resultScope.signal;
}
$('btn-print').addEventListener('click', () => {
  if (summaries.length) window.print();
});
printAll.addEventListener('change', renderPrintBatch);
window.addEventListener('pagehide', clear);

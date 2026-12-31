import { MAX_REPORT_BYTES, STRUCTURE_LIMIT_MESSAGE } from '../core/anonymize.js';
import { exportFileName } from '../core/export.js';
import {
  exportSummaryFile, hasUndatedSummary, MAX_SUMMARIES, parseSummaryFile, summaryCompleteness, summaryMetrics,
} from '../core/summary.js';
import { downloadText, h } from '../shared/dom.js';
import { bindFileInput, cancelFilePicker } from '../shared/file-input.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { bindMarkdown } from '../shared/markdown-dialog.js';
import { exportTrendsCSV } from '../shared/report-csv.js';
import { exportReportHTML } from '../shared/report-html.js';
import { summaryPreview } from '../shared/report-markdown.js';
import { REPORT_GROUPS } from '../shared/report-metrics.js';
import { reportTimeParts, setDownloadLabel, setTimePrivacy, summaryOptions } from '../shared/report-time.js';
import { createOrganizer } from './organize.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const input = $('file');
const preview = $('summary');
const printAll = $('print-all');
const hideTime = $('hide-time');
const restore = $('btn-restore');
const progress = $('import-progress');
const fileProgress = $('file-progress');
const cancelImport = $('btn-cancel-import');
const organizer = createOrganizer($('organize'), applyOrganization);
let worker = null;
let reader = null;
let progressTimer;
let summaries = [];
let previous = null;
let beforeEdit = null;
let resultScope = new AbortController();
const closeMarkdown = bindMarkdown($('btn-markdown'), {
  title: '当前摘要', filename: 'jsferret-summary.md',
  render: () => summaryPreview(summaries[preview.selectedIndex]),
});

function table(title, labels, counts) {
  const rows = Object.entries(labels).map(([key, label]) =>
    h('tr', { class: key === 'total' && 'total' },
      h('th', { scope: 'row' }, key === 'total' ? '合计' : label), h('td', {}, counts[key] ?? '—')));
  return h('table', { 'aria-label': title },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, title), h('th', { scope: 'col' }, '数量'))),
    h('tbody', {}, rows),
  );
}

function summaryContent(summary) {
  const flags = [`最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]}`];
  if (summary.frozen) flags.push('只读');
  if (summary.slim) flags.push('已精简');
  const meta = [h('span', {}, flags.join(' · '))];
  if (!hideTime.checked) {
    const { dateTime, zone } = reportTimeParts(summary.exportedAt);
    meta.unshift(h('span', {}, h('span', { class: 'full-time' }, '原导出时间 '),
      h('time', { datetime: summary.exportedAt }, h('span', { class: 'full-time' }, dateTime + ' '), zone)));
  }
  const completeness = summaryCompleteness(summary);
  let warning = '';
  if (summary.version === 0) {
    warning = completeness === 'unknown'
      ? '旧版报告完整性未知，也未记录只读和精简状态。'
      : '旧版报告中有文件未成功处理，结果不完整。';
    warning += '缺失的截断与丢弃计数以「—」表示。';
  } else {
    if (completeness === 'incomplete') warning = '原报告结果不完整，处理中、截断或丢弃的内容可能影响计数。';
    if (summary.truncatedFiles === null) warning += '旧版摘要未记录只读、精简和截断状态，截断数量以「—」表示。';
  }
  const values = summaryMetrics(summary);
  const tables = REPORT_GROUPS.map(([group, title, labels]) => table(title, labels, values[group]));
  return { meta, warning, tables };
}

function renderSummary() {
  closeMarkdown();
  const summary = summaries[preview.selectedIndex];
  if (!summary) return;
  const { meta, warning, tables } = summaryContent(summary);
  if (hideTime.checked || summaries.length > 1) {
    const position = `第 ${preview.selectedIndex + 1} / ${summaries.length} 份`;
    meta.unshift(h('span', { class: !hideTime.checked && 'print-position' }, position));
  }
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

function renderPreview(selectedIndex) {
  const hidden = setTimePrivacy(hideTime, hasUndatedSummary(summaries));
  preview.replaceChildren(...summaryOptions(summaries, hidden));
  preview.selectedIndex = selectedIndex;
  const batch = summaries.length > 1;
  setDownloadLabel($('btn-csv'), batch ? '下载全部 CSV' : '下载 CSV', hidden);
  setDownloadLabel($('btn-download'), batch ? '下载本份 JSON' : '下载摘要 JSON', hidden);
  setDownloadLabel($('btn-collection'), hidden ? '下载全部 JSON' : '下载合集 JSON', hidden);
  const order = hidden ? '按当前顺序转交。' : '接收页按原导出时间排序。';
  $('next-order').textContent = (batch ? order : '') + '离开本页会清空预览。';
  renderSummary();
  renderPrintBatch();
}

function showResults(results, selectedIndex, undo = null) {
  previous = null;
  restore.hidden = true;
  restore.textContent = '';
  summaries = results;
  showUndo(undo);
  const batch = summaries.length > 1;
  if (!batch) printAll.checked = false;
  $('preview').hidden = !batch;
  $('btn-trends').hidden = !batch;
  $('btn-pick').textContent = '更换报告';
  $('btn-pick').classList.remove('primary');
  const full = summaries.length === MAX_SUMMARIES;
  $('btn-append').hidden = full;
  if ($('result').hidden) $('hint').open = false;
  $('replace-note').textContent = full
    ? `已满 ${MAX_SUMMARIES} 份，拖入文件会替换整批`
    : '拖到“追加文件”可追加，其余位置替换整批';
  $('replace-note').hidden = false;
  $('btn-collection').hidden = !batch;
  $('btn-collection').disabled = !batch;
  $('btn-download').classList.toggle('primary', !batch);
  $('btn-download').disabled = false;
  $('btn-csv').disabled = false;
  $('btn-html').disabled = false;
  $('btn-markdown').disabled = false;
  $('btn-html').textContent = batch ? `下载 ${summaries.length} 份无时间 HTML` : '下载无时间 HTML';
  $('btn-print').disabled = false;
  renderPreview(selectedIndex);
  $('result').hidden = false;
}

function showUndo(edit) {
  beforeEdit = edit;
  $('organized').hidden = !edit;
  $('organized-status').textContent = edit ? `已整理，保留 ${summaries.length} / ${edit.summaries.length} 份摘要。` : '';
}

function applyOrganization(indices) {
  cancelTransfer();
  const undo = { summaries, index: preview.selectedIndex };
  const selected = indices.map((index) => summaries[index]);
  const position = Math.max(0, indices.indexOf(undo.index));
  showResults(selected, position, undo);
  $('error').textContent = '';
  $('feedback').textContent = '';
  (selected.length > 1 ? preview : $('btn-undo-organize')).focus();
}

function undoOrganization() {
  if (!beforeEdit || $('organize').open) return;
  cancelFilePicker();
  cancelTransfer();
  const { summaries, index } = beforeEdit;
  printAll.checked = false;
  showResults(summaries, index);
  $('error').textContent = '';
  $('feedback').textContent = `已撤销整理，恢复 ${summaries.length} 份摘要。`;
  preview.focus();
}

$('btn-organize').addEventListener('click', () => {
  cancelFilePicker();
  cancelTransfer();
  organizer.open(summaries, preview.selectedIndex, hideTime.checked);
});
$('btn-undo-organize').addEventListener('click', undoOrganization);
// WebKit 点击下载后可能将焦点交回 body。
document.addEventListener('keydown', (event) => {
  if (!page.isConnected) return;
  if (!beforeEdit || $('organize').open || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
  event.preventDefault();
  undoOrganization();
});

function stopWorker() {
  clearTimeout(progressTimer);
  progress.hidden = true;
  fileProgress.removeAttribute('max');
  fileProgress.removeAttribute('value');
  worker?.terminate();
  worker = null;
  reader?.abort();
  reader = null;
}

function cancelTransfer() {
  resultScope.abort();
  resultScope = new AbortController();
}

export function clear() {
  hideTime.checked = false;
  resetPreview();
}

function resetPreview() {
  closeMarkdown();
  organizer.close();
  showUndo(null);
  cancelFilePicker();
  stopWorker();
  cancelTransfer();
  summaries = [];
  setTimePrivacy(hideTime, false);
  previous = null;
  restore.hidden = true;
  restore.textContent = '';
  printAll.checked = false;
  renderPrintBatch();
  preview.replaceChildren();
  $('preview').hidden = true;
  $('btn-collection').hidden = true;
  $('btn-collection').disabled = true;
  $('btn-collection').textContent = '下载合集 JSON';
  $('btn-trends').hidden = true;
  $('next-order').textContent = '';
  input.value = '';
  $('append-files').value = '';
  $('btn-append').hidden = true;
  $('hint').open = true;
  $('replace-note').hidden = true;
  $('replace-note').textContent = '';
  $('result').hidden = true;
  $('tables').replaceChildren();
  $('meta').replaceChildren();
  $('warning').textContent = '';
  $('warning').hidden = true;
  $('feedback').textContent = '';
  $('error').textContent = '';
  $('btn-print').disabled = true;
  $('btn-download').disabled = true;
  $('btn-download').textContent = '下载摘要 JSON';
  $('btn-download').classList.add('primary');
  $('btn-csv').disabled = true;
  $('btn-csv').textContent = '下载 CSV';
  $('btn-html').disabled = true;
  $('btn-markdown').disabled = true;
  $('btn-html').textContent = '下载无时间 HTML';
  $('btn-clear').disabled = !hideTime.checked;
  $('btn-pick').textContent = '选择 JSON 文件';
  $('btn-pick').classList.add('primary');
}

// WebKit 可能仍将焦点留在已隐藏的追加按钮上。不要抢走用户移到其他控件的焦点。
function focusAfterImport(control, trigger) {
  if (![document.body, trigger, cancelImport].includes(document.activeElement)) return;
  control.focus({ preventScroll: true });
  control.scrollIntoView({ block: 'center' });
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

function readReports(selected, { keyboard, append = false }) {
  const trigger = append ? $('btn-append') : $('btn-pick');
  function fail(message) {
    const cancelFocused = document.activeElement === cancelImport;
    stopWorker();
    $('feedback').textContent = '';
    $('error').textContent = message;
    if (previous) {
      restore.textContent = `恢复上次的 ${previous.summaries.length} 份摘要`;
      restore.hidden = false;
    }
    if (previous || keyboard || cancelFocused) {
      focusAfterImport(previous ? restore : $('btn-pick'), trigger);
    }
  }

  // 隐藏文件名，只保留本轮需要的 Blob。校验完数量与单份大小后再读正文。
  const files = selected.length <= MAX_SUMMARIES ? Array.from(selected, (file) => file.slice()) : [];
  // 恢复保留最后一批通过校验的匿名统计、预览位置及单步撤销，清空或离页时一并销毁。
  const fallback = summaries.length ? { summaries, index: preview.selectedIndex, undo: beforeEdit } : previous;
  const results = append ? summaries.slice() : [];
  const start = results.length;
  resetPreview();
  previous = fallback;
  $('btn-clear').disabled = false;
  if (!files.length || files.length + start > MAX_SUMMARIES) return fail('一次最多处理 30 份摘要。');
  const large = files.findIndex((file) => file.size > MAX_REPORT_BYTES);
  if (large >= 0) return fail(`第 ${large + 1} 份报告超过 16 MiB，请选择较小的文件。`);
  const unavailable = '暂时无法处理报告，请重新选择文件或刷新页面。';
  let index = 0;
  let converted = 0;

  // 逐份读取，上一份完成后才分配下一份的缓冲区。整批成功前不开放预览和下载。
  function readNext() {
    if (files.length > 1) fileProgress.value = index;
    $('feedback').textContent = `正在本地处理第 ${index + 1} / ${files.length} 个文件…`;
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
        if (worker === task) fail(`第 ${index + 1} 份文件读取失败，请重新选择报告。`);
      };
      reader.readAsArrayBuffer(files[index]);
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
  fileProgress.max = files.length;
  // 短任务只更新状态，避免取消按钮一闪即逝。单文件无法估算处理时长，使用不定进度。
  progressTimer = setTimeout(() => {
    if (worker === task) progress.hidden = false;
  }, 180);
  task.onmessage = ({ data }) => {
    if (worker !== task) return;
    if (data?.error === 'processing') return fail(unavailable);
    if (data?.error === 'duplicate') return fail(`第 ${index + 1} 份文件的 JSON 含有重复字段，请检查文件。`);
    if (data?.error === 'encoding') return fail(`第 ${index + 1} 份文件无法按 UTF-8 读取，请检查文件编码。`);
    if (data?.error === 'limit') return fail(`第 ${index + 1} 份文件包含超过 30 份摘要，请选择较小的合集。`);
    if (data?.error === 'structure') return fail(`第 ${index + 1} 份报告的 ${STRUCTURE_LIMIT_MESSAGE}`);
    const items = parseSummaryFile(data?.text);
    if (!items) return fail(`第 ${index + 1} 份文件无效，请检查报告格式与大小。摘要、合集和无时间序列上限为 32 KiB。`);
    if (results.length + items.length > MAX_SUMMARIES) {
      return fail(`展开第 ${index + 1} 份文件后摘要总数超过 30 份，请减少文件后重试。`);
    }
    results.push(...items);
    if (data.converted) converted++;
    index++;
    if (index < files.length) return readNext();
    const cancelFocused = document.activeElement === cancelImport;
    stopWorker();
    showResults(results, start);
    const note = converted ? `已脱敏 ${converted} 份完整报告。` : '';
    let status = results.length > 1 ? `共 ${results.length} 份摘要，按导入顺序排列。` : '已载入匿名摘要。';
    if (append) status = `已在末尾追加 ${results.length - start} 份，共 ${results.length} 份。`;
    $('feedback').textContent = note + status;
    if (append || keyboard || cancelFocused) {
      focusAfterImport(results.length > 1 ? preview : $('result-title'), trigger);
    }
  };
  task.onerror = task.onmessageerror = (event) => {
    event.preventDefault();
    if (worker === task) fail(unavailable);
  };
  readNext();
}

bindFileInput(input, $('btn-pick'), (files, keyboard) => readReports(files, { keyboard }));
bindFileInput($('append-files'), $('btn-append'), (files) => readReports(files, { append: true }));

function restorePrevious(prefix = '') {
  const { summaries, index, undo } = previous;
  $('error').textContent = '';
  showResults(summaries, index, undo);
  $('feedback').textContent = prefix + `已恢复上次的 ${summaries.length} 份摘要。`;
  (summaries.length > 1 ? preview : $('btn-csv')).focus();
}

restore.addEventListener('click', () => {
  if (previous && !worker) restorePrevious();
});
cancelImport.addEventListener('click', () => {
  if (!worker || progress.hidden) return;
  if (previous) {
    cancelFilePicker();
    stopWorker();
    restorePrevious('已取消导入，');
    return;
  }
  resetPreview();
  $('feedback').textContent = '已取消导入。';
  $('btn-pick').focus();
});

// 会话管理只交接经过校验的匿名统计。原始报告仅通过文件选择器进入 Worker。
export function importSummaryText(text) {
  const items = parseSummaryFile(text);
  if (!items) {
    $('error').textContent = '会话摘要无效，请返回会话管理重新选择。';
    $('btn-clear').disabled = false;
    return false;
  }
  resetPreview();
  $('btn-clear').disabled = false;
  showResults(items, 0);
  const timing = hasUndatedSummary(items) ? '已省略取样时间。' : '时间为本次取样时间。';
  $('feedback').textContent = `已按勾选顺序载入 ${items.length} 份会话摘要。` + timing;
  return true;
}

preview.addEventListener('change', renderSummary);
hideTime.addEventListener('change', () => {
  cancelTransfer();
  if (summaries.length) renderPreview(preview.selectedIndex);
  else $('btn-clear').disabled = !hideTime.checked && !worker && !previous && !$('error').textContent;
});
$('btn-clear').addEventListener('click', () => {
  clear();
  $('feedback').textContent = '已清空';
  $('btn-pick').focus();
});
function download(filename, text, type = 'application/json') {
  if (!text) {
    $('error').textContent = '未能生成摘要文件，请重新选择报告。';
    return;
  }
  try {
    downloadText(filename, text, type);
    $('error').textContent = '';
  } catch {
    $('error').textContent = '下载失败，请重试。';
  }
}
$('btn-download').addEventListener('click', () => {
  const summary = summaries[preview.selectedIndex];
  if (!summary) return;
  const hidden = hideTime.checked;
  const filename = hidden ? 'jsferret-sequence.json' : exportFileName('', 'summary.json');
  download(filename, exportSummaryFile([summary], { hideTime: hidden }));
});
$('btn-csv').addEventListener('click', () => {
  if (summaries.length) {
    const csv = exportTrendsCSV(summaries, { hideTime: hideTime.checked });
    download('jsferret-summaries.csv', csv, 'text/csv');
  }
});
$('btn-collection').addEventListener('click', () => {
  if (summaries.length < 2) return;
  download(hideTime.checked ? 'jsferret-sequence.json' : 'jsferret-collection.json', summaryText());
});
$('btn-html').addEventListener('click', () => {
  if (summaries.length) download('jsferret-report.html', exportReportHTML(summaries), 'text/html');
});
// 供扩展页和离线工具的显式跳转使用。仅交接通过校验的摘要。
export function summaryText() {
  return exportSummaryFile(summaries, { hideTime: hideTime.checked });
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

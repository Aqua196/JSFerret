import { exportSummaryFile, hasUndatedSummary, inspectSummaryFile, summaryCompleteness } from '../core/summary.js';
import { MAX_TREND_SUMMARIES, mergeTrendFiles, summaryTrend, trendOverview, trendRange } from '../core/trends.js';
import { downloadBlob, downloadText, h } from '../shared/dom.js';
import { bindFileInput, cancelFilePicker } from '../shared/file-input.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { bindMarkdown } from '../shared/markdown-dialog.js';
import { exportTrendMetricCSV, exportTrendsCSV } from '../shared/report-csv.js';
import { exportTrendMetricHTML } from '../shared/report-html.js';
import { overviewPreview } from '../shared/report-markdown.js';
import { REPORT_GROUPS, reportStatus, signedChange, trendDeltaLabel, trendMetricLabel } from '../shared/report-metrics.js';
import { formatReportTime, setDownloadLabel, setTimePrivacy } from '../shared/report-time.js';
import { readReportFiles, reportInputError, trackImport } from '../shared/summary-input.js';
import { createTrendChart } from './chart.js';
import { trendImage } from './image.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const input = $('files');
const hideTime = $('hide-time');
const metric = $('metric');
const baseline = $('baseline');
const metricOverview = $('metric-overview');
const metricList = $('metric-list');
const pick = $('btn-pick');
const progress = $('import-progress');
const cancelImport = $('btn-cancel-import');
const rangeButton = $('btn-range');
const rangePanel = $('range-panel');
const rangeStart = $('range-start');
const rangeEnd = $('range-end');
const threshold = $('filter-threshold');
const completeness = $('filter-completeness');
const chart = createTrendChart($('timeline'));
const saveImage = $('btn-png');
const addOneMore = '再追加一份即可查看趋势。';
let summaries = [];
let pending = null;
let removed = null;
let imageRequest = null;
let rangeScope = new AbortController();
const closeMarkdown = bindMarkdown($('btn-markdown'), {
  title: '区间指标概览', filename: 'jsferret-overview',
  render: () => overviewPreview(selectedSummaries()),
});

for (const [group, label, labels] of REPORT_GROUPS) {
  const options = Object.keys(labels).map((key) => {
    const value = `${group}.${key}`;
    return h('option', { value }, trendMetricLabel(value));
  });
  metric.append(h('optgroup', { label }, options));
}
const metricLabels = new Map(Array.from(metric.options, (option) => [option.value, option.textContent]));

function metricButton({ metric: key, changed, minimum, peak, change: delta, missingCount }) {
  const button = h('button', {
    type: 'button', value: key, 'aria-controls': metric.getAttribute('aria-controls'),
  }, h('strong', {}, metricLabels.get(key)));
  if (peak >= 10000) button.className = 'wide-values';
  if (changed) {
    let endpoints = '较首份 ' + signedChange(delta);
    if (delta === 0) endpoints = '波动后持平';
    if (delta === null) endpoints = '首尾差未知';
    button.append(h('span', {}, '最小 ' + minimum), h('span', {}, '最大 ' + peak), h('span', {}, endpoints));
  } else {
    button.append(h('span', {}, minimum === null ? '全部未知' : '已知值 ' + minimum));
  }
  if (missingCount) button.append(h('span', { class: 'missing' }, `缺 ${missingCount} 份`));
  return button;
}

function renderMetricList(selected) {
  metricOverview.hidden = selected.length < 2;
  if (metricOverview.hidden) {
    metricOverview.open = false;
    $('metric-counts').textContent = '';
    metricList.replaceChildren();
    return;
  }
  const rows = trendOverview(selected, metricLabels.keys());
  const changed = rows.filter((row) => row.changed).length;
  const missing = rows.filter((row) => row.missingCount).length;
  $('metric-counts').textContent = `${changed} 项变化 · ${missing} 项有缺失`;
  metricList.replaceChildren(...rows.map(metricButton));
  if (!rows.length) metricList.append(h('p', {}, `所选区间内的 ${metricLabels.size} 项指标均保持不变。`));
}

function overview(trend, label) {
  if (trend.points.length < 2) return [];
  const fields = [
    [hideTime.checked ? '末份值' : '最新值', trend.latest], ['较首份', signedChange(trend.change)],
    ['最小值', trend.minimum], ['最大值', trend.peak],
    ['已知', `${trend.knownCount} 份`], ['缺失', `${trend.missingCount} 份`],
  ];
  return [
    h('span', { class: 'metric-name' }, label),
    h('dl', { 'aria-label': label + '区间统计' }, fields.map(([name, value]) =>
      h('div', {}, h('dt', {}, name), h('dd', {}, value ?? '—')))),
  ];
}

function row({ summary, value, delta }, index, peak, firstInRange) {
  const ordinal = `第 ${index + 1} 份`;
  const time = hideTime.checked ? '' : formatReportTime(summary.exportedAt);
  const sameTime = !hideTime.checked &&
    [summaries[index - 1], summaries[index + 1]].some((item) => item?.exportedAt === summary.exportedAt);
  return h('tr', {},
    h('th', { scope: 'row' },
      sameTime && h('span', { class: 'ordinal' }, `${index + 1} · `),
      hideTime.checked ? ordinal : h('time', { datetime: summary.exportedAt }, time)),
    h('td', { class: 'threshold' }, CONFIDENCE_TEXT[summary.minConfidence]),
    h('td', { class: 'state' }, reportStatus(summary)),
    h('td', { class: 'quantity' }, h('div', { class: 'measure' },
      value !== null && h('meter', { min: 0, max: peak || 1, value, 'aria-hidden': 'true' }),
      h('span', { class: 'value' }, value ?? '—'),
    )),
    h('td', { class: 'delta', 'data-label': $('delta-title').textContent }, firstInRange ? '首份' : signedChange(delta)),
    h('td', { class: 'action' }, h('button', {
      type: 'button', 'aria-label': `移除${ordinal}摘要` + (time ? '，' + time : ''),
      onclick(event) {
        if (event.detail <= 1) remove(index);
      },
    }, '移除')),
  );
}

function showRangePanel(open) {
  rangePanel.hidden = !open;
  rangeButton.setAttribute('aria-expanded', String(open));
}

function resetRange(start = 0, end = summaries.length - 1) {
  const hidden = setTimePrivacy(hideTime, hasUndatedSummary(summaries));
  const available = summaries.length >= 3;
  if (!summaries.length) clearFilters();
  for (const select of [rangeStart, rangeEnd]) {
    select.parentElement.hidden = !available;
    select.replaceChildren();
    if (!available) continue;
    select.append(...summaries.map((summary, index) => {
      // 序号放在开头，便于键盘输入数字定位。
      const label = hidden ? `${index + 1} / ${summaries.length}` : `${index + 1} · ${formatReportTime(summary.exportedAt)}`;
      return h('option', { value: index + 1 }, label);
    }));
  }
  rangeStart.selectedIndex = start;
  rangeEnd.selectedIndex = end;
}

function clearFilters() {
  threshold.value = '';
  completeness.value = '';
}

function rangeRestricted() {
  return summaries.length >= 3 && (rangeStart.selectedIndex > 0 || rangeEnd.selectedIndex < summaries.length - 1);
}

function selectedSummaries() {
  const range = rangeRestricted() ? trendRange(summaries, rangeStart.selectedIndex, rangeEnd.selectedIndex) : summaries;
  return range.filter((summary) =>
    (!threshold.value || summary.minConfidence === threshold.value) &&
    (!completeness.value || summaryCompleteness(summary) === completeness.value));
}

export function summaryText(selected = selectedSummaries()) {
  if (pending || !selected.length) return null;
  return exportSummaryFile(selected, { hideTime: hideTime.checked });
}

export function summarySignal() {
  return rangeScope.signal;
}

function cancelTransfer() {
  rangeScope.abort();
  rangeScope = new AbortController();
}

function controls(selected = selectedSummaries()) {
  cancelImage();
  closeMarkdown();
  pick.disabled = !!pending || summaries.length === MAX_TREND_SUMMARIES;
  pick.textContent = summaries.length ? '追加文件' : '选择 JSON 文件';
  $('btn-clear').disabled = !pending && !summaries.length && !removed && !hideTime.checked && !$('error').textContent;
  $('undo-removal').hidden = !removed;
  $('removed-summary').textContent = removed ? `已移除第 ${removed.index + 1} 份摘要` : '';
  $('btn-undo').disabled = !!pending || !removed;
  const disabled = !!pending || selected.length < 2;
  $('btn-compare').hidden = disabled;
  $('btn-redact').hidden = !!pending || !selected.length;
  $('btn-redact').textContent = selected.length === 1 ? '预览与打印' : '整理与打印';
  $('baseline-control').hidden = selected.length < 2;
  $('exports').hidden = selected.length < 2;
  $('btn-csv').disabled = disabled;
  $('btn-html').disabled = disabled;
  $('btn-markdown').disabled = disabled;
  $('btn-metric-csv').disabled = disabled;
  $('btn-collection').disabled = disabled;
  const jsonLabel = hideTime.checked ? '下载序列 JSON' : '下载合集 JSON';
  setDownloadLabel($('btn-collection'), jsonLabel, hideTime.checked);
  setDownloadLabel($('btn-csv'), '全指标 CSV', hideTime.checked);
  $('btn-print').disabled = disabled;
  $('timeline').inert = !!pending;
}

function renderRange(count) {
  const restricted = rangeRestricted();
  const filters = [];
  if (threshold.value) filters.push('最低置信度为' + CONFIDENCE_TEXT[threshold.value]);
  if (completeness.value) filters.push(completeness.selectedOptions[0].textContent);
  const filtered = restricted || filters.length > 0;
  // 删除后即使不足三份也保留筛选入口，直到用户清除筛选。
  rangeButton.hidden = summaries.length < 3 && !filtered;
  if (rangeButton.hidden) showRangePanel(false);
  for (const option of rangeStart.options) option.disabled = option.index >= rangeEnd.selectedIndex;
  for (const option of rangeEnd.options) option.disabled = option.index <= rangeStart.selectedIndex;
  $('btn-range-clear').disabled = !filtered;
  rangeButton.classList.toggle('filtered', filtered);
  const actions = input.disabled ? '打印和转交' : '下载、打印和转交';
  const total = `共 ${summaries.length} 份摘要`;
  const bounds = `第 ${rangeStart.value} 至 ${rangeEnd.value} 份`;
  let rangeNote = restricted ? `${total}，${actions}仅包含${bounds}。` : '';
  let printNote = restricted ? `${total}，取${bounds}。` : '';
  if (filters.length) {
    const scope = restricted ? bounds : `全部 ${summaries.length} 份`;
    rangeNote = `${scope}中，符合“${filters.join('、')}”的有 ${count} 份。`;
    printNote = (restricted ? total + '，' : '') + rangeNote;
    rangeNote += count >= 2 ? `${actions}只包含筛选结果。` : '请调整筛选条件，至少需要 2 份才能查看趋势。';
  }
  if (count >= 2 && baseline.value === 'first') {
    if (filtered) rangeNote += '差值以当前结果的首份为基准。';
    printNote += '差值以表中首份摘要为基准。';
  } else if (count >= 2 && filters.length) {
    rangeNote += '差值按显示顺序计算。';
    printNote += '“较上一份”按表中相邻两份计算。';
  }
  if (filtered && count >= 2 && hideTime.checked) {
    rangeNote += input.disabled ? '转交从 1 开始编号，趋势打印保留原序号。'
      : '下载和转交从 1 开始编号，趋势打印保留原序号。';
  }
  if ($('range-note').textContent !== rangeNote) $('range-note').textContent = rangeNote;
  $('print-range').textContent = count >= 2 ? printNote : '';
}

function render() {
  cancelTransfer();
  const selected = selectedSummaries();
  controls(selected);
  renderRange(selected.length);
  $('results').hidden = !selected.length;
  $('timeline').hidden = !summaries.length;
  $('source-title').textContent = hideTime.checked ? '按序号查看统计变化' : '按时间查看统计变化';
  $('record-title').textContent = hideTime.checked ? '摘要序号' : '导出时间';
  $('timeline-title').textContent = `${hideTime.checked ? '摘要序列' : '时间线'}（${selected.length} 份）`;
  renderMetricList(selected);
  renderMetric(selected);
}

function renderMetric(selected) {
  cancelImage();
  $('export-error').textContent = '';
  $('png-error').textContent = '';
  for (const button of metricList.querySelectorAll('button')) {
    if (button.value === metric.value) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  const label = metric.selectedOptions[0].textContent;
  $('metric-title').textContent = label;
  $('delta-title').textContent = trendDeltaLabel(baseline.value);
  const trend = summaryTrend(selected, metric.value, { baseline: baseline.value });
  $('overview').replaceChildren(...overview(trend, label));
  const warnings = [];
  if (trend.thresholdMismatch) warnings.push('最低置信度不同，发现数量的变化可能来自筛选条件。');
  if (trend.incompleteCount) warnings.push(`有 ${trend.incompleteCount} 份摘要的结果不完整。`);
  if (trend.unknownCompletenessCount) warnings.push(`有 ${trend.unknownCompletenessCount} 份旧版摘要的完整性未知。`);
  if (trend.missingCount) warnings.push('旧版摘要缺少此指标。最小值和最大值只统计已知计数，缺失计数及相关差值用「—」表示。');
  if (baseline.value === 'first' && selected.length >= 2 && trend.points[0].value === null) {
    warnings.push('区间首份缺少此指标，所有“较首份”差值均未知。');
  }
  $('warnings').hidden = !warnings.length;
  $('warnings').textContent = warnings.join(' ');
  // 统一数字栏宽度，避免不同位数挤压条形图、改变计数比例。
  const digits = String(trend.peak ?? 0).length;
  $('overview').classList.toggle('wide-values', digits > 8);
  $('points').style.setProperty('--value-width', Math.max(3, digits) + 'ch');
  $('points').classList.toggle('wide-values', digits > 6);
  // 区间内的编号可能不连续。始终引用原摘要，时间相同或计数相同也能选中正确的一份。
  const ordinals = selected.map((summary) => summaries.indexOf(summary) + 1);
  $('points').replaceChildren(...trend.points.map((point, index) =>
    row(point, ordinals[index] - 1, trend.peak, index === 0)));
  chart.render(trend, label, ordinals, hideTime.checked);
  saveImage.disabled = input.disabled || $('trend-inspector').hidden;
}

export function clear() {
  cancelFilePicker();
  stopImport();
  removed = null;
  summaries = [];
  input.value = '';
  hideTime.checked = false;
  metric.selectedIndex = 0;
  baseline.value = 'previous';
  $('error').textContent = '';
  $('feedback').textContent = '';
  resetRange();
  render();
}

function moreSummariesHint() {
  if (summaries.length >= 2) return '';
  if (input.disabled) return '点击“重置示例”恢复全部摘要。';
  return summaries.length === 1 ? addOneMore : '';
}

function remove(index) {
  const filtered = rangeRestricted();
  // 只在本页保留最近移除的一份，按原下标插回，避免同一时刻的摘要重排。
  const [summary] = summaries.splice(index, 1);
  removed = {
    index, summary, restorePoint: chart.rememberPoint(),
    threshold: threshold.value, completeness: completeness.value,
    start: rangeStart.selectedIndex, end: rangeEnd.selectedIndex, expanded: !rangePanel.hidden,
  };
  $('error').textContent = '';
  const remaining = summaries.length ? `还剩 ${summaries.length} 份摘要。` : '已移除最后一份摘要。';
  const range = filtered ? allShown() : '';
  $('feedback').textContent = remaining + range + moreSummariesHint() + '可撤销上次移除。';
  resetRange();
  render();
  const selected = selectedSummaries();
  const nextIndex = selected.findIndex((entry) => summaries.indexOf(entry) >= index);
  const next = $('points').rows[nextIndex < 0 ? selected.length - 1 : nextIndex];
  (next?.querySelector('button') ?? $('btn-undo')).focus();
}

function undoRemoval() {
  if (!removed || pending) return;
  const { index, summary, start, end, expanded, restorePoint } = removed;
  threshold.value = removed.threshold;
  completeness.value = removed.completeness;
  removed = null;
  summaries.splice(index, 0, summary);
  resetRange(start, end);
  showRangePanel(expanded);
  restorePoint();
  $('error').textContent = '';
  $('feedback').textContent = `已恢复第 ${index + 1} 份摘要。` + moreSummariesHint();
  render();
  $('points').rows[selectedSummaries().indexOf(summary)].querySelector('button').focus();
}

function stopImport() {
  pending?.abort();
  pending = null;
}

async function importFiles(selected, keyboard = false) {
  if (pending) return;
  const restoreFocus = keyboard || document.activeElement === pick;
  cancelTransfer();
  const request = new AbortController();
  pending = request;
  $('error').textContent = '';
  controls();
  const result = await readReportFiles(selected, {
    signal: request.signal,
    capacity: MAX_TREND_SUMMARIES - summaries.length,
    onProgress: trackImport(page, request.signal),
  });
  if (pending !== request || !result) return;
  const focused = document.activeElement;
  stopImport();
  applyImport(result.error ? result : mergeTrendFiles(summaries, [result]), result.converted);
  if (focused === cancelImport || (restoreFocus && (focused === document.body || focused === pick))) {
    (pick.disabled ? metric : pick).focus();
  }
}

export function importSummaryText(text) {
  if (pending) return false;
  return applyImport(mergeTrendFiles(summaries, [inspectSummaryFile(text)]));
}

function allShown() {
  if (threshold.value || completeness.value) return '已重置起止范围，保留筛选条件。';
  return hideTime.checked ? '已显示全部摘要。' : '已恢复全部时间范围。';
}

function applyImport(result, converted = 0) {
  if (result.error) {
    $('feedback').textContent = retainedHint();
    $('error').textContent = `本批未导入。第 ${result.fileNumber} 个文件${reportInputError(result.error)}`;
    controls();
    return false;
  }
  const added = result.summaries.length - summaries.length;
  const filtered = rangeRestricted();
  if (!summaries.length) {
    metric.selectedIndex = 0;
    baseline.value = 'previous';
  }
  removed = null;
  summaries = result.summaries;
  $('error').textContent = '';
  const note = converted ? `已脱敏 ${converted} 份完整报告。` : '';
  $('feedback').textContent = note + `已导入 ${added} 份摘要。`;
  if (summaries.length === 1) $('feedback').textContent += addOneMore;
  resetRange();
  if (filtered) $('feedback').textContent += allShown();
  render();
  return true;
}

function retainedHint() {
  return summaries.length ? `已保留 ${summaries.length} 份摘要。` + moreSummariesHint() : '';
}

bindFileInput(input, pick, importFiles);
cancelImport.addEventListener('click', () => {
  if (!pending || progress.hidden) return;
  stopImport();
  $('feedback').textContent = '已取消导入。' + retainedHint();
  controls();
  pick.focus();
});
hideTime.addEventListener('change', () => {
  resetRange(rangeStart.selectedIndex, rangeEnd.selectedIndex);
  render();
});
$('btn-undo').addEventListener('click', undoRemoval);
document.addEventListener('keydown', (event) => {
  if (!page.isConnected) return;
  if (!removed || pending || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
  event.preventDefault();
  undoRemoval();
});
metric.addEventListener('change', () => renderMetric(selectedSummaries()));
baseline.addEventListener('change', () => {
  const selected = selectedSummaries();
  renderRange(selected.length);
  renderMetric(selected);
});
metricList.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  metric.value = button.value;
  metricOverview.open = false;
  renderMetric(selectedSummaries());
  // 展开范围或提示过多时，直接定位到统计和图表，保留用户原有的范围操作。
  const detail = $('trend-chart').hidden ? $('points').rows[0] : $('trend-chart');
  const fits = detail.getBoundingClientRect().bottom - metric.getBoundingClientRect().top + 12 <= innerHeight;
  const target = fits ? metric : $('overview');
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
});
rangeButton.addEventListener('click', () => showRangePanel(rangePanel.hidden));
rangePanel.addEventListener('change', () => {
  $('feedback').textContent = '';
  render();
  if (rangeButton.hidden) metric.focus();
});
$('btn-range-clear').addEventListener('click', () => {
  clearFilters();
  resetRange();
  render();
  $('feedback').textContent = `已显示全部 ${summaries.length} 份摘要。`;
  (rangeButton.hidden ? metric : rangeStart).focus();
});
$('btn-clear').addEventListener('click', () => {
  clear();
  pick.focus();
  $('feedback').textContent = '已清空摘要';
});
function download(filename, type, serialize) {
  const selected = selectedSummaries();
  if (pending || selected.length < 2) return;
  const error = $('export-error');
  error.textContent = '';
  try {
    const text = serialize(selected);
    if (!text) throw new Error();
    downloadText(filename, text, type);
  } catch {
    error.textContent = '文件下载失败，请重试。';
    if ($('exports').contains(document.activeElement)) error.scrollIntoView({ block: 'nearest' });
  }
}
$('btn-collection').addEventListener('click', () => {
  const filename = hideTime.checked ? 'jsferret-sequence.json' : 'jsferret-collection.json';
  download(filename, 'application/json', summaryText);
});
$('btn-csv').addEventListener('click', () => {
  download('jsferret-trends.csv', 'text/csv', (selected) => exportTrendsCSV(selected, { hideTime: hideTime.checked }));
});
$('btn-metric-csv').addEventListener('click', () => {
  download('jsferret-trend-metric.csv', 'text/csv', (selected) =>
    exportTrendMetricCSV(selected, metric.value, { baseline: baseline.value }));
});
$('btn-html').addEventListener('click', () => {
  download('jsferret-trend-metric.html', 'text/html', (selected) =>
    exportTrendMetricHTML(selected, metric.value, { baseline: baseline.value }));
});

function cancelImage() {
  imageRequest = null;
  saveImage.removeAttribute('aria-disabled');
}

saveImage.addEventListener('click', async () => {
  if (pending || imageRequest || input.disabled || saveImage.disabled) return;
  const error = $('png-error');
  error.textContent = '';
  const request = trendImage(selectedSummaries(), metric.value, baseline.value);
  imageRequest = request;
  saveImage.setAttribute('aria-disabled', 'true');
  try {
    const blob = await request;
    // 清空、改选指标、变更基准或范围时舍弃仍在编码的旧图。
    if (request !== imageRequest) return;
    if (!blob) throw new Error();
    downloadBlob('jsferret-trend.png', blob);
  } catch {
    if (request !== imageRequest) return;
    error.textContent = '图表保存失败，请重试或下载当前指标 HTML。';
    if (document.activeElement === saveImage) error.scrollIntoView({ block: 'nearest' });
  } finally {
    if (request === imageRequest) cancelImage();
  }
});
$('btn-print').addEventListener('click', () => {
  if (!$('btn-print').disabled) window.print();
});
window.addEventListener('pagehide', clear);

import { CATEGORY_LABELS } from '../core/findings.js';
import { exportSummaryCollection, SUMMARY_MAX_BYTES } from '../core/summary.js';
import { appendSummaries, MAX_TREND_SUMMARIES, summaryTrend, trendOverview, trendRange } from '../core/trends.js';
import { downloadText, h } from '../shared/dom.js';
import { bindFileInput } from '../shared/file-input.js';
import { CONFIDENCE_TEXT, FILE_STATUS_TEXT } from '../shared/format.js';
import { exportTrendsCSV, LOSS_LABELS, reportStatus } from '../shared/report-csv.js';
import { formatReportTime } from '../shared/report-time.js';
import { createTrendChart } from './chart.js';

const page = document.querySelector('main');
const $ = (id) => page.querySelector('#' + id);
const input = $('files');
const metric = $('metric');
const metricOverview = $('metric-overview');
const metricList = $('metric-list');
const pick = $('btn-pick');
const rangeButton = $('btn-range');
const rangePanel = $('range-panel');
const rangeStart = $('range-start');
const rangeEnd = $('range-end');
const plotTrend = createTrendChart($('results'));
let summaries = [];
let pending = null;
let removed = null;
let rangeScope = new AbortController();

function metricGroup(group, label, labels, suffix = '') {
  return h('optgroup', { label }, Object.entries(labels).map(([key, text]) =>
    h('option', { value: `${group}.${key}` }, text + suffix)));
}

metric.append(
  metricGroup('counts', '发现类别', { total: '发现总数', ...CATEGORY_LABELS }),
  metricGroup('confidence', '置信度', CONFIDENCE_TEXT, '置信度发现'),
  metricGroup('files', '文件状态', { total: '文件总数', ...FILE_STATUS_TEXT }),
  metricGroup('losses', '截断与丢弃', LOSS_LABELS),
);
const metricLabels = new Map(Array.from(metric.options, (option) => {
  const status = option.value.startsWith('files.') && option.value !== 'files.total';
  return [option.value, (status ? '文件 · ' : '') + option.textContent];
}));

function change(value) {
  if (value === null) return '—';
  return value > 0 ? '+' + value : String(value);
}

function metricButton({ metric: key, changed, minimum, peak, change: delta, missingCount }) {
  const button = h('button', {
    type: 'button', value: key, 'aria-controls': metric.getAttribute('aria-controls'),
  }, h('strong', {}, metricLabels.get(key)));
  if (peak >= 10000) button.className = 'wide-values';
  if (changed) {
    let endpoints = '较首份 ' + change(delta);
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
    ['最新值', trend.latest], ['较首份', change(trend.change)],
    ['最小值', trend.minimum], ['最大值', trend.peak],
    ['已知', `${trend.knownCount} 份`], ['缺失', `${trend.missingCount} 份`],
  ];
  return [
    h('span', { class: 'print-metric' }, label),
    h('dl', { 'aria-label': label + '区间统计' }, fields.map(([name, value]) =>
      h('div', {}, h('dt', {}, name), h('dd', {}, value ?? '—')))),
  ];
}

function row({ summary, value, delta }, index, peak) {
  const time = formatReportTime(summary.exportedAt);
  const sameTime = [summaries[index - 1], summaries[index + 1]].some((item) => item?.exportedAt === summary.exportedAt);
  return h('tr', {},
    h('th', { scope: 'row' },
      sameTime && h('span', { class: 'ordinal' }, `${index + 1} · `),
      h('time', { datetime: summary.exportedAt }, time)),
    h('td', { class: 'threshold' }, CONFIDENCE_TEXT[summary.minConfidence]),
    h('td', { class: 'state' }, reportStatus(summary)),
    h('td', { class: 'quantity' }, h('div', { class: 'measure' },
      value !== null && h('meter', { min: 0, max: peak || 1, value, 'aria-hidden': 'true' }),
      h('span', { class: 'value' }, value ?? '—'),
    )),
    h('td', { class: 'delta' }, change(delta)),
    h('td', { class: 'action' }, h('button', {
      type: 'button', 'aria-label': `移除第 ${index + 1} 份摘要，${time}`,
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

function resetRange() {
  const available = summaries.length >= 3;
  rangeButton.hidden = !available;
  if (!available) showRangePanel(false);
  for (const select of [rangeStart, rangeEnd]) {
    select.replaceChildren();
    if (!available) continue;
    select.append(...summaries.map((summary, index) =>
      h('option', { value: index + 1 }, `${index + 1} · ${formatReportTime(summary.exportedAt)}`)));
  }
  rangeEnd.selectedIndex = rangeEnd.options.length - 1;
}

function selectedSummaries() {
  if (summaries.length < 3) return summaries;
  return trendRange(summaries, rangeStart.selectedIndex, rangeEnd.selectedIndex);
}

export function summaryText() {
  return pending ? null : exportSummaryCollection(selectedSummaries());
}

export function summarySignal() {
  return rangeScope.signal;
}

function controls(selected = selectedSummaries()) {
  pick.disabled = !!pending || summaries.length === MAX_TREND_SUMMARIES;
  pick.textContent = summaries.length ? '追加摘要' : '导入摘要';
  $('btn-clear').disabled = !pending && !summaries.length && !removed && !$('error').textContent;
  $('undo-removal').hidden = !removed;
  $('removed-summary').textContent = removed ? `已移除第 ${removed.index + 1} 份摘要` : '';
  $('btn-undo').disabled = !!pending || !removed;
  const disabled = !!pending || selected.length < 2;
  $('btn-compare').hidden = disabled;
  $('btn-csv').disabled = disabled;
  $('btn-collection').disabled = disabled;
  $('btn-print').disabled = disabled;
  $('timeline').inert = !!pending;
}

function render() {
  rangeScope.abort();
  rangeScope = new AbortController();
  const selected = selectedSummaries();
  controls(selected);
  const filtered = selected.length < summaries.length;
  for (const option of rangeStart.options) option.disabled = option.index >= rangeEnd.selectedIndex;
  for (const option of rangeEnd.options) option.disabled = option.index <= rangeStart.selectedIndex;
  $('btn-range-clear').disabled = !filtered;
  rangeButton.classList.toggle('filtered', filtered);
  const rangeNote = filtered
    ? `共 ${summaries.length} 份摘要，下载和打印仅包含第 ${rangeStart.value} 至 ${rangeEnd.value} 份。` : '';
  if ($('range-note').textContent !== rangeNote) $('range-note').textContent = rangeNote;
  $('timeline').hidden = !summaries.length;
  $('timeline-title').textContent = `时间线（${selected.length} 份）`;
  renderMetricList(selected);
  renderMetric(selected);
}

function renderMetric(selected) {
  for (const button of metricList.querySelectorAll('button')) {
    if (button.value === metric.value) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  const label = metric.selectedOptions[0].textContent;
  $('metric-title').textContent = label;
  const trend = summaryTrend(selected, metric.value);
  $('overview').replaceChildren(...overview(trend, label));
  const warnings = [];
  if (trend.thresholdMismatch) warnings.push('最低置信度不同，发现数量的变化可能来自筛选条件。');
  if (trend.incompleteCount) warnings.push(`有 ${trend.incompleteCount} 份摘要的结果不完整。`);
  if (trend.unknownCompletenessCount) warnings.push(`有 ${trend.unknownCompletenessCount} 份旧版摘要的完整性未知。`);
  if (trend.missingCount) warnings.push('旧版摘要缺少此指标。最小值和最大值只统计已知计数，缺失计数及相关差值用「—」表示。');
  $('warnings').hidden = !warnings.length;
  $('warnings').textContent = warnings.join(' ');
  // 统一数字栏宽度，避免不同位数挤压条形图、改变计数比例。
  const digits = String(trend.peak ?? 0).length;
  $('overview').classList.toggle('wide-values', digits > 8);
  $('points').style.setProperty('--value-width', Math.max(3, digits) + 'ch');
  $('points').classList.toggle('wide-values', digits > 6);
  const offset = Math.max(0, rangeStart.selectedIndex);
  $('points').replaceChildren(...trend.points.map((point, index) => row(point, offset + index, trend.peak)));
  plotTrend(trend, label);
}

export function clear() {
  pending = null;
  removed = null;
  summaries = [];
  input.value = '';
  metric.selectedIndex = 0;
  $('error').textContent = '';
  $('feedback').textContent = '';
  resetRange();
  render();
}

function remove(index) {
  const filtered = selectedSummaries().length < summaries.length;
  // 只在本页保留最近移除的一份，按原下标插回，避免同一时刻的摘要重排。
  const [summary] = summaries.splice(index, 1);
  removed = {
    index, summary,
    start: rangeStart.selectedIndex, end: rangeEnd.selectedIndex, expanded: !rangePanel.hidden,
  };
  $('error').textContent = '';
  const remaining = summaries.length ? `还剩 ${summaries.length} 份摘要。` : '已移除最后一份摘要。';
  const range = filtered ? '已恢复全部时间范围。' : '';
  $('feedback').textContent = remaining + range + '可撤销上次移除。';
  resetRange();
  render();
  const next = $('points').rows[Math.min(index, summaries.length - 1)];
  (next?.querySelector('button') ?? $('btn-undo')).focus();
}

function undoRemoval() {
  if (!removed || pending) return;
  const { index, summary, start, end, expanded } = removed;
  removed = null;
  summaries.splice(index, 0, summary);
  resetRange();
  rangeStart.selectedIndex = start;
  rangeEnd.selectedIndex = end;
  showRangePanel(expanded);
  $('error').textContent = '';
  $('feedback').textContent = `已恢复第 ${index + 1} 份摘要。` + (summaries.length === 1 ? '请追加摘要以查看趋势。' : '');
  render();
  $('points').rows[index - Math.max(0, start)].querySelector('button').focus();
}

async function readTexts(files) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    return await Promise.all(files.map(async (file) => decoder.decode(await file.arrayBuffer())));
  } catch {
    return null;
  }
}

async function importFiles(selected) {
  const count = selected.length + summaries.length;
  const files = count <= MAX_TREND_SUMMARIES ? Array.from(selected, (file) => file.slice()) : [];
  $('feedback').textContent = '';
  $('error').textContent = '';
  pending = null;
  if (count > MAX_TREND_SUMMARIES) {
    $('error').textContent = '请将摘要总数保持在 2 至 30 份之间。';
  } else if (files.some((file) => file.size > SUMMARY_MAX_BYTES)) {
    $('error').textContent = '有文件超过 32 KiB，请重新选择本批摘要。';
  }
  if ($('error').textContent) {
    controls();
    return;
  }

  // 多次导入、清空或离开后，旧批次的读取结果失效。
  const restoreFocus = document.activeElement === pick;
  pending = files;
  $('feedback').textContent = '正在本地读取摘要…';
  controls();
  const texts = await readTexts(files);
  if (pending !== files) return;
  pending = null;
  applyTexts(texts);
  if (restoreFocus && (document.activeElement === document.body || document.activeElement === pick)) {
    (pick.disabled ? metric : pick).focus();
  }
}

export function importSummaryText(text) {
  applyTexts([text]);
}

function applyTexts(texts) {
  const result = texts && appendSummaries(summaries, texts);
  if (result) {
    const added = result.length - summaries.length;
    const filtered = selectedSummaries().length < summaries.length;
    if (!summaries.length) metric.selectedIndex = 0;
    removed = null;
    summaries = result;
    $('feedback').textContent = `已导入 ${added} 份摘要`;
    if (filtered) $('feedback').textContent += '，已恢复全部时间范围。';
    resetRange();
    render();
  } else {
    $('feedback').textContent = '';
    $('error').textContent = '本批导入失败，请选择 JSFerret 摘要或合集 JSON，并将摘要总数保持在 2 至 30 份之间。';
    controls();
  }
}

bindFileInput(input, pick, importFiles);
$('btn-undo').addEventListener('click', undoRemoval);
page.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.repeat && event.target.closest('#points button, #btn-undo')) {
    event.preventDefault();
    return;
  }
  if (!removed || pending || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
  event.preventDefault();
  undoRemoval();
});
metric.addEventListener('change', () => renderMetric(selectedSummaries()));
metricList.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  metric.value = button.value;
  metricOverview.open = false;
  renderMetric(selectedSummaries());
  metric.focus({ preventScroll: true });
  metric.scrollIntoView({ block: 'start' });
});
rangeButton.addEventListener('click', () => showRangePanel(rangePanel.hidden));
rangePanel.addEventListener('change', () => {
  $('feedback').textContent = '';
  render();
});
$('btn-range-clear').addEventListener('click', () => {
  resetRange();
  render();
  $('feedback').textContent = `已显示全部 ${summaries.length} 份摘要。`;
  rangeStart.focus();
});
$('btn-clear').addEventListener('click', () => {
  clear();
  pick.focus();
  $('feedback').textContent = '已清空摘要';
});
function download(collection) {
  const selected = selectedSummaries();
  if (pending || selected.length < 2) return;
  try {
    if (collection) {
      const text = summaryText();
      if (!text) throw new Error();
      downloadText('jsferret-collection.json', text, 'application/json');
    } else {
      downloadText('jsferret-trends.csv', exportTrendsCSV(selected), 'text/csv');
    }
    $('error').textContent = '';
  } catch {
    $('error').textContent = '下载失败，请重试。';
  }
}
$('btn-collection').addEventListener('click', () => download(true));
$('btn-csv').addEventListener('click', () => download(false));
$('btn-print').addEventListener('click', () => {
  if (!$('btn-print').disabled) window.print();
});
window.addEventListener('pagehide', clear);

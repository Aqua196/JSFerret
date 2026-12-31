import { compareSummaries, summaryMetrics, validatedUndatedSummaries } from '../core/summary.js';
import { trendOverview } from '../core/trends.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_METRICS, reportStatus, signedChange, trendMetricLabel } from './report-metrics.js';

const metrics = REPORT_METRICS.map(({ group, key, heading }) => ({ group, key, heading, metric: group + '.' + key }));
const metricIds = metrics.map(({ metric }) => metric);
const mismatch = '最低置信度不同，筛选范围可能影响计数。';
const unknown = '「—」表示计数或差值未知。';
const knownRange = '最小值和最大值仅统计已知计数。';

// 所有列仅来自固定标题或经校验的数值。首列左对齐，后面的数值列右对齐。
function table(headings, rows) {
  const alignment = headings.map((_, index) => index ? '---:' : ':---');
  return [headings, alignment, ...rows].map((cells) =>
    '| ' + cells.map((cell) => cell ?? '—').join(' | ') + ' |').join('\n');
}

function describe(item) {
  return '最低置信度为' + CONFIDENCE_TEXT[item.minConfidence] + ' · ' + reportStatus(item);
}

// 从已校验的当前视图中挑选行。复用原有顺序，避免不同筛选条件下补回未显示的指标。
export function selectPreviewRows(report, include) {
  const rows = report.rows.filter(include);
  if (!rows.length) return null;
  if (rows.length === report.rows.length) return report;
  return { ...report, rows, notes: [...report.notes, `仅列出所选的 ${rows.length} 项指标。`] };
}

// 先按视图规则确定可见指标，再按稳定的 ID 选择。概览和统计表可以使用不同的显示标题。
function selectMetrics(report, visible, includeMetrics) {
  if (includeMetrics === undefined) return report;
  const selected = new Set(includeMetrics);
  return selectPreviewRows(report, (_, index) => selected.has(visible[index].metric));
}

// 缺失值说明也只依据本次要分享的行。概览最后一列统计中间可能缺失的份数。
export function previewNotes({ notes, rows, overview }) {
  const result = [...notes];
  if (overview && rows.some((row) => row.at(-1) > 0)) result.push(knownRange);
  if (rows.some((row) => row.includes(null) || row.includes('—'))) result.push(unknown);
  return result;
}

// 页面与下载共用同一份显示数据。Markdown 源文只从固定格式生成，预览不需要解析外部标记。
export function markdownText(report) {
  if (!report) return null;
  const { title, details, headings, rows } = report;
  const metadata = details.length === 1 ? details[0] : details.map((line) => '- ' + line).join('\n');
  const lines = ['## ' + title, metadata, ...previewNotes(report)];
  if (rows.length) lines.push(table(headings, rows));
  return lines.join('\n\n') + '\n';
}

// 数值表排在最前，说明排在空行之后，粘贴后可直接框选数字。每行保持相同列数。
// 只接收下方经校验的预览模型，表头和说明均为固定文案。
export function spreadsheetText(report) {
  if (!report) return null;
  const { title, details, headings, rows } = report;
  const lines = [headings];
  for (const [label, ...values] of rows) {
    const cells = values.map((value) => {
      if (value === null || value === '—') return '';
      return String(value).replace(/^\+/, '');
    });
    lines.push([label, ...cells]);
  }
  lines.push([''], ['报告', title]);
  for (const line of details) lines.push(['摘要', line]);
  for (const note of previewNotes(report)) {
    lines.push(['说明', note === unknown ? '空白数值表示计数或差值未知。' : note]);
  }
  return '\uFEFF' + lines.map((line) =>
    line.join('\t') + '\t'.repeat(headings.length - line.length)).join('\r\n') + '\r\n';
}

export function summaryPreview(summary, { includeMetrics } = {}) {
  const items = validatedUndatedSummaries([summary]);
  if (!items) return null;
  const [item] = items;
  const values = summaryMetrics(item);
  return selectMetrics({
    title: 'JSFerret 匿名统计摘要',
    details: [describe(item)],
    notes: [],
    headings: ['指标', '数量'],
    rows: metrics.map(({ heading, group, key }) => [heading, values[group][key]]),
  }, metrics, includeMetrics);
}

export function comparisonPreview(a, b, { changesOnly = false, includeMetrics } = {}) {
  const items = validatedUndatedSummaries([a, b]);
  if (!items) return null;
  const [left, right] = items;
  const diff = compareSummaries(left, right);
  const notes = [];
  if (diff.thresholdMismatch) notes.push(mismatch);
  const visible = changesOnly ? metrics.filter(({ group, key }) => diff[group][key].delta !== 0) : metrics;
  if (changesOnly && visible.length) notes.push('仅列出有变化或未知的指标。');
  if (!visible.length) notes.push('全部指标均无变化。');
  return selectMetrics({
    title: 'JSFerret 匿名摘要对比',
    details: ['基准 A · ' + describe(left), '对比 B · ' + describe(right)],
    notes,
    headings: ['指标', '基准 A', '对比 B', '差值（B − A）'],
    rows: visible.map(({ heading, group, key }) => {
      const item = diff[group][key];
      return [heading, item.a, item.b, signedChange(item.delta)];
    }),
  }, visible, includeMetrics);
}

function distribution(labels) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return Array.from(counts, ([label, count]) => label + ' ' + count + ' 份').join('，');
}

/** 概览只接受当前筛选结果，避免引用被排除的摘要及原序号。 */
export function overviewPreview(summaries, { includeMetrics } = {}) {
  const items = validatedUndatedSummaries(summaries);
  if (!items || items.length < 2) return null;
  const thresholds = items.map((item) => CONFIDENCE_TEXT[item.minConfidence]);
  const notes = [];
  if (new Set(thresholds).size > 1) notes.push(mismatch);
  const rows = trendOverview(items, metricIds);
  if (rows.length) {
    notes.push('列出区间内有波动或缺失的指标，包括首尾持平的波动。');
  } else {
    notes.push('区间内的 ' + metricIds.length + ' 项指标均保持不变。');
  }
  return selectMetrics({
    title: 'JSFerret 指标概览 · ' + items.length + ' 份摘要',
    overview: true,
    details: [
      '最低置信度 · ' + distribution(thresholds),
      '报告状态 · ' + distribution(items.map(reportStatus)),
    ],
    notes,
    headings: ['指标', '最小值', '最大值', '末份值', '末份较首份', '缺失份数'],
    rows: rows.map(({ metric, minimum, peak, latest, change, missingCount }) =>
      [trendMetricLabel(metric), minimum, peak, latest, signedChange(change), missingCount]),
  }, rows, includeMetrics);
}

export function exportSummaryMarkdown(summary, options) {
  return markdownText(summaryPreview(summary, options));
}

export function exportComparisonMarkdown(a, b, options) {
  return markdownText(comparisonPreview(a, b, options));
}

export function exportOverviewMarkdown(summaries, options) {
  return markdownText(overviewPreview(summaries, options));
}

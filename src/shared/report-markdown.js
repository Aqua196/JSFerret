import { compareSummaries, summaryMetrics, validatedUndatedSummaries } from '../core/summary.js';
import { trendOverview } from '../core/trends.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_METRICS, reportStatus, signedChange, trendMetricLabel } from './report-metrics.js';

const metricIds = REPORT_METRICS.map(({ group, key }) => group + '.' + key);
const mismatch = '最低置信度不同，筛选范围可能影响计数。';
const unknown = '「—」表示计数或差值未知。';

// 所有列仅来自固定标题或经校验的数值。首列左对齐，后面的数值列右对齐。
function table(headings, rows) {
  const alignment = headings.map((_, index) => index ? '---:' : ':---');
  return [headings, alignment, ...rows].map((cells) =>
    '| ' + cells.map((cell) => cell ?? '—').join(' | ') + ' |').join('\n');
}

function describe(item) {
  return '最低置信度为' + CONFIDENCE_TEXT[item.minConfidence] + ' · ' + reportStatus(item);
}

// 页面与下载共用同一份显示数据。Markdown 源文只从固定格式生成，预览不需要解析外部标记。
export function markdownText(report) {
  if (!report) return null;
  const { title, details, notes, headings, rows } = report;
  const metadata = details.length === 1 ? details[0] : details.map((line) => '- ' + line).join('\n');
  const lines = ['## ' + title, metadata, ...notes];
  if (rows.length) lines.push(table(headings, rows));
  return lines.join('\n\n') + '\n';
}

export function summaryPreview(summary) {
  const items = validatedUndatedSummaries([summary]);
  if (!items) return null;
  const [item] = items;
  const values = summaryMetrics(item);
  return {
    title: 'JSFerret 匿名统计摘要',
    details: [describe(item)],
    notes: item.truncatedFiles === null ? [unknown] : [],
    headings: ['指标', '数量'],
    rows: REPORT_METRICS.map(({ heading, group, key }) => [heading, values[group][key]]),
  };
}

export function comparisonPreview(a, b, { changesOnly = false } = {}) {
  const items = validatedUndatedSummaries([a, b]);
  if (!items) return null;
  const [left, right] = items;
  const diff = compareSummaries(left, right);
  const notes = [];
  if (diff.thresholdMismatch) notes.push(mismatch);
  if (diff.losses.truncatedFiles.delta === null) notes.push(unknown);
  const rows = [];
  for (const { heading, group, key } of REPORT_METRICS) {
    const item = diff[group][key];
    if (changesOnly && item.delta === 0) continue;
    rows.push([heading, item.a, item.b, signedChange(item.delta)]);
  }
  if (changesOnly && rows.length) notes.push('仅列出有变化或未知的指标。');
  if (!rows.length) notes.push('全部指标均无变化。');
  return {
    title: 'JSFerret 匿名摘要对比',
    details: ['基准 A · ' + describe(left), '对比 B · ' + describe(right)],
    notes,
    headings: ['指标', '基准 A', '对比 B', '差值（B − A）'],
    rows,
  };
}

function distribution(labels) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return Array.from(counts, ([label, count]) => label + ' ' + count + ' 份').join('，');
}

/** 概览只接受当前筛选结果，避免引用被排除的摘要及原序号。 */
export function overviewPreview(summaries) {
  const items = validatedUndatedSummaries(summaries);
  if (!items || items.length < 2) return null;
  const thresholds = items.map((item) => CONFIDENCE_TEXT[item.minConfidence]);
  const notes = [];
  if (new Set(thresholds).size > 1) notes.push(mismatch);
  const rows = trendOverview(items, metricIds);
  if (rows.length) {
    notes.push('列出区间内有波动或缺失的指标，包括首尾持平的波动。');
    if (rows.some((row) => row.missingCount)) notes.push('最小值和最大值仅统计已知计数。' + unknown);
  } else {
    notes.push('区间内的 ' + metricIds.length + ' 项指标均保持不变。');
  }
  return {
    title: 'JSFerret 指标概览 · ' + items.length + ' 份摘要',
    details: [
      '最低置信度 · ' + distribution(thresholds),
      '报告状态 · ' + distribution(items.map(reportStatus)),
    ],
    notes,
    headings: ['指标', '最小值', '最大值', '末份值', '末份较首份', '缺失份数'],
    rows: rows.map(({ metric, minimum, peak, latest, change, missingCount }) =>
      [trendMetricLabel(metric), minimum, peak, latest, signedChange(change), missingCount]),
  };
}

export function exportSummaryMarkdown(summary) {
  return markdownText(summaryPreview(summary));
}

export function exportComparisonMarkdown(a, b, options) {
  return markdownText(comparisonPreview(a, b, options));
}

export function exportOverviewMarkdown(summaries) {
  return markdownText(overviewPreview(summaries));
}

import { compareSummaries, hasUndatedSummary, summaryMetrics } from '../core/summary.js';
import { summaryTrend } from '../core/trends.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_METRICS, reportStatus, trendDeltaLabel, trendMetricLabel } from './report-metrics.js';

const timestampLabel = '导出时间（UTC）';
const metadataLabels = ['最低置信度', '报告状态'];

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '';
  const iso = new Date(value).toISOString();
  if (iso !== value) return '';
  // 扩展年份可能以加减号开头，避免被电子表格解释为公式。
  return /^[+-]/.test(iso) ? 'UTC ' + iso : iso;
}

function threshold(level) {
  return typeof level === 'string' && Object.hasOwn(CONFIDENCE_TEXT, level) ? CONFIDENCE_TEXT[level] : '';
}

function metadata(summary) {
  return [threshold(summary.minConfidence), reportStatus(summary)];
}

function number(value) {
  return Number.isSafeInteger(value) ? value : '';
}

// 只拼接固定文案、规范时间和整数。旧版缺失的计数保留空单元格。
function csv(rows) {
  return '\uFEFF' + rows.map((row) => row.join(',')).join('\r\n') + '\r\n';
}

export function exportComparisonCSV(a, b, { hideTime = false, changesOnly = false } = {}) {
  const left = metadata(a);
  const right = metadata(b);
  const diff = compareSummaries(a, b);
  const rows = [['分组', '指标', '基准 A', '对比 B', '差值（B−A）']];
  if (!hideTime && !hasUndatedSummary([a, b])) {
    rows.push(['摘要', timestampLabel, timestamp(a.exportedAt), timestamp(b.exportedAt), '']);
  }
  rows.push(...metadataLabels.map((label, i) => ['摘要', label, left[i], right[i], '']));
  for (const { group, key, title, label } of REPORT_METRICS) {
    const item = diff[group][key];
    if (changesOnly && item.delta === 0) continue;
    rows.push([title, label, number(item.a), number(item.b), number(item.delta)]);
  }
  return csv(rows);
}

export function exportTrendsCSV(summaries, { hideTime = false } = {}) {
  const numbered = hideTime || hasUndatedSummary(summaries);
  return csv([
    [numbered ? '区间序号' : timestampLabel, ...metadataLabels, ...REPORT_METRICS.map((metric) => metric.heading)],
    ...summaries.map((summary, index) => {
      const values = summaryMetrics(summary);
      const identifier = numbered ? index + 1 : timestamp(summary.exportedAt);
      return [identifier, ...metadata(summary), ...REPORT_METRICS.map(({ group, key }) => number(values[group][key]))];
    }),
  ]);
}

/** 区间内重新编号，只写当前指标及所选基准下的差值。 */
export function exportTrendMetricCSV(summaries, metric, { baseline = 'previous' } = {}) {
  const label = trendMetricLabel(metric);
  const { points } = summaryTrend(summaries, metric, { baseline });
  return csv([
    ['区间序号', ...metadataLabels, label, trendDeltaLabel(baseline)],
    ...points.map(({ summary, value, delta }, index) => [
      index + 1, ...metadata(summary), number(value), number(delta),
    ]),
  ]);
}

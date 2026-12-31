import { compareSummaries, hasUndatedSummary, summaryMetrics } from '../core/summary.js';
import { summaryTrend } from '../core/trends.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_GROUPS, reportStatus } from './report-metrics.js';

const timestampLabel = '导出时间（UTC）';
const metadataLabels = ['最低置信度', '报告状态'];
const metrics = REPORT_GROUPS.flatMap(([group, title, labels]) => Object.entries(labels).map(([key, label]) => {
  let heading = label;
  if (group === 'confidence') heading = label + '置信度发现';
  if (group === 'files' && key !== 'total') heading = '文件状态 · ' + label;
  return { group, key, title, label: key === 'total' ? '合计' : label, heading };
}));

export function trendMetricLabel(id) {
  const metric = metrics.find(({ group, key }) => id === group + '.' + key);
  if (!metric) throw new RangeError('未知趋势指标');
  if (metric.group === 'files' && metric.key !== 'total') return '文件 · ' + metric.label;
  return metric.heading;
}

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

export function exportComparisonCSV(a, b, { hideTime = false } = {}) {
  const left = metadata(a);
  const right = metadata(b);
  const diff = compareSummaries(a, b);
  const rows = [['分组', '指标', '基准 A', '对比 B', '差值（B−A）']];
  if (!hideTime && !hasUndatedSummary([a, b])) {
    rows.push(['摘要', timestampLabel, timestamp(a.exportedAt), timestamp(b.exportedAt), '']);
  }
  rows.push(
    ...metadataLabels.map((label, i) => ['摘要', label, left[i], right[i], '']),
    ...metrics.map(({ group, key, title, label }) => {
      const item = diff[group][key];
      return [title, label, number(item.a), number(item.b), number(item.delta)];
    }),
  );
  return csv(rows);
}

export function exportTrendsCSV(summaries, { hideTime = false } = {}) {
  const numbered = hideTime || hasUndatedSummary(summaries);
  return csv([
    [numbered ? '区间序号' : timestampLabel, ...metadataLabels, ...metrics.map((metric) => metric.heading)],
    ...summaries.map((summary, index) => {
      const values = summaryMetrics(summary);
      const identifier = numbered ? index + 1 : timestamp(summary.exportedAt);
      return [identifier, ...metadata(summary), ...metrics.map(({ group, key }) => number(values[group][key]))];
    }),
  ]);
}

/** 区间内重新编号，只写当前指标及其相邻差值。 */
export function exportTrendMetricCSV(summaries, metric) {
  const label = trendMetricLabel(metric);
  const { points } = summaryTrend(summaries, metric);
  return csv([
    ['区间序号', ...metadataLabels, label, '较上一份'],
    ...points.map(({ summary, value, delta }, index) => [
      index + 1, ...metadata(summary), number(value), number(delta),
    ]),
  ]);
}

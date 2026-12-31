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

export function exportSummaryMarkdown(summary) {
  const items = validatedUndatedSummaries([summary]);
  if (!items) return null;
  const [item] = items;
  const values = summaryMetrics(item);
  const rows = REPORT_METRICS.map(({ heading, group, key }) => [heading, values[group][key]]);
  const lines = ['## JSFerret 匿名统计摘要', describe(item)];
  if (item.truncatedFiles === null) lines.push(unknown);
  lines.push(table(['指标', '数量'], rows));
  return lines.join('\n\n') + '\n';
}

export function exportComparisonMarkdown(a, b, { changesOnly = false } = {}) {
  const items = validatedUndatedSummaries([a, b]);
  if (!items) return null;
  const [left, right] = items;
  const diff = compareSummaries(left, right);
  const lines = [
    '## JSFerret 匿名摘要对比',
    '- 基准 A · ' + describe(left) + '\n- 对比 B · ' + describe(right),
  ];
  if (diff.thresholdMismatch) lines.push(mismatch);
  if (diff.losses.truncatedFiles.delta === null) lines.push(unknown);
  const rows = [];
  for (const { heading, group, key } of REPORT_METRICS) {
    const item = diff[group][key];
    if (changesOnly && item.delta === 0) continue;
    rows.push([heading, item.a, item.b, signedChange(item.delta)]);
  }
  if (changesOnly && rows.length) lines.push('仅列出有变化或未知的指标。');
  lines.push(rows.length ? table(['指标', '基准 A', '对比 B', '差值（B − A）'], rows) : '全部指标均无变化。');
  return lines.join('\n\n') + '\n';
}

function distribution(labels) {
  const counts = new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return Array.from(counts, ([label, count]) => label + ' ' + count + ' 份').join('，');
}

/** 概览只接受当前筛选结果，避免引用被排除的摘要及原序号。 */
export function exportOverviewMarkdown(summaries) {
  const items = validatedUndatedSummaries(summaries);
  if (!items || items.length < 2) return null;
  const thresholds = items.map((item) => CONFIDENCE_TEXT[item.minConfidence]);
  const lines = [
    '## JSFerret 指标概览 · ' + items.length + ' 份摘要',
    '- 最低置信度 · ' + distribution(thresholds) + '\n- 报告状态 · ' + distribution(items.map(reportStatus)),
  ];
  if (new Set(thresholds).size > 1) lines.push(mismatch);
  const rows = trendOverview(items, metricIds);
  if (rows.length) {
    lines.push('列出区间内有波动或缺失的指标，包括首尾持平的波动。');
    if (rows.some((row) => row.missingCount)) lines.push('最小值和最大值仅统计已知计数。' + unknown);
    lines.push(table(['指标', '最小值', '最大值', '末份值', '末份较首份', '缺失份数'],
      rows.map(({ metric, minimum, peak, latest, change, missingCount }) =>
        [trendMetricLabel(metric), minimum, peak, latest, signedChange(change), missingCount])));
  } else {
    lines.push('区间内的 ' + metricIds.length + ' 项指标均保持不变。');
  }
  return lines.join('\n\n') + '\n';
}

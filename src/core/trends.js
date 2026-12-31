import {
  hasUndatedSummary, inspectSummaryFile, MAX_SUMMARIES, metricDelta, summaryCompleteness, summaryMetrics,
} from './summary.js';

export const MAX_TREND_SUMMARIES = MAX_SUMMARIES;

/** 按原文件顺序合并校验结果。允许暂存首份，整批成功后才排序。 */
export function mergeTrendFiles(current, files) {
  const combined = current.slice();
  for (const [index, { summaries, error }] of files.entries()) {
    if (error) return { error, fileNumber: index + 1 };
    if (combined.length + summaries.length > MAX_SUMMARIES) return { error: 'limit', fileNumber: index + 1 };
    combined.push(...summaries);
  }
  // 无时间序列无法按时间插入。保留当前顺序并依次追加，避免移除某项后又露出原时间。
  if (hasUndatedSummary(combined)) {
    return { summaries: combined.map((item) => ({ ...item, exportedAt: null })) };
  }
  return { summaries: combined.sort((a, b) => Date.parse(a.exportedAt) - Date.parse(b.exportedAt)) };
}

/** 供直接生成趋势的调用方使用，至少需要两份有效摘要。 */
export function appendSummaries(current, texts) {
  if (!texts.length || current.length + texts.length > MAX_SUMMARIES) return null;
  const { summaries } = mergeTrendFiles(current, texts.map(inspectSummaryFile));
  return summaries?.length >= 2 ? summaries : null;
}

/** 首尾均包含在内。同一时刻可有多份摘要，用时间线下标区分。 */
export function trendRange(summaries, first, last) {
  if (!Number.isInteger(first) || !Number.isInteger(last) ||
      first < 0 || first >= last || last >= summaries.length) return [];
  return summaries.slice(first, last + 1);
}

function intervalStats(values) {
  const first = values[0] ?? null;
  const latest = values.at(-1) ?? null;
  const known = values.filter((value) => value !== null);
  return {
    latest,
    knownCount: known.length,
    missingCount: values.length - known.length,
    minimum: known.length ? Math.min(...known) : null,
    peak: known.length ? Math.max(...known) : null,
    // 首末差值固定以第一份和最后一份为准，端点缺失时不能替换成最近的已知值。
    change: values.length > 1 ? metricDelta(first, latest) : null,
  };
}

/** 各指标共享一组计数。即使首末相同，只要中途有起伏也要列入概览。 */
export function trendOverview(summaries, metrics) {
  if (summaries.length < 2) return [];
  const counts = summaries.map(summaryMetrics);
  const rows = [];
  for (const metric of metrics) {
    const [group, key] = metric.split('.');
    const stats = intervalStats(counts.map((record) => record[group][key]));
    const changed = stats.minimum !== stats.peak;
    if (changed || stats.missingCount) rows.push({ metric, changed, ...stats });
  }
  return rows;
}

/** 差值以区间首份或上一份为准。基准缺失时保留未知，不用其他已知值代替。 */
export function summaryTrend(summaries, metric, { baseline = 'previous' } = {}) {
  if (baseline !== 'first' && baseline !== 'previous') throw new RangeError('未知趋势差值基准');
  const [group, key] = metric.split('.');
  const values = summaries.map((summary) => summaryMetrics(summary)[group][key]);
  const points = summaries.map((summary, index) => {
    const value = values[index];
    const baseIndex = baseline === 'first' ? 0 : index - 1;
    const delta = index === 0 ? null : metricDelta(values[baseIndex], value);
    return { summary, value, delta };
  });
  const states = summaries.map(summaryCompleteness);
  return {
    points,
    ...intervalStats(values),
    thresholdMismatch: summaries.some((item) => item.minConfidence !== summaries[0].minConfidence),
    incompleteCount: states.filter((state) => state === 'incomplete').length,
    unknownCompletenessCount: states.filter((state) => state === 'unknown').length,
  };
}

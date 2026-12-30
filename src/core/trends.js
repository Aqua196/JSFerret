import { compareSummaries, MAX_SUMMARIES, parseSummaryFile, summaryCompleteness } from './summary.js';

export const MAX_TREND_SUMMARIES = MAX_SUMMARIES;

/** 只接收整批有效的匿名摘要。同一时间的记录保持导入顺序。 */
export function appendSummaries(current, texts) {
  if (!texts.length || current.length + texts.length > MAX_SUMMARIES) return null;
  const combined = current.slice();
  for (const text of texts) {
    const batch = parseSummaryFile(text);
    if (!batch || combined.length + batch.length > MAX_SUMMARIES) return null;
    combined.push(...batch);
  }
  if (combined.length < 2) return null;
  return combined.sort((a, b) => Date.parse(a.exportedAt) - Date.parse(b.exportedAt));
}

/** 首尾均包含在内。同一时刻可有多份摘要，用时间线下标区分。 */
export function trendRange(summaries, first, last) {
  if (!Number.isInteger(first) || !Number.isInteger(last) ||
      first < 0 || first >= last || last >= summaries.length) return [];
  return summaries.slice(first, last + 1);
}

/** 沿用摘要对比中的计数口径。遇到未知值时保留空缺，避免跨过该份计算相邻差值。 */
export function summaryTrend(summaries, metric) {
  const [group, key] = metric.split('.');
  const points = summaries.map((summary, index) => {
    const previous = summaries[index - 1] || summary;
    const { b, delta } = compareSummaries(previous, summary)[group][key];
    return { summary, value: b, delta: index ? delta : null };
  });
  const first = points[0]?.value ?? null;
  const latest = points.at(-1)?.value ?? null;
  const known = points.map((point) => point.value).filter((value) => value !== null);
  const states = summaries.map(summaryCompleteness);
  return {
    points,
    latest,
    knownCount: known.length,
    missingCount: points.length - known.length,
    minimum: known.length ? Math.min(...known) : null,
    peak: known.length ? Math.max(...known) : null,
    // 首末差值固定以第一份和最后一份为准，端点缺失时不能替换成最近的已知值。
    change: points.length > 1 && first !== null && latest !== null ? latest - first : null,
    thresholdMismatch: summaries.some((item) => item.minConfidence !== summaries[0].minConfidence),
    incompleteCount: states.filter((state) => state === 'incomplete').length,
    unknownCompletenessCount: states.filter((state) => state === 'unknown').length,
  };
}

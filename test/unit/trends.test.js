import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import { appendSummaries, MAX_TREND_SUMMARIES, mergeTrendFiles, summaryTrend, trendOverview, trendRange } from '../../src/core/trends.js';
import { exportSummaryFile, inspectSummaryFile, SUMMARY_MAX_BYTES } from '../../src/core/summary.js';

function sample(day, count, minConfidence = 'low') {
  const now = new Date(Date.UTC(2026, 3, day));
  const findings = Array.from({ length: count }, (_, index) => ({
    category: 'api', confidence: 'high', value: '/item/' + index,
  }));
  return exportSummary({ findings, files: [{ url: '/app.js', status: 'ok' }] }, { now, minConfidence });
}

test('先按导出时间排序，同一时刻保留选择顺序，追加保留原列表', () => {
  const initial = appendSummaries([], [sample(3, 5), sample(2, 8)]);
  const combined = appendSummaries(initial, [sample(1, 2), sample(2, 3, 'high')]);
  assert.deepEqual(initial.map((item) => item.counts.api), [8, 5]);
  const trend = summaryTrend(combined, 'counts.total');
  assert.deepEqual(trend.points.map((item) => item.value), [2, 8, 3, 5]);
  assert.deepEqual(trend.points.map((item) => item.delta), [null, 6, -5, 2]);
  assert.equal(trend.change, 3);
  assert.equal(trend.latest, 5);
  assert.equal(trend.minimum, 2);
  assert.equal(trend.peak, 8);
  assert.equal(trend.knownCount, 4);
  assert.equal(trend.thresholdMismatch, true);
  assert.equal(trend.incompleteCount, 0);
  assert.equal(trend.missingCount, 0);
});

test('混入无时间摘要后保留现有顺序并按文件顺序追加，移除或追加均不恢复日期', () => {
  const current = appendSummaries([], [sample(7, 7), sample(3, 3)]);
  const dated = inspectSummaryFile(sample(1, 1));
  const sequence = exportSummaryFile([JSON.parse(sample(5, 5)), JSON.parse(sample(4, 4))], { hideTime: true });
  const entries = [inspectSummaryFile(sample(9, 9)), inspectSummaryFile(sequence), dated];
  assert.deepEqual(mergeTrendFiles(current, [...entries, { error: 'invalid' }]), { error: 'invalid', fileNumber: 4 });
  const { summaries } = mergeTrendFiles(current, entries);
  assert.deepEqual(summaries.map((item) => item.counts.api), [3, 7, 9, 5, 4, 1]);
  assert.ok(summaries.every((item) => item.exportedAt === null));
  assert.ok([...current, ...dated.summaries].every((item) => typeof item.exportedAt === 'string'));
  summaries.splice(3, 2);
  const next = appendSummaries(summaries, [sample(8, 8), sample(2, 2)]);
  assert.deepEqual(next.map((item) => item.counts.api), [3, 7, 9, 1, 8, 2]);
  assert.deepEqual(summaryTrend(next, 'counts.total').points.map((point) => point.delta), [null, 4, 2, -8, 7, -6]);
  assert.ok(!exportSummaryFile(next).includes('exportedAt'));
});

test('首份无时间序列可暂存，按原位置保留无版本摘要的未知值', () => {
  const legacy = JSON.parse(sample(4, 1));
  for (const key of ['version', 'frozen', 'slim', 'truncatedFiles']) delete legacy[key];
  const sequence = exportSummaryFile([legacy], { hideTime: true });
  const first = mergeTrendFiles([], [inspectSummaryFile(sequence)]).summaries;
  assert.equal(first.length, 1);
  assert.equal(first[0].exportedAt, null);
  const both = appendSummaries(first, [sample(1, 4)]);
  const serialized = exportSummaryFile(both);
  const written = JSON.parse(serialized);
  assert.equal(written.format, 'sequence');
  assert.ok(!Object.hasOwn(written.summaries[0], 'truncatedFiles'));
  assert.deepEqual(inspectSummaryFile(serialized).summaries, both);
  assert.equal(summaryTrend(both, 'losses.truncatedFiles').change, null);
});

test('直接生成趋势仍需 2 至 30 份，混有超限文件、完整报告或非法字段时整批拒绝', () => {
  const valid = sample(2, 1);
  assert.equal(MAX_TREND_SUMMARIES, 30);
  assert.equal(appendSummaries([], []), null);
  assert.equal(appendSummaries([], [valid]), null);
  const initial = appendSummaries([], Array(29).fill(valid));
  assert.equal(appendSummaries(initial, [valid]).length, 30);
  for (const invalid of [valid.padEnd(SUMMARY_MAX_BYTES + 1), exportJSON({}), '{',
    JSON.stringify({ ...JSON.parse(valid), host: 'private.test' })]) {
    assert.equal(appendSummaries([], [valid, invalid]), null);
    assert.equal(appendSummaries(initial, [invalid]), null);
  }
  assert.equal(appendSummaries(initial, [valid, valid]), null);
  assert.equal(initial.length, 29);
});

test('首份可以暂存，追加失败只返回首个错误的序号和原因，已选摘要原样保留', () => {
  const first = inspectSummaryFile(sample(3, 7));
  const second = inspectSummaryFile(sample(2, 2));
  const { summaries } = mergeTrendFiles([], [first]);
  assert.deepEqual(summaries, first.summaries);
  const report = inspectSummaryFile(exportJSON({ pageUrl: 'https://private-marker.test' }));
  const invalid = inspectSummaryFile('{"private-marker":');
  assert.deepEqual(report, { error: 'report' });
  assert.deepEqual(invalid, { error: 'invalid' });
  assert.deepEqual(mergeTrendFiles(summaries, [second, report, invalid]), { error: 'report', fileNumber: 2 });
  assert.deepEqual(mergeTrendFiles(summaries, [invalid, second]), { error: 'invalid', fileNumber: 1 });
  const added = mergeTrendFiles(summaries, [second]);
  assert.deepEqual(added.summaries.map((item) => item.counts.api), [2, 7]);
  assert.deepEqual(summaries, first.summaries);
});

test('合集自身超过上限与多份展开后超过上限均定位到原选择的文件', () => {
  const item = JSON.parse(sample(1, 2));
  const collection = (length) => inspectSummaryFile(JSON.stringify({
    tool: 'JSFerret', format: 'collection', version: 1, summaries: Array(length).fill(item),
  }));
  assert.deepEqual(collection(31), { error: 'limit' });
  assert.deepEqual(mergeTrendFiles([], [collection(31)]), { error: 'limit', fileNumber: 1 });
  assert.deepEqual(mergeTrendFiles([item], [collection(14), collection(16)]), { error: 'limit', fileNumber: 2 });
  assert.equal(mergeTrendFiles([], [collection(14), collection(16)]).summaries.length, 30);
});

test('旧版缺失的计数及相邻差值为未知，首末已知时可比较两端', () => {
  const legacy = JSON.stringify({
    ...JSON.parse(sample(2, 4)), version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  });
  const newer = JSON.stringify({ ...JSON.parse(sample(3, 1)), incomplete: true, droppedFiles: 2 });
  const entries = appendSummaries([], [newer, sample(1, 2), legacy, sample(4, 0)]);
  const trend = summaryTrend(entries, 'losses.droppedFiles');
  assert.equal(trend.knownCount, 3);
  assert.equal(trend.missingCount, 1);
  assert.equal(trend.incompleteCount, 1);
  assert.equal(trend.unknownCompletenessCount, 1);
  assert.equal(trend.change, 0);
  assert.deepEqual(trend.points.map((item) => item.value), [0, null, 2, 0]);
  assert.deepEqual(trend.points.map((item) => item.delta), [null, null, null, -2]);
  const fixed = summaryTrend(entries, 'losses.droppedFiles', { baseline: 'first' });
  assert.deepEqual(fixed.points.map((item) => item.delta), [null, null, 2, 0]);
  const unknown = summaryTrend(entries.slice(1), 'losses.droppedFiles', { baseline: 'first' });
  assert.deepEqual(unknown.points.map((item) => item.delta), [null, null, null]);
  assert.equal(summaryTrend(entries.slice(1), 'losses.droppedFiles').change, null);
  assert.equal(summaryTrend(entries.slice(0, 2), 'losses.droppedFiles').change, null);
  assert.equal(summaryTrend(entries, 'confidence.high').change, -2);
  assert.equal(summaryTrend(entries, 'files.total').peak, 1);
});

test('旧版计数缺失时按已知值求最小和最大，末份缺失时保留未知的最新值', () => {
  const legacy = JSON.stringify({
    ...JSON.parse(sample(4, 3)), version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  });
  const recorded = [12, 5, 19].map((droppedFiles, index) => JSON.stringify({
    ...JSON.parse(sample(index + 1, 3)), incomplete: true, droppedFiles,
  }));
  const mixed = summaryTrend(appendSummaries([], [legacy, ...recorded]), 'losses.droppedFiles');
  assert.equal(mixed.latest, null);
  assert.equal(mixed.change, null);
  assert.equal(mixed.knownCount, 3);
  assert.equal(mixed.minimum, 5);
  assert.equal(mixed.peak, 19);
  const unknown = summaryTrend(appendSummaries([], [legacy, legacy]), 'losses.droppedFiles');
  assert.equal(unknown.knownCount, 0);
  assert.equal(unknown.missingCount, 2);
  assert.equal(unknown.incompleteCount, 0);
  assert.equal(unknown.unknownCompletenessCount, 2);
  assert.equal(unknown.minimum, null);
  assert.equal(unknown.peak, null);
});

test('指标概览保留区间中途的波动，排除已知且始终不变的指标', () => {
  const entries = appendSummaries([], [sample(1, 5), sample(2, 1), sample(3, 5), sample(4, 5)]);
  const metrics = ['counts.total', 'files.total', 'confidence.high', 'files.error'];
  const rows = trendOverview(entries, metrics);
  assert.deepEqual(rows.map((row) => row.metric), ['counts.total', 'confidence.high']);
  for (const row of rows) {
    assert.equal(row.changed, true);
    assert.equal(row.change, 0);
    assert.equal(row.minimum, 1);
    assert.equal(row.peak, 5);
  }
  assert.deepEqual(trendOverview(trendRange(entries, 2, 3), metrics), []);
  assert.deepEqual(trendOverview(entries.slice(0, 1), metrics), []);
  assert.deepEqual(trendOverview([], metrics), []);
});

test('指标概览将缺失与波动分别标记，单一已知值、全未知和大整数均沿用明细口径', () => {
  const legacy = JSON.stringify({
    ...JSON.parse(sample(2, 4)), version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  });
  const end = JSON.stringify({
    ...JSON.parse(sample(3, 4)), incomplete: true, droppedFiles: Number.MAX_SAFE_INTEGER,
  });
  const entries = appendSummaries([], [sample(1, 4), legacy, end]);
  const metrics = ['losses.droppedFiles', 'losses.droppedFindings'];
  const [varied, same] = trendOverview(entries, metrics);
  assert.equal(varied.changed, true);
  assert.equal(varied.missingCount, 1);
  assert.equal(varied.change, Number.MAX_SAFE_INTEGER);
  assert.equal(same.changed, false);
  assert.equal(same.minimum, 0);
  assert.equal(same.missingCount, 1);
  const [single] = trendOverview(entries.slice(1), metrics);
  assert.equal(single.changed, false);
  assert.equal(single.minimum, Number.MAX_SAFE_INTEGER);
  assert.equal(single.change, null);
  const [missing] = trendOverview([entries[1], entries[1]], metrics);
  assert.equal(missing.changed, false);
  assert.equal(missing.knownCount, 0);
  assert.equal(missing.missingCount, 2);
  assert.equal(missing.peak, null);
});

test('全零、单份和清空状态不产生虚假的增减', () => {
  const entries = appendSummaries([], [sample(3, 0), sample(4, 0)]);
  assert.equal(summaryTrend(entries, 'counts.api').change, 0);
  assert.equal(summaryTrend(entries, 'counts.api').minimum, 0);
  assert.equal(summaryTrend(entries, 'files.error').peak, 0);
  assert.equal(summaryTrend(entries.slice(1), 'files.ok').change, null);
  assert.deepEqual(summaryTrend([], 'counts.total'), {
    points: [], latest: null, minimum: null, peak: null, knownCount: 0, missingCount: 0,
    change: null, thresholdMismatch: false, incompleteCount: 0, unknownCompletenessCount: 0,
  });
});

test('按排序后序号选取闭区间，同一时间的记录可分别选择，差值和提示从范围首份重算', () => {
  const entries = appendSummaries([], [sample(3, 7), sample(2, 3, 'high'), sample(2, 4), sample(5, 1)]);
  const selected = trendRange(entries, 1, 2);
  assert.deepEqual(selected.map((item) => item.counts.api), [4, 7]);
  const trend = summaryTrend(selected, 'counts.total');
  assert.deepEqual(trend.points.map(({ delta }) => delta), [null, 3]);
  assert.equal(trend.thresholdMismatch, false);
  assert.equal(trend.minimum, 4);
  assert.equal(trend.peak, 7);
  assert.equal(trend.change, 3);
  assert.deepEqual(entries.map((item) => item.counts.api), [3, 4, 7, 1]);
  assert.deepEqual(trendRange(entries, 0, 3), entries);
});

test('固定首份按所选范围重新计算各行差值，两种基准的区间统计一致', () => {
  const entries = appendSummaries([], [sample(1, 9), sample(2, 3), sample(2, 7), sample(3, 1)]);
  const selected = trendRange(entries, 1, 3);
  const previous = summaryTrend(selected, 'counts.total');
  assert.deepEqual(summaryTrend(selected, 'counts.total', { baseline: 'previous' }), previous);
  const { points, ...stats } = summaryTrend(selected, 'counts.total', { baseline: 'first' });
  assert.deepEqual(previous.points.map(({ delta }) => delta), [null, 4, -6]);
  assert.deepEqual(points.map(({ delta }) => delta), [null, 4, -2]);
  assert.deepEqual({ ...stats, points: previous.points }, previous);
  assert.throws(() => summaryTrend(selected, 'counts.total', { baseline: 'other' }), /未知趋势差值基准/);
});

test('范围须包含至少两份有效摘要，非法端点不会扩大导出范围', () => {
  const entries = appendSummaries([], [sample(1, 2), sample(2, 4), sample(3, 7)]);
  for (const [start, end] of [[1, 1], [2, 0], [-1, 2], [0, 3], [0.5, 2], [0, NaN], ['0', 2]]) {
    assert.deepEqual(trendRange(entries, start, end), []);
  }
});

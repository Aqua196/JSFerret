import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportSummary } from '../../src/core/export.js';
import { compareSummaries, parseSummary } from '../../src/core/summary.js';
import { appendSummaries } from '../../src/core/trends.js';
import { exportComparisonCSV, exportTrendMetricCSV, exportTrendsCSV } from '../../src/shared/report-csv.js';
import { trendDeltaLabel, trendMetricLabel } from '../../src/shared/report-metrics.js';

const first = exportSummary({
  findings: [
    { category: 'api', value: '/private-marker', confidence: 'high' },
    { category: 'url', value: 'https://private-marker.test', confidence: 'medium' },
  ],
  files: [{ status: 'ok', truncated: true }, { status: 'skipped' }],
  stats: { droppedFiles: 1, droppedFindings: 3 },
  frozen: true, slim: true,
}, { now: new Date('2026-01-01T10:20:30Z') });
const second = exportSummary({}, { minConfidence: 'high', now: new Date('2026-01-02T10:20:30Z') });
const [a, b] = appendSummaries([], [second, first]);

function rows(csv) {
  assert.ok(csv.startsWith('\uFEFF') && csv.endsWith('\r\n'));
  assert.doesNotMatch(csv.replaceAll('\r\n', ''), /[\r\n]/);
  assert.doesNotMatch(csv, /private-marker|https:|sources/);
  const table = csv.slice(1, -2).split('\r\n').map((line) => line.split(','));
  for (const row of table) assert.equal(row.length, table[0].length);
  return table;
}

test('对比 CSV 与界面四组指标同序，交换 A 和 B 后所有差值反向', () => {
  const table = rows(exportComparisonCSV(a, b));
  assert.deepEqual(table.slice(0, 4), [
    ['分组', '指标', '基准 A', '对比 B', '差值（B−A）'],
    ['摘要', '导出时间（UTC）', a.exportedAt, b.exportedAt, ''],
    ['摘要', '最低置信度', '低', '高', ''],
    ['摘要', '报告状态', '不完整 · 只读 · 已精简', '完整', ''],
  ]);
  const diff = compareSummaries(a, b);
  const metrics = [diff.counts, diff.files, diff.confidence, diff.losses].flatMap(Object.values);
  const reverse = rows(exportComparisonCSV(b, a));
  assert.equal(table.length, metrics.length + 4);
  for (const [index, { a, b, delta }] of metrics.entries()) {
    assert.deepEqual(table[index + 4].slice(2), [a, b, delta].map(String));
    assert.deepEqual(reverse[index + 4].slice(2), [b, a, -delta].map(String));
  }
});

test('趋势 CSV 保留时间顺序、同一时刻的重复项与完整数值列', () => {
  const [headers, left, duplicate, right] = rows(exportTrendsCSV(appendSummaries([], [second, first, first])));
  assert.equal(new Set(headers).size, headers.length);
  assert.deepEqual(headers.slice(0, 4), ['导出时间（UTC）', '最低置信度', '报告状态', '发现总数']);
  assert.deepEqual(left, duplicate);
  assert.deepEqual([left[0], right[0]], [a.exportedAt, b.exportedAt]);
  assert.ok(right.slice(3).every((value) => value === '0'));
  const item = Object.fromEntries(headers.map((header, i) => [header, left[i]]));
  assert.equal(item['发现总数'], '2');
  assert.equal(item['文件总数'], '2');
  for (const key of ['接口', 'URL', '文件状态 · 跳过', '高置信度发现', '中置信度发现', '截断文件', '丢弃文件']) {
    assert.equal(item[key], '1');
  }
  assert.equal(item['丢弃发现'], '3');
});

test('隐藏时间的对比和全量 CSV 只保留序号或 A/B，不读取时间，不改变输入次序', () => {
  const copy = { ...a, get exportedAt() { throw new Error('禁止读取时间'); } };
  const hidden = { hideTime: true };
  const comparison = rows(exportComparisonCSV(b, copy, hidden));
  const expected = rows(exportComparisonCSV(b, a));
  expected.splice(1, 1);
  assert.deepEqual(comparison, expected);
  const collection = rows(exportTrendsCSV([b, copy, b], hidden));
  assert.deepEqual(collection.map(([identifier]) => identifier), ['区间序号', '1', '2', '3']);
  assert.deepEqual(collection.map((row) => row.slice(1)), rows(exportTrendsCSV([b, a, b])).map((row) => row.slice(1)));
  assert.doesNotMatch([...comparison, ...collection].flat().join(','), /时间|UTC|2026/);
});

test('含无时间摘要的对比和趋势 CSV 自动整批隐藏时间，保留输入次序', () => {
  const undated = { ...a, exportedAt: null };
  const hidden = { hideTime: true };
  assert.equal(exportComparisonCSV(undated, b), exportComparisonCSV(a, b, hidden));
  assert.equal(exportComparisonCSV(b, undated), exportComparisonCSV(b, a, hidden));
  assert.equal(exportTrendsCSV([undated]), exportTrendsCSV([a], hidden));
  const mixed = exportTrendsCSV([b, a, undated, b], { hideTime: false });
  assert.equal(mixed, exportTrendsCSV([b, a, a, b], hidden));
  assert.doesNotMatch(mixed, /时间|UTC|2026/);
});

test('当前指标 CSV 从区间首份重新编号，不读取导出时间，文件状态可单独辨认', () => {
  const copy = { ...a, get exportedAt() { throw new Error('时间不属于当前指标导出'); } };
  assert.deepEqual(rows(exportTrendMetricCSV([copy, b, b], 'files.ok')), [
    ['区间序号', '最低置信度', '报告状态', '文件 · 完成', '较上一份'],
    ['1', '低', '不完整 · 只读 · 已精简', '1', ''],
    ['2', '高', '完整', '0', '-1'],
    ['3', '高', '完整', '0', '0'],
  ]);
  assert.equal(trendMetricLabel('counts.total'), '发现总数');
  assert.equal(trendMetricLabel('files.total'), '文件总数');
  assert.equal(trendMetricLabel('confidence.medium'), '中置信度发现');
  for (const name of ['=private-marker', 'files.ok,\r\n', 'counts.constructor', undefined]) {
    assert.throws(() => exportTrendMetricCSV([a, b], name), { name: 'RangeError', message: '未知趋势指标' });
  }
});

test('当前指标 CSV 保留 16 位整数和正负差值，旧版计数与相邻差值均留空', () => {
  const legacy = {
    ...b, version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  };
  const max = { ...b, incomplete: true, droppedFiles: Number.MAX_SAFE_INTEGER };
  const table = rows(exportTrendMetricCSV([b, max, legacy, max, b], 'losses.droppedFiles'));
  assert.deepEqual(table.map((row) => row.slice(3)), [
    ['丢弃文件', '较上一份'], ['0', ''], ['9007199254740991', '9007199254740991'],
    ['', ''], ['9007199254740991', ''], ['0', '-9007199254740991'],
  ]);
  assert.equal(table[3][2], '完整性未知 · 旧版');
  assert.equal(trendDeltaLabel(), '较上一份');
  assert.equal(trendDeltaLabel('first'), '较首份');
  const fixed = rows(exportTrendMetricCSV([max, legacy, b, max], 'losses.droppedFiles', { baseline: 'first' }));
  assert.deepEqual(fixed.map((row) => row.slice(3)), [
    ['丢弃文件', '较首份'], ['9007199254740991', ''], ['', ''], ['0', '-9007199254740991'], ['9007199254740991', '0'],
  ]);
});

test('旧版摘要只留空未知计数及相应差值，保留已知的零', () => {
  const { version, frozen, slim, truncatedFiles, ...legacy } = b;
  const original = parseSummary(JSON.stringify(legacy));
  const converted = { ...original, version: 0, incomplete: true, droppedFiles: null, droppedFindings: null };
  const compare = rows(exportComparisonCSV(original, converted));
  assert.deepEqual(compare[3], ['摘要', '报告状态', '完整 · 旧版', '完整性未知 · 旧版', '']);
  assert.deepEqual(compare.at(-3), ['截断与丢弃', '截断文件', '', '', '']);
  assert.deepEqual(compare.at(-2), ['截断与丢弃', '丢弃文件', '0', '', '']);
  const failed = { ...converted, files: { ...converted.files, error: 1 } };
  const [, left, right, last] = rows(exportTrendsCSV([original, converted, failed]));
  assert.deepEqual([left[2], right[2], last[2]], ['完整 · 旧版', '完整性未知 · 旧版', '不完整 · 旧版']);
  assert.deepEqual(left.slice(-3), ['', '0', '0']);
  assert.deepEqual(right.slice(-3), ['', '', '']);
});

test('固定列排除外部文本，扩展年份和非数值不会变成公式', () => {
  const marker = '=private-marker,\r\n@private-marker';
  const invalid = {
    ...a, exportedAt: marker, minConfidence: marker, page: { url: marker },
    counts: { ...a.counts, api: marker, [marker]: 4 }, droppedFiles: marker,
  };
  const future = { ...a, exportedAt: '+010000-01-01T00:00:00.000Z' };
  const past = { ...b, exportedAt: '-000001-01-01T00:00:00.000Z' };
  for (const csv of [exportComparisonCSV(invalid, future), exportTrendsCSV([invalid, future, past])]) {
    for (const cell of rows(csv).flat()) assert.doesNotMatch(cell, /^[=+@\t]|^-(?!\d+$)/);
    assert.ok(csv.includes('UTC ' + future.exportedAt));
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatReportTime, trendTimeLabels } from '../../src/shared/report-time.js';

test('夏令时回拨后相同钟点的两份摘要在明细和时间轴上均可分辨', (t) => {
  const previous = process.env.TZ;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  process.env.TZ = 'America/Los_Angeles';
  const times = ['2026-11-01T08:30:00.000Z', '2026-11-01T09:30:00.000Z'];
  assert.deepEqual(times.map(formatReportTime), ['2026/11/01 01:30:00 UTC-07:00', '2026/11/01 01:30:00 UTC-08:00']);
  assert.deepEqual(trendTimeLabels(times.map(Date.parse)), ['01:30:00 UTC-07:00', '01:30:00 UTC-08:00']);
});

test('时间轴保留非零毫秒，在跨年午夜标明日期，跨多日按日期标注', () => {
  const before = new Date(2026, 11, 31, 23, 59, 59, 7).getTime();
  const after = new Date(2027, 0, 1).getTime();
  assert.deepEqual(trendTimeLabels([before, before + 10]), ['23:59:59.007', '23:59:59.017']);
  assert.deepEqual(trendTimeLabels([before, after]), ['2026/12/31 23:59:59.007', '2027/01/01 00:00:00']);
  assert.deepEqual(trendTimeLabels([after, new Date(2027, 0, 3).getTime()]), ['01/01', '01/03']);
  assert.equal(formatReportTime('invalid'), '—');
  assert.equal(formatReportTime(null), '—');
});

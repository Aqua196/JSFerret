import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportSummary } from '../../src/core/export.js';
import { MAX_SUMMARIES, parseSummary } from '../../src/core/summary.js';
import { exportComparisonHTML, exportReportHTML, exportTrendMetricHTML } from '../../src/shared/report-html.js';
import { REPORT_METRICS } from '../../src/shared/report-metrics.js';

const first = parseSummary(exportSummary({}, { now: new Date('2026-01-02T03:04:05Z') }));
const max = Number.MAX_SAFE_INTEGER;
const second = {
  ...first, minConfidence: 'high', counts: { ...first.counts, url: max },
  confidence: { ...first.confidence, high: max }, files: { ...first.files, cached: 72345678912345 },
};
const old = {
  ...first, version: 0, incomplete: true, frozen: null, slim: null,
  truncatedFiles: null, droppedFiles: null, droppedFindings: null,
};

function checkStatic(html) {
  assert.ok(html.startsWith('<!doctype html>') && html.endsWith('</html>\n'));
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<script|<time\b|<iframe|<form|\ssrc=|href="[^#]|https?:|file:|2026-01|03:04:05|exportedAt/i);
}

test('静态摘要只含白名单统计，按给定顺序编号，时间变化不影响文件', () => {
  const reports = [second, old, first];
  const html = exportReportHTML(reports);
  checkStatic(html);
  assert.equal(exportReportHTML(reports.map((item) => ({ ...item, exportedAt: null }))), html);
  assert.equal(html.match(/<article /g).length, reports.length);
  assert.equal(html.match(/<td>—<\/td>/g).length, 3);
  assert.match(html, /完整性未知 · 旧版/);
  assert.match(html, /9007199254740991/);
  assert.doesNotMatch(exportReportHTML([first]), /href=/);
});

test('静态导出在写入任何行之前复核每份输入，不接受外部文本或不一致的计数', () => {
  for (const bad of [null, { ...first, page: 'private' }, { ...first, minConfidence: 'private' },
    { ...first, counts: second.counts }, { ...first, exportedAt: 'private' }]) {
    assert.equal(exportReportHTML([first, bad]), null);
    assert.equal(exportComparisonHTML(first, bad), null);
    assert.equal(exportTrendMetricHTML([first, bad], 'counts.total'), null);
  }
  assert.equal(exportReportHTML(Array(MAX_SUMMARIES + 1).fill(first)), null);
  assert.equal(exportTrendMetricHTML([first], 'counts.total'), null);
  assert.throws(() => exportTrendMetricHTML([first, second], 'private'), RangeError);
});

test('静态对比的筛选会从源码移除相同指标，仍保留未知项、阈值和有符号差值', () => {
  const sameFiles = { ...first, files: second.files };
  const settings = { changesOnly: true };
  const html = exportComparisonHTML(sameFiles, second, settings);
  checkStatic(html);
  assert.match(html, /\+9007199254740991/);
  assert.match(html, /最低置信度不同/);
  assert.doesNotMatch(html, /文件状态|缓存|72345678912345|个人信息/);
  assert.match(exportComparisonHTML(second, sameFiles), /-9007199254740991/);
  assert.match(exportComparisonHTML(first, first, settings), /全部指标均无变化/);
  assert.match(exportComparisonHTML(first, old, settings), /丢弃文件.*—/);
});

test('单项 HTML 只保留所选指标和相邻差值，未知值隔断差值，零值可读', () => {
  const selected = [first, old, second];
  for (const { group, key } of REPORT_METRICS) checkStatic(exportTrendMetricHTML(selected, group + '.' + key));
  const html = exportTrendMetricHTML(selected, 'counts.total');
  assert.match(html, /末份较首份 \+9007199254740991/);
  assert.doesNotMatch(html, /文件状态|缓存|72345678912345|个人信息|缺失|仅统计已知计数/);
  const missing = exportTrendMetricHTML(selected, 'losses.droppedFiles');
  assert.match(missing, /已知 2 份 · 缺失 1 份。最小值和最大值仅统计已知计数/);
  assert.match(missing, /最小值 0 · 最大值 0 · 末份较首份 0/);
  assert.equal(missing.match(/较上一份<\/span>—/g).length, 2);
  assert.equal(missing.match(/<meter /g).length, 2);
  const allMissing = exportTrendMetricHTML([old, old], 'losses.droppedFiles');
  assert.match(allMissing, /已知 0 份 · 缺失 2 份/);
  assert.match(allMissing, /最小值 — · 最大值 — · 末份较首份 —/);
  assert.doesNotMatch(allMissing, /<meter |所有“较首份”差值均未知/);
});

test('单项 HTML 的表头和窄屏标签显示较首份，首份缺失时差值均为未知', () => {
  const settings = { baseline: 'first' };
  const html = exportTrendMetricHTML([second, first, first], 'counts.total', settings);
  checkStatic(html);
  assert.match(html, /差值以输入的首份摘要为基准/);
  assert.match(html, /<th scope="col">较首份<\/th>/);
  assert.doesNotMatch(html, /较上一份/);
  assert.equal(html.match(/较首份<\/span>-9007199254740991/g).length, 2);
  const unknown = exportTrendMetricHTML([old, first, second], 'losses.droppedFiles', settings);
  assert.match(unknown, /首份缺少此指标，所有“较首份”差值均未知/);
  assert.match(unknown, /较首份<\/span>首份/);
  assert.equal(unknown.match(/较首份<\/span>—/g).length, 2);
});

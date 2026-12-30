import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anonymizeReport, anonymizeReportResult, MAX_REPORT_BYTES } from '../../src/core/anonymize.js';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import { parseSummary, compareSummaries } from '../../src/core/summary.js';

const marker = 'local-test-marker';
const now = new Date('2026-01-15T10:20:30Z');
const state = {
  pageUrl: 'https://' + marker + '.test/',
  findings: [
    { category: 'api', value: '/' + marker, confidence: 'medium', count: 3 },
    { category: 'secret', value: marker, confidence: 'high', count: 2 },
    { category: 'pii', value: marker + '@example.test', confidence: 'low' },
  ],
  files: [{ url: marker, kind: 'inline', status: 'ok', truncated: true }],
  stats: { droppedFiles: 1, droppedFindings: 3 },
};

test('脱敏重算与直接导出保持一致，统计去重行并遵循原始阈值', () => {
  for (const minConfidence of ['low', 'medium', 'high']) {
    const options = { minConfidence, now };
    const summary = anonymizeReport(exportJSON(state, options));
    assert.deepEqual(summary, parseSummary(exportSummary(state, options)));
    assert.doesNotMatch(JSON.stringify(summary), /marker|pageUrl|label|https|ruleId|sources/i);
  }
});

test('旧报告只留下已知统计，转换结果可重新读取和双向比较', () => {
  const current = JSON.parse(exportJSON(state, { now }));
  const { tool, exportedAt, minConfidence, counts, findings, files } = current;
  const old = { tool, exportedAt, minConfidence, counts, findings, files, page: { url: marker, title: marker } };
  Object.assign(findings.secret[0], { value: marker, note: marker, sources: [{ snippet: marker, file: marker }] });
  delete files[0].truncated;
  const summary = anonymizeReport(JSON.stringify(old));
  assert.equal(summary.version, 0);
  assert.equal(summary.incomplete, true);
  assert.doesNotMatch(JSON.stringify(summary), /marker|snippet|sources/);
  assert.deepEqual(parseSummary(JSON.stringify(summary)), summary);
  const other = parseSummary(exportSummary(state));
  for (const delta of [compareSummaries(summary, other), compareSummaries(other, summary)]) {
    assert.equal(delta.counts.total.delta, 0);
    for (const row of Object.values(delta.losses)) assert.equal(row.delta, null);
  }
  for (const field of ['slim', 'frozen', 'truncatedFiles', 'droppedFiles', 'droppedFindings']) {
    assert.equal(summary[field], null);
    assert.equal(parseSummary(JSON.stringify({ ...summary, [field]: 0 })), null);
  }
  assert.equal(parseSummary(JSON.stringify({ ...summary, incomplete: false })), null);
});

test('拒绝错误类型、矛盾的计数和伪装为报告的摘要', () => {
  const current = JSON.parse(exportJSON(state, { now }));
  for (const input of [null, '', '{', 'null', '[]', exportSummary(state), current, '0', 'true']) {
    assert.equal(anonymizeReport(input), null);
  }
  for (const patch of [
    { tool: 'other' }, { exportedAt: marker }, { redacted: false }, { minConfidence: 'high' },
    { incomplete: false }, { frozen: 1 }, { page: null }, { unknown: marker }, { droppedFiles: -1 },
    { counts: { ...current.counts, api: 3 } }, { findings: { ...current.findings, secret: null } },
    { files: [null] }, { files: [{ status: '__proto__' }] }, { files: [{ status: 'ok', truncated: 1 }] },
  ]) assert.equal(anonymizeReport(JSON.stringify({ ...current, ...patch })), null);
  for (const item of [null, { value: marker, confidence: 'constructor' }, { confidence: 'high' }]) {
    const invalid = structuredClone(current);
    invalid.findings.secret = [item];
    assert.equal(anonymizeReport(JSON.stringify(invalid)), null);
  }
});

test('按 UTF-8 字节和 JSON 复杂度限制离线输入', () => {
  const current = exportJSON(state, { now });
  const exact = current.padEnd(MAX_REPORT_BYTES - (Buffer.byteLength(current) - current.length));
  assert.ok(anonymizeReport(exact));
  assert.equal(anonymizeReport(exact + ' '), null);
  assert.equal(anonymizeReport(current.replace('已脱敏', '文'.repeat(6000000))), null);
  const deep = JSON.parse(current);
  deep.page.extra = JSON.parse('['.repeat(33) + ']'.repeat(33));
  assert.equal(anonymizeReport(JSON.stringify(deep)), null);
  assert.deepEqual(anonymizeReportResult(JSON.stringify(deep)), { summary: null, error: 'structure' });
  assert.deepEqual(anonymizeReportResult('{' + marker), { summary: null });
  assert.deepEqual(anonymizeReportResult(current), { summary: anonymizeReport(current) });
});

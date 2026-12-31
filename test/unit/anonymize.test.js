import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  anonymizeReport, anonymizeReportResult, MAX_REPORT_BYTES, readReportBuffer, readReportFile,
} from '../../src/core/anonymize.js';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import { parseSummary, compareSummaries, SUMMARY_MAX_BYTES } from '../../src/core/summary.js';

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

test('大小报告均拒绝重复字段，任意字符串中的冒号、转义符和数字不计入结构', () => {
  const current = JSON.parse(exportJSON(state, { now }));
  current.page.extra = { 'key:"': '1e-999,"status":12,"status":2\\":', score: 0.375 };
  for (const size of [0, 50000]) {
    const input = JSON.stringify(current).padEnd(size);
    assert.ok(anonymizeReport(input));
    const duplicate = input.replace('"status":', '"status":"error", "st\\u0061tus":');
    assert.deepEqual(readReportFile(duplicate, Buffer.byteLength(duplicate)), { error: 'duplicate' });
    assert.deepEqual(readReportBuffer(new TextEncoder().encode(duplicate).buffer), { error: 'duplicate' });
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
  assert.deepEqual(readReportBuffer(new TextEncoder().encode(JSON.stringify(deep)).buffer), { error: 'structure' });
  assert.deepEqual(anonymizeReportResult('{' + marker), { summary: null });
  assert.deepEqual(anonymizeReportResult(current), { summary: anonymizeReport(current) });
});

test('原始文件字节数须符合 UTF-8 正文和可选的 BOM', () => {
  const current = exportJSON(state, { now });
  const bytes = Buffer.byteLength(current);
  for (const value of [undefined, null, NaN, Infinity, -1, bytes - 1, bytes + 1, bytes + 0.5, String(bytes)]) {
    assert.deepEqual(readReportFile(current, value), { error: 'invalid' });
  }
  const expected = { summaries: [anonymizeReport(current)], converted: true };
  assert.deepEqual(readReportFile(current, bytes), expected);
  assert.deepEqual(readReportFile(current, bytes + 3), expected);
  const over = current.replace('已脱敏', '文'.repeat(6000000));
  assert.deepEqual(readReportFile(over, over.length), { error: 'size' });
});

test('跨分块边界的中文与代理对按原始字节计数，BOM 也计入 16 MiB', () => {
  const report = JSON.parse(exportJSON(state, { now }));
  report.page.title = '占位';
  const input = JSON.stringify(report);
  const prefix = input.slice(0, input.indexOf('占位'));
  const expected = anonymizeReport(input);
  for (const distance of [1, 2, 3]) {
    const lead = 'a'.repeat(65536 - Buffer.byteLength(prefix) - distance);
    const text = input.replace('占位', lead + '📝文'.repeat(12000));
    const result = readReportFile(text, Buffer.byteLength(text));
    assert.deepEqual(result.summaries, [expected]);
  }
  const exact = input + ' '.repeat(MAX_REPORT_BYTES - Buffer.byteLength(input) - 3);
  assert.deepEqual(readReportFile(exact, MAX_REPORT_BYTES).summaries, [expected]);
  assert.deepEqual(readReportFile(exact + ' ', MAX_REPORT_BYTES + 1), { error: 'size' });
});

test('原始缓冲区按严格 UTF-8 解码，即使丢弃的元数据中也不能含有无效字节', () => {
  const report = JSON.parse(exportJSON(state, { now }));
  report.page.title = '中文📝';
  const text = JSON.stringify(report);
  const expected = readReportFile(text, Buffer.byteLength(text));
  const encoder = new TextEncoder();
  assert.equal(expected.converted, true);
  assert.deepEqual(readReportBuffer(encoder.encode(text).buffer), expected);
  assert.deepEqual(readReportBuffer(encoder.encode('\ufeff' + text).buffer), expected);
  assert.deepEqual(readReportBuffer(encoder.encode('\ufeff\ufeff' + text).buffer), { error: 'invalid' });
  assert.deepEqual(readReportBuffer(text), { error: 'invalid' });
  const bytes = encoder.encode(text);
  bytes[bytes.indexOf(0xf0)] = 0xff;
  assert.deepEqual(readReportBuffer(bytes.buffer), { error: 'encoding' });
});

test('原始缓冲区的 32 KiB 摘要上限和 16 MiB 报告上限都包含 BOM', () => {
  const encoder = new TextEncoder();
  const summary = exportSummary(state, { now });
  const small = new Uint8Array(SUMMARY_MAX_BYTES + 1).fill(0x20);
  small.set(encoder.encode('\ufeff' + summary));
  assert.deepEqual(readReportBuffer(small.buffer.slice(0, SUMMARY_MAX_BYTES)), {
    summaries: [parseSummary(summary)], converted: false,
  });
  assert.deepEqual(readReportBuffer(small.buffer), { error: 'invalid' });
  const large = new Uint8Array(MAX_REPORT_BYTES + 1).fill(0x20);
  large.set(encoder.encode('\ufeff' + exportJSON(state, { now })));
  assert.deepEqual(readReportBuffer(large.buffer.slice(0, MAX_REPORT_BYTES)), {
    summaries: [parseSummary(summary)], converted: true,
  });
  large[MAX_REPORT_BYTES] = 0xff;
  assert.deepEqual(readReportBuffer(large.buffer), { error: 'size' });
});

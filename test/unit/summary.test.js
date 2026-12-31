import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import {
  compareSummaries, exportSingleSummary, exportSummaryCollection, exportSummaryFile, hasUndatedSummary,
  inspectSummaryFile, MAX_SUMMARIES, parseSummary, parseSummaryFile, summaryCompleteness, SUMMARY_MAX_BYTES,
} from '../../src/core/summary.js';
import { appendSummaries } from '../../src/core/trends.js';

const now = new Date('2026-01-02T03:04:05.000Z');
const sample = {
  findings: [
    { category: 'api', value: '/one', confidence: 'high' },
    { category: 'domain', value: 'page.test', confidence: 'low' },
  ],
  files: [{ url: 'https://page.test/file.js', status: 'ok' }],
};
const text = exportSummary(sample, { now });
const valid = JSON.parse(text);

test('重复字段会覆盖已有记录，即使拼写不同也应拒绝，独立对象可拥有相同字段', () => {
  const collection = exportSummaryCollection([valid, valid]);
  const sequence = exportSummaryFile([valid], { hideTime: true });
  for (const input of [
    collection.replace('"summaries":', '"summaries":[],"summaries":'),
    sequence.replace('"summaries":', '"summari\\u0065s" : [],"summaries":'),
    text.replace('"ok":', '"ok": 14, "ok":'),
    text.replace('"exportedAt":', '"exportedAt": null, "exportedAt":'),
  ]) {
    assert.deepEqual(inspectSummaryFile(input), { error: 'duplicate' });
    assert.equal(parseSummary(input), null);
    assert.equal(parseSummaryFile(input), null);
  }
  assert.deepEqual(parseSummaryFile(collection), [valid, valid]);
  assert.deepEqual(parseSummary(text.replace('"ok"', '"\\u006fk"')), valid);
});

test('拒绝因精度损失被当作有效整数的版本和计数，保留精确的指数写法', () => {
  const compact = JSON.stringify(valid);
  for (const input of [
    compact.replace('"version":1', '"version":1.0000000000000001'),
    compact.replace('"droppedFiles":0', '"droppedFiles":1e-999'),
    compact.replace('"ok":1', '"ok":9007199254740980.4'),
  ]) assert.equal(parseSummary(input), null);
  for (const one of ['1.00', '0.01e2', '10e-1', '1.0e+0']) {
    assert.deepEqual(parseSummary(compact.replace('"ok":1', '"ok":' + one)), valid);
  }
  assert.deepEqual(parseSummary(compact.replace('"droppedFiles":0', '"droppedFiles":0e-999')), valid);
});

test('无时间序列允许单份，往返时彻底移除时间，单份取样和普通合集仍要求时间', () => {
  const { exportedAt, ...item } = valid;
  const undated = { ...item, exportedAt: null };
  const sequence = exportSummaryFile([valid], { hideTime: true });
  assert.deepEqual(JSON.parse(sequence), { tool: 'JSFerret', format: 'sequence', version: 1, summaries: [item] });
  assert.deepEqual(inspectSummaryFile(sequence), { summaries: [undated] });
  assert.equal(exportSummaryFile([undated]), sequence);
  assert.equal(exportSummaryFile([valid]), exportSingleSummary(valid));
  assert.equal(exportSummaryFile([valid, valid]), exportSummaryCollection([valid, valid]));
  assert.equal(valid.exportedAt, now.toISOString());
  assert.equal(hasUndatedSummary([valid, undated]), true);
  assert.equal(hasUndatedSummary([valid, item]), false);
  assert.equal(hasUndatedSummary([]), false);
  for (const input of [sequence, JSON.stringify(item), JSON.stringify(undated)]) assert.equal(parseSummary(input), null);
  for (const invalid of [item, undated]) {
    assert.equal(parseSummaryFile(JSON.stringify(invalid)), null);
    assert.equal(exportSingleSummary(invalid), null);
    assert.equal(exportSummaryCollection([valid, invalid]), null);
  }
});

test('混合导出按原序整批省略时间，重复项与旧版未知值完整往返', () => {
  const { version, frozen, slim, truncatedFiles, ...original } = valid;
  const legacy = parseSummary(JSON.stringify(original));
  const converted = {
    ...legacy, exportedAt: null, version: 0, incomplete: true, droppedFiles: null, droppedFindings: null,
  };
  const earlier = { ...valid, exportedAt: '2000-01-01T00:00:00.000Z', incomplete: true, slim: true };
  const items = [valid, earlier, converted, legacy, valid];
  const sequence = exportSummaryFile(items);
  assert.doesNotMatch(sequence, /exportedAt|2026-|2000-/);
  const parsed = parseSummaryFile(sequence);
  assert.deepEqual(parsed, items.map((item) => ({ ...item, exportedAt: null })));
  assert.equal(exportSummaryFile(parsed), sequence);
  assert.equal(summaryCompleteness(parsed[2]), 'unknown');
  assert.equal(compareSummaries(parsed[0], parsed[2]).losses.droppedFiles.delta, null);
  const { exportedAt, ...legacyFields } = original;
  assert.deepEqual(JSON.parse(sequence).summaries[3], legacyFields);
});

test('无时间序列严格校验头部和成员，拒绝时间字段、正文、嵌套及不一致统计', () => {
  const { exportedAt, ...item } = valid;
  const file = { tool: 'JSFerret', format: 'sequence', version: 1, summaries: [item] };
  for (const patch of [
    { tool: 'other' }, { version: '1' }, { format: 'collection' }, { exportedAt: null },
    { summaries: null }, { summaries: [] }, { summaries: [item, file] }, { summaries: [item, null] },
    { summaries: [item, valid] }, { summaries: [{ ...item, exportedAt: null }] },
    { summaries: [{ ...item, exportedAt: '' }] }, { summaries: [{ ...item, page: 'private-marker' }] },
    { summaries: [{ ...item, version: 2 }] }, { summaries: [{ ...item, droppedFiles: 1 }] },
    { summaries: [{ ...item, counts: { ...item.counts, api: 2 } }] },
  ]) {
    const corrupt = JSON.stringify({ ...file, ...patch });
    assert.deepEqual(inspectSummaryFile(corrupt), { error: 'invalid' });
    assert.equal(parseSummaryFile(corrupt), null);
  }
  for (const items of [null, [], [null], [item], [valid, { ...valid, exportedAt: 'bad' }],
    [{ ...valid, site: 'private-marker' }], [{ ...valid, files: null }]]) {
    assert.equal(exportSummaryFile(items, { hideTime: true }), null);
  }
});

test('无时间序列遵守 32 KiB 和 30 份边界，超量输入提供专用错误', () => {
  const undated = { ...valid, exportedAt: null, incomplete: true, droppedFiles: Number.MAX_SAFE_INTEGER };
  const full = Array(MAX_SUMMARIES).fill(undated);
  const sequence = exportSummaryFile(full);
  assert.ok(Buffer.byteLength(sequence) <= SUMMARY_MAX_BYTES);
  const padded = sequence.padEnd(SUMMARY_MAX_BYTES);
  assert.deepEqual(parseSummaryFile(padded), full);
  assert.equal(parseSummaryFile(padded + ' '), null);
  const tooMany = JSON.parse(sequence);
  tooMany.summaries.push(tooMany.summaries[0]);
  assert.deepEqual(inspectSummaryFile(JSON.stringify(tooMany)), { error: 'limit' });
  assert.equal(exportSummaryFile([...full, valid]), null);
});

test('合集兼容各版本摘要，保留同一时刻的原始顺序和旧版未知值', () => {
  const { version, frozen, slim, truncatedFiles, ...original } = valid;
  const legacy = parseSummary(JSON.stringify(original));
  const converted = { ...legacy, version: 0, incomplete: true, droppedFiles: null, droppedFindings: null };
  const items = [converted, valid, legacy];
  const collection = exportSummaryCollection(items);
  assert.deepEqual(parseSummaryFile(collection), items);
  assert.deepEqual(parseSummaryFile(text), [valid]);
  assert.equal(parseSummary(collection), null);
  assert.deepEqual(appendSummaries([], [collection]), items);
  assert.deepEqual(appendSummaries([], [text, collection]), [valid, ...items]);
  assert.deepEqual(appendSummaries([converted], [collection]), [converted, ...items]);
  assert.deepEqual(JSON.parse(collection).summaries.at(-1), original);
  assert.deepEqual(JSON.parse(exportSingleSummary(legacy)), original);
  for (const item of items) assert.deepEqual(parseSummary(exportSingleSummary(item)), item);
  assert.equal(exportSingleSummary({ ...legacy, site: 'private-marker' }), null);
  assert.equal(exportSingleSummary({ ...valid, droppedFiles: -1 }), null);
});

test('合集拒绝正文、未知字段、嵌套、非法头部和混合无效条目', () => {
  const current = JSON.parse(exportSummaryCollection([valid, valid]));
  for (const patch of [
    { tool: 'other' }, { format: 'other' }, { version: '1' }, { page: {} },
    { summaries: null }, { summaries: [] }, { summaries: [valid] },
    { summaries: [valid, { ...valid, host: 'private-marker' }] },
    { summaries: [valid, current] }, { summaries: [valid, JSON.parse(exportJSON(sample))] },
  ]) {
    const corrupt = JSON.stringify({ ...current, ...patch });
    assert.equal(parseSummaryFile(corrupt), null);
    assert.equal(appendSummaries([], [text, corrupt]), null);
  }
  assert.equal(exportSummaryCollection([{ ...valid, page: { url: 'private-marker' } }, valid]), null);
  assert.equal(exportSummaryCollection([valid]), null);
  assert.equal(exportSummaryCollection(null), null);
});

test('合集按展开后的条数和实际文件大小设限，最大计数的 30 项可再次导入', () => {
  const maximum = {
    ...valid, incomplete: true, droppedFindings: Number.MAX_SAFE_INTEGER,
    droppedFiles: Number.MAX_SAFE_INTEGER, exportedAt: '+010000-01-01T00:00:00.000Z',
  };
  const full = Array(MAX_SUMMARIES).fill(maximum);
  const collection = exportSummaryCollection(full);
  assert.ok(Buffer.byteLength(collection) <= SUMMARY_MAX_BYTES);
  assert.deepEqual(appendSummaries([], [collection]), full);
  assert.equal(appendSummaries([], [text, collection]), null);
  assert.equal(appendSummaries([valid], [collection]), null);
  assert.equal(exportSummaryCollection([...full, valid]), null);
  assert.equal(parseSummaryFile(collection.padEnd(SUMMARY_MAX_BYTES + 1)), null);
  assert.deepEqual(parseSummaryFile(collection.padEnd(SUMMARY_MAX_BYTES)), full);
});

test('接受本扩展的当前与旧版匿名摘要，未知截断数量不产生差值', () => {
  assert.equal(valid.version, 1);
  assert.deepEqual(parseSummary(text), valid);
  const old = JSON.parse(text);
  delete old.version;
  assert.deepEqual(parseSummary(JSON.stringify(old)), valid);
  delete old.frozen;
  delete old.slim;
  delete old.truncatedFiles;
  const legacy = parseSummary(JSON.stringify(old));
  assert.equal(legacy.frozen, null);
  assert.equal(legacy.slim, null);
  assert.equal(legacy.truncatedFiles, null);
  assert.equal(summaryCompleteness(legacy), 'complete');
  assert.equal(summaryCompleteness({ ...legacy, incomplete: true }), 'incomplete');
  const result = compareSummaries(legacy, valid);
  assert.deepEqual(result.losses.truncatedFiles, { a: null, b: 0, delta: null });
  assert.equal(result.counts.total.delta, 0);
  assert.equal(result.thresholdMismatch, false);
  assert.equal(result.incomplete, false);
  assert.equal(result.unknownCompleteness, false);
});

test('由旧版完整报告生成的摘要仅在有文件未成功处理时判定为不完整', () => {
  const converted = {
    ...valid, version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  };
  for (const files of [{ ok: 0 }, { ok: 1 }, { ok: 0, cached: 3 }]) {
    const item = parseSummary(JSON.stringify({ ...converted, files: { ...converted.files, ...files } }));
    assert.equal(item.incomplete, true);
    assert.equal(summaryCompleteness(item), 'unknown');
    const diff = compareSummaries(valid, item);
    assert.equal(diff.incomplete, false);
    assert.equal(diff.unknownCompleteness, true);
  }
  for (const status of ['queued', 'running', 'skipped', 'blocked', 'error']) {
    const item = parseSummary(JSON.stringify({
      ...converted, files: { ...converted.files, [status]: 1 },
    }));
    assert.equal(summaryCompleteness(item), 'incomplete');
    const mixed = compareSummaries(item, converted);
    assert.equal(mixed.incomplete, true);
    assert.equal(mixed.unknownCompleteness, true);
    assert.equal(compareSummaries(item, valid).unknownCompleteness, false);
  }
});

test('拒绝越界、错误格式、完整报告、偏好设置和多余字段', () => {
  assert.deepEqual(parseSummary(text.padEnd(SUMMARY_MAX_BYTES)), valid);
  for (const input of [
    text.padEnd(SUMMARY_MAX_BYTES + 1), null, valid, 'null', '[]', '{', 'alert(1)',
    exportJSON(sample), '{"settings":{"enabled":true}}', text + text,
    '{"__proto__":{},' + text.slice(1),
  ]) assert.equal(parseSummary(input), null);
  for (const patch of [
    { tool: 'other' }, { format: 'report' }, { version: '1' }, { version: 2 }, { version: null },
    { exportedAt: '2026-02-30T03:04:05.000Z' }, { exportedAt: 0 }, { minConfidence: 'constructor' },
    { frozen: 0 }, { slim: null }, { incomplete: 'false' }, { truncatedFiles: undefined },
    { page: {} }, { counts: { ...valid.counts, path: '/ignored' } },
    { confidence: { ...valid.confidence, other: 0 } }, { files: { ...valid.files, status: 'error' } },
    { files: [] }, { counts: null }, { version: undefined, frozen: undefined },
  ]) assert.equal(parseSummary(JSON.stringify({ ...valid, ...patch })), null);
});

test('拒绝非法数字、求和溢出、分类和置信度不一致、矛盾的完成状态', () => {
  for (const count of [-1, 1.1, '2', true, null, Number.MAX_SAFE_INTEGER + 1]) {
    for (const group of ['confidence', 'counts', 'files']) {
      const invalid = JSON.parse(text);
      invalid[group][Object.keys(invalid[group])[0]] = count;
      assert.equal(parseSummary(JSON.stringify(invalid)), null);
    }
    assert.equal(parseSummary(JSON.stringify({ ...valid, incomplete: true, droppedFiles: count })), null);
  }
  for (const patch of [
    { files: { ...valid.files, cached: Number.MAX_SAFE_INTEGER } },
    { counts: { ...valid.counts, api: 4 } }, { minConfidence: 'medium' },
    { incomplete: true, truncatedFiles: 2 }, { truncatedFiles: 1 }, { slim: true },
    { droppedFindings: 1 }, { files: { ...valid.files, queued: 1 } },
  ]) assert.equal(parseSummary(JSON.stringify({ ...valid, ...patch })), null);
});

test('按 B 减 A 比较，交换时差值反向，截断文件不重复计数', () => {
  const second = parseSummary(exportSummary({
    ...sample,
    files: [
      { url: 'a', status: 'cached', truncated: true },
      { url: 'b', status: 'blocked' },
    ],
    stats: { droppedFindings: 4, droppedFiles: 1 },
  }, { now, minConfidence: 'high' }));
  const result = compareSummaries(valid, second);
  assert.equal(result.thresholdMismatch, true);
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.counts.total, { a: 2, b: 1, delta: -1 });
  assert.equal(result.counts.domain.delta, -1);
  assert.equal(result.confidence.low.delta, -1);
  assert.equal(result.files.total.delta, 1);
  assert.equal(result.files.ok.delta, -1);
  assert.equal(result.files.cached.delta, 1);
  assert.equal(result.losses.truncatedFiles.delta, 1);
  assert.equal(result.losses.droppedFiles.delta, 1);
  assert.equal(result.losses.droppedFindings.delta, 4);
  assert.deepEqual(compareSummaries(second, valid).counts.total, { a: 1, b: 2, delta: 1 });
});

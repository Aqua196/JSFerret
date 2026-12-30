import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { anonymizeReport, MAX_REPORT_BYTES } from '../../src/core/anonymize.js';
import { exportJSON } from '../../src/core/export.js';
import { MAX_SUMMARIES, parseSummaryFile } from '../../src/core/summary.js';
import { exportTrendsCSV } from '../../src/shared/report-csv.js';

const cli = fileURLToPath(new URL('../../tools/anonymize.mjs', import.meta.url));
const marker = 'private-cli-marker';
const report = JSON.parse(exportJSON({
  pageUrl: 'https://' + marker + '.test/',
  findings: [{ category: 'api', value: '/' + marker, confidence: 'high' }],
  files: [{ status: 'ok', url: marker }],
}, { now: new Date('2026-01-02T03:04:05Z') }));
report.page.title = '私密' + marker;
const current = JSON.stringify(report);
const { tool, exportedAt, page, minConfidence, counts, findings, files } = report;
const old = JSON.stringify({ tool, exportedAt, page, minConfidence, counts, findings, files });

function run(options, args = []) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 8000, ...options });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function checkFailure({ status, stdout, stderr }, message) {
  assert.equal(status, 1);
  assert.equal(stdout ?? '', '');
  assert.match(stderr, message);
  assert.ok(!stderr.includes(marker));
  assert.doesNotMatch(stderr, /Error|\bat |\.mjs:\d|EBADF|EPIPE/);
}

test('脱敏命令仅输出与离线转换一致的匿名统计，兼容旧报告和 UTF-8 BOM', () => {
  for (const input of [current, old]) {
    const { status, stdout, stderr } = run({ input: '\uFEFF' + input });
    assert.equal(status, 0);
    assert.equal(stderr, '');
    assert.ok(!stdout.includes(marker));
    assert.deepEqual(JSON.parse(stdout), anonymizeReport(input));
  }
});

test('单份 CSV 与趋势页逐字节一致，已知零和旧版未知值可区分', () => {
  for (const input of [current, old]) {
    const { status, stdout, stderr } = run({ input: '\uFEFF' + input }, ['--csv']);
    assert.equal(status, 0);
    assert.equal(stderr, '');
    assert.equal(stdout, exportTrendsCSV([anonymizeReport(input)]));
    assert.ok(!stdout.includes(marker));
    assert.ok(stdout.startsWith('\uFEFF导出时间（UTC）'));
    const [, row, end] = stdout.split('\r\n');
    assert.equal(end, '');
    assert.equal(row.split(',')[2], input === old ? '完整性未知 · 旧版' : '完整');
    assert.deepEqual(row.split(',').slice(-3), input === old ? ['', '', ''] : ['0', '0', '0']);
  }
});

test('空输入、拼接报告、非法或残缺的 UTF-8 和文件参数不会回显原文', () => {
  const invalid = Buffer.from(current);
  invalid[invalid.indexOf('私')] = 0xff;
  const truncated = Buffer.concat([Buffer.from(current), Buffer.from([0xe4])]);
  for (const input of ['', marker, current + current, invalid, truncated]) {
    checkFailure(run({ input }), /报告/);
  }
  checkFailure(run({ input: current }, [marker]), /用法/);
});

test('按字节接受 16 MiB，超过一字节立即退出，无需等输入流结束', async () => {
  const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20);
  buffer.write(current);
  const result = run({ input: buffer.subarray(0, MAX_REPORT_BYTES) });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), anonymizeReport(current));

  const child = spawn(process.execPath, [cli], { timeout: 8000 });
  child.stdin.write(buffer);
  const [[status, signal], stdout, stderr] = await Promise.all([
    once(child, 'close'), text(child.stdout), text(child.stderr),
  ]);
  assert.equal(signal, null);
  checkFailure({ status, stdout, stderr }, /16 MiB/);
});

test('无法读取标准输入或写入标准输出时安全失败', (t) => {
  const writeOnly = openSync(devNull, 'w');
  t.after(() => closeSync(writeOnly));
  const readOnly = openSync(devNull, 'r');
  t.after(() => closeSync(readOnly));
  checkFailure(run({ stdio: [writeOnly, 'pipe', 'pipe'] }), /读取/);
  checkFailure(run({ input: current, stdio: ['pipe', readOnly, 'pipe'] }), /写入/);
  checkFailure(run({ input: current, stdio: ['pipe', readOnly, 'pipe'] }, ['--csv']), /写入/);
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), marker + '-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const valid = join(directory, marker + ' 第一份.json');
  const other = join(directory, marker + ' 第二份.json');
  writeFileSync(valid, '\uFEFF' + current);
  return { directory, valid, other };
}

test('批量脱敏按参数顺序保存 2 至 30 份新旧报告，保留重复项', (t) => {
  const { valid, other } = fixture(t);
  const earlier = old.replace(exportedAt, '2025-01-02T03:04:05.000Z');
  writeFileSync(other, earlier);
  for (const length of [2, MAX_SUMMARIES]) {
    const paths = [valid, ...Array(length - 1).fill(other)];
    const result = run({ input: marker }, ['--collection', ...paths]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes(marker));
    const expected = [
      anonymizeReport(current), ...Array(length - 1).fill(anonymizeReport(earlier)),
    ];
    assert.deepEqual(parseSummaryFile(result.stdout), expected);
    const csv = run({ input: marker }, ['--csv', '--collection', ...paths]);
    assert.equal(csv.status, 0);
    assert.equal(csv.stderr, '');
    assert.equal(csv.stdout, exportTrendsCSV(expected));
    assert.ok(!csv.stdout.includes(marker));
  }
  for (const length of [0, 1, MAX_SUMMARIES + 1]) {
    checkFailure(run({}, ['--collection', ...Array(length).fill(valid)]), /用法/);
    checkFailure(run({}, ['--csv', '--collection', ...Array(length).fill(valid)]), /用法/);
  }
});

test('CSV 参数错误或输入无效时整批失败，不写表头或已完成的行', (t) => {
  const { valid, other } = fixture(t);
  checkFailure(run({ input: current }, ['--csv', '--csv']), /用法/);
  checkFailure(run({ input: marker }, ['--csv']), /完整报告/);
  writeFileSync(other, marker);
  checkFailure(run({}, ['--csv', '--collection', valid, other, valid]), /^第 2 份报告：请输入一份/);
  truncateSync(other, MAX_REPORT_BYTES + 1);
  checkFailure(run({}, ['--csv', '--collection', valid, other]), /^第 2 份报告：报告超过 16 MiB/);
});

test('批量脱敏拒绝缺失、非常规、无效和损坏的输入，失败不输出部分结果', (t) => {
  const { directory, valid, other } = fixture(t);
  const batch = (path) => run({}, ['--collection', valid, path, valid]);
  checkFailure(batch(other), /^第 2 份报告：无法读取本地报告。\n$/);
  for (const path of [directory, devNull, 'https://' + marker + '.test/']) {
    checkFailure(batch(path), /^第 2 份报告：请选择本地常规文件。\n$/);
  }
  writeFileSync(other, marker);
  checkFailure(batch(other), /^第 2 份报告：请输入一份 JSFerret 完整报告 JSON。\n$/);
  const broken = Buffer.from(current);
  broken[broken.indexOf('私')] = 0xff;
  writeFileSync(other, broken);
  checkFailure(run({}, ['--collection', valid, valid, other]), /^第 3 份报告：无法读取 UTF-8 报告。\n$/);
});

test('批量脱敏逐份限定 16 MiB，跨读取边界的 UTF-8 仍能解码', (t) => {
  const { valid, other } = fixture(t);
  const bytes = Buffer.alloc(MAX_REPORT_BYTES, 0x20);
  bytes.write(current, 65535 - Buffer.from(current).indexOf('私'));
  writeFileSync(other, bytes);
  const result = run({}, ['--collection', other, valid]);
  assert.equal(result.status, 0);
  assert.deepEqual(parseSummaryFile(result.stdout), [anonymizeReport(current), anonymizeReport(current)]);
  truncateSync(other, MAX_REPORT_BYTES + 1);
  checkFailure(run({}, ['--collection', valid, other]), /^第 2 份报告：报告超过 16 MiB。\n$/);
});

test('结构超过上限的完整报告提示直接导出统计摘要，单份和批量均无部分结果', (t) => {
  const { valid, other } = fixture(t);
  const file = { status: 'ok', sources: Array(2000).fill('a.js') };
  const complex = JSON.stringify({ ...report, files: Array(250).fill(file) });
  assert.ok(Buffer.byteLength(complex) < MAX_REPORT_BYTES);
  writeFileSync(other, complex);
  checkFailure(run({ input: complex }), /结构.*上限.*原页面.*统计摘要/);
  checkFailure(run({}, ['--collection', valid, other]), /^第 2 份报告：.*结构.*上限.*原页面.*统计摘要/);
});

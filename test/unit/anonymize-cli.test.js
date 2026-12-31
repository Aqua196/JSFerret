import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { anonymizeReport, MAX_REPORT_BYTES } from '../../src/core/anonymize.js';
import { exportJSON } from '../../src/core/export.js';
import {
  exportSummaryCollection, exportSummaryFile, MAX_SUMMARIES, parseSummaryFile, SUMMARY_MAX_BYTES,
} from '../../src/core/summary.js';
import { exportComparisonCSV, exportTrendMetricCSV, exportTrendsCSV } from '../../src/shared/report-csv.js';
import { exportComparisonHTML, exportReportHTML, exportTrendMetricHTML } from '../../src/shared/report-html.js';
import {
  comparisonPreview, exportComparisonMarkdown, exportOverviewMarkdown, exportSummaryMarkdown,
  overviewPreview, spreadsheetText, summaryPreview,
} from '../../src/shared/report-markdown.js';
import { REPORT_METRICS, trendMetricLabel } from '../../src/shared/report-metrics.js';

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

function run(options, args = [], nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, cli, ...args], { encoding: 'utf8', timeout: 8000, ...options });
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
  checkFailure(run({ input: current }, [marker]), /单个文件.*< report\.json.*多个文件.*--collection/);
  checkFailure(run({ input: current }, ['--' + marker]), /^未知选项。.*--help.*用法。\n$/);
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
  checkFailure(run({ input: current, stdio: ['pipe', readOnly, 'pipe'] }, ['--html']), /写入/);
  checkFailure(run({ input: current, stdio: ['pipe', readOnly, 'pipe'] }, ['--markdown']), /写入/);
  checkFailure(run({ stdio: ['pipe', readOnly, 'pipe'] }, ['--help']), /无法写入标准输出/);
  checkFailure(run({ stdio: ['pipe', readOnly, 'pipe'] }, ['--list-metrics']), /无法写入标准输出/);
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), marker + '-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const valid = join(directory, marker + ' 第一份.json');
  const other = join(directory, marker + ' 第二份.json');
  writeFileSync(valid, '\uFEFF' + current);
  return { directory, valid, other };
}

test('重复 JSON 字段提示省略输入内容和路径，批量校验失败时不生成文件', (t) => {
  const { directory, valid, other } = fixture(t);
  const input = '{"tool":"' + marker + '",' + current.slice(1);
  checkFailure(run({ input }), /^JSON 含有重复字段，请检查文件。\n$/);
  writeFileSync(other, input);
  const output = join(directory, 'summary.json');
  const result = run({}, ['--output', output, '--collection', valid, other]);
  checkFailure(result, /^第 2 份报告：JSON 含有重复字段，请检查文件。\n$/);
  assert.deepEqual(readdirSync(directory).sort(), [basename(valid), basename(other)].sort());
});

test('--output 写入的 JSON、CSV、HTML、Markdown 和 TSV 与标准输出逐字节一致，成功时保持静默', (t) => {
  const { directory, valid, other } = fixture(t);
  writeFileSync(other, old);
  const batch = ['--collection', valid, other];
  const cases = [
    [[], [], '单份 摘要.json'],
    [[], batch, '合集.json'],
    [['--csv'], ['--hide-time', ...batch], '趋势.csv'],
    [['--compare', '--hide-time'], batch, '对比.csv'],
    [['--html'], batch, '离线统计.html'],
    [['--metric', 'files.total'], ['--html', ...batch], '单项趋势.html'],
    [['--compare-html'], ['--changes-only', ...batch], '变化.html'],
    [['--markdown'], [], '单份 摘要.md'],
    [['--compare-markdown'], ['--changes-only', ...batch], '变化.md'],
    [['--overview-markdown'], batch, '多份概览.md'],
    [['--compare-tsv'], ['--changes-only', ...batch], '变化.tsv'],
  ];
  for (const [before, after, filename] of cases) {
    const expected = run({ input: current }, [...before, ...after]);
    assert.equal(expected.status, 0);
    const result = run({ input: current, cwd: directory }, [...before, '--output', filename, ...after]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    const path = join(directory, filename);
    assert.equal(readFileSync(path, 'utf8'), expected.stdout);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o077, 0);
  }
  assert.equal(readdirSync(directory).length, cases.length + 2);
});

test('--output 和 --collection 按相同顺序解析目录符号链接和上级目录', { skip: process.platform === 'win32' }, (t) => {
  const { directory, valid } = fixture(t);
  const nested = join(directory, 'nested');
  const alias = join(directory, 'alias');
  mkdirSync(join(nested, 'sub'), { recursive: true });
  mkdirSync(join(nested, 'target'));
  symlinkSync(join(nested, 'sub'), alias);
  const path = alias + '/../target/out.json';
  const input = JSON.stringify(anonymizeReport(current));
  const result = run({ input }, ['--output', path]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(nested, 'target', 'out.json'), 'utf8')), anonymizeReport(current));
  const batch = ['--collection', path, valid];
  assert.equal(run({}, batch).status, 0);
  checkFailure(run({}, ['--output', path, ...batch]), /输出文件已存在/);
  assert.deepEqual(readdirSync(join(nested, 'target')), ['out.json']);
});

test('--output 拒绝覆盖输入文件、已有结果和悬空符号链接，且不泄漏路径', (t) => {
  const { directory, valid, other } = fixture(t);
  const batch = ['--collection', valid, valid];
  writeFileSync(other, marker);
  for (const path of [valid, other]) {
    checkFailure(run({}, ['--output', path, ...batch]), /输出文件已存在/);
  }
  assert.equal(readFileSync(valid, 'utf8'), '\uFEFF' + current);
  assert.equal(readFileSync(other, 'utf8'), marker);
  if (process.platform !== 'win32') {
    const link = join(directory, 'link');
    symlinkSync(join(directory, 'missing'), link);
    checkFailure(run({ input: current }, ['--output', link]), /输出文件已存在/);
    assert.deepEqual(readdirSync(directory).sort(), ['link', basename(valid), basename(other)].sort());
  }
});

test('--output 参数、输入或输出目录有误时不创建结果', (t) => {
  const { directory, valid, other } = fixture(t);
  for (const args of [
    ['--output'], ['--output', ''], ['--output', '--csv'], ['--output', '-' + marker],
    ['--output', '--collection', valid, valid],
  ]) {
    checkFailure(run({ input: current }, args), /^--output .*文件名.*短横线.*\.\/.*--help.*\n$/);
  }
  checkFailure(run({ input: current }, ['--output', other, '--output', valid]), /--output 只能使用一次/);
  checkFailure(run({ input: marker }, ['--output', other]), /完整报告/);
  checkFailure(run({ input: current }, ['--compare', '--output', other]), /恰好 2 份/);
  checkFailure(run({}, ['--output', other, '--collection', valid, other]), /第 2 份报告/);
  checkFailure(run({ input: current }, ['--output', 'https://' + marker + '.test/']), /本地输出/);
  checkFailure(run({ input: current }, ['--output', other + '/']), /本地输出/);
  for (const parent of [other, valid]) {
    const result = run({ input: current }, ['--output', join(parent, 'out.json')]);
    checkFailure(result, /^无法写入结果。请确认输出文件的上级路径指向已有文件夹。\n$/);
  }
  assert.deepEqual(readdirSync(directory), [basename(valid)]);
});

// 仅在子进程中模拟磁盘报错，不依赖系统可用空间或权限。
function failFileOperation(method) {
  const preload = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    const method = '${method}';
    fs[method] = (fd, data) => {
      if (method === 'writeFileSync') write(fd, data.slice(0, 8));
      throw new Error('${marker}');
    };
    syncBuiltinESMExports();
  `;
  return ['--import', 'data:text/javascript,' + encodeURIComponent(preload)];
}

test('--output 写入部分字节、同步或创建硬链接时出错均清理临时文件', (t) => {
  const { directory, valid, other } = fixture(t);
  for (const method of ['writeFileSync', 'fsyncSync', 'linkSync']) {
    checkFailure(run({ input: current }, ['--output', other], failFileOperation(method)), /无法写入/);
    assert.deepEqual(readdirSync(directory), [basename(valid)]);
  }
});

test('--output 清理临时文件失败时给出匿名提示，保留目标文件的真实写入结果', (t) => {
  const { other } = fixture(t);
  const args = ['--output', other];
  const preload = failFileOperation('unlinkSync');
  const saved = run({ input: current }, args, preload);
  assert.equal(saved.status, 0);
  assert.equal(saved.stdout, '');
  assert.match(saved.stderr, /临时文件清理失败/);
  assert.ok(!saved.stderr.includes(marker));
  const conflict = run({ input: old }, args, preload);
  checkFailure(conflict, /输出文件已存在/);
  assert.match(conflict.stderr, /临时文件清理失败/);
  assert.equal(readFileSync(other, 'utf8'), run({ input: current }).stdout);
});

test('--output 并发写入同一目标时只有一个进程成功，结果完全来自获胜者', async (t) => {
  const { directory, valid, other } = fixture(t);
  const results = await Promise.all([current, old].map(async (input) => {
    const child = spawn(process.execPath, [cli, '--output', other], { timeout: 8000 });
    child.stdin.end(input);
    const [[status, signal], stdout, stderr] = await Promise.all([
      once(child, 'close'), text(child.stdout), text(child.stderr),
    ]);
    assert.equal(signal, null);
    return { status, stdout, stderr, input };
  }));
  assert.deepEqual(results.map((item) => item.status).sort(), [0, 1]);
  const winner = results.find((item) => item.status === 0);
  assert.equal(winner.stdout, '');
  assert.equal(winner.stderr, '');
  checkFailure(results.find((item) => item !== winner), /输出文件已存在/);
  assert.equal(readFileSync(other, 'utf8'), run({ input: winner.input }).stdout);
  assert.deepEqual(readdirSync(directory).sort(), [basename(valid), basename(other)].sort());
});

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
    const reason = length < 2 ? /--collection.*2 至 30 个文件.*< report\.json/ : /--collection.*最多.*30 个文件/;
    checkFailure(run({}, ['--collection', ...Array(length).fill(valid)]), reason);
    checkFailure(run({}, ['--csv', '--collection', ...Array(length).fill(valid)]), reason);
  }
});

test('命令行帮助列出混合输入和限制，输出仅在显式请求时提供', () => {
  const help = run({ input: marker }, ['--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /--collection/);
  assert.match(help.stdout, /命令行.*输入顺序.*对比页和趋势页.*带时间.*按时间升序/);
  assert.match(help.stdout, /页面保留输入顺序.*--hide-time.*无时间序列 JSON/);
  assert.match(help.stdout, /--compare.*2 份.*B−A.*默认保留 UTC 导出时间/);
  assert.match(help.stdout, /仅看变化.*当前对比 CSV.*无时间/);
  assert.match(help.stdout, /--compare --changes-only --hide-time --output diff\.csv < pair\.json/);
  assert.match(help.stdout, /--csv \| --compare \| --html/);
  assert.match(help.stdout, /--html.*1 至 30 份.*离线.*始终省略时间/);
  assert.match(help.stdout, /--markdown.*恰好 1 份.*Markdown.*始终省略时间/);
  assert.match(help.stdout, /--compare-markdown.*恰好 2 份.*B−A.*始终省略时间/);
  assert.match(help.stdout, /--overview-markdown.*2 至 30 份.*概览.*始终省略时间/);
  assert.match(help.stdout, /--tsv.*恰好 1 份.*统计表.*始终省略时间/);
  assert.match(help.stdout, /--compare-tsv.*恰好 2 份.*B−A.*始终省略时间/);
  assert.match(help.stdout, /--overview-tsv.*2 至 30 份.*概览.*始终省略时间/);
  assert.match(help.stdout, /TSV.*制表符.*未知.*留空/);
  assert.match(help.stdout, /--changes-only.*--compare-markdown.*--compare-tsv/);
  assert.match(help.stdout, /--include-metrics ID,ID.*--markdown.*--compare-markdown.*--overview-markdown.*报告顺序/);
  assert.match(help.stdout, /--include-metrics ID,ID.*--tsv.*--compare-tsv.*--overview-tsv.*报告顺序/);
  assert.match(help.stdout, /--include-metrics counts\.total,files\.ok.*--list-metrics/);
  assert.match(help.stdout, /先应用 --changes-only 或概览.*未选中.*报错/);
  assert.match(help.stdout, /--baseline first\|previous.*--metric.*默认 previous.*首份/);
  assert.match(help.stdout, /--hide-time.*JSON.*sequence.*序号/);
  assert.match(help.stdout, /--output FILE.*拒绝覆盖/);
  assert.match(help.stdout, />.*校验前.*清空.*--output/);
  assert.match(help.stdout, /输出选项.*--collection 之前.*同名/);
  assert.match(help.stdout, /退出状态为 0.*退出状态为 1.*标准错误/);
  assert.match(help.stdout, /32 KiB/);
  assert.ok(!help.stdout.includes(marker));
  checkFailure(run({ input: current }, ['--help', marker]), /--help 请单独使用/);
});

test('批量命令在读取前指出放错位置的选项，错误信息省略文件路径', (t) => {
  const { directory, valid, other } = fixture(t);
  for (const flag of [
    '--csv', '--compare', '--html', '--compare-html', '--markdown', '--compare-markdown', '--overview-markdown',
    '--tsv', '--compare-tsv', '--overview-tsv',
    '--metric', '--include-metrics', '--baseline', '--changes-only', '--hide-time', '--output',
  ]) {
    const result = run({}, ['--collection', other, valid, flag, other]);
    checkFailure(result, /输出选项.*放在 --collection 之前.*同名/);
    assert.ok(result.stderr.includes(flag));
  }
  checkFailure(run({}, ['--output', other, '--collection', valid, '--hide-time', valid]), /--hide-time.*--collection 之前/);
  checkFailure(run({}, ['--collection', other, valid, '--collection']), /--collection 只能使用一次.*\.\/--collection/);
  checkFailure(run({}, ['--collection', other, valid, '--help']), /--help 请单独使用.*\.\/--help/);
  checkFailure(run({}, ['--collection', other, valid, '--list-metrics']), /--list-metrics 请单独使用.*\.\/--list-metrics/);
  assert.deepEqual(readdirSync(directory), [basename(valid)]);
});

test('批量命令接受短横线开头的文件名，选项同名文件可用显式相对路径', (t) => {
  const { directory } = fixture(t);
  const names = ['-a.json', '--csv.json', '--html', '--hide-time', '--output', '--collection', '--help'];
  for (const name of names) writeFileSync(join(directory, name), current);
  const paths = ['-a.json', '--csv.json', './--html', './--hide-time', './--output', './--collection', './--help'];
  const result = run({ cwd: directory }, ['--collection', ...paths]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(parseSummaryFile(result.stdout), Array(names.length).fill(anonymizeReport(current)));
});

test('HTML 输出与离线导出逐字节一致，单份和合集始终省略时间', () => {
  const summary = anonymizeReport(current);
  const batch = [anonymizeReport(old), ...Array(MAX_SUMMARIES - 1).fill(summary)];
  const cases = [[current, [summary]], [JSON.stringify(summary), [summary]], [exportSummaryCollection(batch), batch]];
  for (const [input, summaries] of cases) {
    const result = run({ input }, ['--html']);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, exportReportHTML(summaries));
    assert.ok(!result.stdout.includes(marker));
    assert.doesNotMatch(result.stdout, /2026-01-02|03:04:05/);
    assert.equal(run({ input }, ['--hide-time', '--html']).stdout, result.stdout);
  }
});

test('HTML 按顺序展开混合输入，错误或超限时不生成部分文件', (t) => {
  const { directory, valid, other } = fixture(t);
  const output = join(directory, 'summary.html');
  const args = ['--html', '--output', output, '--collection', valid, other];
  const summary = anonymizeReport(current);
  writeFileSync(other, exportSummaryCollection(Array(MAX_SUMMARIES).fill(summary)));
  checkFailure(run({}, args), /第 2 份报告.*展开后摘要总数超过/);
  writeFileSync(other, marker);
  checkFailure(run({}, args), /第 2 份报告/);
  const changed = {
    ...summary,
    counts: { ...summary.counts, api: 4 }, confidence: { ...summary.confidence, high: 4 },
  };
  const sequence = exportSummaryFile([changed, anonymizeReport(old)], { hideTime: true });
  writeFileSync(other, sequence);
  const result = run({}, args);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(readFileSync(output, 'utf8'), exportReportHTML([summary, ...parseSummaryFile(sequence)]));
  checkFailure(run({}, args), /输出文件已存在/);
});

test('Markdown 支持完整报告、无时间序列和乱序合集，始终按输入顺序省略时间', () => {
  const a = anonymizeReport(current);
  const b = anonymizeReport(old.replace(exportedAt, '2025-01-01T00:00:00.000Z'));
  b.counts.api = b.confidence.high = 4;
  const pair = exportSummaryCollection([a, b]);
  const sequence = exportSummaryFile([b], { hideTime: true });
  const batch = [a, ...Array(MAX_SUMMARIES - 1).fill(b)];
  for (const [input, args, expected] of [
    [current, ['--markdown'], exportSummaryMarkdown(a)],
    [sequence, ['--markdown'], exportSummaryMarkdown(b)],
    [pair, ['--compare-markdown'], exportComparisonMarkdown(a, b)],
    [pair, ['--changes-only', '--compare-markdown'], exportComparisonMarkdown(a, b, { changesOnly: true })],
    [exportSummaryCollection(batch), ['--overview-markdown'], exportOverviewMarkdown(batch)],
  ]) {
    const { status, stdout, stderr } = run({ input }, args);
    assert.equal(status, 0);
    assert.equal(stderr, '');
    assert.equal(stdout, expected);
    assert.match(stdout, /[^\n]\n$/);
    assert.doesNotMatch(stdout, /\r|\uFEFF|2025-|2026-|UTC|exportedAt|private-cli-marker/);
    assert.equal(run({ input }, ['--hide-time', ...args]).stdout, stdout);
  }
});

test('Markdown 按报告顺序选择指标，先应用变化和概览筛选，成功保存时保持静默', (t) => {
  const { directory, valid, other } = fixture(t);
  const a = anonymizeReport(current);
  const b = anonymizeReport(old);
  b.counts.api = b.confidence.high = 4;
  writeFileSync(other, exportSummaryFile([b], { hideTime: true }));
  const batch = ['--collection', valid, other];
  const includeMetrics = ['files.ok', 'counts.total'];
  const select = ['--include-metrics', 'files.ok, counts.total'];
  for (const [format, rest, expected] of [
    ['--markdown', [], exportSummaryMarkdown(a, { includeMetrics })],
    ['--compare-markdown', ['--changes-only', ...batch], exportComparisonMarkdown(a, b, { includeMetrics, changesOnly: true })],
    ['--overview-markdown', batch, exportOverviewMarkdown([a, b], { includeMetrics })],
  ]) {
    const output = join(directory, format + '.md');
    const args = [...select, format, ...rest];
    const result = run({ input: current }, args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /private-cli|2026|丢弃文件|「—」|仅统计已知/);
    assert.match(result.stdout, format === '--markdown' ? /发现总数.*\n.*文件状态 · 完成/ : /仅列出所选的 1 项指标/);
    const saved = run({ input: current }, ['--output', output, ...args]);
    assert.equal(saved.status, 0);
    assert.equal(saved.stderr + saved.stdout, '');
    assert.equal(readFileSync(output, 'utf8'), expected);
  }
});

test('三种 TSV 与页面的指标选择和筛选结果逐字节一致，始终省略时间', () => {
  const a = anonymizeReport(current);
  const b = anonymizeReport(old);
  b.counts.api = b.confidence.high = 4;
  const pair = exportSummaryCollection([a, b]);
  const includeMetrics = ['files.ok', 'counts.total', 'losses.truncatedFiles'];
  for (const [input, args, preview] of [
    [current, ['--tsv'], summaryPreview(a, { includeMetrics })],
    [pair, ['--compare-tsv', '--changes-only'], comparisonPreview(a, b, { includeMetrics, changesOnly: true })],
    [pair, ['--overview-tsv'], overviewPreview([a, b], { includeMetrics })],
  ]) {
    const result = run({ input }, [...args, '--include-metrics', includeMetrics.join(',')]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, spreadsheetText(preview));
    assert.match(result.stdout, /^\uFEFF指标\t/);
    assert.doesNotMatch(result.stdout, /UTC|2026-|exportedAt|private-cli-marker/);
  }
  checkFailure(run({ input: pair }, ['--tsv']), /--tsv 需要恰好 1 份.*共 2 份/);
});

test('所选指标与筛选结果无交集时不输出、不创建文件，省略选项时仍可分享无变化说明', (t) => {
  const { directory, valid, other } = fixture(t);
  const a = anonymizeReport(current);
  const b = anonymizeReport(old);
  for (const [args, note] of [
    [['--compare-markdown', '--changes-only'], /全部指标均无变化/],
    [['--overview-markdown'], /均保持不变/],
    [['--compare-tsv', '--changes-only'], /全部指标均无变化/],
    [['--overview-tsv'], /均保持不变/],
  ]) {
    const same = exportSummaryCollection([a, a]);
    assert.match(run({ input: same }, args).stdout, note);
    for (const input of [same, exportSummaryCollection([a, b])]) {
      const result = run({ input }, [...args, '--include-metrics', 'files.ok', '--output', other]);
      checkFailure(result, /^--include-metrics .*当前筛选结果.*调整.*\n$/);
    }
  }
  assert.deepEqual(readdirSync(directory), [basename(valid)]);
});

test('Markdown 在展开输入后检查份数，保留混合输入的顺序和重复项，失败不创建或覆盖文件', (t) => {
  const { directory, valid, other } = fixture(t);
  const output = join(directory, 'overview.md');
  const args = ['--output', output, '--collection', valid, other];
  const a = anonymizeReport(current);
  const b = anonymizeReport(old);
  b.counts.api = b.confidence.high = 4;
  writeFileSync(other, marker);
  checkFailure(run({}, ['--overview-markdown', ...args]), /第 2 份报告/);
  writeFileSync(other, exportSummaryCollection(Array(MAX_SUMMARIES).fill(a)));
  checkFailure(run({}, ['--overview-markdown', ...args]), /展开后摘要总数超过 30 份/);
  writeFileSync(other, exportSummaryFile([b, b], { hideTime: true }));
  checkFailure(run({}, ['--markdown', ...args]), /恰好 1 份.*共 3 份/);
  checkFailure(run({}, ['--compare-markdown', ...args]), /恰好 2 份.*共 3 份/);
  assert.deepEqual(readdirSync(directory).sort(), [basename(valid), basename(other)].sort());
  const saved = run({}, ['--overview-markdown', ...args]);
  assert.equal(saved.status, 0);
  assert.equal(saved.stderr + saved.stdout, '');
  checkFailure(run({ input: current }, ['--markdown', '--output', output]), /输出文件已存在/);
  assert.equal(readFileSync(output, 'utf8'), exportOverviewMarkdown([a, b, b]));
  assert.equal(readdirSync(directory).length, 3);
});

test('隐藏时间的 CSV 从 1 开始编号，保留混合输入的顺序和重复项', (t) => {
  const { valid, other } = fixture(t);
  const summary = anonymizeReport(current);
  const earlier = anonymizeReport(old.replace(exportedAt, '2025-01-01T00:00:00.000Z'));
  writeFileSync(other, exportSummaryCollection([earlier, summary]));
  const options = ['--csv', '--hide-time'];
  const single = run({ input: current }, options);
  assert.equal(single.status, 0);
  assert.equal(single.stdout, exportTrendsCSV([summary], { hideTime: true }));
  const result = run({}, [...options, '--collection', valid, other]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, exportTrendsCSV([summary, earlier, summary], { hideTime: true }));
  assert.ok(!result.stdout.includes(marker));
  assert.doesNotMatch(result.stdout, /时间|UTC|2025|2026/);
  const lines = result.stdout.slice(1, -2).split('\r\n');
  assert.deepEqual(lines.map((line) => line.split(',')[0]), ['区间序号', '1', '2', '3']);
});

test('对比 CSV 以输入顺序指定 A/B，支持标准输入合集、混合文件和隐藏时间', (t) => {
  const { valid, other } = fixture(t);
  const a = anonymizeReport(current);
  const legacy = anonymizeReport(old);
  const b = {
    ...legacy, exportedAt: '2025-01-01T00:00:00.000Z',
    counts: { ...legacy.counts, api: 4 }, confidence: { ...legacy.confidence, high: 4 },
  };
  const input = exportSummaryCollection([a, b]);
  const result = run({ input }, ['--compare']);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, exportComparisonCSV(a, b));
  assert.ok(result.stdout.includes('摘要,导出时间（UTC）,' + a.exportedAt + ',' + b.exportedAt + ',\r\n'));
  assert.match(result.stdout, /发现类别,合计,1,4,3\r\n/);
  assert.match(result.stdout, /截断与丢弃,截断文件,0,,\r\n/);
  writeFileSync(other, JSON.stringify(b));
  const hidden = run({}, ['--compare', '--hide-time', '--collection', other, valid]);
  assert.equal(hidden.status, 0);
  assert.equal(hidden.stderr, '');
  assert.equal(hidden.stdout, exportComparisonCSV(b, a, { hideTime: true }));
  assert.ok(!hidden.stdout.includes(marker));
  assert.doesNotMatch(hidden.stdout, /时间|UTC|2025|2026/);
  assert.match(hidden.stdout, /发现类别,合计,4,1,-3\r\n/);
  const same = run({}, ['--hide-time', '--compare', '--collection', valid, valid]);
  assert.equal(same.stdout, exportComparisonCSV(a, a, { hideTime: true }));
});

test('对比须展开为两份，数量不符或输入出错时不写表头和部分结果', (t) => {
  const { valid, other } = fixture(t);
  const summary = anonymizeReport(current);
  checkFailure(run({ input: current }, ['--compare']), /恰好 2 份.*共 1 份/);
  const input = exportSummaryCollection([summary, summary, summary]);
  checkFailure(run({ input }, ['--compare', '--hide-time']), /恰好 2 份.*共 3 份/);
  writeFileSync(other, exportSummaryCollection([summary, summary]));
  const args = ['--compare', '--collection', other, valid];
  checkFailure(run({}, args), /恰好 2 份.*共 3 份/);
  writeFileSync(valid, marker);
  checkFailure(run({}, args), /^第 2 份报告：请输入一份/);
});

test('--hide-time 生成可导入的无时间 JSON，单份和合集均可通过标准输入往返', (t) => {
  const { valid, other } = fixture(t);
  const summary = anonymizeReport(current);
  const single = run({ input: current }, ['--hide-time']);
  assert.equal(single.status, 0);
  assert.equal(single.stderr, '');
  assert.equal(JSON.parse(single.stdout).format, 'sequence');
  assert.doesNotMatch(single.stdout, /exportedAt|2026|private-cli-marker/);
  assert.deepEqual(parseSummaryFile(single.stdout), [{ ...summary, exportedAt: null }]);
  assert.equal(run({ input: single.stdout }).stdout, single.stdout);
  const later = JSON.stringify({ ...JSON.parse(old), exportedAt: '2026-02-01T03:04:05.000Z' });
  writeFileSync(other, later);
  const pair = run({}, ['--hide-time', '--collection', other, valid]);
  assert.equal(pair.status, 0);
  assert.doesNotMatch(pair.stdout, /exportedAt|2026|private-cli-marker/);
  const expected = [anonymizeReport(later), summary].map((item) => ({ ...item, exportedAt: null }));
  assert.deepEqual(parseSummaryFile(pair.stdout), expected);
  assert.equal(run({ input: pair.stdout }, ['--hide-time']).stdout, pair.stdout);
  assert.equal(run({ input: pair.stdout }, ['--compare']).stdout, exportComparisonCSV(...expected));
});

test('混合无时间序列和完整报告时 JSON、趋势和对比 CSV 自动整批省略时间', (t) => {
  const { valid, other, directory } = fixture(t);
  const saved = run({ input: old }, ['--hide-time', '--output', other]);
  assert.equal(saved.status, 0);
  assert.equal(saved.stdout, '');
  const single = readFileSync(other, 'utf8');
  assert.doesNotMatch(single, /exportedAt|2026|private-cli-marker/);
  const batch = ['--collection', valid, other];
  const merged = join(directory, 'merged.json');
  const result = run({}, ['--output', merged, ...batch]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  const input = readFileSync(merged, 'utf8');
  const expected = [anonymizeReport(current), anonymizeReport(old)].map((item) => ({ ...item, exportedAt: null }));
  assert.deepEqual(parseSummaryFile(input), expected);
  assert.doesNotMatch(input, /exportedAt|2026|private-cli-marker/);
  const trends = run({}, ['--csv', ...batch]);
  assert.equal(trends.stdout, exportTrendsCSV(expected));
  assert.ok(trends.stdout.startsWith('\uFEFF区间序号,'));
  const comparison = run({}, ['--compare', ...batch]);
  assert.equal(comparison.stdout, exportComparisonCSV(...expected));
  assert.doesNotMatch(comparison.stdout + trends.stdout, /时间|UTC|2026|private-cli-marker/);
  assert.equal(run({ input }, ['--compare']).stdout, comparison.stdout);
});

test('无时间序列遵守原始字节数和展开上限，非法成员导致整批失败', (t) => {
  const { valid, other } = fixture(t);
  const result = run({ input: current }, ['--hide-time']);
  const input = '\uFEFF' + result.stdout.padEnd(SUMMARY_MAX_BYTES - 3);
  assert.equal(Buffer.byteLength(input), SUMMARY_MAX_BYTES);
  assert.equal(run({ input }).stdout, result.stdout);
  checkFailure(run({ input: input + ' ' }), /32 KiB/);
  const file = JSON.parse(result.stdout);
  const item = file.summaries[0];
  file.summaries = Array(MAX_SUMMARIES).fill(item);
  writeFileSync(other, JSON.stringify(file));
  checkFailure(run({}, ['--collection', valid, other]), /展开后摘要总数超过 30 份/);
  file.summaries.push(item);
  checkFailure(run({ input: JSON.stringify(file) }, ['--hide-time']), /展开后摘要总数超过 30 份/);
  file.summaries = [item, { ...item, exportedAt: null }];
  writeFileSync(other, JSON.stringify(file));
  checkFailure(run({}, ['--csv', '--collection', valid, other]), /第 2 份报告.*无时间序列/);
});

test('单项趋势使用完整指标清单，HTML 和 CSV 只含所选计数、状态与相邻差值', (t) => {
  const { valid, other } = fixture(t);
  const list = run({ input: marker }, ['--list-metrics']);
  assert.equal(list.status, 0);
  assert.equal(list.stderr, '');
  const ids = REPORT_METRICS.map(({ group, key }) => group + '.' + key);
  assert.equal(new Set(ids).size, 21);
  assert.deepEqual(list.stdout.trim().split('\n'), ids.map((id) => id + '\t' + trendMetricLabel(id)));
  const entries = [anonymizeReport(old), anonymizeReport(current)];
  writeFileSync(other, old);
  for (const [flag, render] of [['--csv', exportTrendMetricCSV], ['--html', exportTrendMetricHTML]]) {
    const metric = 'losses.droppedFiles';
    const args = [flag, '--metric', metric];
    const output = run({}, [...args, '--collection', other, valid]);
    assert.equal(output.status, 0);
    assert.equal(output.stderr, '');
    assert.equal(output.stdout, render(entries, metric));
    assert.doesNotMatch(output.stdout, /2026-|03:04|UTC|private-cli|文件总数|置信度发现/);
    const sequence = exportSummaryFile(entries, { hideTime: true });
    assert.equal(run({ input: sequence }, [...args, '--hide-time']).stdout, output.stdout);
  }
});

test('单项趋势支持按输入首份计算差值，显式 previous 与默认输出一致', (t) => {
  const { valid, other } = fixture(t);
  const start = anonymizeReport(current);
  const missing = anonymizeReport(old);
  const end = { ...start, exportedAt: '2025-01-01T00:00:00.000Z', incomplete: true, droppedFiles: 3 };
  const entries = [start, missing, end];
  writeFileSync(other, exportSummaryCollection([missing, end]));
  const metric = 'losses.droppedFiles';
  const input = exportSummaryFile(entries, { hideTime: true });
  for (const [format, render] of [['--csv', exportTrendMetricCSV], ['--html', exportTrendMetricHTML]]) {
    const args = [format, '--metric', metric];
    const first = run({}, ['--baseline', 'first', ...args, '--collection', valid, other]);
    assert.equal(first.status, 0);
    assert.equal(first.stderr, '');
    assert.equal(first.stdout, render(entries, metric, { baseline: 'first' }));
    assert.match(first.stdout, /较首份/);
    assert.doesNotMatch(first.stdout, /较上一份|202[56]-|UTC|exportedAt|private-cli/);
    assert.equal(run({ input }, [...args, '--baseline', 'first']).stdout, first.stdout);
    assert.equal(run({ input }, [...args, '--baseline', 'previous']).stdout, render(entries, metric));
  }
});

test('对比筛选保留未知值，差值方向按输入顺序，保留阈值与完整性', () => {
  const a = anonymizeReport(current);
  const b = anonymizeReport(old);
  b.counts.api = b.confidence.high = 4;
  const input = exportSummaryCollection([b, a]);
  const html = run({ input }, ['--compare-html', '--changes-only']);
  assert.equal(html.status, 0);
  assert.equal(html.stdout, exportComparisonHTML(b, a, { changesOnly: true }));
  assert.doesNotMatch(html.stdout, /2026-|UTC|private-cli|文件状态/);
  assert.match(html.stdout, /完整性未知/);
  assert.equal(run({ input }, ['--compare-html']).stdout, exportComparisonHTML(b, a));
  const csv = run({ input }, ['--changes-only', '--compare', '--hide-time']);
  assert.equal(csv.status, 0);
  assert.match(csv.stdout, /发现类别,合计,4,1,-3\r\n/);
  assert.match(csv.stdout, /截断与丢弃,截断文件,,0,\r\n/);
  assert.doesNotMatch(csv.stdout, /文件状态|时间|private-cli/);
  const same = run({ input: exportSummaryCollection([a, a]) }, ['--compare', '--changes-only']);
  assert.equal(same.stdout.trim().split('\r\n').length, 4);
  assert.match(same.stdout, /摘要,导出时间（UTC）/);
});

test('导出选项冲突、指标错误或摘要不足时不产生目标文件，不回显指标参数', (t) => {
  const { directory, valid, other } = fixture(t);
  for (const [args, reason] of [
    [['--html', '--metric', marker], /未知指标.*--list-metrics/],
    [['--csv', '--metric', 'files.total'], /至少需要 2 份/],
    [['--compare-html'], /恰好 2 份/],
    [['--compare-markdown'], /恰好 2 份.*共 1 份/],
    [['--overview-markdown'], /至少需要 2 份/],
    [['--compare-tsv'], /--compare-tsv 需要恰好 2 份.*共 1 份/],
    [['--overview-tsv'], /--overview-tsv 至少需要 2 份/],
    [['--tsv', '--changes-only'], /搭配 .*--compare-tsv/],
    [['--overview-tsv', '--changes-only'], /搭配 .*--compare-tsv/],
    [['--tsv', '--include-metrics', marker], /未知指标.*--list-metrics/],
    [['--tsv', '--metric', 'files.total'], /搭配 --csv 或 --html/],
    [['--tsv', '--markdown'], /互斥/],
    [['--markdown', '--changes-only'], /搭配 .*--compare-markdown/],
    [['--overview-markdown', '--changes-only'], /搭配 .*--compare-markdown/],
    [['--compare-markdown', '--metric', marker], /搭配 --csv 或 --html/],
    [['--markdown', '--metric', 'files.total'], /搭配 --csv 或 --html/],
    [['--include-metrics', 'files.ok'], /--include-metrics 请搭配 --markdown.*--compare-markdown.*--overview-markdown/],
    [['--csv', '--include-metrics', marker], /--include-metrics 请搭配 --markdown/],
    [['--markdown', '--include-metrics'], /--include-metrics 后需要.*--list-metrics/],
    [['--markdown', '--include-metrics', ''], /--include-metrics 后需要.*--list-metrics/],
    [['--markdown', '--include-metrics', 'files.ok,'], /--include-metrics.*不能为空/],
    [['--markdown', '--include-metrics', 'files.ok, ,counts.total'], /--include-metrics.*不能为空/],
    [['--markdown', '--include-metrics', 'files.ok,' + marker + '\n'], /--include-metrics.*未知指标.*--list-metrics/],
    [['--markdown', '--include-metrics', 'files.ok, files.ok'], /--include-metrics.*重复指标/],
    [['--markdown', '--include-metrics', 'files.ok', '--include-metrics', marker], /--include-metrics 只能使用一次/],
    [['--markdown', '--include-metrics', 'files.ok', '--metric', marker], /--include-metrics.*不能与 --metric/],
    [['--markdown', '--include-metrics', 'files.ok', '--baseline', marker], /--include-metrics.*--baseline/],
    [['--compare-markdown', '--include-metrics', 'files.ok'], /恰好 2 份.*共 1 份/],
    [['--overview-markdown', '--metric', 'files.total'], /搭配 --csv 或 --html/],
    [['--metric', 'files.total'], /搭配 --csv 或 --html/],
    [['--compare', '--metric', 'files.total'], /搭配 --csv 或 --html/],
    [['--csv', '--changes-only'], /搭配 --compare 或 --compare-html/],
    [['--html', '--metric'], /--metric 后需要指标名.*--list-metrics/],
    [['--csv', '--metric', '--hide-time'], /--metric 后需要指标名.*--list-metrics/],
    [['--html', '--metric', 'files.total', '--metric', 'files.ok'], /--metric 只能使用一次/],
    [['--csv', '--baseline', 'first'], /--baseline 请搭配 --metric/],
    [['--compare', '--baseline', 'previous'], /--baseline 请搭配 --metric/],
    [['--html', '--metric', 'files.total', '--baseline'], /--baseline.*first.*previous/],
    [['--csv', '--metric', 'files.total', '--baseline', marker], /--baseline.*first.*previous/],
    [['--baseline', 'first', '--baseline', 'previous'], /--baseline 只能使用一次/],
    [['--compare-html', '--html'], /--html.*--compare-html.*只选一种输出格式/],
    [['--list-metrics'], /--list-metrics 请单独使用/],
    [['--' + marker], /未知选项/],
  ]) {
    const result = run({ input: current }, ['--output', other, ...args]);
    checkFailure(result, reason);
    assert.match(result.stderr, /^[^\n]+\n$/);
  }
  assert.deepEqual(readdirSync(directory), [basename(valid)]);
});

test('对比、趋势、HTML 和 Markdown 输出互斥，输出选项不可重复', () => {
  for (const args of [
    ['--csv', '--compare'], ['--html', '--csv'], ['--compare', '--html'],
    ['--html', '--html'], ['--compare', '--compare'], ['--hide-time', '--hide-time'],
    ['--markdown', '--markdown'], ['--markdown', '--csv'], ['--compare-html', '--compare-markdown'],
    ['--overview-markdown', '--compare-markdown'], ['--html', '--overview-markdown'],
  ]) {
    checkFailure(run({ input: current }, args), /用法/);
  }
});

test('混合报告、无版本号摘要和合集依次展开，命令行与页面的 CSV 一致', (t) => {
  const { valid, other, directory } = fixture(t);
  const summary = anonymizeReport(current);
  const { version, frozen, slim, truncatedFiles, ...legacy } = summary;
  const collection = exportSummaryCollection([anonymizeReport(old), summary]);
  const more = join(directory, 'legacy.json');
  writeFileSync(more, JSON.stringify(legacy));
  writeFileSync(other, collection);
  const args = ['--collection', other, more, valid];
  const saved = run({}, args);
  assert.equal(saved.status, 0);
  const expected = [anonymizeReport(old), summary, ...parseSummaryFile(JSON.stringify(legacy)), summary];
  assert.deepEqual(parseSummaryFile(saved.stdout), expected);
  assert.deepEqual(JSON.parse(saved.stdout).summaries[2], legacy);
  assert.ok(!saved.stdout.includes(marker));
  assert.equal(run({}, ['--csv', ...args]).stdout, exportTrendsCSV(expected));
  assert.equal(run({ input: saved.stdout }).stdout, saved.stdout);
  assert.equal(run({ input: saved.stdout }, ['--csv']).stdout, exportTrendsCSV(expected));
  assert.deepEqual(JSON.parse(run({ input: JSON.stringify(legacy) }).stdout), legacy);
});

test('命令行限制摘要原始字节数与展开后的总份数，失败时不写出已处理项', (t) => {
  const { valid, other } = fixture(t);
  const summary = anonymizeReport(current);
  const input = '\uFEFF' + JSON.stringify(summary).padEnd(SUMMARY_MAX_BYTES - 3);
  assert.equal(Buffer.byteLength(input), SUMMARY_MAX_BYTES);
  assert.deepEqual(JSON.parse(run({ input }).stdout), summary);
  checkFailure(run({ input: input + ' ' }), /32 KiB/);
  writeFileSync(other, exportSummaryCollection(Array(MAX_SUMMARIES).fill(summary)));
  for (const options of [[], ['--csv']]) {
    checkFailure(run({}, [...options, '--collection', valid, other]), /^第 2 份报告：展开后摘要总数超过 30 份/);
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
  checkFailure(batch(other), /^第 2 份报告：请输入一份 JSFerret 完整报告、匿名摘要、合集或无时间序列 JSON。摘要、合集和序列上限为 32 KiB。\n$/);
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

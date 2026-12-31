// node tools/anonymize.mjs --output summary.json < report.json
// node tools/anonymize.mjs --hide-time --output sequence.json < report.json
// node tools/anonymize.mjs --output summaries.json --collection a.json b.json
// node tools/anonymize.mjs --csv --output summary.csv < report.json
// node tools/anonymize.mjs --csv --hide-time --output summaries.csv --collection a.json b.json
// node tools/anonymize.mjs --compare --output comparison.csv < summaries.json
// node tools/anonymize.mjs --compare --hide-time --output comparison.csv --collection a.json b.json
// node tools/anonymize.mjs --html --output report.html < report.json
// node tools/anonymize.mjs --html --output reports.html --collection a.json b.json
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MAX_REPORT_BYTES, readReportFile, STRUCTURE_LIMIT_MESSAGE } from '../src/core/anonymize.js';
import { exportSummaryFile, MAX_SUMMARIES } from '../src/core/summary.js';
import { exportComparisonCSV, exportTrendsCSV } from '../src/shared/report-csv.js';
import { exportReportHTML } from '../src/shared/report-html.js';

const tooLarge = '报告超过 16 MiB。';
const regularFile = '请选择本地常规文件。';
const remotePath = /^([/\\]{2}|[a-z][a-z\d+.-]*:\/\/)/i;
const tooMany = `展开后摘要总数超过 ${MAX_SUMMARIES} 份，请减少输入。`;
const formats = ['--csv', '--compare', '--html'];
const outputFlags = [...formats, '--hide-time'];
const usage = `用法
  node tools/anonymize.mjs --help
  node tools/anonymize.mjs [--csv | --compare | --html] [--hide-time] [--output FILE] < report.json
  node tools/anonymize.mjs [--csv | --compare | --html] [--hide-time] [--output FILE] --collection first.json second.json ...

可输入完整报告、匿名摘要、合集或无时间序列。用 --collection 按顺序处理 2 至 ${MAX_SUMMARIES} 个本地文件。
完整报告每份最多 16 MiB，其余文件每份最多 32 KiB，展开后合计最多 ${MAX_SUMMARIES} 份摘要。
默认输出匿名 JSON。含无时间序列时，整批 JSON 和 CSV 都自动省略时间，否则保留原导出时间。
输出选项请放在 --collection 之前。输入文件与选项同名或输出文件名以短横线开头时，请在文件名前加 ./。
  --csv          按输入顺序输出全部指标的 CSV，每份摘要一行。
  --compare      展开后须恰好 2 份摘要，依次作为 A 和 B，输出含差值（B−A）的对比 CSV。
  --html         按输入顺序将 1 至 ${MAX_SUMMARIES} 份摘要导出为可离线阅读的静态 HTML，始终省略时间。
  --hide-time    省略导出时间。JSON 保存为无时间序列（sequence），--csv 首列改为从 1 开始的序号。
  --output FILE  将结果保存到新的本地文件，拒绝覆盖已有文件。目录需支持硬链接。
                 省略此选项时写入标准输出。用 > 重定向可能在校验前清空已有文件，保存时建议用 --output。
成功时退出状态为 0。出错时退出状态为 1，错误信息写入标准错误流。`;

async function readReport(stream) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    for await (const chunk of stream) {
      bytes += chunk.byteLength;
      if (bytes > MAX_REPORT_BYTES) return { error: tooLarge };
      text += decoder.decode(chunk, { stream: true });
    }
    const { summaries, error } = readReportFile(text + decoder.decode(), bytes);
    if (error === 'duplicate') return { error: 'JSON 含有重复字段，请检查文件。' };
    if (error === 'structure') return { error: STRUCTURE_LIMIT_MESSAGE };
    if (error === 'limit') return { error: tooMany };
    if (!summaries) return { error: '请输入一份 JSFerret 完整报告、匿名摘要、合集或无时间序列 JSON。摘要、合集和序列上限为 32 KiB。' };
    return { summaries };
  } catch {
    // 输入流和解析异常可能包含报告原文。
    return { error: '无法读取 UTF-8 报告。' };
  }
}

async function readLocal(path) {
  if (remotePath.test(path)) return { error: regularFile };
  // 非阻塞打开避免等待管道写端。检查和读取使用同一描述符，读取时仍逐块计数。
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile()) return { error: regularFile };
    if (info.size > MAX_REPORT_BYTES) return { error: tooLarge };
    return await readReport(file.createReadStream({ autoClose: false }));
  } finally {
    await file.close();
  }
}

function saveNewFile(path, output) {
  // 先按系统规则解析父目录，避免 join 提前折叠目录符号链接后的 ..。
  const directory = realpathSync.native(dirname(path));
  const temporary = join(directory, '.jsferret-' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, output);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // 完整写入后才创建目标名称。并发写入同一目标时，只有一个硬链接能创建成功。
    linkSync(temporary, join(directory, basename(path)));
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      // 清理失败不能掩盖发布结果，尤其是已成功创建的目标文件。
      if (error.code !== 'ENOENT') console.error('临时文件清理失败，请检查输出目录中的 .jsferret-*.tmp 文件。');
    }
  }
}

function writeStandardOutput(text) {
  try {
    writeFileSync(1, text);
  } catch {
    return '无法写入标准输出。';
  }
}

async function run() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') return writeStandardOutput(usage + '\n');
  const collection = args.indexOf('--collection');
  const options = collection < 0 ? args : args.slice(0, collection);
  const paths = collection < 0 ? null : args.slice(collection + 1);
  if (paths?.includes('--collection')) return '--collection 只能使用一次。同名文件请写为 ./--collection。';
  if (paths?.includes('--help')) return '--help 请单独使用。同名文件请写为 ./--help。';
  const misplaced = paths?.find((path) => path === '--output' || outputFlags.includes(path));
  if (misplaced) return `请将输出选项 ${misplaced} 放在 --collection 之前。输入文件与选项同名时，请在文件名前加 ./。`;
  const outputIndex = options.indexOf('--output');
  let outputPath;
  if (outputIndex !== -1) {
    outputPath = options[outputIndex + 1];
    if (!outputPath || outputPath.startsWith('-')) return usage;
    const name = basename(outputPath);
    if (remotePath.test(outputPath) || !name || name === '.' || name === '..' || !outputPath.endsWith(name)) {
      return '请选择本地输出文件。';
    }
    options.splice(outputIndex, 2);
  }
  if (new Set(options).size !== options.length) return usage;
  if (options.some((flag) => !outputFlags.includes(flag))) return usage;
  const selectedFormats = options.filter((flag) => formats.includes(flag));
  if (selectedFormats.length > 1) return usage;
  const [format] = selectedFormats;
  const hideTime = options.includes('--hide-time');

  const summaries = [];
  if (!paths) {
    if (process.stdin.isTTY) return usage;
    const { summaries: items, error } = await readReport(process.stdin);
    if (error) return error;
    summaries.push(...items);
  } else {
    if (paths.length < 2 || paths.length > MAX_SUMMARIES) return usage;
    for (const [index, path] of paths.entries()) {
      const result = await readLocal(path).catch(() => ({ error: '无法读取本地报告。' }));
      if (result.error) return `第 ${index + 1} 份报告：${result.error}`;
      if (summaries.length + result.summaries.length > MAX_SUMMARIES) return `第 ${index + 1} 份报告：${tooMany}`;
      summaries.push(...result.summaries);
    }
  }

  // 所有输入都通过校验才写入。CSV 自带 UTF-8 BOM 和末行 CRLF。
  let output;
  if (format === '--html') {
    output = exportReportHTML(summaries);
    if (!output) return '无法生成匿名统计 HTML。';
  } else if (format === '--compare') {
    if (summaries.length !== 2) return `--compare 需要恰好 2 份摘要，展开后共 ${summaries.length} 份。`;
    output = exportComparisonCSV(summaries[0], summaries[1], { hideTime });
  } else if (format === '--csv') {
    output = exportTrendsCSV(summaries, { hideTime });
  } else {
    const json = exportSummaryFile(summaries, { hideTime });
    if (!json) return '无法生成匿名统计摘要。';
    output = json + '\n';
  }
  if (!outputPath) return writeStandardOutput(output);
  try {
    saveNewFile(outputPath, output);
  } catch (error) {
    if (error.code === 'EEXIST') return '输出文件已存在，请选择新的文件名。';
    return '无法写入匿名统计摘要。请确认目标目录可写并支持硬链接。';
  }
}

const error = await run();
if (error) {
  process.exitCode = 1;
  console.error(error);
}

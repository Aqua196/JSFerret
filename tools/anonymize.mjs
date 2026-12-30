// node tools/anonymize.mjs < report.json > summary.json
// node tools/anonymize.mjs --collection a.json b.json > summaries.json
// node tools/anonymize.mjs --csv < report.json > summary.csv
// node tools/anonymize.mjs --csv --collection a.json b.json > summaries.csv
import { constants, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { MAX_REPORT_BYTES, readReportFile, STRUCTURE_LIMIT_MESSAGE } from '../src/core/anonymize.js';
import { exportSummaryFile, MAX_SUMMARIES } from '../src/core/summary.js';
import { exportTrendsCSV } from '../src/shared/report-csv.js';

const tooLarge = '报告超过 16 MiB。';
const regularFile = '请选择本地常规文件。';
const tooMany = `展开后摘要总数超过 ${MAX_SUMMARIES} 份，请减少输入。`;
const usage = `用法
  node tools/anonymize.mjs [--csv] < report.json
  node tools/anonymize.mjs [--csv] --collection first.json second.json ...

输入一份完整报告、匿名摘要或合集，或用 --collection 按顺序处理 2 至 ${MAX_SUMMARIES} 个本地文件。
完整报告每份最多 16 MiB，摘要和合集每份最多 32 KiB，展开后合计最多 ${MAX_SUMMARIES} 份摘要。
默认输出匿名 JSON。--csv 输出包含 UTC 时间和全部指标的表格。`;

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
    if (error === 'structure') return { error: STRUCTURE_LIMIT_MESSAGE };
    if (error === 'limit') return { error: tooMany };
    if (!summaries) return { error: '请输入一份 JSFerret 完整报告、匿名摘要或合集 JSON。摘要和合集上限为 32 KiB。' };
    return { summaries };
  } catch {
    // 输入流和解析异常可能包含报告原文。
    return { error: '无法读取 UTF-8 报告。' };
  }
}

async function readLocal(path) {
  if (/^([/\\]{2}|[a-z][a-z\d+.-]*:\/\/)/i.test(path)) return { error: regularFile };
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

async function run() {
  const csv = process.argv[2] === '--csv';
  const [mode, ...paths] = process.argv.slice(csv ? 3 : 2);
  if (!csv && mode === '--help' && !paths.length) {
    console.log(usage);
    return;
  }
  const summaries = [];
  if (mode === undefined) {
    if (process.stdin.isTTY) return usage;
    const { summaries: items, error } = await readReport(process.stdin);
    if (error) return error;
    summaries.push(...items);
  } else {
    if (mode !== '--collection' || paths.length < 2 || paths.length > MAX_SUMMARIES) return usage;
    for (const [index, path] of paths.entries()) {
      const result = await readLocal(path).catch(() => ({ error: '无法读取本地报告。' }));
      if (result.error) return `第 ${index + 1} 份报告：${result.error}`;
      if (summaries.length + result.summaries.length > MAX_SUMMARIES) return `第 ${index + 1} 份报告：${tooMany}`;
      summaries.push(...result.summaries);
    }
  }

  // 所有输入都通过校验才写入。CSV 自带 UTF-8 BOM 和末行 CRLF。
  let output;
  if (csv) {
    output = exportTrendsCSV(summaries);
  } else {
    const json = exportSummaryFile(summaries);
    if (!json) return '无法生成匿名摘要合集。';
    output = json + '\n';
  }
  try {
    writeFileSync(1, output);
  } catch {
    return '无法写入匿名统计摘要。';
  }
}

const error = await run();
if (error) {
  process.exitCode = 1;
  console.error(error);
}

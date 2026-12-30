// node tools/anonymize.mjs < report.json > summary.json
// node tools/anonymize.mjs --collection a.json b.json > summaries.json
// node tools/anonymize.mjs --csv < report.json > summary.csv
// node tools/anonymize.mjs --csv --hide-time --collection a.json b.json > summaries.csv
// node tools/anonymize.mjs --compare < summaries.json > comparison.csv
// node tools/anonymize.mjs --compare --hide-time --collection a.json b.json > comparison.csv
import { constants, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { MAX_REPORT_BYTES, readReportFile, STRUCTURE_LIMIT_MESSAGE } from '../src/core/anonymize.js';
import { exportSummaryFile, MAX_SUMMARIES } from '../src/core/summary.js';
import { exportComparisonCSV, exportTrendsCSV } from '../src/shared/report-csv.js';

const tooLarge = '报告超过 16 MiB。';
const regularFile = '请选择本地常规文件。';
const tooMany = `展开后摘要总数超过 ${MAX_SUMMARIES} 份，请减少输入。`;
const usage = `用法
  node tools/anonymize.mjs [--csv | --compare] [--hide-time] < report.json
  node tools/anonymize.mjs [--csv | --compare] [--hide-time] --collection first.json second.json ...

输入一份完整报告、匿名摘要或合集，或用 --collection 按顺序处理 2 至 ${MAX_SUMMARIES} 个本地文件。
完整报告每份最多 16 MiB，摘要和合集每份最多 32 KiB，展开后合计最多 ${MAX_SUMMARIES} 份摘要。
默认输出保留原导出时间的匿名 JSON。输出选项请放在 --collection 之前。
  --csv        按输入顺序输出全部指标的 CSV，每份摘要一行。
  --compare    展开后须恰好 2 份摘要，依次作为 A 和 B，输出含差值（B−A）的对比 CSV。
  --hide-time  仅用于以上两种 CSV，省略默认的 UTC 时间。--csv 首列改为从 1 开始的序号。`;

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
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const collection = args.indexOf('--collection');
  const options = collection < 0 ? args : args.slice(0, collection);
  const paths = collection < 0 ? null : args.slice(collection + 1);
  if (new Set(options).size !== options.length) return usage;
  if (options.some((flag) => !['--csv', '--compare', '--hide-time'].includes(flag))) return usage;
  const csv = options.includes('--csv');
  const compare = options.includes('--compare');
  const hideTime = options.includes('--hide-time');
  if (csv && compare) return usage;
  if (hideTime && !csv && !compare) return '--hide-time 仅适用于 --csv 或 --compare 输出。JSON 保留原导出时间。';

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
  if (compare) {
    if (summaries.length !== 2) return `--compare 需要恰好 2 份摘要，展开后共 ${summaries.length} 份。`;
    output = exportComparisonCSV(summaries[0], summaries[1], { hideTime });
  } else if (csv) {
    output = exportTrendsCSV(summaries, { hideTime });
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

// node tools/anonymize.mjs --output summary.json < report.json
// node tools/anonymize.mjs --hide-time --output sequence.json < report.json
// node tools/anonymize.mjs --output summaries.json --collection a.json b.json
// node tools/anonymize.mjs --csv --output summary.csv < report.json
// node tools/anonymize.mjs --csv --hide-time --output summaries.csv --collection a.json b.json
// node tools/anonymize.mjs --compare --output comparison.csv < summaries.json
// node tools/anonymize.mjs --compare --hide-time --output comparison.csv --collection a.json b.json
// node tools/anonymize.mjs --html --output report.html < report.json
// node tools/anonymize.mjs --html --output reports.html --collection a.json b.json
// node tools/anonymize.mjs --compare-html --changes-only --output diff.html < pair.json
// node tools/anonymize.mjs --html --metric files.total --baseline first --output trend.html < summaries.json
// node tools/anonymize.mjs --markdown --output summary.md < report.json
// node tools/anonymize.mjs --markdown --include-metrics counts.total,files.ok --output selected.md < report.json
// node tools/anonymize.mjs --compare-markdown --changes-only --output diff.md < pair.json
// node tools/anonymize.mjs --overview-markdown --output overview.md --collection a.json b.json
// node tools/anonymize.mjs --tsv --include-metrics counts.total,files.ok --output selected.tsv < report.json
// node tools/anonymize.mjs --compare-tsv --changes-only --output diff.tsv < pair.json
// node tools/anonymize.mjs --overview-tsv --output overview.tsv --collection a.json b.json
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MAX_REPORT_BYTES, readReportFile, STRUCTURE_LIMIT_MESSAGE } from '../src/core/anonymize.js';
import { exportSummaryFile, MAX_SUMMARIES } from '../src/core/summary.js';
import { exportComparisonCSV, exportTrendMetricCSV, exportTrendsCSV } from '../src/shared/report-csv.js';
import { exportComparisonHTML, exportReportHTML, exportTrendMetricHTML } from '../src/shared/report-html.js';
import {
  comparisonPreview, markdownText, overviewPreview, spreadsheetText, summaryPreview,
} from '../src/shared/report-markdown.js';
import { REPORT_METRICS, trendMetricLabel } from '../src/shared/report-metrics.js';

const tooLarge = '报告超过 16 MiB。';
const regularFile = '请选择本地常规文件。';
const remotePath = /^([/\\]{2}|[a-z][a-z\d+.-]*:\/\/)/i;
const tooMany = `展开后摘要总数超过 ${MAX_SUMMARIES} 份，请减少输入。`;
const previewOutputs = {
  '--markdown': markdownText,
  '--compare-markdown': markdownText,
  '--overview-markdown': markdownText,
  '--tsv': spreadsheetText,
  '--compare-tsv': spreadsheetText,
  '--overview-tsv': spreadsheetText,
};
const previewFormats = Object.keys(previewOutputs);
const formats = ['--csv', '--compare', '--html', '--compare-html', ...previewFormats];
const comparisonFormats = formats.filter((flag) => flag.startsWith('--compare'));
const comparisonChoices = comparisonFormats.join(' 或 ');
const valueHints = {
  '--output': '--output 后需要新的文件名。文件名以短横线开头时，请在前面加 ./。',
  '--metric': '--metric 后需要指标名。请用 --list-metrics 查看可用的指标名。',
  '--include-metrics': '--include-metrics 后需要至少一个指标名，请用英文逗号分隔。可用 --list-metrics 查看指标名。',
  '--baseline': '--baseline 后请指定 first（较首份）或 previous（较上一份）。',
};
const outputFlags = [...formats, '--hide-time', '--changes-only', ...Object.keys(valueHints)];
const metricIds = REPORT_METRICS.map(({ group, key }) => group + '.' + key);
const usageHint = '请用 --help 查看用法。';
const inputHint = '单个文件请用 < report.json 传入，多个文件请用 --collection。';
const usage = `用法
  node tools/anonymize.mjs --help
  node tools/anonymize.mjs --list-metrics
  node tools/anonymize.mjs [输出格式] [输出选项] < report.json
  node tools/anonymize.mjs [输出格式] [输出选项] --collection first.json second.json ...

可输入完整报告、匿名摘要、合集或无时间序列。用 --collection 按顺序处理 2 至 ${MAX_SUMMARIES} 个本地文件。
完整报告每份最多 16 MiB，其余文件每份最多 32 KiB，展开后合计最多 ${MAX_SUMMARIES} 份摘要。
默认输出匿名 JSON，保留原导出时间。输入含无时间序列时，整批 JSON 和 CSV 都自动省略时间。
命令行始终按输入顺序处理。对比页和趋势页导入带时间的合集时会按时间升序排列。
要在页面保留输入顺序，请用 --hide-time 生成无时间序列 JSON 再导入。
输出选项请放在 --collection 之前。输入文件与选项同名或输出文件名以短横线开头时，请在文件名前加 ./。

输出格式（最多选择一种）
  ${formats.join(' | ')}

  --csv                按输入顺序输出全部指标的 CSV，每份摘要一行。
  --compare            展开后须恰好 2 份摘要，依次作为 A 和 B，输出含差值（B−A）的对比 CSV，默认保留 UTC 导出时间。
  --html               按输入顺序将 1 至 ${MAX_SUMMARIES} 份摘要导出为可离线阅读的静态 HTML，始终省略时间。
  --compare-html       将 2 份摘要按输入顺序导出为对比 HTML，始终省略时间。
  --markdown           展开后须恰好 1 份摘要，输出 Markdown 统计表，始终省略时间。
  --compare-markdown   展开后须恰好 2 份摘要，按输入顺序输出 Markdown 对比（B−A），始终省略时间。
  --overview-markdown  按输入顺序输出 2 至 ${MAX_SUMMARIES} 份摘要的 Markdown 指标概览，始终省略时间。
  --tsv                展开后须恰好 1 份摘要，输出 TSV 统计表，始终省略时间。
  --compare-tsv        展开后须恰好 2 份摘要，按输入顺序输出 TSV 对比（B−A），始终省略时间。
  --overview-tsv       按输入顺序输出 2 至 ${MAX_SUMMARIES} 份摘要的 TSV 指标概览，始终省略时间。
  TSV 使用制表符分列，适合电子表格。未知计数或差值留空，报告状态和说明列在表格之后。

输出选项
  --changes-only 搭配 ${comparisonChoices}，只保留有变化或未知的指标，以及两份报告的元数据。
                 要生成与页面勾选“仅看变化”后的“当前对比 CSV”一致的无时间文件，请按 A、B 顺序输入。
                 node tools/anonymize.mjs --compare --changes-only --hide-time --output diff.csv < pair.json
  --include-metrics ID,ID  搭配 ${previewFormats.join(' 或 ')}，按报告顺序分享所选指标。
                 例如 --markdown --include-metrics counts.total,files.ok。可用 --list-metrics 查看指标名。
                 请用英文逗号分隔，指标名不能重复。先应用 --changes-only 或概览的筛选，未选中任何可见指标时报错。
  --metric ID    搭配 --csv 或 --html，按输入顺序输出 2 至 ${MAX_SUMMARIES} 份摘要的单项趋势，始终省略时间。
                 例如 --html --metric files.total。单独运行 --list-metrics 可查看全部指标名。
  --baseline first|previous  仅搭配 --metric。默认 previous（较上一份），first 固定与输入的首份摘要比较。
                 首份没有差值。基准计数未知时，差值也为未知。
  --hide-time    省略导出时间。JSON 保存为无时间序列（sequence），--csv 首列改为从 1 开始的序号。
  --output FILE  将结果保存到新的本地文件，拒绝覆盖已有文件。请选择支持硬链接的现有目录。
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

function parseOptions(args) {
  const flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!outputFlags.includes(flag)) {
      const message = flag.startsWith('-') ? '未知选项。' : inputHint;
      return { error: message + usageHint };
    }
    if (flags.has(flag)) return { error: `${flag} 只能使用一次。` + usageHint };
    const hint = valueHints[flag];
    const value = hint ? args[++i] : true;
    if (hint && (!value || value.startsWith('-'))) return { error: hint + usageHint };
    flags.set(flag, value);
  }
  const outputPath = flags.get('--output');
  if (outputPath) {
    const name = basename(outputPath);
    if (remotePath.test(outputPath) || !name || name === '.' || name === '..' || !outputPath.endsWith(name)) {
      return { error: '请选择本地输出文件。' };
    }
  }
  const selectedFormats = formats.filter((flag) => flags.has(flag));
  if (selectedFormats.length > 1) {
    return { error: `${selectedFormats.join('、')} 互斥，请只选一种输出格式。` + usageHint };
  }
  const [format] = selectedFormats;
  const changesOnly = flags.has('--changes-only');
  const metric = flags.get('--metric');
  const baseline = flags.get('--baseline');
  const includeMetrics = flags.get('--include-metrics')?.split(',').map((id) => id.trim());
  if (includeMetrics) {
    if (!previewFormats.includes(format)) {
      return { error: `--include-metrics 请搭配 ${previewFormats.join(' 或 ')} 使用。` };
    }
    if (metric || baseline) return { error: '--include-metrics 不能与 --metric 或 --baseline 同时使用。' };
    if (includeMetrics.includes('')) return { error: '--include-metrics 的指标名不能为空，请检查英文逗号分隔的列表。' };
    if (includeMetrics.some((id) => !metricIds.includes(id))) {
      return { error: '--include-metrics 含未知指标，请用 --list-metrics 查看可用的指标名。' };
    }
    if (new Set(includeMetrics).size !== includeMetrics.length) {
      return { error: '--include-metrics 含重复指标，请将每个指标名只列一次。' };
    }
  }
  if (changesOnly && !comparisonFormats.includes(format)) {
    return { error: `--changes-only 请搭配 ${comparisonChoices} 使用。` };
  }
  if (metric && format !== '--csv' && format !== '--html') return { error: '--metric 请搭配 --csv 或 --html 使用。' };
  if (metric && !metricIds.includes(metric)) return { error: '未知指标，请用 --list-metrics 查看可用的指标名。' };
  if (baseline && !metric) return { error: '--baseline 请搭配 --metric 使用。' };
  if (baseline && baseline !== 'first' && baseline !== 'previous') return { error: valueHints['--baseline'] };
  return { format, changesOnly, includeMetrics, metric, baseline, hideTime: flags.has('--hide-time'), outputPath };
}

function serialize(summaries, { format, changesOnly, includeMetrics, metric, baseline, hideTime }) {
  if (metric) {
    if (summaries.length < 2) return { error: '--metric 至少需要 2 份摘要。' };
    const render = format === '--csv' ? exportTrendMetricCSV : exportTrendMetricHTML;
    return { output: render(summaries, metric, { baseline }) };
  }
  const renderPreview = previewOutputs[format];
  if (comparisonFormats.includes(format)) {
    if (summaries.length !== 2) return { error: `${format} 需要恰好 2 份摘要，展开后共 ${summaries.length} 份。` };
    const [a, b] = summaries;
    if (renderPreview) return { output: renderPreview(comparisonPreview(a, b, { changesOnly, includeMetrics })) };
    const compare = format === '--compare' ? exportComparisonCSV : exportComparisonHTML;
    return { output: compare(a, b, { hideTime, changesOnly }) };
  }
  if (renderPreview && format.startsWith('--overview-')) {
    if (summaries.length < 2) return { error: `${format} 至少需要 2 份摘要。` };
    return { output: renderPreview(overviewPreview(summaries, { includeMetrics })) };
  }
  if (renderPreview) {
    if (summaries.length !== 1) return { error: `${format} 需要恰好 1 份摘要，展开后共 ${summaries.length} 份。` };
    return { output: renderPreview(summaryPreview(summaries[0], { includeMetrics })) };
  }
  if (format === '--html') return { output: exportReportHTML(summaries) };
  if (format === '--csv') return { output: exportTrendsCSV(summaries, { hideTime }) };
  const json = exportSummaryFile(summaries, { hideTime });
  return { output: json && json + '\n' };
}

async function run() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') return writeStandardOutput(usage + '\n');
  if (args.length === 1 && args[0] === '--list-metrics') {
    const labels = metricIds.map((id) => id + '\t' + trendMetricLabel(id));
    return writeStandardOutput(labels.join('\n') + '\n');
  }
  const collection = args.indexOf('--collection');
  const paths = collection < 0 ? null : args.slice(collection + 1);
  if (paths?.includes('--collection')) return '--collection 只能使用一次。同名文件请写为 ./--collection。';
  const standalone = args.find((arg) => arg === '--help' || arg === '--list-metrics');
  if (standalone) return `${standalone} 请单独使用。同名文件请写为 ./${standalone}。` + usageHint;
  const misplaced = paths?.find((path) => outputFlags.includes(path));
  if (misplaced) return `请将输出选项 ${misplaced} 放在 --collection 之前。输入文件与选项同名时，请在文件名前加 ./。`;
  const options = parseOptions(collection < 0 ? args : args.slice(0, collection));
  if (options.error) return options.error;

  const summaries = [];
  if (!paths) {
    if (process.stdin.isTTY) return inputHint + usageHint;
    const { summaries: items, error } = await readReport(process.stdin);
    if (error) return error;
    summaries.push(...items);
  } else {
    if (paths.length < 2) {
      return `--collection 需要 2 至 ${MAX_SUMMARIES} 个文件。单个文件请去掉 --collection，改用 < report.json。` + usageHint;
    }
    if (paths.length > MAX_SUMMARIES) return `--collection 最多接受 ${MAX_SUMMARIES} 个文件，请减少输入。` + usageHint;
    for (const [index, path] of paths.entries()) {
      const result = await readLocal(path).catch(() => ({ error: '无法读取本地报告。' }));
      if (result.error) return `第 ${index + 1} 份报告：${result.error}`;
      if (summaries.length + result.summaries.length > MAX_SUMMARIES) return `第 ${index + 1} 份报告：${tooMany}`;
      summaries.push(...result.summaries);
    }
  }

  // 所有输入都通过校验才写入。CSV 和 TSV 自带 UTF-8 BOM 和末行 CRLF。
  const { output, error } = serialize(summaries, options);
  if (error) return error;
  if (!output && options.includeMetrics) return '--include-metrics 所选指标均不在当前筛选结果中，请调整指标或筛选条件。';
  if (!output) return '无法生成匿名统计摘要。';
  if (!options.outputPath) return writeStandardOutput(output);
  try {
    saveNewFile(options.outputPath, output);
  } catch (error) {
    if (error.code === 'EEXIST') return '输出文件已存在，请选择新的文件名。';
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return '无法写入结果。请确认输出文件的上级路径指向已有文件夹。';
    }
    return '无法写入匿名统计摘要。请确认目标目录可写并支持硬链接。';
  }
}

const error = await run();
if (error) {
  process.exitCode = 1;
  console.error(error);
}

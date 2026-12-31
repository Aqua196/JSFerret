import { CATEGORIES, CONFIDENCE_RANK, confidenceAtLeast } from './findings.js';
import { parseImportJson } from './json-limits.js';

export const SUMMARY_MAX_BYTES = 32 * 1024;
export const MAX_SUMMARIES = 30;
export const SUMMARY_FILE_STATUSES = ['ok', 'cached', 'queued', 'running', 'skipped', 'blocked', 'error'];

const LEVELS = Object.keys(CONFIDENCE_RANK);
const LOSSES = ['truncatedFiles', 'droppedFiles', 'droppedFindings'];
const LEGACY_FIELDS = ['tool', 'format', 'exportedAt', 'minConfidence', 'incomplete',
  'droppedFiles', 'droppedFindings', 'counts', 'confidence', 'files'];
const FIELDS = [...LEGACY_FIELDS, 'version', 'frozen', 'slim', 'truncatedFiles'];

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function total(group) {
  return Object.values(group).reduce((sum, count) => sum + count, 0);
}

function allFilesDone(files) {
  return total(files) === files.ok + files.cached;
}

// 旧版完整报告转成的 v0 摘要固定写入 incomplete:true。仅凭成功文件数无法确认是否有截断或丢弃。
export function summaryCompleteness(summary) {
  if (summary.version === 0 && allFilesDone(summary.files)) return 'unknown';
  return summary.incomplete ? 'incomplete' : 'complete';
}

function validCounts(group, keys) {
  return exactFields(group, keys) && keys.every((key) => isCount(group[key])) && isCount(total(group));
}

// 失败时丢弃原文，避免将文件内容或 JSON 解析异常带到页面。
function decode(text) {
  if (typeof text !== 'string' || text.length > SUMMARY_MAX_BYTES ||
      new TextEncoder().encode(text).length > SUMMARY_MAX_BYTES) return { error: 'invalid' };
  return parseImportJson(text);
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validateSummary(summary, undated = false) {
  if (summary?.tool !== 'JSFerret' || summary.format !== 'summary') return null;
  if (undated) {
    // 无时间序列的磁盘格式必须省略该字段。仅在内存中用 null 标识，避免伪造日期。
    if (Object.hasOwn(summary, 'exportedAt')) return null;
    summary.exportedAt = null;
  } else if (!validTimestamp(summary.exportedAt)) return null;
  const legacy = exactFields(summary, LEGACY_FIELDS);
  const converted = summary.version === 0;
  if (converted) {
    // 旧版完整报告没有这些统计。专用格式显式保留未知，避免比较时误算成零。
    if (!exactFields(summary, FIELDS) || summary.incomplete !== true ||
        ['frozen', 'slim', ...LOSSES].some((field) => summary[field] !== null)) return null;
  } else if (!legacy) {
    if (!Object.hasOwn(summary, 'version')) summary.version = 1;
    if (!exactFields(summary, FIELDS) || summary.version !== 1) return null;
    if (typeof summary.frozen !== 'boolean' || typeof summary.slim !== 'boolean' ||
        !isCount(summary.truncatedFiles)) return null;
  }

  const { minConfidence, counts, confidence, files } = summary;
  if (!LEVELS.includes(minConfidence) || typeof summary.incomplete !== 'boolean') return null;
  if (!converted && (!isCount(summary.droppedFiles) || !isCount(summary.droppedFindings))) return null;
  if (!validCounts(counts, CATEGORIES) ||
      !validCounts(confidence, LEVELS) || !validCounts(files, SUMMARY_FILE_STATUSES)) return null;

  // 同一批发现从两个维度统计，总数必须相等。截断是独立标志，不能重复计入文件总数。
  if (total(counts) !== total(confidence) || (!legacy && !converted && summary.truncatedFiles > total(files))) return null;
  if (LEVELS.some((level) => confidence[level] && !confidenceAtLeast(level, minConfidence))) return null;
  if (!summary.incomplete && (summary.slim || LOSSES.some((key) => summary[key]) || !allFilesDone(files))) return null;
  // 最初的无版本号摘要缺少这三项。保留未知值，防止生成虚假的增减。
  return legacy ? { ...summary, frozen: null, slim: null, truncatedFiles: null } : summary;
}

/** 单份接口用于会话取样，拒绝合集。 */
export function parseSummary(text) {
  return validateSummary(decode(text).value);
}

/** 只返回通过校验的匿名摘要或固定原因。完整报告仅识别其外层结构。 */
export function inspectSummaryFile(text) {
  const { value: file, error } = decode(text);
  if (error === 'duplicate') return { error };
  if (file?.tool !== 'JSFerret') return { error: 'invalid' };
  const undated = file.format === 'sequence';
  if (!undated && file.format !== 'collection') {
    if (!Object.hasOwn(file, 'format') && file.page && file.findings && Array.isArray(file.files)) {
      return { error: 'report' };
    }
    const summary = validateSummary(file);
    return summary ? { summaries: [summary] } : { error: 'invalid' };
  }
  if (!exactFields(file, ['tool', 'format', 'version', 'summaries']) ||
      file.version !== 1 || !Array.isArray(file.summaries) || file.summaries.length < (undated ? 1 : 2)) {
    return { error: 'invalid' };
  }
  if (file.summaries.length > MAX_SUMMARIES) return { error: 'limit' };
  const summaries = file.summaries.map((item) => validateSummary(item, undated));
  return summaries.includes(null) ? { error: 'invalid' } : { summaries };
}

/** 接受单份匿名摘要、一层合集或无时间序列，内部任一项无效时拒绝整个文件。 */
export function parseSummaryFile(text) {
  return inspectSummaryFile(text).summaries ?? null;
}

export function hasUndatedSummary(summaries) {
  return summaries.some((item) => item?.exportedAt === null);
}

function restoreLegacyFields(summary) {
  // 无版本号的早期摘要在读取时补上了三个 null。写回时要按旧格式省略它们。
  if (summary?.version === undefined && summary?.frozen === null &&
      summary.slim === null && summary.truncatedFiles === null) {
    const { frozen, slim, truncatedFiles, ...legacy } = summary;
    return legacy;
  }
  return summary;
}

/** 单份下载与跨页传递也要还原旧版字段，避免补出的 null 被当作新版计数。 */
export function exportSingleSummary(summary) {
  const text = JSON.stringify(restoreLegacyFields(summary), null, 2);
  return parseSummary(text) ? text : null;
}

function exportGroup(format, summaries) {
  const text = JSON.stringify({ tool: 'JSFerret', format, version: 1, summaries });
  return parseSummaryFile(text) ? text : null;
}

/** 合集按输入顺序保存，单文件仍遵守 32 KiB 限制。下载前重新验证全部字段。 */
export function exportSummaryCollection(summaries) {
  if (!Array.isArray(summaries) || summaries.length < 2 || summaries.length > MAX_SUMMARIES) return null;
  return exportGroup('collection', summaries.map(restoreLegacyFields));
}

/** 混合输入只要有一份无时间，整批都按输入顺序保存为无时间序列。 */
export function exportSummaryFile(summaries, { hideTime = false } = {}) {
  if (!Array.isArray(summaries) || !summaries.length || summaries.length > MAX_SUMMARIES) return null;
  if (!hideTime && !hasUndatedSummary(summaries)) {
    return summaries.length === 1 ? exportSingleSummary(summaries[0]) : exportSummaryCollection(summaries);
  }
  const items = [];
  for (const summary of summaries) {
    if (!summary) return null;
    const { exportedAt, ...item } = restoreLegacyFields(summary);
    if (exportedAt !== null && !validTimestamp(exportedAt)) return null;
    items.push(item);
  }
  return exportGroup('sequence', items);
}

/** 分享模板只接收从无时间序列重新解析的数字、布尔值和固定枚举。 */
export function validatedUndatedSummaries(summaries) {
  const text = exportSummaryFile(summaries, { hideTime: true });
  return text ? parseSummaryFile(text) : null;
}

/** 已校验的摘要按四组取值。截断是独立计数，不能重复计入文件总数。 */
export function summaryMetrics(summary) {
  return {
    counts: { ...summary.counts, total: total(summary.counts) },
    files: { ...summary.files, total: total(summary.files) },
    confidence: summary.confidence,
    losses: Object.fromEntries(LOSSES.map((key) => [key, summary[key]])),
  };
}

export function metricDelta(a, b) {
  return a === null || b === null ? null : b - a;
}

function differences(a, b, fields) {
  return Object.fromEntries(fields.map((key) => [key, { a: a[key], b: b[key], delta: metricDelta(a[key], b[key]) }]));
}

/** 以用户选择的 A 为基准，不按导出时间重新排序。 */
export function compareSummaries(a, b) {
  const states = [summaryCompleteness(a), summaryCompleteness(b)];
  const left = summaryMetrics(a);
  const right = summaryMetrics(b);
  return {
    thresholdMismatch: a.minConfidence !== b.minConfidence,
    incomplete: states.includes('incomplete'),
    unknownCompleteness: states.includes('unknown'),
    counts: differences(left.counts, right.counts, ['total', ...CATEGORIES]),
    files: differences(left.files, right.files, ['total', ...SUMMARY_FILE_STATUSES]),
    confidence: differences(left.confidence, right.confidence, LEVELS.slice().reverse()),
    losses: differences(left.losses, right.losses, LOSSES),
  };
}

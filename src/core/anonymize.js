// 离线读取历史完整报告，按固定枚举重新计数。正文、文件名和元数据均不参与展示。
import { CATEGORIES, CONFIDENCE_RANK } from './findings.js';
import { parseImportJson } from './json-limits.js';
import { inspectSummaryFile, parseSummary, SUMMARY_FILE_STATUSES, SUMMARY_MAX_BYTES } from './summary.js';

export const MAX_REPORT_BYTES = 16 * 1024 * 1024;
export const STRUCTURE_LIMIT_MESSAGE = 'JSON 结构超过处理上限。请在原页面打开 JSFerret，直接导出“统计摘要 .json”。';
const BASE_FIELDS = ['tool', 'exportedAt', 'page', 'minConfidence', 'counts', 'findings', 'files'];
const CURRENT_FIELDS = [...BASE_FIELDS, 'redacted', 'privacyLimited', 'incomplete', 'frozen', 'slim',
  'droppedFindings', 'droppedFiles'];

function matchesFields(value, fields) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

export function anonymizeReport(text) {
  return anonymizeReportResult(text).summary;
}

// 分块复核 UTF-8 长度，避免为整份报告再分配一份字节数组。
function utf8Length(text) {
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(Math.min(64 * 1024, text.length * 3));
  let bytes = 0;
  let offset = 0;
  while (offset < text.length && bytes <= MAX_REPORT_BYTES) {
    // 每个 UTF-16 码元至少占一个字节。多读一个码元让 encodeInto 识别边界上的代理对。
    const part = text.slice(offset, offset + buffer.length + 1);
    const { read, written } = encoder.encodeInto(part, buffer);
    offset += read;
    bytes += written;
  }
  return bytes;
}

// 文本入口需复核调用者提供的原始字节长度，允许解码时移除一个 UTF-8 BOM。
export function readReportFile(text, bytes) {
  if (typeof text !== 'string' || !Number.isSafeInteger(bytes) || bytes < 0) return { error: 'invalid' };
  if (bytes > MAX_REPORT_BYTES || text.length > MAX_REPORT_BYTES) return { error: 'size' };
  const length = utf8Length(text);
  if (length > MAX_REPORT_BYTES) return { error: 'size' };
  if (bytes !== length && bytes !== length + 3) return { error: 'invalid' };
  return parseDecodedFile(text, bytes);
}

// Worker 持有原始缓冲区，严格解码后可直接复用含 BOM 的字节长度。
export function readReportBuffer(buffer) {
  if (!(buffer instanceof ArrayBuffer)) return { error: 'invalid' };
  if (buffer.byteLength > MAX_REPORT_BYTES) return { error: 'size' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return { error: 'encoding' };
  }
  return parseDecodedFile(text, buffer.byteLength);
}

function parseDecodedFile(text, bytes) {
  if (bytes <= SUMMARY_MAX_BYTES) {
    const result = inspectSummaryFile(text);
    if (result.summaries) return { summaries: result.summaries, converted: false };
    if (result.error === 'limit' || result.error === 'duplicate') return result;
  }
  const { summary, error } = parseReport(text);
  if (!summary) return { error: error || 'invalid' };
  return { summaries: [summary], converted: true };
}

// 在解析前识别结构限制，不为诊断再解析超限文件，也不传递输入原文或异常。
export function anonymizeReportResult(text) {
  if (typeof text !== 'string' || text.length > MAX_REPORT_BYTES ||
      utf8Length(text) > MAX_REPORT_BYTES) return { summary: null };
  return parseReport(text);
}

function parseReport(text) {
  const { value, error } = parseImportJson(text);
  if (error === 'invalid') return { summary: null };
  if (error) return { summary: null, error };
  return { summary: summarize(value) };
}

function summarize(report) {
  const legacy = matchesFields(report, BASE_FIELDS);
  if (!legacy && (!matchesFields(report, CURRENT_FIELDS) || report.redacted !== true ||
      typeof report.privacyLimited !== 'boolean' || (report.privacyLimited && !report.incomplete))) return null;
  if (report.tool !== 'JSFerret' || typeof report.page?.url !== 'string' ||
      !matchesFields(report.counts, CATEGORIES) || !matchesFields(report.findings, CATEGORIES) ||
      !Array.isArray(report.files)) return null;

  const counts = {};
  const confidence = Object.fromEntries(Object.keys(CONFIDENCE_RANK).map((level) => [level, 0]));
  for (const category of CATEGORIES) {
    const group = report.findings[category];
    if (!Array.isArray(group) || group.length !== report.counts[category]) return null;
    counts[category] = group.length;
    for (const finding of group) {
      if (typeof finding?.value !== 'string' || typeof finding.confidence !== 'string' ||
          !Object.hasOwn(confidence, finding.confidence)) return null;
      confidence[finding.confidence]++;
    }
  }

  let truncatedFiles = 0;
  const files = Object.fromEntries(SUMMARY_FILE_STATUSES.map((status) => [status, 0]));
  for (const file of report.files) {
    if (typeof file?.status !== 'string' || !Object.hasOwn(files, file.status) ||
        (Object.hasOwn(file, 'truncated') && typeof file.truncated !== 'boolean')) return null;
    files[file.status]++;
    if (file.truncated) truncatedFiles++;
  }
  const summary = {
    tool: 'JSFerret', format: 'summary', version: legacy ? 0 : 1,
    exportedAt: report.exportedAt, minConfidence: report.minConfidence,
    counts, confidence, files,
    incomplete: legacy || report.incomplete,
    frozen: legacy ? null : report.frozen,
    slim: legacy ? null : report.slim,
    truncatedFiles: legacy ? null : truncatedFiles,
    droppedFindings: legacy ? null : report.droppedFindings,
    droppedFiles: legacy ? null : report.droppedFiles,
  };
  // 通过与对比页相同的格式、时间和计数一致性校验后，才允许数据离开读取端。
  return parseSummary(JSON.stringify(summary));
}

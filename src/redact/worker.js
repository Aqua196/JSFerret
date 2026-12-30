import { anonymizeReportResult, MAX_REPORT_BYTES } from '../core/anonymize.js';
import { exportSingleSummary, exportSummaryCollection, parseSummaryFile, SUMMARY_MAX_BYTES } from '../core/summary.js';

function readFile(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (bytes.byteLength <= SUMMARY_MAX_BYTES) {
    const summaries = parseSummaryFile(text);
    if (summaries) {
      // 重新序列化已校验字段，避免把文件中的多余原文交给预览页。
      return {
        text: summaries.length === 1 ? exportSingleSummary(summaries[0]) : exportSummaryCollection(summaries),
        converted: false,
      };
    }
  }
  const { summary, error } = anonymizeReportResult(text);
  if (!summary) return { error };
  return { text: exportSingleSummary(summary), converted: true };
}

// 解析器和文件读取异常可能带有输入原文，只有统计和固定错误标识可以离开 Worker。
self.onmessage = ({ data }) => {
  let reply = null;
  try {
    if (data instanceof ArrayBuffer && data.byteLength <= MAX_REPORT_BYTES) {
      reply = readFile(data);
    }
  } catch {
    reply = null;
  }
  self.postMessage(reply);
};

import { MAX_REPORT_BYTES, readReportFile } from '../core/anonymize.js';
import { exportSummaryFile } from '../core/summary.js';

function readFile(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const { summaries, converted, error } = readReportFile(text, bytes.byteLength);
  if (error) return { error };
  return { text: exportSummaryFile(summaries), converted };
}

// 解析器和文件读取异常可能带有输入原文，只有统计和固定错误标识可以离开 Worker。
self.onmessage = ({ data }) => {
  let reply = null;
  try {
    if (data instanceof ArrayBuffer && data.byteLength <= MAX_REPORT_BYTES) {
      reply = readFile(data);
    }
  } catch {
    reply = { error: 'encoding' };
  }
  self.postMessage(reply);
};

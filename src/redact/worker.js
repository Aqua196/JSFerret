import { MAX_REPORT_BYTES, readReportBuffer } from '../core/anonymize.js';
import { exportSummaryFile } from '../core/summary.js';

// 解析器和文件读取异常可能带有输入原文，只有统计和固定错误标识可以离开 Worker。
self.onmessage = ({ data }) => {
  let reply = null;
  try {
    if (data instanceof ArrayBuffer && data.byteLength <= MAX_REPORT_BYTES) {
      const { summaries, converted, error } = readReportBuffer(data);
      reply = error ? { error } : { text: exportSummaryFile(summaries), converted };
    }
  } catch {
    reply = { error: 'processing' };
  }
  self.postMessage(reply);
};

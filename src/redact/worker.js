import { anonymizeReportResult, MAX_REPORT_BYTES } from '../core/anonymize.js';

// 只回传固定结构的统计摘要或错误标识。解析器和文件读取异常可能带有输入原文。
self.onmessage = ({ data }) => {
  let reply = null;
  try {
    if (data instanceof ArrayBuffer && data.byteLength <= MAX_REPORT_BYTES) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const { summary, error } = anonymizeReportResult(decoder.decode(data));
      reply = error ? { error } : summary;
    }
  } catch {
    reply = null;
  }
  self.postMessage(reply);
};

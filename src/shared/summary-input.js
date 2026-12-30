import { inspectSummaryFile, SUMMARY_MAX_BYTES } from '../core/summary.js';

// 在拖放事件结束前取得数据片段。文件名、路径和浏览器错误均留在读取端。
export async function readSummaryFile(file) {
  if (file.size > SUMMARY_MAX_BYTES) return { error: 'size' };
  let bytes;
  try {
    bytes = await file.slice().arrayBuffer();
  } catch {
    return { error: 'read' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { error: 'encoding' };
  }
  return inspectSummaryFile(text);
}

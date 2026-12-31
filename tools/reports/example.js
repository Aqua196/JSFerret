import { exportSummaryCollection } from '../../src/core/summary.js';

// 仅用固定计数构造，和文件导入共用校验与渲染路径。
export function exampleCollection() {
  const totals = [32, 38, 27, 31, 22, 18];
  return exportSummaryCollection(totals.map((total, index) => {
    const error = index === 2 ? 1 : 0;
    return {
      tool: 'JSFerret', format: 'summary', version: 1,
      exportedAt: new Date(Date.UTC(2026, 4, 4 + index, 9)).toISOString(),
      minConfidence: 'low', frozen: false, slim: false, incomplete: error > 0,
      counts: { api: total - 13, url: 6, domain: 4, ip: 1, secret: 0, pii: 2 },
      confidence: { low: 5, medium: 6, high: total - 11 },
      files: { ok: 12 - error, cached: 2, queued: 0, running: 0, skipped: 0, blocked: 0, error },
      truncatedFiles: 0, droppedFindings: 0, droppedFiles: 0,
    };
  }));
}

import { CATEGORY_LABELS } from '../core/findings.js';
import { SUMMARY_FILE_STATUSES, summaryCompleteness } from '../core/summary.js';
import { CONFIDENCE_TEXT, FILE_STATUS_TEXT } from './format.js';

export const LOSS_LABELS = { truncatedFiles: '截断文件', droppedFiles: '丢弃文件', droppedFindings: '丢弃发现' };
const fileLabels = Object.fromEntries(SUMMARY_FILE_STATUSES.map((key) => [key, FILE_STATUS_TEXT[key]]));

// 统计预览、对比、CSV 和静态报告统一使用此处的组别、顺序和标题。
export const REPORT_GROUPS = [
  ['counts', '发现类别', { total: '发现总数', ...CATEGORY_LABELS }],
  ['files', '文件状态', { total: '文件总数', ...fileLabels }],
  ['confidence', '置信度', CONFIDENCE_TEXT],
  ['losses', '截断与丢弃', LOSS_LABELS],
];

const completenessLabels = { complete: '完整', incomplete: '不完整', unknown: '完整性未知' };

export function reportStatus(summary) {
  const flags = [completenessLabels[summaryCompleteness(summary)]];
  if (summary.frozen) flags.push('只读');
  if (summary.slim) flags.push('已精简');
  if (summary.truncatedFiles === null) flags.push('旧版');
  return flags.join(' · ');
}

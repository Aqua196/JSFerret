import { CATEGORY_LABELS } from '../core/findings.js';
import { SUMMARY_FILE_STATUSES, summaryCompleteness } from '../core/summary.js';
import { CONFIDENCE_TEXT, FILE_STATUS_TEXT } from './format.js';

export const LOSS_LABELS = { truncatedFiles: '截断文件', droppedFiles: '丢弃文件', droppedFindings: '丢弃发现' };
const fileLabels = Object.fromEntries(SUMMARY_FILE_STATUSES.map((key) => [key, FILE_STATUS_TEXT[key]]));

// 统计预览、对比与各类导出统一使用此处的组别、顺序和标题。
export const REPORT_GROUPS = [
  ['counts', '发现类别', { total: '发现总数', ...CATEGORY_LABELS }],
  ['files', '文件状态', { total: '文件总数', ...fileLabels }],
  ['confidence', '置信度', CONFIDENCE_TEXT],
  ['losses', '截断与丢弃', LOSS_LABELS],
];

export const REPORT_METRICS = REPORT_GROUPS.flatMap(([group, title, labels]) =>
  Object.entries(labels).map(([key, label]) => {
    let heading = label;
    if (group === 'confidence') heading = label + '置信度发现';
    if (group === 'files' && key !== 'total') heading = '文件状态 · ' + label;
    return { group, key, title, label: key === 'total' ? '合计' : label, heading };
  }));

export function trendMetricLabel(id) {
  const metric = REPORT_METRICS.find(({ group, key }) => id === group + '.' + key);
  if (!metric) throw new RangeError('未知趋势指标');
  if (metric.group === 'files' && metric.key !== 'total') return '文件 · ' + metric.label;
  return metric.heading;
}

export function trendDeltaLabel(baseline = 'previous') {
  return baseline === 'first' ? '较首份' : '较上一份';
}

export function signedChange(value) {
  if (value === null) return '—';
  return value > 0 ? '+' + value : String(value);
}

const completenessLabels = { complete: '完整', incomplete: '不完整', unknown: '完整性未知' };

export function reportStatus(summary) {
  const flags = [completenessLabels[summaryCompleteness(summary)]];
  if (summary.frozen) flags.push('只读');
  if (summary.slim) flags.push('已精简');
  if (summary.truncatedFiles === null) flags.push('旧版');
  return flags.join(' · ');
}

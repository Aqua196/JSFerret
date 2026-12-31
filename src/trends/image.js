import { validatedUndatedSummaries } from '../core/summary.js';
import { summaryTrend } from '../core/trends.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { signedChange, trendMetricLabel } from '../shared/report-metrics.js';
import { drawSeries } from './chart.js';

const palette = {
  fontFamily: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
  background: '#ffffff', color: '#475970', border: '#d6e0ed', accent: '#1c53c7',
};
const ink = '#15273e';
const width = 1600;
const height = 900;

function drawHeader(ctx, trend, label) {
  const { points, latest, change, minimum, peak } = trend;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = ink;
  ctx.font = 'bold 26px ' + palette.fontFamily;
  ctx.fillText(label, 32, 40);
  ctx.textAlign = 'right';
  ctx.font = '600 15px ' + palette.fontFamily;
  ctx.fillStyle = palette.color;
  ctx.fillText('JSFerret  ·  ' + points.length + ' 份摘要', 768, 40);
  ctx.fillStyle = palette.border;
  ctx.fillRect(32, 70, 736, 1);
  ctx.textAlign = 'left';
  const metrics = [
    ['末份值', latest], ['末份较首份', signedChange(change)],
    ['最小值', minimum], ['最大值', peak],
  ];
  for (const [index, [title, value]] of metrics.entries()) {
    const left = 32 + 188 * index;
    ctx.font = '14px ' + palette.fontFamily;
    ctx.fillStyle = palette.color;
    ctx.fillText(title, left, 96);
    ctx.fillStyle = index === 0 ? palette.accent : ink;
    ctx.font = '600 24px ' + palette.fontFamily;
    ctx.fillText(String(value ?? '—'), left, 124, 172);
  }
}

function drawPlot(ctx, trend, reference) {
  const series = trend.points.map(({ value }, index) => ({
    position: index, value, label: '第 ' + (index + 1) + ' 份',
  }));
  ctx.save();
  // 全零时只有一条刻度线，放在图表区中央。
  const flat = trend.peak === 0;
  ctx.translate(32, flat ? 244 : 160);
  const plot = { width: 736, height: flat ? 46 : 204 };
  const points = drawSeries(ctx, series, trend.peak, plot, reference, palette);
  ctx.font = '600 13px ' + palette.fontFamily;
  ctx.fillStyle = palette.accent;
  ctx.strokeStyle = palette.background;
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  const spacing = points[1].x - points[0].x;
  // 只有整组数值都能读清才逐点标注。极大值仍完整保留在概览中。
  if (series.every(({ value }) => ctx.measureText(String(value ?? '—')).width + 14 < spacing)) {
    for (const [index, { x, y }] of points.entries()) {
      const value = String(series[index].value ?? '—');
      const half = ctx.measureText(value).width / 2;
      const left = Math.min(Math.max(x, half), plot.width - half);
      const top = (y ?? plot.height / 2) - 14;
      ctx.strokeText(value, left, top);
      ctx.fillText(value, left, top);
    }
  }
  ctx.restore();
}

function drawNotes(ctx, trend, baseline) {
  const { points, knownCount, missingCount, incompleteCount, unknownCompletenessCount } = trend;
  const limits = new Set(points.map(({ summary }) => CONFIDENCE_TEXT[summary.minConfidence]));
  const details = [limits.size > 1 ? '最低置信度不同' : '最低置信度为' + [...limits][0]];
  if (incompleteCount) details.push('不完整 ' + incompleteCount + ' 份');
  if (unknownCompletenessCount) details.push('完整性未知 ' + unknownCompletenessCount + ' 份');
  if (details.length === 1) details.push('报告均完整');
  const coverage = ['按摘要序号排列', '已知 ' + knownCount + ' 份'];
  if (missingCount) coverage.push('缺失 ' + missingCount + ' 份');
  if (baseline === 'first') {
    const first = points[0].value;
    coverage.push(first === null ? '首份基准未知' : '首份基准 ' + first);
  } else {
    const delta = points.at(-1).delta;
    coverage.push(delta === null ? '末份较上一份未知' : '末份较上一份 ' + signedChange(delta));
  }
  ctx.fillStyle = '#f3f6fb';
  ctx.fillRect(0, 376, 800, 74);
  ctx.font = '14px ' + palette.fontFamily;
  ctx.fillStyle = palette.color;
  ctx.fillText(coverage.join('   ·   '), 32, 399);
  ctx.fillText(details.join('   ·   '), 32, 425);
}

// 在独立画布中仅使用选定指标和匿名统计。忽略屏幕尺寸、主题、鼠标位置和原时间间距。
export async function trendImage(summaries, metric, baseline) {
  const items = validatedUndatedSummaries(summaries);
  if (!items || items.length < 2) return null;
  const label = trendMetricLabel(metric);
  const trend = summaryTrend(items, metric, { baseline });
  if (!trend.knownCount) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(2, 2);
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, 800, 450);
  drawHeader(ctx, trend, label);
  drawPlot(ctx, trend, baseline === 'first' ? trend.points[0].value : null);
  drawNotes(ctx, trend, baseline);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  // 编码器在资源不足时可能返回占位图。核对 PNG 签名及 IHDR 的宽高，再开放下载。
  if (!blob || blob.size < 24) return null;
  const header = new DataView(await blob.slice(0, 24).arrayBuffer());
  if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(16) !== width || header.getUint32(20) !== height) return null;
  return blob;
}

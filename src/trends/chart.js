import { h } from '../shared/dom.js';
import { trendTimeLabels } from '../shared/report-time.js';

const counts = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

function drawLabels(ctx, points, bottom) {
  const first = points[0];
  const last = points.at(-1);
  const start = first.label;
  const end = last.label;
  ctx.textAlign = 'center';
  if (first.position === last.position) {
    ctx.fillText(start + ' · 同时导出', first.x, bottom);
    return;
  }
  // 保留首末刻度，中间只在有空间时标注。
  const halfWidth = (last.x - first.x) / 2 - 4;
  ctx.textAlign = 'left';
  ctx.fillText(start, first.x, bottom, halfWidth);
  ctx.textAlign = 'right';
  ctx.fillText(end, last.x, bottom, halfWidth);
  ctx.textAlign = 'center';
  const used = new Set([start, end]);
  let left = first.x + ctx.measureText(start).width;
  const right = last.x - ctx.measureText(end).width;
  for (let i = 1; i < points.length - 1; i++) {
    const point = points[i];
    const label = point.label;
    const half = ctx.measureText(label).width / 2;
    if (used.has(label) || point.x - half < left + 20 || point.x + half > right - 20) continue;
    ctx.fillText(label, point.x, bottom);
    left = point.x + half;
    used.add(label);
  }
}

function draw(canvas, series, peak, { width, height }, scale) {
  if (!width || !height) return;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(canvas.width / width, canvas.height / height);
  const style = getComputedStyle(canvas);
  ctx.font = `12px ${style.fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = style.color;
  ctx.strokeStyle = style.getPropertyValue('--border');
  const ticks = [...new Set([0, Math.round(peak / 2), peak])];
  const labelWidth = Math.max(...ticks.map((tick) => ctx.measureText(counts.format(tick)).width));
  const left = Math.ceil(labelWidth) + 12;
  const right = width - 6;
  const baseline = height - 28;
  const y = (value) => baseline - (baseline - 12) * (value / (peak || 1));
  for (const tick of ticks) {
    ctx.fillText(counts.format(tick), left - 10, y(tick));
    ctx.beginPath();
    ctx.moveTo(left, y(tick));
    ctx.lineTo(right, y(tick));
    ctx.stroke();
  }

  const start = series[0].position;
  const span = series.at(-1).position - start;
  const points = series.map(({ position, label, value }) => ({
    position, label, x: left + (right - left) * (span ? (position - start) / span : 0.5),
    y: value === null ? null : y(value),
  }));
  drawLabels(ctx, points, height - 8);
  ctx.strokeStyle = style.getPropertyValue('--accent');
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  // 缺失计数时断开。同一时刻共用横坐标，避免暗示两份之间经历了时间。
  points.forEach((point, index) => {
    if (point.y === null) return;
    const previous = points[index - 1];
    if (!previous || previous.y === null || previous.position === point.position) ctx.moveTo(point.x, point.y);
    else ctx.lineTo(point.x, point.y);
  });
  ctx.stroke();
  ctx.fillStyle = style.getPropertyValue('--bg');
  for (const point of points) {
    if (point.y === null) continue;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}

export function createTrendChart(table) {
  const props = { role: 'img', 'aria-details': table.id, hidden: true, width: 0 };
  const canvas = h('canvas', { ...props, id: 'trend-chart' });
  const paper = h('canvas', { ...props, id: 'trend-print-chart' });
  table.before(canvas, paper);
  let series = [];
  let peak = 0;
  function redraw() {
    if (series.length) draw(canvas, series, peak, canvas.getBoundingClientRect(), devicePixelRatio);
  }
  new ResizeObserver(redraw).observe(canvas);
  function watchResolution() {
    const resolution = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    resolution.addEventListener('change', () => {
      watchResolution();
      redraw();
    }, { once: true });
  }
  watchResolution();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);

  return (trend, label, firstOrdinal = null) => {
    if (trend.points.length < 2 || !trend.knownCount) {
      series = [];
      peak = 0;
      canvas.classList.remove('flat');
      for (const chart of [canvas, paper]) {
        chart.hidden = true;
        chart.width = 0;
        chart.removeAttribute('aria-label');
      }
      return;
    }
    // 隐藏时间时连点间距也按序号计算，屏幕与打印共用同一组刻度。
    const byOrdinal = firstOrdinal !== null;
    const positions = trend.points.map(({ summary }, index) =>
      byOrdinal ? firstOrdinal + index : Date.parse(summary.exportedAt));
    const labels = byOrdinal ? positions.map((n) => `第 ${n} 份`) : trendTimeLabels(positions);
    series = trend.points.map(({ value }, index) => ({ position: positions[index], label: labels[index], value }));
    peak = trend.peak;
    const axis = byOrdinal ? `按摘要序号排列，第 ${firstOrdinal} 至 ${positions.at(-1)} 份` : '随导出时间变化';
    for (const chart of [canvas, paper]) {
      chart.hidden = !chart.getContext('2d');
      chart.setAttribute('aria-label', `${label}${axis}，${trend.knownCount} 个已知值，最高 ${peak}。详细数据见下表。`);
    }
    canvas.classList.toggle('flat', !peak);
    // 在打印媒体下切换模式时，屏幕图可能暂时无法重绘，先擦除原来的时间刻度。
    if (byOrdinal && !canvas.clientWidth) canvas.width = 0;
    redraw();
    // 首次打印时浏览器可能尚未触发重排。按 A4 留边后的宽度预绘，独立于屏幕宽度、主题与缩放。
    if (!paper.hidden) draw(paper, series, peak, { width: 700, height: peak ? 150 : 46 }, 3);
  };
}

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

function draw(canvas, series, peak, { width, height }, scale, reference) {
  if (!width || !height) return [];
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  ctx.scale(canvas.width / width, canvas.height / height);
  const style = getComputedStyle(canvas);
  return drawSeries(ctx, series, peak, { width, height }, reference, {
    fontFamily: style.fontFamily,
    color: style.color,
    border: style.getPropertyValue('--border'),
    accent: style.getPropertyValue('--accent'),
    background: style.getPropertyValue('--bg'),
  });
}

// 交互图、打印图和无时间图片共用坐标、缺失断点和基准线的绘制逻辑。
export function drawSeries(ctx, series, peak, { width, height }, reference, style) {
  ctx.font = `12px ${style.fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = style.color;
  ctx.strokeStyle = style.border;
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

  if (reference !== null) {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = style.color;
    ctx.beginPath();
    ctx.moveTo(left, y(reference));
    ctx.lineTo(right, y(reference));
    ctx.stroke();
    ctx.restore();
  }

  const start = series[0].position;
  const span = series.at(-1).position - start;
  const points = series.map(({ position, label, value }) => ({
    position, label, x: left + (right - left) * (span ? (position - start) / span : 0.5),
    y: value === null ? null : y(value),
  }));
  drawLabels(ctx, points, height - 8);
  ctx.strokeStyle = style.accent;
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
  ctx.fillStyle = style.background;
  for (const point of points) {
    if (point.y === null) continue;
    ctx.beginPath();
    ctx.arc(point.x, point.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  return points;
}

// 横轴按实际绘制的坐标定位。同一时刻可能对应多份摘要，此时优先离指针较近的值。
function nearestPoint(points, x, y) {
  const distance = Math.min(...points.map((point) => Math.abs(point.x - x)));
  let chosen = -1;
  let vertical = Infinity;
  for (const [index, point] of points.entries()) {
    if (Math.abs(point.x - x) > distance + 0.5) continue;
    const gap = point.y === null ? Infinity : Math.abs(point.y - y);
    if (chosen < 0 || gap < vertical) {
      chosen = index;
      vertical = gap;
    }
  }
  return chosen;
}

export function createTrendChart(timeline) {
  const $ = (id) => timeline.querySelector('#' + id);
  const canvas = $('trend-chart');
  const paper = $('trend-print-chart');
  const inspector = $('trend-inspector');
  const reader = $('point-reader');
  const chooser = $('point-index');
  const detail = $('point-detail');
  const guide = $('point-guide');
  const dot = guide.firstElementChild;
  const rows = $('points').rows;
  let series = [];
  let points = [];
  let peak = 0;
  let reference = null;
  // 每份摘要的计数对象独立。混入无时间序列时只会替换外层对象，仍可认出原来的选点。
  let selectedCounts = null;
  let choiceRevision = 0;

  // 自动定位到剩余区间的末份不算改选。撤销时优先保留用户后来指定的点。
  function rememberPoint() {
    const counts = selectedCounts;
    const revision = choiceRevision;
    return () => {
      if (choiceRevision === revision) selectedCounts = counts;
    };
  }

  function markPoint() {
    const point = points[chooser.selectedIndex];
    guide.hidden = !point;
    guide.style.left = point ? point.x + 'px' : '';
    dot.hidden = !point || point.y === null;
    dot.style.top = dot.hidden ? '' : point.y + 'px';
  }

  function inspect(index, userChoice = true) {
    const row = rows[index];
    if (!row) return;
    if (userChoice) choiceRevision++;
    chooser.selectedIndex = index;
    selectedCounts = series[index].counts;
    markPoint();
    $('points').querySelector('[aria-current]')?.removeAttribute('aria-current');
    row.setAttribute('aria-current', 'true');
    // 复用表格实际展示的时间、值与差值，隐藏时间时表格中没有 time 节点。
    const time = row.querySelector('time');
    const value = row.querySelector('.value').textContent;
    const delta = row.querySelector('.delta').textContent;
    detail.replaceChildren(
      h('strong', {}, $('metric-title').textContent + ' ' + (value === '—' ? '未知' : value)),
      h('span', {}, index ? $('delta-title').textContent + ' ' + (delta === '—' ? '未知' : delta) : '区间首份'),
    );
    if (time) detail.append(h('span', { class: 'point-time' }, time.textContent));
  }

  // 窄屏读数会换行，键盘切点时将选框和读数一起带入视口。
  function showReader() {
    reader.scrollIntoView({ block: 'nearest' });
  }
  chooser.addEventListener('focus', showReader);
  chooser.addEventListener('change', () => {
    inspect(chooser.selectedIndex);
    showReader();
  });
  chooser.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    const target = {
      ArrowLeft: chooser.selectedIndex - 1, ArrowRight: chooser.selectedIndex + 1,
      Home: 0, End: series.length - 1,
    };
    if (!Object.hasOwn(target, event.key)) return;
    event.preventDefault();
    inspect(target[event.key]);
    showReader();
  });
  function pointAt(event) {
    const rect = canvas.getBoundingClientRect();
    const index = nearestPoint(points, event.clientX - rect.left, event.clientY - rect.top);
    if (index !== chooser.selectedIndex) inspect(index);
  }
  canvas.addEventListener('pointermove', (event) => {
    // WebKit 会在键盘操作引起滚动后，为静止的鼠标补发一次移动事件。
    if (event.pointerType === 'touch' || (event.movementX === 0 && event.movementY === 0)) return;
    pointAt(event);
  });
  canvas.addEventListener('click', pointAt);

  function redraw() {
    if (!series.length) return;
    points = draw(canvas, series, peak, canvas.getBoundingClientRect(), devicePixelRatio, reference);
    markPoint();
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

  function render(trend, label, ordinals, byOrdinal) {
    const retained = trend.points.findIndex(({ summary }) => summary.counts === selectedCounts);
    if (retained < 0) selectedCounts = null;
    chooser.replaceChildren();
    detail.replaceChildren();
    reference = $('baseline').value === 'first' && trend.points.length >= 2 ? trend.points[0].value : null;
    $('reference').hidden = reference === null;
    $('reference').textContent = reference === null ? '' : '首份基准 ' + reference;
    points = [];
    markPoint();
    if (trend.points.length < 2 || !trend.knownCount) {
      series = [];
      peak = 0;
      inspector.hidden = true;
      canvas.classList.remove('flat');
      for (const chart of [canvas, paper]) {
        chart.hidden = true;
        chart.width = 0;
        chart.removeAttribute('aria-label');
      }
      return;
    }
    // 隐藏时间时连点间距也按序号计算，屏幕与打印共用同一组刻度。
    const positions = trend.points.map(({ summary }, index) =>
      byOrdinal ? index : Date.parse(summary.exportedAt));
    const labels = byOrdinal ? ordinals.map((n) => `第 ${n} 份`) : trendTimeLabels(positions);
    series = trend.points.map(({ value, summary }, index) => ({
      position: positions[index], label: labels[index], value, counts: summary.counts,
    }));
    peak = trend.peak;
    const axis = byOrdinal ? `按摘要序号排列，第 ${ordinals[0]} 至 ${ordinals.at(-1)} 份` : '随导出时间变化';
    for (const chart of [canvas, paper]) {
      chart.hidden = !chart.getContext('2d');
      chart.setAttribute('aria-label', `${label}${axis}，${trend.knownCount} 个已知值，最高 ${peak}。详细数据见下表。`);
    }
    inspector.hidden = canvas.hidden;
    chooser.append(...ordinals.map((value) => h('option', { value }, `第 ${value} 份`)));
    inspect(retained < 0 ? series.length - 1 : retained, false);
    canvas.classList.toggle('flat', !peak);
    // 在打印媒体下切换模式时，屏幕图可能暂时无法重绘，先擦除原来的时间刻度。
    if (byOrdinal && !canvas.clientWidth) canvas.width = 0;
    redraw();
    // 首次打印时浏览器可能尚未触发重排。按 A4 留边后的宽度预绘，独立于屏幕宽度、主题与缩放。
    if (!paper.hidden) draw(paper, series, peak, { width: 700, height: peak ? 150 : 46 }, 3, reference);
  }

  return { render, rememberPoint };
}

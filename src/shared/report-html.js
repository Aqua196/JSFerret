import { compareSummaries, summaryCompleteness, summaryMetrics, validatedUndatedSummaries } from '../core/summary.js';
import { summaryTrend } from '../core/trends.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_GROUPS, reportStatus, signedChange, trendDeltaLabel, trendMetricLabel } from './report-metrics.js';

// 分享件仅使用本地内联样式和页内锚点，阅读、跳转和打印均无需脚本。
const styles = `
:root {
  color-scheme: light;
  --page: #f3f6fa;
  --paper: #fff;
  --ink: #182536;
  --muted: #526277;
  --line: #d6dfea;
  --accent: #194fb8;
  --warn: #955104;
}
@media screen and (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #10161f;
    --paper: #192330;
    --ink: #edf3fc;
    --muted: #b0bfd2;
    --line: #384960;
    --accent: #93baff;
    --warn: #ffd28a;
  }
}
* { box-sizing: border-box; }
body {
  background: var(--page);
  color: var(--ink);
  max-width: 940px;
  margin: auto;
  padding: 36px 22px;
  font: 15px/1.5 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
h1, h2, p { margin: 0; }
h1 { font-size: 26px; }
h2 { font-size: 20px; }
header p, .meta { color: var(--muted); margin-top: 6px; }
a { color: var(--accent); text-underline-offset: 3px; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
section, article {
  background: var(--paper);
  border: 1px solid var(--line);
  padding: 24px;
  margin-top: 22px;
  border-radius: 12px;
  scroll-margin-top: 16px;
}
article:target { border-color: var(--accent); }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: space-between; }
.note { margin-top: 10px; color: var(--warn); }
table { width: 100%; border-collapse: collapse; text-align: right; }
th, td { padding: 7px 8px; border-bottom: 1px solid var(--line); }
th { font-weight: 500; }
thead th { color: var(--muted); font-size: 14px; }
th:first-child, .status { text-align: left; }
.records table { margin-top: 12px; }
.records a { display: inline-block; padding-block: 4px; }
.records .status { padding-left: 22px; width: 28%; }
.records td span { display: none; }
.records th:first-child { width: 4em; }
.records .change { color: var(--accent); font-weight: 650; }
.records .pair { table-layout: fixed; }
.records .pair th:first-child { width: 22%; }
.records .pair thead th { border-bottom: 2px solid var(--ink); }
.records .pair + .pair { margin-top: 22px; }
.records meter {
  display: block;
  width: 100%;
  margin-top: 3px;
  height: 7px;
  appearance: none;
  background: var(--line);
  border: 0;
  border-radius: 5px;
  overflow: hidden;
}
meter::-webkit-meter-bar { min-height: 7px; background: var(--line); border: 0; }
meter::-webkit-meter-optimum-value { background: var(--accent); }
meter::-moz-meter-bar { background: var(--accent); }
.records .measurement { min-width: 7em; }
.grid { display: grid; gap: 22px 34px; grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 22px; }
.grid table { align-self: start; }
.grid thead th { border-bottom: 2px solid var(--ink); }
.grid th:first-child { padding-left: 0; }
.total > * { color: var(--accent); font-weight: 700; }
@media screen {
  .records, article { container-type: inline-size; }
}
/* 同时考虑可用宽度和字号，文字放大后也优先让整组数字独占一行。 */
@container (max-width: 706px) or (max-width: 47em) {
  .records thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
  .records table, .records tbody { display: block; }
  .records tr {
    display: grid;
    grid-template-columns: max(30px, 2.25ch) minmax(0, 1fr);
    gap: 4px 8px;
    border-top: 1px solid var(--line);
    padding-block: 12px;
  }
  .records th, .records td, .records .status { border: 0; padding: 0; }
  .records th:first-child, .records .status { width: auto; }
  .records tbody th { grid-row: span 4; }
  .records .pair tr { grid-template-columns: minmax(0, 1fr); }
  .records .pair thead { position: static; width: auto; height: auto; clip-path: none; }
  .records .pair thead tr { padding: 6px 0; border: 0; }
  .records .pair thead th:not(:first-child) { position: absolute; clip-path: inset(50%); }
  .records .pair th:first-child { width: 100%; }
  .records .pair tbody th { grid-row: auto; font-weight: 700; }
  .records .measurement { min-width: 0; }
  .records meter { flex-basis: 100%; }
  .records a { display: block; padding: 4px 0; text-align: center; background: var(--page); border-radius: 5px; }
  .records td {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: baseline;
    gap: 4px;
    text-align: right;
  }
  .records td span { display: inline; margin-right: auto; color: var(--muted); font-weight: 400; }
}
@container (max-width: 39em) {
  .grid { grid-template-columns: minmax(0, 1fr); }
}
@container (max-width: 16em) {
  .records tr { grid-template-columns: minmax(0, 1fr); }
  .records tbody th { grid-row: auto; }
  .records a { width: 2.25ch; }
  .grid table, .grid thead, .grid tbody { display: block; }
  .grid tr {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    padding-block: 7px;
    border-bottom: 1px solid var(--line);
  }
  .grid thead tr { border-bottom: 2px solid var(--ink); }
  .grid th, .grid td, .grid thead th { border: 0; padding-block: 0; }
  .grid td, .grid th:last-child { margin-left: auto; }
}
@media screen and (max-width: 680px) {
  body { padding: 18px 10px; font-size: 14px; }
  h1 { font-size: 21px; }
  h2 { font-size: 17px; }
  section, article { padding: 14px; margin-top: 14px; }
  .grid { grid-template-columns: minmax(0, 1fr); gap: 16px; margin-top: 12px; }
  .grid th, .grid td { padding-inline: 2px; }
}
@page {
  margin: 14mm;
  @top-center { content: ""; }
  @bottom-center { content: ""; }
}
@media print {
  body { background: white; max-width: none; padding: 0; font-size: 10pt; }
  h1 { font-size: 17pt; }
  h2 { font-size: 14pt; }
  section, article { border: 0; padding: 0; margin-top: 4mm; }
  section ~ article { break-before: page; }
  .screen { display: none; }
  .records a { color: inherit; text-decoration: none; padding: 0; }
  .records th, .records td { padding-block: .6mm; }
  .records td:not(.status), .grid td { white-space: nowrap; }
  .records .pair + .pair { margin-top: 2mm; }
  .records meter { display: none; }
  .grid table, tr, .pair { break-inside: avoid; }
  .grid { gap: 6mm; }
  :focus-visible { outline: none; }
}`;

function overview(entries) {
  const mixed = entries.some(({ summary }) => summary.minConfidence !== entries[0].summary.minConfidence);
  const note = mixed ? '<p class="note">最低置信度不同，比较计数时请留意各份的筛选范围。</p>' : '';
  const rows = entries.map(({ summary, number, values }) => `<tr>
      <th scope="row"><a href="#report-${number}" aria-label="查看第 ${number} 份">${number}</a></th>
      ${cell('发现', values.counts.total)}
      ${cell('文件', values.files.total)}
      ${cell('最低置信度', CONFIDENCE_TEXT[summary.minConfidence])}
      ${cell('状态', reportStatus(summary), 'status')}
    </tr>`);
  return `<section class="records" id="overview" tabindex="-1" aria-labelledby="overview-title">
    <h2 id="overview-title">概览 · ${entries.length} 份摘要</h2>${note}
    <table aria-label="摘要概览">
      <thead><tr><th scope="col">序号</th><th scope="col">发现</th><th scope="col">文件</th><th scope="col">最低置信度</th><th scope="col" class="status">报告状态</th></tr></thead>
      <tbody>${rows.join('\n')}</tbody>
    </table>
  </section>`;
}

function metricsTable(values, group, title, labels) {
  const rows = Object.entries(labels).map(([key, label]) => {
    const name = key === 'total' ? '合计' : label;
    const count = values[group][key] ?? '—';
    const attributes = key === 'total' ? ' class="total"' : '';
    return `<tr${attributes}><th scope="row">${name}</th><td>${count}</td></tr>`;
  });
  return `<table aria-label="${title}">
      <thead><tr><th scope="col">${title}</th><th scope="col">数量</th></tr></thead>
      <tbody>${rows.join('\n')}</tbody>
    </table>`;
}

function article({ summary, number, values }, count) {
  const notes = [];
  if (summaryCompleteness(summary) === 'incomplete') notes.push('处理未完成或部分内容缺失，计数可能偏低。');
  if (summary.truncatedFiles === null) notes.push('旧版缺失的计数用「—」表示。');
  const note = notes.length ? `<p class="note">${notes.join('')}</p>` : '';
  const back = count > 1 ? '<a class="screen" href="#overview">返回概览</a>' : '';
  const tables = REPORT_GROUPS.map(([group, title, labels]) => metricsTable(values, group, title, labels));
  return `<article id="report-${number}" tabindex="-1" aria-labelledby="title-${number}">
    <div class="title"><h2 id="title-${number}">统计摘要 · 第 ${number} / ${count} 份</h2>${back}</div>
    <p class="meta">最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]} · ${reportStatus(summary)}</p>${note}
    <div class="grid">${tables.join('\n')}</div>
  </article>`;
}

function documentHTML(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>JSFerret ${title}</title>
  <style>${styles}</style>
</head>
<body>
<header>
  <h1>JSFerret ${title}</h1>
  <p class="screen">分享 PDF 前，请在打印设置中关闭“页眉和页脚”，避免附带本地路径或页面地址。</p>
</header>
<main>
  ${body}
</main>
</body>
</html>
`;
}

export function exportReportHTML(summaries) {
  const items = validatedUndatedSummaries(summaries);
  if (!items) return null;
  const entries = items.map((summary, index) => ({
    summary, number: index + 1, values: summaryMetrics(summary),
  }));
  const sections = entries.map((entry) => article(entry, entries.length));
  if (entries.length > 1) sections.unshift(overview(entries));
  return documentHTML('匿名统计报告', sections.join('\n  '));
}

function cell(label, value, className = '') {
  const attributes = className ? ` class="${className}"` : '';
  return `<td${attributes}><span aria-hidden="true">${label}</span>${value ?? '—'}</td>`;
}

function warnings(mismatch, incomplete, missing) {
  const messages = [];
  if (mismatch) messages.push('最低置信度不同，筛选范围可能影响计数。');
  if (incomplete) messages.push('部分结果不完整。');
  if (missing) messages.push('「—」表示计数或差值未知。');
  return messages.length ? `<p class="note">${messages.join('')}</p>` : '';
}

/** 筛选时从文件中省略相同项，保留无法比较的未知项。 */
export function exportComparisonHTML(a, b, { changesOnly = false } = {}) {
  const items = validatedUndatedSummaries([a, b]);
  if (!items) return null;
  const [left, right] = items;
  const diff = compareSummaries(left, right);
  const tables = [];
  for (const [group, title, labels] of REPORT_GROUPS) {
    const rows = [];
    for (const [key, { a, b, delta }] of Object.entries(diff[group])) {
      if (changesOnly && delta === 0) continue;
      const label = key === 'total' ? '合计' : labels[key];
      const change = cell('差值', signedChange(delta), delta ? 'change' : '');
      rows.push(`<tr><th scope="row">${label}</th>${cell('基准 A', a)}${cell('对比 B', b)}${change}</tr>`);
    }
    if (rows.length) tables.push(`<table class="pair" aria-label="${title}">
      <thead><tr><th scope="col">${title}</th><th scope="col">基准 A</th><th scope="col">对比 B</th><th scope="col">差值</th></tr></thead>
      <tbody>${rows.join('\n')}</tbody>
    </table>`);
  }
  const scope = changesOnly ? '有变化或未知的指标' : '全部指标';
  const meta = (item) => `最低置信度为${CONFIDENCE_TEXT[item.minConfidence]} · ${reportStatus(item)}`;
  return documentHTML('匿名摘要对比', `<section class="records" aria-labelledby="scope">
    <h2 id="scope">${scope} · 差值为 B − A</h2>
    <p class="meta">基准 A · ${meta(left)}</p>
    <p class="meta">对比 B · ${meta(right)}</p>
    ${warnings(diff.thresholdMismatch, diff.incomplete, diff.losses.truncatedFiles.delta === null)}
    ${tables.length ? tables.join('\n') : '<p class="meta">全部指标均无变化。</p>'}
  </section>`);
}

/** 从所选范围的第一份重新编号，图表和表格只输出当前一项指标。 */
export function exportTrendMetricHTML(summaries, metric, { baseline = 'previous' } = {}) {
  const items = validatedUndatedSummaries(summaries);
  if (!items || items.length < 2) return null;
  const label = trendMetricLabel(metric);
  const trend = summaryTrend(items, metric, { baseline });
  const deltaLabel = trendDeltaLabel(baseline);
  let baselineNote = '';
  if (baseline === 'first') {
    baselineNote = trend.points[0].value === null
      ? ' · 首份缺少此指标，所有“较首份”差值均未知'
      : ' · 差值以输入的首份摘要为基准';
  }
  const coverage = trend.missingCount
    ? `<p class="meta">已知 ${trend.knownCount} 份 · 缺失 ${trend.missingCount} 份。最小值和最大值仅统计已知计数。</p>`
    : '';
  const rows = trend.points.map(({ summary, value, delta }, index) => {
    const bar = value === null ? '' : `<meter min="0" max="${trend.peak || 1}" value="${value}" aria-hidden="true"></meter>`;
    const measurement = cell('数量', value === null ? '—' : value + bar, 'measurement');
    const change = index ? signedChange(delta) : '首份';
    return `<tr><th scope="row">${index + 1}</th>
      ${measurement}${cell(deltaLabel, change, delta ? 'change' : '')}
      ${cell('最低置信度', CONFIDENCE_TEXT[summary.minConfidence])}${cell('状态', reportStatus(summary), 'status')}
    </tr>`;
  });
  return documentHTML('单项指标趋势', `<section class="records" aria-labelledby="metric">
    <h2 id="metric">${label} · ${items.length} 份摘要</h2>
    ${coverage}
    <p class="meta">最小值 ${trend.minimum ?? '—'} · 最大值 ${trend.peak ?? '—'} · 末份较首份 ${signedChange(trend.change)}${baselineNote}</p>
    ${warnings(trend.thresholdMismatch, trend.incompleteCount, trend.missingCount)}
    <table aria-label="${label}">
      <thead><tr><th scope="col">序号</th><th scope="col">数量</th><th scope="col">${deltaLabel}</th><th scope="col">最低置信度</th><th scope="col" class="status">报告状态</th></tr></thead>
      <tbody>${rows.join('\n')}</tbody>
    </table>
  </section>`);
}

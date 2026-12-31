import { compareSummaries, exportSummaryFile, parseSummaryFile, summaryCompleteness } from '../core/summary.js';
import { CONFIDENCE_TEXT } from './format.js';
import { REPORT_GROUPS, reportStatus } from './report-csv.js';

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
#overview table { margin-top: 12px; }
#overview a { display: inline-block; padding-block: 4px; }
#overview .status { padding-left: 22px; }
#overview td:not(.status), .grid td { white-space: nowrap; }
#overview td span { display: none; }
.grid { display: grid; gap: 22px 34px; grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: 22px; }
.grid table { align-self: start; }
.grid thead th { border-bottom: 2px solid var(--ink); }
.grid th:first-child { padding-left: 0; }
.total > * { color: var(--accent); font-weight: 700; }
@media screen and (max-width: 800px) {
  #overview thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
  #overview table, #overview tbody { display: block; }
  #overview tr {
    display: grid;
    grid-template-columns: 30px minmax(0, 1fr);
    gap: 4px 8px;
    border-top: 1px solid var(--line);
    padding-block: 12px;
  }
  #overview th, #overview td, #overview .status { border: 0; padding: 0; }
  #overview tbody th { grid-row: span 4; }
  #overview a { display: block; padding: 4px 0; text-align: center; background: var(--page); border-radius: 5px; }
  #overview td { display: flex; justify-content: space-between; align-items: baseline; gap: 4px; text-align: right; }
  #overview td span { display: inline; color: var(--muted); white-space: nowrap; }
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
  #overview a { color: inherit; text-decoration: none; padding: 0; }
  #overview th, #overview td { padding-block: .6mm; }
  .grid table, tr { break-inside: avoid; }
  .grid { gap: 6mm; }
  :focus-visible { outline: none; }
}`;

function overview(entries) {
  const mixed = entries.some(({ summary }) => summary.minConfidence !== entries[0].summary.minConfidence);
  const note = mixed ? '<p class="note">最低置信度不同，比较计数时请留意各份的筛选范围。</p>' : '';
  const rows = entries.map(({ summary, number, values }) => `<tr>
      <th scope="row"><a href="#report-${number}" aria-label="查看第 ${number} 份">${number}</a></th>
      <td><span aria-hidden="true">发现</span>${values.counts.total.a}</td>
      <td><span aria-hidden="true">文件</span>${values.files.total.a}</td>
      <td><span aria-hidden="true">最低置信度</span>${CONFIDENCE_TEXT[summary.minConfidence]}</td>
      <td class="status"><span aria-hidden="true">状态</span>${reportStatus(summary)}</td>
    </tr>`);
  return `<section id="overview" tabindex="-1" aria-labelledby="overview-title">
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
    const count = values[group][key].a ?? '—';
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

/** 只渲染经无时间序列复核后的整数和固定文案。文件名、时间和原始文本都不进入模板。 */
export function exportReportHTML(summaries) {
  const text = exportSummaryFile(summaries, { hideTime: true });
  if (!text) return null;
  const entries = parseSummaryFile(text).map((summary, index) => ({
    summary, number: index + 1, values: compareSummaries(summary, summary),
  }));
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>JSFerret 匿名统计报告</title>
  <style>${styles}</style>
</head>
<body>
<header>
  <h1>JSFerret 匿名统计报告</h1>
  <p class="screen">分享 PDF 前，请在打印设置中关闭“页眉和页脚”，避免附带本地路径或页面地址。</p>
</header>
<main>
  ${entries.length > 1 ? overview(entries) : ''}
  ${entries.map((entry) => article(entry, entries.length)).join('\n  ')}
</main>
</body>
</html>
`;
}

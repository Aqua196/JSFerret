import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportSummary } from '../../src/core/export.js';
import { MAX_SUMMARIES, parseSummary } from '../../src/core/summary.js';
import {
  comparisonPreview, exportComparisonMarkdown, exportOverviewMarkdown, exportSummaryMarkdown,
  markdownText, overviewPreview, selectPreviewRows, spreadsheetText, summaryPreview,
} from '../../src/shared/report-markdown.js';
import { REPORT_METRICS } from '../../src/shared/report-metrics.js';

const first = parseSummary(exportSummary({}, { now: new Date('2026-01-02T03:04:05Z'), minConfidence: 'low' }));
const peak = {
  ...first, minConfidence: 'high', counts: { ...first.counts, url: Number.MAX_SAFE_INTEGER },
  confidence: { ...first.confidence, high: Number.MAX_SAFE_INTEGER },
};
const old = {
  ...first, version: 0, frozen: null, slim: null, incomplete: true,
  truncatedFiles: null, droppedFindings: null, droppedFiles: null,
};

function checkTable(markdown, columns, rows) {
  assert.doesNotMatch(markdown, /2026|03:04|exportedAt|https?:|file:|<|\r/);
  assert.ok(markdown.endsWith('\n'));
  const lines = markdown.split('\n').filter((line) => line.startsWith('|'));
  assert.equal(lines.length, rows + 2);
  for (const line of lines) assert.equal(line.split('|').length, columns + 2);
  assert.ok(lines[1].includes(':---') && lines[1].includes('---:'));
}

test('分享表格的数值列保留零和负数，旧版未知留空，说明与数值行等宽', () => {
  for (const report of [
    summaryPreview(old), comparisonPreview(old, peak), comparisonPreview(peak, old),
    overviewPreview([old, peak, first]), overviewPreview([first, first]),
  ]) {
    const text = spreadsheetText(report);
    assert.ok(text.startsWith('\uFEFF指标\t') && text.endsWith('\r\n'));
    assert.doesNotMatch(text, /2026|03:04|exportedAt|https?:|file:|—/);
    const rows = text.slice(1, -2).split('\r\n').map((line) => line.split('\t'));
    for (const cells of rows) assert.equal(cells.length, report.headings.length);
    assert.deepEqual(rows[0], report.headings);
    assert.ok(rows[report.rows.length + 1].every((cell) => cell === ''));
    assert.ok(text.includes(report.title) && report.details.every((line) => text.includes(line)));
    for (const row of rows.slice(1, report.rows.length + 1)) {
      for (const value of row.slice(1)) assert.match(value, /^(?:-?\d+)?$/);
    }
  }
  const selected = { includeMetrics: ['counts.total', 'losses.droppedFiles'] };
  const diff = spreadsheetText(comparisonPreview(old, peak, selected));
  assert.match(diff, /发现总数\t0\t9007199254740991\t9007199254740991\r\n丢弃文件\t\t0\t\r\n/);
  assert.match(diff, /空白数值表示计数或差值未知/);
  assert.doesNotMatch(diff, /文件总数|个人信息/);
  assert.match(spreadsheetText(comparisonPreview(peak, old)), /\t-9007199254740991\r\n/);
  assert.equal(spreadsheetText(summaryPreview({ ...old, page: 'private' })), null);
});

test('匿名 Markdown 复核整批输入，拒绝外部文字和不一致计数', () => {
  for (const item of [null, { ...first, page: 'private' }, { ...first, minConfidence: 'private' },
    { ...first, counts: peak.counts }, { ...first, exportedAt: 'private' }]) {
    assert.equal(exportSummaryMarkdown(item), null);
    assert.equal(exportComparisonMarkdown(first, item), null);
    assert.equal(exportOverviewMarkdown([first, item, peak]), null);
  }
  assert.equal(exportOverviewMarkdown([first]), null);
  assert.equal(exportOverviewMarkdown(Array(MAX_SUMMARIES + 1).fill(first)), null);
});

test('单份 Markdown 全部 21 项按固定顺序输出，未知计数与零分开', () => {
  const result = exportSummaryMarkdown(old);
  checkTable(result, 2, 21);
  for (const { heading } of REPORT_METRICS) assert.ok(result.includes('| ' + heading + ' |'));
  assert.match(result, /完整性未知 · 旧版/);
  assert.match(result, /丢弃文件 \| —/);
  assert.match(result, /发现总数 \| 0/);
  assert.equal(result, exportSummaryMarkdown({ ...old, exportedAt: null }));
});

test('分享选择限制在原预览内，保留阈值和状态，缺失说明只依据所选指标', () => {
  const summary = summaryPreview(old);
  const comparison = comparisonPreview(old, peak, { changesOnly: true });
  const overview = overviewPreview([first, peak, old, first]);
  for (const report of [summary, comparison, overview]) {
    const original = markdownText(report);
    assert.equal(selectPreviewRows(report, () => false), null);
    const one = selectPreviewRows(report, ([heading]) => heading === '发现总数');
    const text = markdownText(one);
    checkTable(text, report.headings.length, 1);
    assert.match(text, /仅列出所选的 1 项指标/);
    assert.match(text, /最低置信度.*低/);
    assert.match(text, /完整性未知 · 旧版/);
    assert.doesNotMatch(text, /丢弃文件|文件总数|「—」|仅统计已知/);
    const loss = selectPreviewRows(report, ([heading]) => heading === '丢弃文件');
    assert.match(markdownText(loss), /丢弃文件/);
    assert.match(markdownText(loss), report === overview ? /仅统计已知/ : /「—」/);
    assert.equal(markdownText(selectPreviewRows(report, () => true)), original);
  }
  assert.equal(selectPreviewRows(comparison, ([heading]) => heading === '文件总数'), null);
  assert.match(markdownText(selectPreviewRows(comparison, (_, i) => !i)), /最低置信度不同/);
});

test('按指标 ID 分享与预览勾选结果一致，沿用每种表格的标题、顺序及筛选', () => {
  const changed = { ...peak, files: { ...peak.files, ok: 2 } };
  const options = { includeMetrics: ['files.ok', 'counts.total'] };
  const sequence = [first, changed, old, first];
  const diff = { changesOnly: true, includeMetrics: [...options.includeMetrics, 'files.cached'] };
  for (const [report, output, fileLabel] of [
    [summaryPreview(old), exportSummaryMarkdown(old, options), '文件状态 · 完成'],
    [comparisonPreview(old, changed, { changesOnly: true }), exportComparisonMarkdown(old, changed, diff), '文件状态 · 完成'],
    [overviewPreview(sequence), exportOverviewMarkdown(sequence, diff), '文件 · 完成'],
  ]) {
    const picked = selectPreviewRows(report, ([heading]) => heading === '发现总数' || heading === fileLabel);
    assert.deepEqual(picked.rows.map(([label]) => label), ['发现总数', fileLabel]);
    assert.equal(output, markdownText(picked));
    assert.match(output, /仅列出所选的 2 项指标/);
    assert.doesNotMatch(output, /「—」|仅统计已知/);
  }
  const losses = { includeMetrics: ['losses.droppedFiles'] };
  assert.match(exportOverviewMarkdown(sequence, losses), /仅统计已知/);
  assert.match(exportComparisonMarkdown(old, changed, losses), /「—」/);
});

test('按 ID 选择全部可见指标保留原文，筛选后无交集返回空结果', () => {
  const includeMetrics = REPORT_METRICS.map(({ group, key }) => group + '.' + key).reverse();
  const options = { includeMetrics, changesOnly: true };
  assert.equal(exportSummaryMarkdown(old, options), exportSummaryMarkdown(old));
  assert.equal(exportComparisonMarkdown(old, peak, options), exportComparisonMarkdown(old, peak, { changesOnly: true }));
  assert.equal(exportOverviewMarkdown([first, old], options), exportOverviewMarkdown([first, old]));
  assert.equal(exportComparisonMarkdown(first, first, options), null);
  assert.equal(exportOverviewMarkdown([first, first], options), null);
  const unchanged = { includeMetrics: ['files.ok'], changesOnly: true };
  assert.equal(exportComparisonMarkdown(old, peak, unchanged), null);
  assert.equal(exportOverviewMarkdown([old, peak], unchanged), null);
});

test('对比 Markdown 保留有符号差值和缺失，过滤后没有相同计数', () => {
  const filtered = { changesOnly: true };
  const diff = exportComparisonMarkdown(old, peak, filtered);
  checkTable(diff, 4, 6);
  assert.match(diff, /最低置信度不同/);
  assert.match(diff, /发现总数 \| 0 \| 9007199254740991 \| \+9007199254740991/);
  assert.match(diff, /丢弃文件 \| — \| 0 \| —/);
  assert.doesNotMatch(diff, /文件总数|个人信息/);
  const reverse = exportComparisonMarkdown(peak, old);
  checkTable(reverse, 4, 21);
  assert.match(reverse, /-9007199254740991/);
  assert.match(exportComparisonMarkdown(first, first, filtered), /全部指标均无变化/);
});

test('概览 Markdown 写出首尾持平的波动，按已知值统计极值，保留缺失份数和阈值', () => {
  const result = exportOverviewMarkdown([first, peak, old, first]);
  checkTable(result, 6, 6);
  assert.match(result, /最低置信度 · 低 3 份，高 1 份/);
  assert.match(result, /完整性未知 · 旧版 1 份/);
  assert.match(result, /发现总数 \| 0 \| 9007199254740991 \| 0 \| 0 \| 0/);
  assert.match(result, /丢弃文件 \| 0 \| 0 \| 0 \| 0 \| 1/);
  assert.doesNotMatch(result, /文件总数|个人信息/);
  assert.match(exportOverviewMarkdown([first, old]), /丢弃文件 \| 0 \| 0 \| — \| — \| 1/);
  assert.match(exportOverviewMarkdown([old, old]), /丢弃文件 \| — \| — \| — \| — \| 2/);
  assert.match(exportOverviewMarkdown(Array(MAX_SUMMARIES).fill(first)), /21 项指标均保持不变/);
});

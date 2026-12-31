import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { buildReports } from '../../tools/build-reports.mjs';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import { parseSummary, parseSummaryFile } from '../../src/core/summary.js';
import {
  exportComparisonMarkdown, exportOverviewMarkdown, exportSummaryMarkdown,
} from '../../src/shared/report-markdown.js';

const marker = 'private-report-marker';
const now = new Date('2026-07-16T09:00:00.000Z');
const first = exportJSON({
  pageUrl: 'https://private-report-marker.test/',
  files: [{ status: 'ok', url: marker }],
  findings: [{ category: 'api', value: '/' + marker, confidence: 'high' }],
}, { now });
const second = exportSummary({ files: [], findings: [] }, { now: new Date('2026-07-17T09:00:00Z') });
const previous = exportJSON({ files: [], findings: [] }, { now: new Date('2026-07-15T09:00:00Z') });
const { tool, exportedAt, page: origin, minConfidence, counts, findings, files } = JSON.parse(first);
const legacy = { tool, exportedAt, page: origin, minConfidence, counts, findings, files };
const failedLegacy = { ...legacy, files: [{ status: 'error' }] };

function input(text) {
  return { name: marker + '.json', mimeType: 'application/json', buffer: Buffer.from(text) };
}

async function drop(page, selector, ...texts) {
  const accepted = await page.locator(selector).evaluate((area, texts) => {
    const dataTransfer = new DataTransfer();
    for (const text of texts) dataTransfer.items.add(new File([text], 'private-report-marker.json'));
    const trigger = (type) => area.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    trigger('dragenter');
    const active = area.classList.contains('dragging');
    return active && !trigger('dragover') && !trigger('drop') && !area.classList.contains('dragging');
  }, texts);
  assert.equal(accepted, true);
}

// Chromium 会忽略同一页面一秒内的第 11 次下载。只在密集导出时等待，
// 从实际的下载事件计时，仍由浏览器的真实点击或键盘操作写出每份文件。
const recentDownloads = new WeakMap();
async function downloadFile(page, trigger) {
  const times = recentDownloads.get(page) ?? [];
  if (times.length === 10) {
    const remaining = times.shift() + 1050 - performance.now();
    if (remaining > 0) await delay(remaining);
  }
  const [download] = await Promise.all([page.waitForEvent('download'), trigger()]);
  times.push(performance.now());
  recentDownloads.set(page, times);
  return download;
}

async function downloadCsv(page, name, button = '#btn-csv') {
  const download = await downloadFile(page, () => page.click(button));
  assert.equal(download.suggestedFilename(), 'jsferret-' + name + '.csv');
  const text = await readFile(await download.path(), 'utf8');
  assert.equal(text.includes(marker), false);
  assert.equal(text.charCodeAt(0), 0xfeff);
  return text.slice(1).trimEnd().split('\r\n');
}

async function getCollection(page) {
  const download = await downloadFile(page, () => page.click('#btn-collection'));
  assert.equal(download.suggestedFilename(), 'jsferret-collection.json');
  const text = await readFile(await download.path(), 'utf8');
  assert.ok(!text.includes(marker));
  return text;
}

async function getSequence(page, button = '#btn-collection') {
  const download = await downloadFile(page, () => page.press(button, 'Enter'));
  assert.equal(download.suggestedFilename(), 'jsferret-sequence.json');
  const text = await readFile(await download.path(), 'utf8');
  assert.doesNotMatch(text, /exportedAt|UTC|2026[-/]|private-report-marker/);
  assert.equal(JSON.parse(text).format, 'sequence');
  const items = parseSummaryFile(text);
  assert.ok(items.every((item) => item.exportedAt === null));
  return { text, items };
}

async function checkPage(page) {
  assert.equal(await page.locator('.extension-only, #session-picker').count(), 0);
  assert.ok(!(await page.content()).includes(marker));
  assert.ok(!page.url().includes(marker));
  assert.equal(await page.evaluate(() => history.state), null);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('input[type=file]')].every((e) => !e.value)), true);
  await page.emulateMedia({ media: 'print' });
  assert.equal(await page.locator('button:visible, nav:visible, input:visible, select:visible, a:visible').count(), 0);
  assert.ok(await page.locator('table:visible').count() > 0);
  await page.emulateMedia({ media: 'screen' });
}

async function checkHiddenTime(page, csvName) {
  await page.check('#hide-time');
  await checkPage(page);
  const source = await page.locator('main').evaluate((element) => element.outerHTML);
  assert.doesNotMatch(source, /<time\b|datetime=|2026[-/]|[0-9]{2}:[0-9]{2}:[0-9]{2}/);
  assert.ok(await page.isEnabled('#btn-collection'));
  assert.match(await page.innerText('#btn-collection'), /无时间/);
  const csv = await downloadCsv(page, csvName);
  assert.doesNotMatch(csv.join(''), /时间|UTC|2026/);
  if (csvName === 'compare') {
    assert.equal(csv.length, 24);
    assert.ok(csv.includes('发现类别,合计,1,0,-1'));
  } else {
    assert.equal(csv[0].split(',')[0], '区间序号');
    assert.deepEqual(csv.slice(1).map((row) => row.split(',')[0]), ['1', '2']);
    assert.ok(await page.isVisible('#btn-compare'));
  }
  await page.uncheck('#hide-time');
  assert.ok(await page.locator('time[datetime]').count() > 0);
  assert.ok(await page.isEnabled('#btn-collection'));
}

async function checkSequence(page, saved) {
  await page.click('[data-view=redact]');
  await checkNavigation(page, 'redact');
  await page.check('#hide-time');
  await drop(page, '#source', second, first, JSON.stringify(legacy));
  await page.waitForSelector('#result');
  const { text, items } = await getSequence(page);
  assert.deepEqual(items.map((item) => item.counts.api), [0, 1, 1]);
  assert.deepEqual(items.map((item) => item.version), [1, 1, 0]);
  await page.click('#btn-clear');
  await drop(page, '#source', first, text, second);
  await page.waitForSelector('#result');
  const checkLocked = async () => {
    assert.ok(await page.isDisabled('#hide-time'));
    assert.ok(await page.isChecked('#hide-time'));
    assert.ok(await page.isVisible('#undated-hint'));
    assert.equal(await page.locator('time, [datetime]').count(), 0);
    assert.doesNotMatch(await page.locator('main').ariaSnapshot(), /1970|2026[-/]|[0-9]{2}:[0-9]{2}:[0-9]{2}/);
    await checkPage(page);
  };
  await checkLocked();
  assert.deepEqual((await getSequence(page)).items.map((item) => item.counts.api), [1, 0, 1, 1, 0]);
  assert.equal((await getSequence(page, '#btn-download')).items.length, 1);
  await page.press('#btn-trends', 'Enter');
  await checkNavigation(page, 'trends');
  await checkLocked();
  assert.deepEqual(await page.locator('#points .value').allTextContents(), ['1', '0', '1', '1', '0']);
  await page.click('#btn-range');
  await page.selectOption('#range-start', '2');
  await page.selectOption('#range-end', '4');
  assert.deepEqual((await getSequence(page)).items, items);
  await page.press('#btn-compare', 'Enter');
  await checkNavigation(page, 'compare');
  await checkLocked();
  assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '+1');
  assert.match(await page.innerText('#meta-b'), /完整性未知/);
  await page.press('#btn-swap', 'Enter');
  assert.deepEqual((await getSequence(page)).items, [items[2], items[0]]);
  await page.setInputFiles('#file-a', input(saved));
  await page.waitForSelector('#comparison');
  await checkLocked();
  await page.press('#btn-clear', 'Enter');
  assert.ok(await page.isEnabled('#hide-time'));
  assert.ok(!await page.isChecked('#hide-time'));
  await drop(page, '#pair', second, saved);
  await page.waitForSelector('#comparison');
  assert.equal(await page.getAttribute('#meta-a time', 'datetime'), now.toISOString());
  await page.press('#btn-swap', 'Enter');
  assert.match(await page.innerText('#transfer-note'), /A、B.*清空当前对比/);
  assert.equal(await page.getAttribute('#btn-redact', 'aria-describedby'), 'transfer-note');
  await page.press('#btn-redact', 'Enter');
  await checkNavigation(page, 'redact');
  assert.equal(new URL(page.url()).hash, '#view=redact');
  assert.ok(!await page.isChecked('#hide-time'));
  assert.deepEqual(parseSummaryFile(await getCollection(page)), [parseSummary(second), parseSummary(saved)]);
  await page.click('[data-view=trends]');
  await checkNavigation(page, 'trends');
  await drop(page, '#source', saved);
  await page.waitForSelector('#points tr');
  await checkPendingAppend(page, text, second);
  assert.deepEqual(await page.locator('#points .value').allTextContents(), ['1', '0', '1', '1']);
  await page.click('#btn-range');
  await page.selectOption('#filter-completeness', 'unknown');
  assert.equal(await page.locator('#points tr').count(), 1);
  assert.ok(await page.isVisible('#transfer-note'));
  assert.match(await page.innerText('#transfer-note'), /当前显示.*清空整条时间线/);
  assert.match(await page.innerText('#timeline-title'), /1 份/);
  assert.equal(await page.getAttribute('#btn-redact', 'aria-describedby'), 'timeline-title transfer-note');
  await page.click('#btn-redact');
  await checkNavigation(page, 'redact');
  assert.equal(new URL(page.url()).hash, '#view=redact');
  await checkLocked();
  assert.equal(await page.locator('#summary option').count(), 1);
  assert.deepEqual((await getSequence(page, '#btn-download')).items, [items[2]]);
  await page.goBack();
  await checkNavigation(page, 'trends');
  assert.equal(await page.locator('#points tr').count(), 0);
  assert.ok(await page.isHidden('#btn-redact'));
  await page.click('[data-view=compare]');
  await checkNavigation(page, 'compare');
  assert.ok(await page.isHidden('#btn-redact'));
  assert.deepEqual(await page.locator('#meta-a, #meta-b').allTextContents(), ['', '']);
}

async function checkLongComparison(page) {
  const large = parseSummary(second);
  large.counts.api = Number.MAX_SAFE_INTEGER;
  large.confidence.high = Number.MAX_SAFE_INTEGER;
  await page.click('#btn-clear');
  await drop(page, '#pair', second, JSON.stringify(large));
  await page.waitForSelector('#tables .wide');
  const delta = page.locator('[data-metric="counts.total"] .delta');
  assert.equal(await delta.textContent(), '+' + Number.MAX_SAFE_INTEGER);
  await page.press('#btn-markdown', 'Enter');
  assert.ok(await page.locator('#markdown-content').evaluate((area) => area.scrollWidth <= area.clientWidth));
  await page.keyboard.press('Escape');
  const viewport = page.viewportSize();
  // A4 纸扣除两侧 12 mm 页边距，约有 703 CSS 像素可用。
  await page.setViewportSize({ width: 703, height: 960 });
  await page.emulateMedia({ media: 'print' });
  assert.ok(await delta.evaluate((cell) => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    return range.getClientRects().length === 1 && cell.scrollWidth <= cell.clientWidth;
  }));
  await page.emulateMedia({ media: 'screen' });
  await page.setViewportSize(viewport);
}

async function checkNavigation(page, view) {
  await page.waitForSelector(`nav [data-view="${view}"][aria-current="page"]`);
  await page.waitForSelector('h1:focus');
  // 等浏览器完成历史记录的滚动恢复，聚焦的标题应仍在页首。
  const top = await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(scrollY))));
  assert.equal(top, 0);
  assert.equal(await page.locator('.dragging').count(), 0);
}

async function choose(page, selector) {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.press(selector, 'Enter')]);
  return picker;
}

async function downloadHtml(page, name) {
  const download = await downloadFile(page, () => page.press('#btn-html', 'Enter'));
  assert.equal(download.suggestedFilename(), 'jsferret-' + name + '.html');
  const source = await readFile(await download.path(), 'utf8');
  assert.doesNotMatch(source, /<script|<time\b|exportedAt|2026[-/]|UTC|private-report-marker|https?:|file:/i);
  return { download, source };
}

async function checkTrendImage(page) {
  const button = page.locator('#btn-png');
  // 卡住一次编码，切换基准后再放行。旧图不能触发下载。
  const received = [];
  const count = (file) => received.push(file.suggestedFilename());
  page.on('download', count);
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done) {
      HTMLCanvasElement.prototype.toBlob = encode;
      window.finishImage = () => encode.call(this, done, 'image/png');
    };
  });
  await button.press('Enter');
  assert.ok(await button.isDisabled());
  await page.selectOption('#baseline', 'previous');
  await page.evaluate(() => window.finishImage());
  await drop(page, '#source', '{}');
  await page.waitForSelector('#error:not(:empty)');
  const importError = await page.innerText('#error');
  assert.match(importError, /本批未导入/);
  assert.equal(await page.textContent('#png-error'), '');
  // 浏览器在重负载时可能返回占位图。错误可重试，明确禁止下载错误尺寸。
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done) {
      HTMLCanvasElement.prototype.toBlob = encode;
      const pixel = document.createElement('canvas');
      pixel.width = pixel.height = 1;
      pixel.toBlob(done, 'image/png');
    };
  });
  await button.press('Enter');
  await page.waitForSelector('#png-error:not(:empty)');
  assert.match(await page.innerText('#png-error'), /图表保存失败.*重试.*HTML/);
  assert.equal(await page.innerText('#error'), importError);
  assert.equal(await page.textContent('#export-error'), '');
  assert.ok(await button.evaluate((element) => element === document.activeElement));
  assert.ok(await button.isEnabled());
  const file = await downloadFile(page, () => button.press('Enter'));
  const image = await readFile(await file.path());
  assert.deepEqual(received, ['jsferret-trend.png']);
  page.off('download', count);
  assert.equal(image.readUInt32BE(16), 1600);
  assert.equal(image.readUInt32BE(20), 900);
  assert.equal(await page.textContent('#png-error'), '');
  assert.equal(await page.innerText('#error'), importError);
}

async function checkMetricSelection(page, dialog, table, original, name) {
  const chooseMetrics = dialog.getByRole('button', { name: '选择指标' });
  const preview = dialog.locator('textarea');
  const all = dialog.getByRole('checkbox', { name: '全选', exact: true });
  const checks = dialog.locator('#markdown-metrics input');
  const apply = dialog.getByRole('button', { name: '应用' });
  await chooseMetrics.press('Enter');
  assert.equal(await checks.count(), table.length - 2);
  assert.ok(await all.evaluate((input) => input.checked && document.activeElement === input));
  await all.press('Space');
  assert.ok(await apply.isDisabled());
  await checks.first().press('Space');
  assert.ok(await all.evaluate((input) => input.indeterminate));
  await page.emulateMedia({ media: 'print' });
  assert.ok(await page.isHidden('body'));
  await page.emulateMedia({ media: null });
  await page.waitForSelector('#markdown-metrics input:focus');
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'visible' });
  assert.equal(await preview.inputValue(), original);
  assert.ok(await chooseMetrics.evaluate((button) => document.activeElement === button));
  await chooseMetrics.press('Enter');
  assert.ok(await all.isChecked());
  await all.press('Space');
  await checks.first().press('Space');
  await apply.press('Enter');
  const selected = await preview.inputValue();
  assert.match(selected, /仅列出所选的 1 项指标/);
  assert.deepEqual(selected.split('\n').filter((line) => line.startsWith('|')), table.slice(0, 3));
  await page.emulateMedia({ media: 'print' });
  assert.equal(await dialog.locator('tbody tr:visible').count(), 1);
  assert.ok(await page.isHidden('main'));
  await page.emulateMedia({ media: null });
  await dialog.getByRole('button', { name: '复制 Markdown' }).press('Enter');
  assert.deepEqual(await page.evaluate(() => window.copied.splice(0)), [selected]);
  const file = await downloadFile(page, () => dialog.getByRole('button', { name: '下载 .md' }).press('Enter'));
  assert.equal(await readFile(await file.path(), 'utf8'), selected);
  const format = dialog.getByRole('combobox', { name: '分享格式' });
  await format.selectOption('tsv');
  assert.equal(await dialog.locator('tbody tr').count(), 1);
  const copyTable = dialog.getByRole('button', { name: '复制表格' });
  await copyTable.press('Enter');
  const [copied] = await page.evaluate(() => window.copied.splice(0));
  assert.equal(copied, await preview.inputValue());
  assert.match(copied, /^指标\t/);
  assert.match(copied, /仅列出所选的 1 项指标/);
  assert.doesNotMatch(copied, /private-report-marker|2026|UTC|https?:|exportedAt|\uFEFF/);
  const data = table[2].split('|').slice(1, -1).map((cell) => cell.trim().replace(/^\+|^—$/g, ''));
  assert.deepEqual(copied.split('\n')[1].split('\t'), data);
  assert.ok(!copied.split('\n')[2].trim());
  const tsv = await downloadFile(page, () => dialog.getByRole('button', { name: '下载 .tsv' }).press('Enter'));
  assert.equal(tsv.suggestedFilename(), 'jsferret-' + name + '.tsv');
  assert.equal(await readFile(await tsv.path(), 'utf8'), '\uFEFF' + copied.replaceAll('\n', '\r\n'));
  await chooseMetrics.press('Enter');
  assert.ok(await all.evaluate((input) => input.indeterminate));
  await all.press('Space');
  await apply.press('Enter');
  assert.equal(await format.inputValue(), 'tsv');
  assert.doesNotMatch(await preview.inputValue(), /仅列出所选/);
  await format.selectOption('md');
  assert.equal(await preview.inputValue(), original);
}

async function checkMarkdown(page, name, expected) {
  // 只用受控的剪贴板替身，预览和下载都不能写入剪贴板。
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (text) => window.copied.push(text) },
    });
  });
  await page.press('#btn-markdown', 'Enter');
  const dialog = page.locator('#markdown-preview');
  const preview = dialog.locator('textarea');
  const article = dialog.locator('article');
  const table = expected.split('\n').filter((line) => line.startsWith('|'));
  const rows = table.slice(2).map((row) => row.split('|').slice(1, -1).map((text) => text.trim()));
  assert.ok(await article.evaluate((area) => area === document.activeElement && area.scrollTop === 0));
  assert.deepEqual(await article.locator('tbody tr').evaluateAll((rows) =>
    rows.map((row) => Array.from(row.cells, (cell) => cell.textContent))), rows);
  assert.ok(await article.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await dialog.getByRole('button', { name: '查看原文' }).press('Enter');
  assert.equal(await preview.inputValue(), expected);
  assert.doesNotMatch(expected, /private-report-marker|2026|UTC|https?:|exportedAt/);
  assert.ok(await preview.evaluate((area) => area === document.activeElement && area.readOnly &&
    area.scrollTop === 0 && area.selectionStart === 0 && !area.spellcheck));
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth));
  await page.emulateMedia({ media: 'print' });
  assert.ok(await page.isHidden('main'));
  assert.ok(await preview.isHidden());
  assert.ok(await article.isVisible());
  assert.equal(await article.locator('tbody tr:visible').count(), rows.length);
  await page.emulateMedia({ media: null });
  await checkMetricSelection(page, dialog, table, expected, name);
  assert.ok(await preview.isHidden());
  const save = dialog.getByRole('button', { name: '下载 .md' });
  const download = await downloadFile(page, () => save.press('Enter'));
  assert.equal(download.suggestedFilename(), 'jsferret-' + name + '.md');
  assert.equal(await readFile(await download.path(), 'utf8'), expected);
  assert.deepEqual(await page.evaluate(() => window.copied), []);

  const copy = dialog.getByRole('button', { name: '复制 Markdown' });
  await copy.focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.innerText('#markdown-note'), '已复制 Markdown。');
  assert.deepEqual(await page.evaluate(() => window.copied), [expected]);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error(); }; });
  await copy.press('Enter');
  assert.match(await page.innerText('#markdown-note'), /Ctrl\+C/);
  assert.ok(await preview.evaluate((area) => document.activeElement === area &&
    area.selectionStart === 0 && area.selectionEnd === area.value.length));
  await dialog.getByRole('combobox', { name: '分享格式' }).selectOption('tsv');
  assert.ok(await dialog.getByRole('textbox', { name: 'TSV 源文' }).isVisible());
  await dialog.getByRole('button', { name: '复制表格' }).press('Enter');
  assert.ok(await preview.evaluate((area) => document.activeElement === area &&
    area.value.startsWith('指标\t') && area.selectionStart === 0 && area.selectionEnd === area.value.length));
  await page.keyboard.press('Escape');
  assert.equal(await dialog.count(), 0);
  assert.ok(await page.isVisible('#btn-markdown:focus'));
}

async function checkStaticReport(page, directory) {
  const { download } = await downloadHtml(page, 'report');
  const filename = join(directory, download.suggestedFilename());
  await download.saveAs(filename);
  const reader = await page.context().browser().newPage({
    javaScriptEnabled: false, offline: true, viewport: { width: 320, height: 480 },
  });
  reader.setDefaultTimeout(5000);
  try {
    const requests = [];
    reader.on('request', (request) => requests.push(request.url()));
    const url = pathToFileURL(filename).href;
    await reader.goto(url);
    assert.equal(await reader.locator('article').count(), 3);
    assert.equal(await reader.locator('article table').count(), 12);
    assert.equal(await reader.locator('article tbody tr').count(), 63);
    assert.equal(await reader.locator('#report-1 td').getByText('—').count(), 3);
    assert.match(await reader.innerText('#report-1'), /完整性未知/);
    assert.deepEqual(await reader.locator('#overview tbody td:first-of-type').allTextContents(), ['发现1', '发现0', '发现1']);
    assert.equal(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await reader.click('a[href="#report-2"]');
    await reader.waitForURL(url + '#report-2');
    await reader.click('#report-2 a');
    await reader.waitForURL(url + '#overview');
    // Firefox 对本地文件导航可能不发 request 事件。
    assert.deepEqual(requests.filter((request) => request !== url), []);
    await reader.emulateMedia({ media: 'print' });
    assert.equal(await reader.locator('article a:visible, header p:visible').count(), 0);
    assert.equal(await reader.locator('article table:visible').count(), 12);
  } finally {
    await reader.close();
  }
}

async function checkOrganizer(page, collection, directory) {
  await page.click('[data-view=redact]');
  await checkNavigation(page, 'redact');
  const checkFocus = async (selector) => {
    const control = await page.waitForSelector(selector + ':focus');
    assert.ok(await control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }));
  };
  await page.setViewportSize({ width: 320, height: 380 });
  const firstPicker = await choose(page, '#btn-pick');
  await firstPicker.setFiles(input('{}'));
  await page.waitForSelector('#error');
  await checkFocus('#btn-pick');
  assert.ok(await page.isHidden('#btn-restore'));
  await page.setViewportSize({ width: 320, height: 480 });
  await drop(page, '#source', second, collection, JSON.stringify(legacy));
  await page.waitForSelector('#result');
  await page.selectOption('#summary', '3');
  await page.check('#print-all');
  const open = () => page.press('#btn-organize', 'Enter');
  const rows = page.locator('#organize-list li');
  const order = () => rows.evaluateAll((items) => items.map((item) => Number(item.dataset.index)));
  await open();
  assert.ok(await page.isVisible('#organize-all:focus'));
  assert.ok(await page.isDisabled('#organize-apply'));
  await page.press('#organize-time', 'Enter');
  assert.deepEqual(await order(), [1, 2, 3, 0]);
  await page.press('#organize-original', 'Enter');
  assert.deepEqual(await order(), [0, 1, 2, 3]);
  await page.press('#organize-reverse', 'Enter');
  assert.deepEqual(await order(), [3, 2, 1, 0]);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#organize', { state: 'hidden' });
  assert.equal(await rows.count(), 0);
  assert.equal(await page.inputValue('#summary'), '3');
  assert.ok(await page.isHidden('#organized'));
  await open();
  await rows.first().locator('input').uncheck();
  assert.ok(await page.locator('#organize-all').evaluate((box) => box.indeterminate));
  await rows.last().locator('select').selectOption('1');
  assert.deepEqual(await order(), [0, 3, 1, 2]);
  assert.ok(await rows.nth(1).locator('select:focus').isVisible());
  assert.ok(await page.locator('#organize').evaluate((element) => element.scrollWidth <= element.clientWidth));
  await page.emulateMedia({ media: 'print' });
  assert.equal(await page.locator('table:visible, dialog:visible').count(), 0);
  await page.emulateMedia({ media: 'screen' });
  await page.press('#organize-apply', 'Enter');
  assert.equal(await page.inputValue('#summary'), '0');
  assert.equal(await page.locator('#print-batch article').count(), 3);
  assert.deepEqual(parseSummaryFile(await getCollection(page)).map((item) => [item.version, item.counts.api]),
    [[0, 1], [1, 0], [1, 1]]);
  await checkStaticReport(page, directory);
  await page.keyboard.press('Control+z');
  assert.equal(await page.inputValue('#summary'), '3');
  assert.equal(await page.locator('#summary option').count(), 4);
  assert.ok(!await page.isChecked('#print-all'));

  await page.check('#hide-time');
  await open();
  assert.ok(await page.isHidden('#organize-time'));
  assert.doesNotMatch(await page.locator('main').ariaSnapshot(), /2026[-/]|UTC|private-report-marker/);
  assert.equal(await page.locator('time, [datetime]').count(), 0);
  await page.press('#organize-all', 'Space');
  assert.ok(await page.isDisabled('#organize-apply'));
  await rows.nth(2).locator('input').check();
  await page.focus('#organize-apply');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.ok(await page.isHidden('#preview'));
  assert.ok(await page.isHidden('#btn-collection'));
  assert.ok(await page.isVisible('#btn-undo-organize:focus'));
  assert.equal((await getSequence(page, '#btn-download')).items[0].counts.api, 1);
  for (const button of ['#btn-append', '#btn-pick']) {
    const picker = await choose(page, button);
    await picker.setFiles(input('{}'));
    await checkFocus('#btn-restore');
    assert.ok(await page.isHidden('#organized'));
    await page.press('#btn-restore', 'Enter');
    assert.ok(await page.isVisible('#btn-undo-organize'));
  }
  await page.press('#btn-undo-organize', 'Enter');
  assert.ok(await page.isChecked('#hide-time'));
  assert.equal(await page.inputValue('#summary'), '3');
  await open();
  await page.goBack();
  await checkNavigation(page, 'compare');
  await page.goForward();
  await checkNavigation(page, 'redact');
  assert.equal(await rows.count(), 0);
  assert.ok(await page.isHidden('#result'));
  assert.ok(await page.isHidden('#organize'));
  await page.goBack();
  await checkNavigation(page, 'compare');
  await page.setViewportSize({ width: 320, height: 280 });
}

async function checkPickers(page, collection) {
  for (const [view, button, result, next, records] of [
    ['redact', '#btn-pick', '#result', 'compare', '#summary option'],
    ['trends', '#btn-pick', '#timeline', 'redact', '#points tr'],
    ['compare', '#pick-a', '#comparison', 'trends', '#collection-a option'],
  ]) {
    await page.click(`nav [data-view=${view}]`);
    await checkNavigation(page, view);
    const stale = await choose(page, button);
    await page.click(`nav [data-view=${next}]`);
    await checkNavigation(page, next);
    await page.click(`nav [data-view=${view}]`);
    await checkNavigation(page, view);
    assert.equal(await stale.element().evaluate((element) => element.isConnected), false);
    await stale.setFiles(input(collection));
    assert.ok(await page.isHidden(result));
    assert.ok(await page.isVisible('#try-example'));
    // 离页后让旧文件在示例打开时才读完，覆盖同一面板被重新挂载的情形。
    const area = view === 'compare' ? '#pair' : '#source';
    await pauseNextRead(page);
    await drop(page, area, first, second);
    await page.waitForFunction(() => !!window.resumeRead);
    assert.ok(await page.isHidden('#try-example'));
    await page.click(`nav [data-view=${next}]`);
    await checkNavigation(page, next);
    await page.goBack();
    await checkNavigation(page, view);
    assert.ok(await page.isHidden(result));
    assert.equal(await page.locator(records).count(), 0);
    await page.check('#hide-time');
    await page.press('#try-example', 'Enter');
    await page.waitForSelector(result);
    await page.evaluate(() => window.resumeRead());
    assert.equal(await page.locator(records).count(), 6);
    assert.ok(await page.isChecked('#hide-time'));
    assert.equal(await page.locator('time, [datetime]').count(), 0);
    await page.press('#exit-example', 'Enter');
    assert.ok(await page.isChecked('#hide-time'));
    await page.uncheck('#hide-time');
    const current = await choose(page, button);
    await current.setFiles(input(collection));
    await page.waitForSelector(result);
    assert.ok(await page.isHidden('#try-example'));
    // 在已有内容上启动替换或追加，清空后旧结果和迟到的读取都应丢弃。
    await pauseNextRead(page);
    await drop(page, area, first, second);
    await page.waitForFunction(() => !!window.resumeRead);
    await page.click('#btn-clear');
    await page.evaluate(() => window.resumeRead());
    assert.ok(await page.isHidden(result));
    assert.equal(await page.locator(records).count(), 0);
    assert.ok(await page.isVisible('#try-example'));
    if (view === 'trends') {
      // 空时间线仍可能保留最后一次移除。取消读取后必须先清空才能试用示例。
      await drop(page, area, second);
      await page.click('#points button');
      assert.ok(await page.isVisible('#btn-undo'));
      await pauseNextRead(page);
      await drop(page, area, first);
      await page.click('#btn-cancel-import');
      await page.evaluate(() => window.resumeRead());
      assert.ok(await page.isHidden('#try-example'));
      await page.press('#btn-undo', 'Enter');
      assert.equal(await page.locator(records).count(), 1);
      assert.equal(await page.getAttribute('#points time', 'datetime'), JSON.parse(second).exportedAt);
      await page.click('#btn-clear');
      assert.ok(await page.isVisible('#try-example'));
    }
  }
}

async function checkExample(page, collection) {
  const downloads = [];
  const record = (download) => downloads.push(download.suggestedFilename());
  page.on('download', record);
  await page.click('[data-view=redact]');
  await checkNavigation(page, 'redact');
  const stale = await choose(page, '#btn-pick');
  await page.press('#try-example', 'Enter');
  await page.waitForSelector('#result');
  await stale.setFiles(input(collection));
  assert.match(await page.title(), /示例数据/);
  assert.ok(await page.isVisible('#example-note'));
  assert.equal(await page.locator('#summary option').count(), 6);
  await page.selectOption('#summary', '2');
  assert.match(await page.innerText('#warning'), /不完整/);
  await page.check('#hide-time');
  assert.doesNotMatch(await page.innerText('#time-hint'), /下载/);
  await page.check('#print-all');
  await page.emulateMedia({ media: 'print' });
  const labels = await page.locator('#print-batch article:visible').evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element, '::before').content));
  assert.equal(labels.length, 6);
  assert.ok(labels.every((label) => label.includes('示例数据')));
  assert.equal(await page.locator('time, [datetime]').count(), 0);
  await page.emulateMedia({ media: 'screen' });
  await page.uncheck('#hide-time');
  await page.press('#btn-organize', 'Enter');
  await page.press('#organize-all', 'Space');
  await page.locator('#organize-list input').last().check();
  await page.press('#organize-apply', 'Enter');
  assert.ok(await page.isHidden('#preview'));
  assert.ok(await page.isHidden('#btn-compare'));
  assert.ok(await page.isVisible('#example-single'));
  await page.press('#btn-undo-organize', 'Enter');
  assert.ok(await page.isVisible('#btn-compare'));
  assert.ok(await page.isHidden('#example-single'));
  await page.press('#reset-example', 'Enter');
  assert.equal(await page.locator('#summary option').count(), 6);
  assert.ok(await page.isHidden('#organized'));
  await checkExampleIsolation(page, '#source', first, second);
  await page.press('#btn-trends', 'Enter');
  await checkNavigation(page, 'trends');
  await checkExampleIsolation(page, '#source', first, second);
  assert.deepEqual(await page.locator('#points .value').allTextContents(), ['32', '38', '27', '31', '22', '18']);
  const chooser = page.getByRole('combobox', { name: '逐点查看' });
  const detail = page.locator('#point-detail');
  const plot = page.locator('#trend-chart');
  await chooser.press('Home');
  assert.match(await detail.innerText(), /区间首份/);
  await chooser.press('ArrowRight');
  assert.equal(await chooser.inputValue(), '2');
  assert.match(await detail.innerText(), /较上一份 \+6/);
  assert.equal(await page.textContent('#points [aria-current] .value'), '38');
  await chooser.press('End');
  await plot.evaluate((canvas) => {
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('pointermove', {
      pointerType: 'mouse', clientX: rect.left + 15, clientY: rect.top + 20, movementX: 0, movementY: 0,
    }));
  });
  assert.equal(await chooser.inputValue(), '6');
  await plot.hover({ position: { x: 15, y: 20 } });
  assert.equal(await chooser.inputValue(), '1');
  await chooser.selectOption('3');
  await page.check('#hide-time');
  assert.equal(await chooser.inputValue(), '3');
  assert.doesNotMatch(await detail.innerText(), /UTC|2026/);
  await page.selectOption('#metric', 'files.error');
  assert.equal(await detail.locator('strong').textContent(), '文件 · 失败 1');
  await page.emulateMedia({ media: 'print' });
  assert.ok(await page.isHidden('#trend-inspector'));
  assert.ok(await page.isVisible('#trend-print-chart'));
  await page.emulateMedia({ media: 'screen' });
  for (let i = 0; i < 6; i++) await page.locator('#points button').first().press('Enter');
  assert.ok(await page.isHidden('#timeline'));
  await page.press('#btn-undo', 'Enter');
  assert.match(await page.innerText('#feedback'), /重置示例/);
  await page.press('#reset-example', 'Enter');
  assert.ok(await page.isChecked('#hide-time'));
  assert.equal(await page.locator('#points tr').count(), 6);
  assert.ok(await page.isHidden('#btn-undo'));
  await page.uncheck('#hide-time');
  await page.click('#btn-range');
  await page.selectOption('#range-start', '2');
  await page.selectOption('#filter-completeness', 'incomplete');
  assert.deepEqual(await page.locator('#points .value').allTextContents(), ['27']);
  assert.ok(await page.isHidden('#btn-compare'));
  assert.ok(await page.isDisabled('#btn-print'));
  await page.selectOption('#filter-completeness', 'complete');
  assert.deepEqual(await page.locator('#points .value').allTextContents(), ['38', '31', '22', '18']);
  assert.doesNotMatch(await page.innerText('#range-note'), /下载/);
  await page.press('#btn-compare', 'Enter');
  await checkNavigation(page, 'compare');
  await checkExampleIsolation(page, '.source:first-child', collection);
  await checkExampleIsolation(page, '#pair', first, second);
  assert.equal(await page.locator('#collection-a option').count(), 4);
  assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-20');
  await page.focus('#btn-swap');
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '+20');
  await page.check('#hide-time');
  await page.press('#reset-example', 'Enter');
  assert.ok(await page.isChecked('#hide-time'));
  assert.equal(await page.locator('time, [datetime]').count(), 0);
  assert.equal(await page.locator('#collection-a option').count(), 6);
  assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-14');
  await page.click('#btn-redact');
  await checkNavigation(page, 'redact');
  assert.equal(await page.locator('#summary option').count(), 2);
  assert.ok(await page.isChecked('#hide-time') && await page.isDisabled('#hide-time'));
  await checkExampleIsolation(page, '#source', collection);
  await page.goBack();
  await checkNavigation(page, 'compare');
  await page.goBack();
  await checkNavigation(page, 'trends');
  assert.equal(await page.locator('#points tr').count(), 6);
  await page.press('#exit-example', 'Enter');
  assert.doesNotMatch(await page.title(), /示例数据/);
  assert.ok(await page.isVisible('#try-example'));
  assert.equal(await page.locator('#points tr').count(), 0);
  assert.equal(await detail.textContent(), '');
  assert.equal(await page.locator('#point-index option').count(), 0);
  assert.deepEqual(downloads, []);
  page.off('download', record);
  await drop(page, '#source', collection);
  await page.waitForSelector('#timeline');
  assert.equal(await getCollection(page), collection);
}

async function pauseNextRead(page) {
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsArrayBuffer;
    FileReader.prototype.readAsArrayBuffer = function (file) {
      FileReader.prototype.readAsArrayBuffer = read;
      window.resumeRead = () => new Promise((resolve) => {
        delete window.resumeRead;
        this.addEventListener('loadend', () => resolve(), { once: true });
        read.call(this, file);
      });
    };
  });
}

async function checkPendingAppend(page, sequence, dated) {
  // 阻塞第一批，模拟用户在读取完成前再次投放。后一次操作不能覆盖待追加的无时间序列。
  await pauseNextRead(page);
  await drop(page, '#source', sequence);
  await page.waitForFunction(() => !!window.resumeRead);
  assert.ok(await page.isDisabled('#btn-pick'));
  assert.ok(await page.isHidden('#btn-redact'));
  assert.equal(await page.locator('#source').evaluate((area, dated) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([dated], 'other.json'));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      area.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
      if (area.classList.contains('dragging')) return false;
    }
    return true;
  }, dated), true);
  await page.evaluate(() => window.resumeRead());
  await page.waitForSelector('#btn-pick:enabled');
  assert.ok(await page.isDisabled('#hide-time'));
  assert.equal(await page.locator('time, [datetime]').count(), 0);
}

async function checkExampleIsolation(page, selector, ...texts) {
  assert.equal(await page.locator('input[type=file]:enabled, .download:visible, #btn-clear:visible').count(), 0);
  await page.locator(selector).evaluate((area, texts) => {
    const dataTransfer = new DataTransfer();
    for (const text of texts) dataTransfer.items.add(new File([text], 'private-report-marker.json'));
    area.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    const input = area.querySelector('input[type=file]');
    input.files = dataTransfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    for (const button of document.querySelectorAll('.download')) button.click();
  }, texts);
  assert.equal(await page.locator('#markdown-preview').count(), 0);
  await checkPage(page);
}

test('单文件离线工具', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jsferret-reports-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = await buildReports(directory);
  const artifact = await readFile(output, 'utf8');
  assert.doesNotMatch(artifact, /chrome\.|session-picker\.js|fetch\(|XMLHttpRequest|localStorage|indexedDB/);
  assert.match(artifact, /connect-src 'none'/);
  assert.equal(await readFile(await buildReports(directory), 'utf8'), artifact);

  for (const engine of [chromium, firefox, webkit]) {
    await t.test(engine.name(), async (t) => {
      const browser = await engine.launch();
      t.after(() => browser.close());
      const context = await browser.newContext({ offline: true, viewport: { width: 320, height: 760 } });
      const issues = [];
      context.on('request', (request) => {
        if (/^https?:/.test(request.url())) issues.push('发生网络请求');
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => issues.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error' || message.text().includes(marker)) issues.push(message.text());
      });
      await page.goto(pathToFileURL(output).href);
      const initialLength = await page.evaluate(() => history.length);
      await page.click('[data-view=redact]');
      assert.equal(page.url(), pathToFileURL(output).href);
      assert.equal(await page.evaluate(() => history.length), initialLength);
      await drop(page, '#source', first, '{}');
      await page.waitForSelector('#error:not(:empty)');
      assert.equal(await page.locator('#result').isHidden(), true);
      assert.match(await page.innerText('#error'), /第 2 份/);
      const duplicate = '{"tool":"' + marker + '",' + second.slice(1);
      await drop(page, '#source', first, duplicate);
      await page.waitForFunction(() => document.getElementById('error').textContent.includes('重复'));
      assert.doesNotMatch(await page.innerText('#error'), /private-report-marker/);
      await drop(page, '#source', previous, first);
      await page.waitForSelector('#result:visible, #error:not(:empty)');
      assert.equal(await page.textContent('#error'), '', issues.join('\n'));
      const collection = await getCollection(page);
      assert.deepEqual(parseSummaryFile(collection).map((s) => s.counts.api), [0, 1]);
      assert.equal(await page.locator('#summary option').count(), 2);
      await page.selectOption('#summary', '1');
      assert.equal(await page.getAttribute('#meta time', 'datetime'), now.toISOString());
      assert.ok(await page.isHidden('#meta time .full-time'));
      await checkPage(page);
      const download = await downloadFile(page, () => page.click('#btn-download'));
      const saved = await readFile(await download.path(), 'utf8');
      assert.equal(parseSummary(saved)?.counts.api, 1);
      assert.equal((download.suggestedFilename() + saved).includes(marker), false);
      await checkMarkdown(page, 'summary', exportSummaryMarkdown(parseSummary(saved)));
      await drop(page, '#btn-append', second, collection);
      await page.waitForSelector('#summary option:nth-child(5)', { state: 'attached' });
      assert.equal(await page.inputValue('#summary'), '2');
      const appended = await getCollection(page);
      assert.deepEqual(parseSummaryFile(appended).map((s) => s.counts.api), [0, 1, 0, 0, 1]);
      await page.check('#print-all');
      await page.check('#hide-time');
      await drop(page, '#source', first, '{}');
      await page.waitForSelector('#btn-restore');
      assert.ok(await page.isHidden('#result'));
      assert.ok(await page.isDisabled('#btn-print'));
      assert.equal(await page.locator('#print-batch article').count(), 0);
      await page.press('#btn-restore', 'Enter');
      assert.equal(await page.inputValue('#summary'), '2');
      assert.equal(await page.isChecked('#print-all'), false);
      assert.ok(await page.isChecked('#hide-time'));
      assert.match(await page.innerText('#btn-download'), /无时间/);
      assert.equal(await page.locator('time, [datetime]').count(), 0);
      await page.uncheck('#hide-time');
      assert.equal(await getCollection(page), appended);
      assert.equal(await page.textContent('#error'), '');
      await checkPage(page);
      await drop(page, '#source', second, collection, first);
      await page.waitForSelector('#result');
      assert.equal(await page.locator('#summary option').count(), 4);
      assert.deepEqual(parseSummaryFile(await getCollection(page)).map((item) => item.counts.api), [0, 0, 1, 1]);
      const summariesCsv = await downloadCsv(page, 'summaries');
      assert.equal(summariesCsv.length, 5);
      assert.deepEqual(summariesCsv.slice(1).map((row) => row.split(',')[3]), ['0', '0', '1', '1']);
      await drop(page, '#source', collection);
      await page.waitForSelector('#result');
      assert.equal(await page.locator('#summary option').count(), 2);
      await page.selectOption('#summary', '1');
      await page.check('#print-all');
      await checkHiddenTime(page, 'summaries');
      assert.equal(await page.inputValue('#summary'), '1');
      assert.equal(await page.isVisible('#print-batch'), false);
      await page.emulateMedia({ media: 'print' });
      assert.equal(await page.locator('#print-batch article:visible').count(), 2);
      assert.equal(await page.locator('table:visible').count(), 8);
      assert.ok((await page.innerText('body')).includes('第 2 / 2 份'));
      assert.equal(await page.locator('input:visible, button:visible, select:visible').count(), 0);
      await page.emulateMedia({ media: 'screen' });

      await page.click('#btn-compare');
      await page.waitForURL('**#view=compare');
      await page.waitForSelector('#comparison');
      assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '+1');
      assert.equal(await page.inputValue('#collection-a'), '0');
      assert.equal(await page.inputValue('#collection-b'), '1');
      await page.check('#changes-only');
      assert.equal(await page.locator('#tables tbody tr').count(), 5);
      const [a, b] = parseSummaryFile(collection);
      await checkMarkdown(page, 'compare', exportComparisonMarkdown(a, b, { changesOnly: true }));
      const sharedPair = await downloadHtml(page, 'compare');
      assert.equal(sharedPair.source.match(/<th scope="row">/g).length, 5);
      assert.match(sharedPair.source, /差值<\/span>\+1/);
      assert.doesNotMatch(sharedPair.source, /个人信息|截断文件/);
      const changed = await downloadCsv(page, 'compare-current', '#btn-current-csv');
      assert.equal(changed.length, 8);
      assert.ok(changed.includes('发现类别,合计,0,1,1'));
      assert.doesNotMatch(changed.join(''), /时间|UTC|2026|个人信息|截断文件/);
      await page.setInputFiles('#file-b', input(duplicate));
      await page.waitForFunction(() => document.getElementById('error-b').textContent.includes('重复'));
      assert.equal(await page.inputValue('#collection-b'), '1');
      await page.setInputFiles('#file-b', input('{'));
      await page.waitForSelector('#error-b:not(:empty)');
      assert.match(await page.innerText('#error-b'), /保留原摘要/);
      assert.equal(await page.isChecked('#changes-only'), true);
      assert.equal(await page.inputValue('#collection-b'), '1');
      assert.equal(await page.locator('#tables tbody tr').count(), 5);
      assert.equal(await page.isEnabled('#btn-csv'), true);
      await page.uncheck('#changes-only');
      await checkPage(page);
      await page.click('#btn-clear');
      await drop(page, '.source:first-child', saved, second);
      assert.match(await page.innerText('#error-a'), /每侧一次只能导入一.*摘要/);
      await page.setInputFiles('#file-a', input(saved));
      await drop(page, '.source:last-child', second);
      await page.waitForSelector('#comparison');
      assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-1');
      const comparison = await downloadCsv(page, 'compare');
      assert.ok(comparison.includes('发现类别,合计,1,0,-1'));
      await checkHiddenTime(page, 'compare');
      await page.check('#hide-time');
      await page.setInputFiles('#file-a', input(JSON.stringify(legacy)));
      await page.waitForSelector('#comparison');
      assert.match(await page.innerText('#meta-a'), /完整性未知/);
      assert.match(await page.innerText('#feedback'), /脱敏 1 份完整报告/);
      assert.equal(await page.locator('time, [datetime]').count(), 0);
      assert.deepEqual((await getSequence(page)).items.map((item) => [item.version, item.counts.api]), [[0, 1], [1, 0]]);
      await checkPage(page);
      await page.click('#btn-clear');
      assert.ok(await page.isHidden('#comparison'));
      assert.ok(await page.isDisabled('#btn-collection'));
      assert.ok(!await page.isChecked('#hide-time'));
      assert.deepEqual(await page.locator('#meta-a, #meta-b').allTextContents(), ['', '']);
      // 完整报告可超过匿名摘要的 32 KiB 上限。故意逆序投放，核对脱敏后的日期排序。
      await drop(page, '#pair', second, first + ' '.repeat(32 * 1024));
      await page.waitForSelector('#comparison');
      assert.match(await page.innerText('#feedback'), /脱敏 1 份完整报告/);
      assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-1');
      assert.equal(await page.locator('.source option').count(), 0);
      assert.equal(await page.getAttribute('#meta-a time', 'datetime'), now.toISOString());
      await checkPage(page);
      await page.click('#btn-swap');
      const reversed = await getCollection(page);
      assert.deepEqual(parseSummaryFile(reversed), [parseSummary(second), parseSummary(saved)]);
      await drop(page, '#pair', first, duplicate);
      await page.waitForSelector('#error-pair:not(:empty)');
      assert.match(await page.innerText('#error-pair'), /第 2 .*重复.*保留原摘要/);
      assert.equal(await getCollection(page), reversed);
      await checkPage(page);
      await drop(page, '#pair', collection, second);
      await page.waitForFunction(() => document.getElementById('error-pair').textContent.includes('合集'));
      assert.match(await page.innerText('#error-pair'), /第 1 .*合集/);
      assert.equal(await getCollection(page), reversed);
      await drop(page, '#pair', collection);
      await page.waitForSelector('#collection-b');
      assert.equal(await page.locator('.source option').count(), 4);
      assert.equal(await getCollection(page), collection);
      await page.selectOption('#collection-a', '1');
      await page.selectOption('#collection-b', '0');
      assert.deepEqual(parseSummaryFile(await getCollection(page)), parseSummaryFile(collection).reverse());
      assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-1');
      await checkPage(page);
      await checkLongComparison(page);

      await page.click('[data-view=trends]');
      await page.waitForSelector('#timeline', { state: 'attached' });
      assert.ok(await page.isHidden('#timeline'));
      await drop(page, '#source', second);
      await page.waitForSelector('#points tr');
      assert.ok(await page.isDisabled('#btn-metric-csv'));
      assert.ok(await page.isDisabled('#btn-markdown'));
      assert.ok(await page.isDisabled('#btn-print'));
      await drop(page, '#source', first, '{}');
      await page.waitForSelector('#error:not(:empty)');
      assert.match(await page.innerText('#error'), /第 2/);
      assert.equal(await page.locator('#points tr').count(), 1);
      await drop(page, '#source', duplicate);
      await page.waitForFunction(() => document.getElementById('error').textContent.includes('重复'));
      assert.equal(await page.locator('#points tr').count(), 1);
      await drop(page, '#source', collection);
      await page.waitForSelector('#points tr:nth-child(3)');
      await page.waitForSelector('#timeline');
      assert.deepEqual(await page.locator('#points .value').allTextContents(), ['0', '1', '0']);
      assert.match(await page.innerText('#feedback'), /已导入 2 份/);
      assert.match(await page.innerText('#timeline-title'), /3 份/);
      await page.click('#metric-overview summary');
      assert.match(await page.innerText('#metric-list [value="counts.total"]'), /波动后持平/);
      await page.click('#metric-list [value="files.total"]');
      assert.equal(await page.inputValue('#metric'), 'files.total');
      await page.selectOption('#metric', 'counts.total');
      await page.selectOption('#baseline', 'first');
      assert.equal(await page.textContent('#reference'), '首份基准 0');
      assert.deepEqual(await page.locator('#points .delta').allTextContents(), ['首份', '+1', '0']);
      assert.match(await page.innerText('#point-detail'), /较首份 0/);
      const firstBased = await downloadCsv(page, 'trend-metric', '#btn-metric-csv');
      assert.equal(firstBased[0], '区间序号,最低置信度,报告状态,发现总数,较首份');
      assert.deepEqual(firstBased.slice(1).map((row) => row.split(',').at(-1)), ['', '1', '0']);
      const firstHtml = await downloadHtml(page, 'trend-metric');
      assert.match(firstHtml.source, /较首份<\/span>0/);
      assert.doesNotMatch(firstHtml.source, /较上一份/);
      await checkTrendImage(page);
      await page.click('#btn-range');
      await page.selectOption('#range-start', '2');
      assert.deepEqual(await page.locator('#points .value').allTextContents(), ['1', '0']);
      await checkMarkdown(page, 'overview', exportOverviewMarkdown([parseSummary(saved), parseSummary(second)]));
      const metricRows = await downloadCsv(page, 'trend-metric', '#btn-metric-csv');
      assert.equal(metricRows.length, 3);
      assert.equal(metricRows[0], '区间序号,最低置信度,报告状态,发现总数,较上一份');
      assert.deepEqual(metricRows.slice(1).map((row) => row.split(',').slice(-2)), [['1', ''], ['0', '-1']]);
      assert.doesNotMatch(metricRows.join(''), /2026|UTC/);
      const sharedMetric = await downloadHtml(page, 'trend-metric');
      assert.equal(sharedMetric.source.match(/<th scope="row">/g).length, 2);
      assert.match(sharedMetric.source, /较上一份<\/span>-1/);
      assert.doesNotMatch(sharedMetric.source, /发现类别|文件状态|截断文件/);
      await checkHiddenTime(page, 'trends');
      assert.equal(await page.inputValue('#range-start'), '2');
      assert.deepEqual(parseSummaryFile(await getCollection(page)), [parseSummary(saved), parseSummary(second)]);
      await page.press('#btn-compare', 'Enter');
      await page.waitForSelector('#comparison');
      await checkNavigation(page, 'compare');
      assert.equal(await page.locator('.source option').count(), 4);
      assert.equal(await page.textContent('[data-metric="counts.total"] .delta'), '-1');
      await page.goBack();
      await page.waitForSelector('#timeline', { state: 'attached' });
      assert.ok(await page.isHidden('#timeline'));
      await drop(page, '#source', previous);
      await page.waitForSelector('#points tr');
      await page.check('#hide-time');
      await drop(page, '#source', second, first);
      await page.waitForSelector('#points tr:nth-child(3)');
      assert.deepEqual(await page.locator('#points .value').allTextContents(), ['0', '1', '0']);
      assert.match(await page.innerText('#feedback'), /脱敏 1 份完整报告/);
      assert.equal(await page.locator('time, [datetime]').count(), 0);
      const mixed = await getSequence(page);
      assert.deepEqual(mixed.items.map((item) => item.counts.api), [0, 1, 0]);
      await drop(page, '#source', first, duplicate);
      await page.waitForSelector('#error:not(:empty)');
      assert.match(await page.innerText('#error'), /本批未导入.*第 2 .*重复/);
      assert.equal((await getSequence(page)).text, mixed.text);
      await checkPage(page);
      await page.uncheck('#hide-time');
      assert.deepEqual(parseSummaryFile(await getCollection(page)), [...parseSummaryFile(collection), parseSummary(second)]);
      await page.click('#btn-range');
      await page.selectOption('#range-start', '2');
      await page.click('#btn-range-clear');
      await page.locator('#points button').first().click();
      assert.deepEqual(await page.locator('#points .value').allTextContents(), ['1', '0']);
      const trimmed = await getCollection(page);
      assert.deepEqual(parseSummaryFile(trimmed), [parseSummary(saved), parseSummary(second)]);
      await page.click('#btn-clear');
      assert.ok(await page.isHidden('#timeline'));
      assert.ok(await page.isDisabled('#btn-collection'));
      assert.equal(await page.locator('#points tr, #point-index option').count(), 0);
      await drop(page, '#source', trimmed);
      await page.waitForSelector('#timeline');
      const rows = await downloadCsv(page, 'trends');
      assert.equal(rows.length, 3);
      const total = rows[0].split(',').indexOf('发现总数');
      assert.deepEqual(rows.slice(1).map((row) => row.split(',')[total]), ['1', '0']);
      await checkPage(page);
      await page.click('[data-view=redact]');
      await page.waitForSelector('#result', { state: 'attached' });
      assert.equal(await page.locator('#result').isHidden(), true);
      assert.equal(await page.locator('#tables tr').count(), 0);
      assert.equal(await page.locator('#print-batch article').count(), 0);
      assert.equal(await page.isChecked('#print-all'), false);
      await page.setViewportSize({ width: 320, height: 280 });
      await drop(page, '#source', JSON.stringify(legacy), previous, JSON.stringify(failedLegacy));
      await page.waitForSelector('#result');
      assert.match(await page.innerText('#warning'), /完整性未知/);
      await page.selectOption('#summary', '2');
      assert.match(await page.innerText('#warning'), /结果不完整/);
      await page.locator('#source').evaluate((area) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File(['{}'], 'test.json'));
        area.dispatchEvent(new DragEvent('dragenter', { dataTransfer }));
      });
      assert.equal(await page.locator('.dragging').count(), 1);
      await page.press('#btn-trends', 'Enter');
      await page.waitForSelector('#timeline');
      await checkNavigation(page, 'trends');
      assert.deepEqual(await page.locator('#points .value').allTextContents(), ['0', '1', '1']);
      assert.deepEqual(await page.locator('#points .state').allTextContents(), ['完整', '完整性未知 · 旧版', '不完整 · 旧版']);
      assert.match(await page.innerText('#warnings'), /1 份摘要的结果不完整.*1 份旧版摘要的完整性未知/);
      await page.click('#btn-range');
      await page.selectOption('#range-end', '2');
      assert.doesNotMatch(await page.innerText('#warnings'), /不完整/);
      assert.match(await page.innerText('#warnings'), /完整性未知/);
      await page.click('#btn-compare');
      await page.waitForSelector('#comparison');
      assert.match(await page.innerText('#meta-b'), /完整性未知/);
      assert.match(await page.innerText('#warnings'), /完整性未知/);
      assert.doesNotMatch(await page.innerText('#warnings'), /不完整/);
      assert.ok((await downloadCsv(page, 'compare')).includes('摘要,报告状态,完整,完整性未知 · 旧版,'));
      await page.goBack();
      await checkNavigation(page, 'trends');
      await drop(page, '#source', second, collection);
      await page.waitForSelector('#timeline');
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      assert.ok(await page.evaluate(() => scrollY > 0));
      await page.goBack();
      await page.waitForSelector('#result', { state: 'attached' });
      await checkNavigation(page, 'redact');
      assert.equal(await page.locator('#summary option').count(), 0);
      await drop(page, '#source', saved);
      await page.waitForSelector('#result');
      assert.ok(await page.isVisible('#btn-compare'));
      assert.ok(await page.isHidden('#example-single'));
      await drop(page, '#source', '{}');
      await page.waitForSelector('#btn-restore');
      await page.goForward();
      await page.waitForSelector('#timeline', { state: 'attached' });
      await checkNavigation(page, 'trends');
      assert.equal(await page.locator('#points tr').count(), 0);
      await page.goBack();
      await checkNavigation(page, 'redact');
      assert.equal(await page.isHidden('#btn-restore'), true);
      assert.equal(await page.textContent('#btn-restore'), '');
      await drop(page, '#source', '{}');
      await page.waitForSelector('#error:not(:empty)');
      assert.equal(await page.isHidden('#btn-restore'), true);
      await page.click('[data-view=compare]');
      await page.waitForSelector('#comparison', { state: 'attached' });
      assert.equal(await page.locator('option, #tables tr').count(), 0);
      await checkPickers(page, collection);
      await checkOrganizer(page, collection, directory);
      await checkExample(page, collection);
      await checkSequence(page, saved);
      const legacyURL = pathToFileURL(output).href + '?view=compare';
      await page.goto(legacyURL);
      await page.press('[data-view=compare]', 'Enter');
      assert.equal(page.url(), legacyURL);
      assert.deepEqual(issues, []);
    });
  }
});

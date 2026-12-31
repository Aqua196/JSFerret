import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { exportJSON, exportSummary } from '../../src/core/export.js';
import { parseSummaryFile, SUMMARY_MAX_BYTES } from '../../src/core/summary.js';
import { REPORT_METRICS } from '../../src/shared/report-metrics.js';

async function captureTimeline(page, filename) {
  const viewport = page.viewportSize();
  const height = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  await page.setViewportSize({ width: viewport.width, height: height + 128 });
  // 等待新视口完成布局和绘制，避免长截图底部出现上一帧的页首。
  const clip = await page.evaluate(async () => {
    scrollTo(0, 0);
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { x: 0, y: 0, width: innerWidth, height: Math.ceil(document.body.getBoundingClientRect().bottom) };
  });
  await page.screenshot({ path: filename, clip });
  await page.setViewportSize(viewport);
}

async function downloadByKeyboard(page, selector) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.press(selector, 'Enter')]);
  return download;
}

async function downloadFile(page, selector) {
  const download = await downloadByKeyboard(page, selector);
  return { name: download.suggestedFilename(), text: await readFile(await download.path(), 'utf8') };
}

async function downloadPng(page) {
  const download = await downloadByKeyboard(page, '#btn-png');
  return { name: download.suggestedFilename(), bytes: await readFile(await download.path()) };
}

async function downloadText(page, selector) {
  return (await downloadFile(page, selector)).text;
}

function file(text) {
  return { name: 'private-query-marker.json', mimeType: 'application/json', buffer: Buffer.from(text) };
}

function sample(count, day, millis = 0) {
  const now = new Date(Date.UTC(2026, 4, day + 1, 6, 30, 0, millis));
  const settings = { now, minConfidence: day === 1 ? 'high' : 'low' };
  const state = { files: [{ status: 'ok', truncated: day === 3 }], stats: { droppedFiles: day === 1 ? 3 : 0 } };
  const summary = JSON.parse(exportSummary(state, settings));
  summary.counts.api = count;
  summary.confidence.high = count;
  if (day === 2) Object.assign(summary, {
    version: 0, incomplete: true, slim: null, frozen: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null,
  });
  return file(JSON.stringify(summary));
}

async function checkPreview(page, check, expected) {
  const summaries = parseSummaryFile(expected);
  const [preview] = await Promise.all([page.waitForEvent('popup'), page.press('#timeline #btn-redact', 'Enter')]);
  try {
    await preview.waitForSelector('#result');
    const count = summaries.length;
    const saved = await downloadText(preview, count === 1 ? '#btn-download' : '#btn-collection');
    check(`摘要趋势：新标签页按当前顺序接收 ${count} 份完整统计，地址仅含预览路径`,
      preview.url() === new URL('/src/redact/redact.html', page.url()).href &&
      await preview.evaluate(() => !window.opener && !history.state) &&
      isDeepStrictEqual(parseSummaryFile(saved), summaries));
    if (count === 1) {
      check('摘要趋势：单份可直接预览，保留原导出时间和隐藏时间选项',
        await preview.isHidden('#preview') && await preview.isEnabled('#hide-time') && !await preview.isChecked('#hide-time') &&
        await preview.getAttribute('#meta time', 'datetime') === summaries[0].exportedAt);
      return;
    }
    await preview.check('#print-all');
    await preview.emulateMedia({ media: 'print' });
    const articles = preview.locator('#print-batch article:visible');
    const titles = await articles.locator('h2').allTextContents();
    const totals = await articles.locator('table[aria-label="发现类别"] .total td').allTextContents();
    check('摘要趋势：筛选后合并打印按可见顺序从 1 编号，省略原序号和全部时间',
      await preview.isChecked('#hide-time') && await preview.isDisabled('#hide-time') &&
      !await preview.locator('time, [datetime]').count() && !/UTC|2026[-/]/.test(await preview.innerText('body')) &&
      titles.length === count && titles.every((title, i) => title.endsWith(`第 ${i + 1} / ${count} 份`)) &&
      totals.join() === summaries.map((item) => item.counts.api).join());
  } finally {
    await preview.close();
  }
}

async function checkFilters(page, check, shots) {
  const rows = page.locator('#points tr');
  const values = async () => (await rows.locator('.value').allTextContents()).join();
  const confidence = page.locator('#filter-threshold');
  const completeness = page.locator('#filter-completeness');
  await page.press('#btn-range', 'Enter');
  await page.selectOption('#range-start', '2');
  await confidence.selectOption('low');
  await completeness.selectOption('complete');
  check('摘要筛选：范围、最低置信度和报告完整性取交集，按筛选后的相邻项计算差值',
    await values() === '75,59,82,94' && (await rows.locator('.delta').allTextContents()).join() === '首份,-16,+23,+12' &&
    await page.isHidden('#warnings') && (await page.innerText('#range-note')).includes('4 份') && await page.isHidden('#print-range'));
  await page.emulateMedia({ media: 'print' });
  check('摘要筛选：打印列出整批数量、起止范围、两项条件及差值口径',
    await page.isHidden('#range-note') && await page.isVisible('#print-range') &&
    /共 8 份摘要.*第 2 至 8 份.*最低置信度为低、完整.*4 份.*表中相邻两份/.test(await page.innerText('#print-range')));
  await page.emulateMedia({ media: null });
  await page.selectOption('#point-index', '7');
  await page.selectOption('#baseline', 'first');
  check('首份基准：使用筛选后首份并保留选点和原始编号',
    await page.textContent('#reference') === '首份基准 75' && await page.inputValue('#point-index') === '7' &&
    (await rows.locator('.delta').allTextContents()).join() === '首份,-16,+7,+19' &&
    (await page.innerText('#point-detail')).includes('较首份 +7'));
  await page.emulateMedia({ media: 'print' });
  check('首份基准：打印显示区间基准值和相应差值，隐藏选项',
    await page.isVisible('#reference') && await page.isHidden('#baseline') && await page.innerText('#delta-title') === '较首份' &&
    (await page.innerText('#print-range')).includes('表中首份摘要为基准'));
  await page.emulateMedia({ media: null });
  await page.selectOption('#range-start', '1');
  await page.check('#hide-time');
  check('首份基准：更换起点后重算各行，隐藏时间时沿用新基准',
    await page.textContent('#reference') === '首份基准 20' &&
    (await rows.locator('.delta').allTextContents()).join() === '首份,+55,+39,+62,+74');
  await page.selectOption('#baseline', 'previous');
  await page.selectOption('#point-index', '5');
  await page.press('#point-index', 'ArrowLeft');
  check('摘要筛选：键盘查看跨过筛掉的项，保留原序号，隐藏时间',
    await page.inputValue('#point-index') === '1' && (await rows.locator('.delta').allTextContents()).join() === '首份,+55,-16,+23,+12' &&
    !(await page.locator('time, [datetime]').count()) && (await rows.locator('th').allTextContents()).join() === '第 1 份,第 5 份,第 6 份,第 7 份,第 8 份');
  await captureTimeline(page, path.join(shots, 'trends-filtered.png'));
  const json = await downloadText(page, '#btn-collection');
  const csv = await downloadText(page, '#btn-metric-csv');
  const transfer = await page.evaluate(async () => {
    const { summaryText, summarySignal } = await import('./trends.js');
    window.pendingFilter = summarySignal();
    return summaryText();
  });
  check('摘要筛选：下载和转交只含可见项，文件内重新编号',
    transfer === json && !json.includes('exportedAt') && parseSummaryFile(json).map((s) => s.counts.api).join() === '20,75,59,82,94' &&
    csv.trim().split('\r\n').slice(1).join('|') === '1,低,完整,20,|2,低,完整,75,55|3,低,完整,59,-16|4,低,完整,82,23|5,低,完整,94,12');
  await checkPreview(page, check, json);
  await page.emulateMedia({ media: 'print' });
  check('摘要筛选：打印保留可见项及其原序号，省略筛选条件栏',
    await page.isHidden('#range-panel') && await page.isVisible('#trend-print-chart') && await rows.count() === 5 &&
    /全部 8 份中.*最低置信度为低、完整.*5 份.*表中相邻两份/.test(await page.innerText('#print-range')) &&
    await rows.nth(1).locator('th').textContent() === '第 5 份');
  // 解除媒体模拟，后面的首次打印要由浏览器自行切换到打印样式。
  await page.emulateMedia({ media: null });
  await confidence.selectOption('high');
  check('摘要筛选：没有匹配项时清空结果和图表，取消尚未送达的转交',
    await page.evaluate(() => window.pendingFilter.aborted) && !await rows.count() && await page.isHidden('#results') &&
    await page.isHidden('#trend-inspector') && await page.isHidden('#btn-compare') && await page.isHidden('#btn-redact') &&
    await page.isDisabled('#btn-print') &&
    (await page.innerText('#range-note')).includes('0 份'));
  await completeness.selectOption('incomplete');
  check('摘要筛选：只剩一份可查看原始行并进入预览，保持导出关闭',
    await values() === '47' && await page.isVisible('#timeline #btn-redact') && await page.isHidden('#btn-compare') &&
    await page.isHidden('#exports') && await page.isHidden('#trend-chart') && await page.isDisabled('#btn-collection'));
  await confidence.selectOption('low');
  await completeness.selectOption('unknown');
  check('摘要筛选：完整性未知与已知不完整分开选择', await values() === '35');
  await rows.first().locator('button').press('Enter');
  await page.press('#btn-range-clear', 'Enter');
  await page.keyboard.press('Control+z');
  check('摘要筛选：撤销移除恢复原条件、序号和焦点',
    await values() === '35' && await confidence.inputValue() === 'low' && await completeness.inputValue() === 'unknown' &&
    await page.isVisible('#points button:focus') && await rows.locator('th').textContent() === '第 3 份');
  await page.press('#btn-range-clear', 'Enter');
  await page.uncheck('#hide-time');
  await page.press('#btn-range', 'Enter');
  check('摘要筛选：显示全部恢复原有八份记录', !await confidence.inputValue() && !await completeness.inputValue() &&
    await page.locator('#points time').count() === 8 && await page.isDisabled('#btn-range-clear') &&
    !await page.textContent('#print-range'));
}

async function checkHiddenTime(page, importFiles, check, shots) {
  const toggle = page.getByRole('checkbox', { name: '隐藏导出时间' });
  const main = page.locator('main');
  const noTime = async () => {
    const markup = await main.evaluate((element) => element.outerHTML);
    return !/<time\b|datetime=|2026[-/]|UTC|\d{2}:\d{2}:\d{2}/.test(markup + await main.ariaSnapshot());
  };
  const ordinals = async () => (await page.locator('#points th').allTextContents()).join();
  const values = async () => (await page.locator('#points .value').allTextContents()).join();
  const images = () => page.locator('#timeline canvas').evaluateAll((charts) => charts.map((chart) => chart.toDataURL()));
  // 保留对比页尚未就绪时持有的信号，确认后续选择能使它失效。
  const startTransfer = () => page.evaluate(async () => {
    const { summarySignal } = await import('./trends.js');
    window.transfer = summarySignal();
    return !window.transfer.aborted;
  });
  const cancelled = () => page.evaluate(() => window.transfer.aborted);
  const batch = [sample(9, 0), sample(4, 0), sample(11, 0, 10), sample(1, 0, 910)];
  await toggle.press('Space');
  check('隐藏时间：导入前可用键盘开启并主动清空', await toggle.isChecked() && await page.isEnabled('#btn-clear'));
  await importFiles([batch[0]]);
  check('隐藏时间：单份摘要只显示序号，移除按钮读屏文本省略时间',
    await noTime() && await ordinals() === '第 1 份' && await page.isDisabled('#btn-print') &&
    await page.getByRole('button', { name: '移除第 1 份摘要', exact: true }).isVisible());
  await importFiles(batch.slice(1).reverse());
  check('隐藏时间：全部来源有时间时仍按时间稳定排序，开放无时间 JSON 和首尾对比',
    await noTime() && await values() === '9,4,11,1' && await page.isEnabled('#btn-collection') &&
    await page.isVisible('#btn-compare') && await page.isEnabled('#btn-metric-csv') && await page.isEnabled('#btn-csv') &&
    (await page.textContent('#btn-csv')).includes('无时间') && (await page.textContent('#btn-collection')).includes('无时间'));
  const charts = await images();
  const transferringRange = await startTransfer();
  await page.press('#btn-range', 'Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('2');
  check('隐藏时间：区间变更撤销挂起的首尾对比', transferringRange && await cancelled());
  check('隐藏时间：可按数字选择起点，表格、图表和控件采用原序号',
    await ordinals() === '第 2 份,第 3 份,第 4 份' && await noTime() &&
    await page.getByRole('img', { name: /按摘要序号排列，第 2 至 4 份/ }).isVisible() &&
    (await page.innerText('#range-note')).includes('下载和转交从 1 开始编号，趋势打印保留原序号'));
  await page.press('#point-index', 'Tab');
  check('趋势 PNG：从逐点查看可直接用 Tab 到达保存按钮',
    await page.getByRole('button', { name: '保存无时间图表 PNG' }).evaluate((button) => button === document.activeElement));
  const png = await downloadPng(page);
  check('趋势 PNG：用回车保存 1600 × 900 的无时间图表',
    png.name === 'jsferret-trend.png' && png.bytes.length >= 24 &&
    png.bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    png.bytes.readUInt32BE(16) === 1600 && png.bytes.readUInt32BE(20) === 900);
  const csv = (await downloadText(page, '#btn-csv')).trim().split('\r\n');
  const metric = (await downloadText(page, '#btn-metric-csv')).trim().split('\r\n');
  check('隐藏时间：两种 CSV 均从区间序号 1 起，保留计数与相邻差值', csv.length === 4 && metric.length === 4 &&
    csv[0].startsWith('区间序号,') && metric[0].startsWith('区间序号,') && !/2026|UTC/.test([...csv, ...metric].join()) &&
    csv.slice(1).every((row, index) => row.startsWith(index + 1 + ',') && metric[index + 1].startsWith(row.split(',').slice(0, 4).join(',') + ',')) &&
    metric.slice(1).map((row) => row.split(',').at(-1)).join() === ',7,-10');
  const sequence = await downloadFile(page, '#btn-collection');
  const exported = parseSummaryFile(sequence.text);
  check('隐藏时间：序列文件仅包含选定区间，省略全部日期字段',
    sequence.name === 'jsferret-sequence.json' && JSON.parse(sequence.text).format === 'sequence' &&
    !/exportedAt|2026-/.test(sequence.text) && exported?.every((item) => item.exportedAt === null) &&
    exported.map((item) => item.counts.api).join() === '4,11,1');
  const [compare] = await Promise.all([page.waitForEvent('popup'), page.press('#btn-compare', 'Enter')]);
  try {
    await compare.waitForSelector('#comparison');
    check('隐藏时间：直接转入对比页只传递所选无时间序列，首尾计数一致',
      await compare.isDisabled('#hide-time') && await compare.isChecked('#hide-time') &&
      !await compare.locator('time, [datetime]').count() && await compare.locator('#collection-a option').count() === 3 &&
      await compare.inputValue('#collection-a') === '0' && await compare.inputValue('#collection-b') === '2' &&
      await compare.textContent('[data-metric="counts.api"] .delta') === '-3');
  } finally {
    await compare.close();
  }
  await page.locator('#points button').first().press('Enter');
  check('隐藏时间：移除后仍隐藏原时间与所有范围选项中的时间', await toggle.isChecked() && await noTime());
  await page.keyboard.press('Control+z');
  check('隐藏时间：撤销恢复选区、焦点和序号', await toggle.isChecked() && await noTime() &&
    await page.inputValue('#range-start') === '2' && await values() === '4,11,1' &&
    await page.locator('#points button').first().evaluate((button) => button === document.activeElement));
  await captureTimeline(page, path.join(shots, 'trends-hidden-time.png'));
  const pdf = await page.pdf({ format: 'A4' });
  await page.emulateMedia({ media: 'print' });
  check('隐藏时间：PDF 使用序号图，打印内容只显示区间内的原序号',
    await noTime() && pdf.includes('/Width 2100') && await page.isHidden('.time-privacy') &&
    await page.getByRole('img', { name: /按摘要序号排列，第 2 至 4 份/ }).isVisible() &&
    (await page.innerText('#results')).includes('摘要序号') && await ordinals() === '第 2 份,第 3 份,第 4 份');
  await page.emulateMedia({ media: null });
  const transferringSequence = await startTransfer();
  await toggle.press('Space');
  check('隐藏时间：恢复显示时撤销挂起的无时间交接', transferringSequence && await cancelled());
  const dated = await downloadFile(page, '#btn-collection');
  check('隐藏时间：恢复时间保留范围并按原时间下载合集',
    await page.locator('#points time[datetime]').count() === 3 && await page.inputValue('#range-start') === '2' &&
    dated.name === 'jsferret-collection.json' && JSON.parse(dated.text).format === 'collection' &&
    parseSummaryFile(dated.text)?.every((item) => item.exportedAt) && await page.isVisible('#btn-compare') &&
    (await downloadText(page, '#btn-csv')).includes('2026-05-01T06:30:00.910Z'));
  check('趋势 PNG：页面恢复时间后下载内容逐字节相同', png.bytes.equals((await downloadPng(page)).bytes));
  await page.selectOption('#baseline', 'first');
  check('趋势 PNG：切换差值基准后重新绘制图表', !png.bytes.equals((await downloadPng(page)).bytes));
  const transferringCollection = await startTransfer();
  await toggle.press('Space');
  check('隐藏时间：已有选区切换后撤销交接，清除时间节点和读屏字段',
    transferringCollection && await cancelled() && await noTime() && await values() === '4,11,1');
  await page.click('#btn-clear');
  check('隐藏时间：清空后恢复默认显示并擦除画布', !await toggle.isChecked() &&
    await page.locator('canvas').evaluateAll((items) => items.every((canvas) => canvas.width === 0)));
  await toggle.press('Space');
  await importFiles([sample(9, 0), sample(4, 0, 100), sample(11, 0, 200), sample(1, 0, 300)]);
  const spaced = await images();
  check('隐藏时间：相同计数、不同时间间隔生成相同的屏幕图和打印图',
    spaced.length === 2 && spaced.every((image, index) => image.length > 1000 && image === charts[index]));
  await page.locator('#points button').first().press('Enter');
  check('趋势 PNG：换用不同时间间隔、从第 1 份开始的同一组统计时，图片逐字节相同',
    await values() === '4,11,1' && png.bytes.equals((await downloadPng(page)).bytes));
  await page.click('#btn-clear');

  await importFiles([sample(21, 4), sample(20, 3)]);
  await page.selectOption('#point-index', '1');
  await importFiles([file(sequence.text), file('{')]);
  check('无时间序列：错误批次保留原有日期和选择权', await values() === '20,21' &&
    !await toggle.isChecked() && await toggle.isEnabled() && await page.locator('#points time').count() === 2);
  await importFiles([sample(17, 2), file(sequence.text), sample(13, 1)]);
  check('无时间序列：混合追加按选择顺序，锁定隐藏并且排除旧时间标签',
    await values() === '20,21,17,4,11,1,13' && await toggle.isChecked() && await toggle.isDisabled() && await noTime() &&
    await page.inputValue('#point-index') === '1' && await page.textContent('#point-detail strong') === '发现总数 20' &&
    await page.isVisible('#undated-hint') && await toggle.getAttribute('aria-describedby') === 'undated-hint' &&
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await captureTimeline(page, path.join(shots, 'trends-sequence.png'));
  for (let i = 0; i < 3; i++) await page.locator('#points button').nth(3).press('Enter');
  const remaining = await downloadFile(page, '#btn-collection');
  check('无时间序列：移除所有原序列项后仍锁定，旧版缺失值和原有顺序随下载保留',
    await toggle.isDisabled() && await noTime() && remaining.name === 'jsferret-sequence.json' &&
    !remaining.text.includes('exportedAt') && parseSummaryFile(remaining.text)?.[2].truncatedFiles === null &&
    await values() === '20,21,17,13');
  await page.click('#btn-clear');
  await importFiles([file(remaining.text)]);
  check('无时间序列：重新导入保留原顺序与隐藏状态', await values() === '20,21,17,13' &&
    await toggle.isDisabled() && await noTime() && !(await downloadText(page, '#btn-csv')).includes('UTC'));
  for (let i = 0; i < 4; i++) await page.locator('#points button').first().press('Enter');
  check('无时间序列：移除至空后解锁并保留隐藏偏好', await toggle.isChecked() && await toggle.isEnabled() &&
    await page.isHidden('#undated-hint') && await toggle.getAttribute('aria-describedby') === 'time-hint');
  await page.press('#btn-undo', 'Enter');
  check('无时间序列：撤销恢复最后一份后再次锁定', await toggle.isDisabled() && await noTime() && await values() === '13');
  await page.click('#btn-clear');
}

async function checkCancelledAppend(page, check, files) {
  const before = await page.locator('#points').innerText();
  // 首份报告已在本地脱敏，第二份仍在处理，取消后整批都应丢弃。
  await page.evaluate(() => {
    const WorkerClass = window.Worker;
    window.Worker = class extends WorkerClass {
      postMessage(...args) {
        if (++this.sent === 1) return super.postMessage(...args);
        window.Worker = WorkerClass;
        const reply = this.onmessage;
        window.lateReply = () => reply({ data: { error: 'processing' } });
      }
      sent = 0;
      terminate() {
        window.stopped = true;
        super.terminate();
      }
    };
  });
  await page.setInputFiles('#files', files);
  await page.waitForSelector('#file-progress[value="1"]');
  await page.waitForFunction(() => typeof window.lateReply === 'function');
  check('摘要趋势：逐份显示脱敏进度，处理期间暂停下载与追加',
    await page.getAttribute('#file-progress', 'max') === '2' && (await page.innerText('#feedback')).includes('2 / 2') &&
    await page.isDisabled('#btn-pick') && await page.isDisabled('#btn-csv') && await page.isVisible('#timeline[inert]') &&
    await page.isHidden('#btn-redact'));
  await page.press('#btn-cancel-import', 'Enter');
  await page.evaluate(() => window.lateReply());
  check('摘要趋势：取消追加终止处理，保留原选区并恢复键盘焦点与下载',
    await page.evaluate(() => window.stopped) && await page.isVisible('#btn-pick:focus') && await page.isEnabled('#btn-csv') &&
    await page.isVisible('#btn-redact') &&
    await page.isHidden('#btn-cancel-import') && await page.isHidden('#error') && (await page.innerText('#feedback')).includes('已取消导入') &&
    await page.inputValue('#range-start') === '3' && await page.inputValue('#range-end') === '6' && await page.innerText('#points') === before);
}

export async function checkTrends({ context, extension, shots, check, protectedText }) {
  const page = await context.newPage();
  const workerModules = new Set([
    'redact/worker.js', 'core/anonymize.js', 'core/summary.js', 'core/json-limits.js', 'core/findings.js',
  ].map((module) => extension + '/src/' + module));
  const requests = [];
  const logs = [];
  try {
    await page.goto(extension + '/src/trends/trends.html');
    page.on('request', (request) => requests.push(request.url()));
    page.on('console', (message) => logs.push(message.text()));
    page.on('pageerror', (error) => logs.push(error.message));
    const amounts = [20, 47, 35, 60, 75, 59, 82, 94];
    const batch = amounts.map((count, day) => sample(count, day));
    const rows = page.locator('#points tr');
    const undo = page.getByRole('button', { name: '撤销移除' });
    const chart = page.locator('#trend-chart');
    const paper = page.locator('#trend-print-chart');
    const metrics = page.locator('#metric-overview');
    const expandMetrics = metrics.locator('summary');
    const choices = metrics.locator('button');
    const metricsCleared = () => metrics.evaluate((panel) => panel.hidden && !panel.open &&
      !panel.querySelector('#metric-counts').textContent && !panel.querySelector('#metric-list').textContent);
    const chartsCleared = async () => await page.isHidden('#trend-inspector') && await page.isHidden('#btn-png') &&
      page.locator('#timeline canvas').evaluateAll((charts) =>
        charts.every((canvas) => canvas.hidden && !canvas.width && !canvas.hasAttribute('aria-label')));
    const overview = () => page.locator('#overview dd').allTextContents();
    const values = () => page.locator('#points .value').allTextContents();
    const deltas = () => page.locator('#points .delta').allTextContents();
    const importFiles = async (files) => {
      await page.setInputFiles('#files', files);
      await page.waitForSelector('#timeline:not([inert]):visible, #error:not(:empty)');
    };
    const error = () => page.innerText('#error');
    const full = exportJSON({ pageUrl: 'https://private-route-marker.test' }, { now: new Date('2026-05-02T00:00:00Z') });
    await importFiles([batch[0]]);
    check('摘要趋势：首份留在本页并提示追加，文件控件清空，导出、对比和打印均停用',
      await page.isHidden('#error') && (await values()).join() === '20' && !await page.inputValue('#files') &&
      (await page.innerText('#feedback')).includes('再追加一份') && await page.isHidden('#btn-compare') &&
      await page.locator('#exports button:disabled').count() === 6 && await chartsCleared());
    await checkPreview(page, check, batch[0].buffer.toString());
    await importFiles([file(full), file('{"private-fragment-marker":')]);
    check('摘要趋势：误选损坏文件时标明序号，整批退回并保留首份',
      /第 2 个文件.*损坏/.test(await error()) && (await values()).join() === '20' &&
      (await page.innerText('#feedback')).includes('已保留') && protectedText(await page.content()));
    await importFiles([batch[1], file(Buffer.from([0xc3, 0x28])), file(full)]);
    check('摘要趋势：按选择顺序提示非 UTF-8 文件，整批放弃',
      /第 2 个文件.*UTF-8/.test(await error()) && (await values()).join() === '20');
    await page.evaluate(() => {
      const original = FileReader.prototype.readAsArrayBuffer;
      let calls = 0;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        if (++calls === 2) {
          FileReader.prototype.readAsArrayBuffer = original;
          throw new Error('private-fragment-marker');
        }
        return original.call(this, blob);
      };
    });
    await importFiles(batch.slice(1, 3));
    check('摘要趋势：读取失败只给出文件序号和固定提示', /第 2 个文件.*读取失败/.test(await error()) &&
      (await values()).join() === '20' && protectedText(await page.content()));
    await importFiles([batch[1]]);
    check('摘要趋势：重新选择成功后清除错误并启用导出', await page.isHidden('#error') &&
      (await values()).join() === '20,47' && await page.locator('#exports button:enabled').count() === 6);
    const collectionFile = file(JSON.stringify({
      tool: 'JSFerret', format: 'collection', version: 1, summaries: Array(28).fill(JSON.parse(batch[0].buffer)),
    }));
    await importFiles([batch[0], collectionFile]);
    check('摘要趋势：按合集展开后的总数设限，保留原有记录', /第 2 个文件.*30 份.*展开后/.test(await error()) &&
      (await values()).join() === '20,47');
    await importFiles(Array(27).fill(batch[0]));
    await importFiles([collectionFile, batch[1]]);
    check('摘要趋势：仅剩一份容量时，首个合集已经超限，按实际文件顺序报告',
      /第 1 个文件.*30 份/.test(await error()) && await rows.count() === 29);
    await page.click('#btn-clear');
    await importFiles(Array(31).fill(batch[0]));
    check('摘要趋势：拒绝超过 30 份的批次', /第 31 个文件.*30 份/.test(await error()) && !await rows.count());
    await importFiles([batch[0], file(batch[1].buffer.toString().padEnd(SUMMARY_MAX_BYTES + 1))]);
    check('摘要趋势：拒绝超过 32 KiB 的摘要', /第 2 个文件.*32 KiB/.test(await error()) && !await rows.count());
    await importFiles([file(full.padEnd(SUMMARY_MAX_BYTES + 1))]);
    check('摘要趋势：可直接导入超过 32 KiB 的完整报告，提示本地脱敏和追加',
      (await values()).join() === '0' && /脱敏 1 份.*再追加一份/.test(await page.innerText('#feedback')) &&
      await page.isHidden('#error') && protectedText(await page.content()));
    await page.click('#btn-clear');
    check('摘要趋势：清空单份后可重新导入，移除旧提示和时间线', await page.isHidden('#timeline') &&
      !(await page.innerText('#feedback')).includes('追加') && !await rows.count() && await page.isHidden('#error'));

    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.press('#btn-pick', 'Enter')]);
    await chooser.setFiles([...batch].reverse());
    await rows.nth(batch.length - 1).waitFor();
    const warning = await page.innerText('#warnings');
    check('摘要趋势：按导出时间排序，计算相邻和首末差值，显示阈值及完整性提示',
      (await values()).join() === amounts.join() && (await deltas()).join() === '首份,+27,-12,+25,+15,-16,+23,+12' &&
      (await overview()).join() === '94,+74,20,94,8 份,0 份' && warning.includes('最低置信度不同') && warning.includes('不完整'));
    check('摘要趋势：键盘导入后焦点回到追加按钮', await page.evaluate(() => document.activeElement.id === 'btn-pick'));
    await page.setViewportSize({ width: 980, height: 1080 });
    check('摘要趋势：宽屏标题保持一行，两种 CSV 明示范围与时间内容',
      await page.locator('#source-title').evaluate((el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))) &&
      /当前指标 CSV.*无时间/.test(await page.textContent('#btn-metric-csv')) &&
      /全指标 CSV.*含 UTC 时间/.test(await page.textContent('#btn-csv')));
    check('摘要趋势：折线图关联明细表并提供可读的指标和峰值',
      await page.getByRole('img', { name: /发现总数.*最高 94/ }).isVisible() && await chart.getAttribute('aria-details') === 'results');
    await captureTimeline(page, path.join(shots, 'trends.png'));
    await checkFilters(page, check, shots);
    check('摘要趋势：概览默认收起，变化和缺失分别计数，跳过完整且不变的指标',
      await metrics.isVisible() && !await metrics.evaluate((panel) => panel.open) &&
      (await expandMetrics.innerText()).includes('5 项变化 · 3 项有缺失') && await choices.count() === 6);
    await expandMetrics.press('Enter');
    const dropped = metrics.getByRole('button', { name: /丢弃文件.*最大 3.*波动后持平.*缺 1 份/ });
    check('摘要趋势：中途波动、存在缺失与当前指标均可辨认', await dropped.isVisible() &&
      await metrics.getByRole('button', { name: /丢弃发现.*已知值 0.*缺 1 份/ }).isVisible() &&
      await metrics.locator('[aria-current="true"]').getAttribute('value') === 'counts.total');
    await captureTimeline(page, path.join(shots, 'trends-overview.png'));
    const order = REPORT_METRICS.map(({ group, key }) => group + '.' + key);
    const offered = await page.locator('#metric option').evaluateAll((options) => options.map((item) => item.value));
    const shown = await choices.evaluateAll((buttons) => buttons.map((button) => button.value));
    check('趋势指标：菜单和概览均沿用报告与命令行的顺序',
      offered.join() === order.join() && shown.join() === order.filter((key) => shown.includes(key)).join());
    await dropped.press('Enter');
    check('摘要趋势：概览选择后收起，聚焦指标并定位到对应趋势图',
      await page.inputValue('#metric') === 'losses.droppedFiles' && await choices.first().isHidden() &&
      await page.evaluate(() => document.activeElement.id === 'metric' &&
        document.getElementById('trend-chart').getBoundingClientRect().top < innerHeight));
    await page.selectOption('#metric', 'counts.total');
    await importFiles([sample(23, 0), file(full)]);
    const merged = await downloadText(page, '#btn-collection');
    const ordered = [20, 23, 0, ...amounts.slice(1)].join();
    check('摘要趋势：混合追加时自动脱敏，按时间稳定排序，下载仅含匿名数据',
      /脱敏 1 份.*导入 2 份/.test(await page.innerText('#feedback')) && await page.isHidden('#error') &&
      (await values()).join() === ordered && parseSummaryFile(merged)?.map((item) => item.counts.api).join() === ordered &&
      protectedText(merged + await page.content()));
    await page.click('#btn-clear');
    await importFiles(batch);
    check('摘要趋势：各组指标均可切换，统计值对应当前指标', await page.locator('#metric').evaluate((select) => {
      const expected = { 'counts.total': 94, 'counts.api': 94, 'confidence.high': 94, 'files.total': 1, 'files.ok': 1 };
      return select.options.length === 21 && [...select.options].every((option) => {
        select.value = option.value;
        select.dispatchEvent(new Event('change'));
        return document.getElementById('metric-title').textContent === option.textContent &&
          document.querySelector('#points tr:last-child .value').textContent === String(expected[option.value] ?? 0);
      });
    }));
    await page.press('#metric', 'i');
    check('摘要趋势：键盘切换指标同步更新区间统计并保留焦点',
      await page.inputValue('#metric') === 'counts.ip' && (await overview()).join() === '0,0,0,0,8 份,0 份' &&
      await page.evaluate(() => document.activeElement.id === 'metric'));
    await page.selectOption('#metric', 'files.ok');
    const fileLabel = '文件 · 完成';
    check('摘要趋势：下拉框、图表、表头及当前指标 CSV 均包含文件状态的完整名称',
      await page.textContent('#metric option:checked') === fileLabel && await page.textContent('#metric-title') === fileLabel &&
      (await chart.getAttribute('aria-label')).startsWith(fileLabel) &&
      (await downloadText(page, '#btn-metric-csv')).includes(',' + fileLabel + ',较上一份'));
    await page.selectOption('#metric', 'losses.droppedFiles');
    check('摘要趋势：旧版缺失值与前后差值均未知，零计数保留',
      (await overview()).join() === '0,0,0,3,7 份,1 份' &&
      (await values()).slice(0, 4).join() === '0,3,—,0' && (await deltas()).slice(0, 5).join() === '首份,+3,—,—,0' &&
      (await page.innerText('#warnings')).includes('缺少此指标') && await page.locator('#points meter').count() === 7);
    await page.selectOption('#point-index', '3');
    check('摘要趋势：逐点查看缺失值时显示未知，保留定位线并省略圆点',
      (await page.innerText('#point-detail')).includes('丢弃文件 未知') &&
      await page.isVisible('#points tr:nth-child(3)[aria-current]') && await page.isHidden('#point-guide span') &&
      !await page.locator('#point-guide').evaluate((item) => item.hidden));
    await page.press('#point-index', 'ArrowRight');
    check('摘要趋势：从未知值移到零时显示圆点，相邻差值仍为未知',
      await page.isVisible('#point-guide span') && await page.inputValue('#point-index') === '4' &&
      (await page.innerText('#point-detail')).includes('较上一份 未知') &&
      await page.textContent('#point-detail strong') === '丢弃文件 0');

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 760 });
    await page.waitForFunction(() => {
      const canvas = document.getElementById('trend-chart');
      return canvas.width === Math.round(canvas.getBoundingClientRect().width * devicePixelRatio);
    });
    check('摘要趋势：折线图随指标和视口更新，旧版缺失项不计入已知值',
      await page.getByRole('img', { name: /丢弃文件.*7 个已知值.*最高 3/ }).isVisible());
    check('摘要趋势：320px 深色布局无横向滚动', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await captureTimeline(page, path.join(shots, 'trends-dark.png'));
    await expandMetrics.press('Space');
    await captureTimeline(page, path.join(shots, 'trends-overview-dark.png'));
    await page.evaluate(() => {
      window.printCalls = 0;
      window.print = () => { window.printCalls++; };
    });
    await page.press('#btn-print', 'Enter');
    // 从窄屏深色页面直接打印，提前切换媒体会掩盖第一次打印来不及重绘的问题。
    const pdf = await page.pdf({ format: 'A4' });
    const width = await paper.evaluate((canvas) => canvas.width);
    check('摘要趋势：首次打印嵌入高分辨率图，返回窄屏时仅显示深色屏幕图',
      width >= 1400 && pdf.includes('/Width ' + width) && await paper.isHidden() && await chart.isVisible() &&
      await chart.evaluate((canvas) => getComputedStyle(canvas).colorScheme === 'dark' &&
        canvas.getContext('2d').strokeStyle === getComputedStyle(canvas).getPropertyValue('--accent').trim()));
    await page.emulateMedia({ media: 'print' });
    const printed = await page.innerText('body');
    check('摘要趋势：键盘打印沿用所选指标，PDF 保留时间线和提示并隐藏控件',
      await page.evaluate(() => window.printCalls === 1 && getComputedStyle(document.body).colorScheme === 'light') &&
      pdf.subarray(0, 5).toString() === '%PDF-' && printed.includes('丢弃文件') && printed.includes('缺少此指标') &&
      printed.includes('最小值') && printed.includes('最大值') && printed.includes('7 份') &&
      !printed.includes('指标概览') && await metrics.isHidden() && protectedText(printed) &&
      !await page.locator('button:visible, select:visible, a:visible').count());
    check('摘要趋势：打印图与明细等宽，沿用当前指标及已知数量并独立于屏幕配色',
      await chart.isHidden() && await paper.isVisible() && (await paper.getAttribute('aria-label')).includes('7 个已知值，最高 3') &&
      await paper.evaluate((canvas) => canvas.clientWidth === document.getElementById('results').clientWidth &&
        canvas.getContext('2d').strokeStyle === getComputedStyle(document.body).getPropertyValue('--accent').trim()));
    await page.emulateMedia({ media: 'screen' });
    await page.selectOption('#metric', 'files.ok');
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：文件状态的完整名称在打印图、统计与表格保持一致',
      (await paper.getAttribute('aria-label')).startsWith(fileLabel) &&
      await page.innerText('#overview .metric-name') === fileLabel && await page.innerText('#metric-title') === fileLabel);
    await page.emulateMedia({ media: 'screen' });
    await page.selectOption('#metric', 'losses.droppedFiles');
    await page.press('#btn-range', 'Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('3');
    check('摘要趋势：键盘展开范围并选择起点，末份起点和逆序终点不可选',
      await page.getAttribute('#btn-range', 'aria-expanded') === 'true' && await page.inputValue('#range-start') === '3' &&
      await page.locator('#range-start option:disabled').count() === 1 &&
      await page.locator('#range-end option:disabled').count() === 3);
    await page.selectOption('#range-end', '6');
    check('摘要趋势：区间内缺失的首份保持未知，独立重算提示、统计、图表及相邻差值',
      (await overview()).join() === '0,—,0,0,3 份,1 份' && (await deltas()).join() === '首份,—,0,0' &&
      !(await page.innerText('#warnings')).includes('最低置信度不同') &&
      await page.getByRole('img', { name: /丢弃文件.*3 个已知值.*最高 0/ }).isVisible());
    await page.selectOption('#baseline', 'first');
    check('首份基准：首份指标未知时省略参考线，所有差值均为未知',
      await page.isHidden('#reference') && !await page.textContent('#reference') &&
      (await page.innerText('#warnings')).includes('首份缺少此指标') && (await deltas()).join() === '首份,—,—,—');
    await page.selectOption('#baseline', 'previous');
    check('摘要趋势：概览跟随选区重算，起点缺失时保留已知值和未知差值',
      (await expandMetrics.innerText()).includes('4 项变化 · 3 项有缺失') && await dropped.count() === 0 &&
      await metrics.getByRole('button', { name: /截断文件.*最大 1.*首尾差未知/ }).isVisible());
    await page.setViewportSize({ width: 320, height: 480 });
    await metrics.getByRole('button', { name: /截断文件/ }).press('Enter');
    check('摘要趋势：矮屏展开范围后，概览选择直接定位到指标名称、统计和折线图',
      await page.isVisible('#overview .metric-name') && await page.evaluate(() =>
        document.activeElement.id === 'overview' && document.getElementById('trend-chart').getBoundingClientRect().bottom <= innerHeight));
    await page.setViewportSize({ width: 320, height: 760 });
    await expandMetrics.press('Enter');
    await metrics.getByRole('button', { name: /接口/ }).click();
    check('摘要趋势：连续选择指标保留起止范围与展开的范围面板', await page.isVisible('#range-panel') &&
      await page.inputValue('#range-start') === '3' && await page.inputValue('#range-end') === '6' &&
      await page.inputValue('#metric') === 'counts.api' && (await values()).join() === '35,60,75,59' &&
      await metrics.locator('[aria-current="true"]').getAttribute('value') === 'counts.api');
    await page.focus('#metric');
    await page.selectOption('#metric', 'counts.total');
    check('摘要趋势：切换指标保留所选范围，320px 下完整显示分区',
      (await values()).join() === '35,60,75,59' && (await deltas()).join() === '首份,+25,+15,-16' &&
      (await overview()).join() === '59,+24,35,75,4 份,0 份' && await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth && document.activeElement.id === 'metric'));
    await page.press('#btn-range', 'Enter');
    await checkCancelledAppend(page, check, [file(full), batch[0]]);
    await importFiles([file(full), file('{')]);
    check('摘要趋势：折叠面板及无效追加保留筛选，并标明实际下载范围',
      await page.isHidden('#range-panel') && await page.isVisible('#error') && await rows.count() === 4 &&
      (await page.innerText('#range-note')).includes('第 3 至 6 份'));
    const importError = await error();
    await page.evaluate(() => {
      const open = window.open;
      window.open = () => {
        window.open = open;
        return null;
      };
      const create = URL.createObjectURL;
      URL.createObjectURL = () => {
        URL.createObjectURL = create;
        throw new Error('private-fragment-marker');
      };
      const encode = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done) {
        HTMLCanvasElement.prototype.toBlob = encode;
        done(null);
      };
    });
    await page.press('#btn-csv', 'Enter');
    const exportError = await page.innerText('#export-error');
    check('摘要趋势：文件下载失败保留追加提示和键盘焦点',
      /下载失败.*重试/.test(exportError) && await error() === importError && protectedText(await page.content()) &&
      await page.evaluate(() => document.activeElement.id === 'btn-csv'));
    await page.press('#btn-png', 'Enter');
    await page.waitForSelector('#png-error:not(:empty)');
    const pngError = await page.innerText('#png-error');
    check('摘要趋势：保存图表失败独立提示，保留导入和下载错误',
      /图表保存失败/.test(pngError) && await page.innerText('#export-error') === exportError && await error() === importError);
    await page.press('#btn-redact', 'Enter');
    check('摘要趋势：转交受阻分别保留追加、文件下载和图片错误，仍可重试',
      /重试/.test(await page.innerText('#transfer-error')) && await error() === importError &&
      await page.innerText('#export-error') === exportError && await page.innerText('#png-error') === pngError &&
      await page.isVisible('#btn-redact:focus'));
    const csv = (await downloadText(page, '#btn-csv')).trim().split('\r\n').slice(1);
    check('摘要趋势：重试 CSV 成功只清除文件下载错误',
      !await page.textContent('#export-error') && await page.innerText('#png-error') === pngError && await error() === importError);
    const collection = parseSummaryFile(await downloadText(page, '#btn-collection'));
    check('摘要趋势：CSV 和匿名合集只含范围内的有序记录',
      collection?.map((item) => item.counts.api).join() === '35,60,75,59' && csv.length === 4 &&
      csv.every((row, i) => row.split(',')[0] === collection[i].exportedAt && Number(row.split(',')[3]) === collection[i].counts.api));
    const metricCsv = (await downloadText(page, '#btn-metric-csv')).trim().split('\r\n');
    check('摘要趋势：当前指标 CSV 仅按区间编号，保留阈值、状态和区间内的相邻差值',
      metricCsv.join('\n') === [
        '区间序号,最低置信度,报告状态,发现总数,较上一份', '1,低,完整性未知 · 旧版,35,',
        '2,低,不完整,60,25', '3,低,完整,75,15', '4,低,完整,59,-16',
      ].join('\n'));
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：打印仅包含所选记录并隐藏范围控件',
      await page.locator('#points tr:visible').count() === 4 && (await values()).join() === '35,60,75,59' &&
      await paper.isVisible() && (await paper.getAttribute('aria-label')).includes('4 个已知值，最高 75') &&
      await page.innerText('#print-range') === '共 8 份摘要，取第 3 至 6 份。' &&
      await page.isHidden('#range-note') && await page.isHidden('#btn-range'));
    await page.emulateMedia({ media: 'screen' });
    await page.press('#btn-range', 'Enter');
    await page.press('#btn-range-clear', 'Enter');
    check('摘要趋势：切换范围清除旧图表的错误，保留追加提示',
      !await page.textContent('#png-error') && await error() === importError);
    check('摘要趋势：显示全部后恢复完整序列并聚焦起点', (await values()).join() === amounts.join() &&
      await page.isDisabled('#btn-range-clear') && await page.evaluate(() => document.activeElement.id === 'range-start'));
    await page.selectOption('#metric', 'losses.droppedFiles');
    await page.selectOption('#range-start', '3');
    await page.selectOption('#point-index', '3');
    await rows.first().getByRole('button').press('Enter');
    check('摘要趋势：移除旧版摘要后重算相邻差值并保留键盘焦点',
      await rows.count() === 7 && (await deltas())[2] === '-3' && (await overview()).join() === '0,0,0,3,7 份,0 份' &&
      (await page.innerText('#feedback')).includes('恢复全部时间范围') &&
      await rows.nth(2).getByRole('button').evaluate((el) => document.activeElement === el));
    check('摘要趋势：窄屏显示撤销入口和已移除的序号，操作栏不遮挡焦点', await undo.isVisible() &&
      (await page.innerText('#removed-summary')).includes('第 3 份') && await page.evaluate(() => {
        const bar = document.getElementById('undo-removal').getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth && document.activeElement.getBoundingClientRect().bottom <= bar.top;
      }));
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：打印排除撤销操作和已移除记录', await page.isHidden('#undo-removal') &&
      await page.locator('#points tr:visible').count() === 7 && !(await page.innerText('body')).includes('已移除'));
    await page.emulateMedia({ media: 'screen' });
    await expandMetrics.press('Enter');
    await metrics.getByRole('button', { name: /丢弃文件/ }).press('Enter');
    await importFiles([file('{')]);
    check('摘要趋势：概览选择及追加失败后仍可撤销，移除旧版后缺失数为零',
      await page.isVisible('#error') && await undo.isEnabled() && (await expandMetrics.innerText()).includes('0 项有缺失'));
    await page.selectOption('#range-end', '3');
    await undo.press('Enter');
    check('摘要趋势：键盘撤销恢复原区间、缺失值及行焦点', await undo.isHidden() && await page.isHidden('#error') &&
      await page.inputValue('#range-start') === '3' && await page.inputValue('#range-end') === '8' &&
      (await values()).join() === '—,0,0,0,0,0' && (await page.innerText('#feedback')).includes('已恢复第 3 份') &&
      await rows.first().getByRole('button').evaluate((el) => document.activeElement === el));
    check('摘要趋势：更换区间后撤销仍能定位被移除的未知点',
      await page.inputValue('#point-index') === '3' && await rows.first().getAttribute('aria-current') === 'true' &&
      await page.textContent('#point-detail strong') === '丢弃文件 未知' && await page.isHidden('#point-guide span'));
    await rows.first().getByRole('button').press('Enter');
    await page.selectOption('#point-index', '5');
    await page.selectOption('#metric', 'counts.total');
    await page.keyboard.press('Control+z');
    check('摘要趋势：撤销时保留移除后主动改选的摘要和指标，恢复其原序号',
      await page.inputValue('#point-index') === '6' && await page.textContent('#point-detail strong') === '发现总数 59' &&
      await rows.nth(3).getAttribute('aria-current') === 'true');
    await rows.first().getByRole('button').press('Enter');
    await page.selectOption('#range-end', '3');
    await importFiles([batch[2]]);
    check('摘要趋势：成功追加后明确恢复全部时间范围', await rows.count() === 8 &&
      await undo.isHidden() && await page.isDisabled('#btn-range-clear') && (await page.innerText('#feedback')).includes('恢复全部时间范围'));
    await page.click('#btn-clear');
    await importFiles([sample(4, 6, 900), sample(2, 6, 7), sample(1, 6)]);
    await page.press('#btn-range', 'Enter');
    const times = await page.locator('#points time').allTextContents();
    const options = await page.locator('#range-start option').allTextContents();
    check('摘要趋势：同一秒按毫秒排序，时间与下拉选项保留本地 UTC 偏移',
      (await values()).join() === '1,2,4' && !times[0].includes('.000') && times[1].includes('.007') &&
      times[2].includes('.900') && times.every((time, i) => / UTC[+-]\d{2}:\d{2}$/.test(time) && options[i].endsWith(time)) &&
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：打印保留同秒内不同时间和 UTC 偏移',
      (await page.locator('#points time:visible').allTextContents()).join() === times.join());
    await page.emulateMedia({ media: 'screen' });
    await page.click('#btn-clear');
    await importFiles([batch[0], batch[0]]);
    await expandMetrics.press('Enter');
    check('摘要趋势：指标完全一致时显示空状态', !await choices.count() && (await metrics.innerText()).includes('均保持不变'));
    await page.click('#btn-clear');
    await importFiles([batch[2], batch[2]]);
    await page.selectOption('#point-index', '1');
    await expandMetrics.press('Enter');
    check('摘要趋势：全部未知的三个计数可选择，缺失不会记作变化',
      (await expandMetrics.innerText()).includes('0 项变化 · 3 项有缺失') &&
      await metrics.getByRole('button', { name: /全部未知.*缺 2 份/ }).count() === 3);
    await metrics.getByRole('button', { name: /丢弃文件/ }).press('Enter');
    check('摘要趋势：全部未知时隐藏折线图，极值及差值均保留空缺',
      await chartsCleared() && await page.isHidden('#btn-range') &&
      (await values()).join() === '—,—' && (await overview()).join() === '—,—,—,—,0 份,2 份');
    await page.selectOption('#metric', 'counts.ip');
    check('摘要趋势：同一时刻的零值保留', await chart.isVisible() &&
      await page.inputValue('#point-index') === '1' &&
      (await chart.getAttribute('aria-label')).includes('最高 0') && (await values()).join() === '0,0' &&
      (await overview()).join() === '0,0,0,0,2 份,0 份');
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：同一时刻的零值可打印，使用紧凑的零基线图',
      await paper.isVisible() && await paper.evaluate((canvas) => canvas.width > canvas.height * 10));
    await page.emulateMedia({ media: 'screen' });
    await importFiles([sample(42, 2)]);
    await page.press('#btn-range', 'Enter');
    await page.selectOption('#range-start', '2');
    await page.selectOption('#metric', 'counts.total');
    check('摘要趋势：同一时刻的记录按原序号选取和标注',
      (await values()).join() === '35,42' && (await page.locator('#points .ordinal').allTextContents()).join() === '2 · ,3 · ' &&
      await page.locator('#range-start option').evaluateAll((options) => new Set(options.map((o) => o.text)).size === 3));
    await chart.click({ position: { x: 80, y: 12 } });
    check('摘要趋势：点击同一时刻的最高点定位第 3 份', await page.inputValue('#point-index') === '3' &&
      await page.textContent('#point-detail strong') === '发现总数 42');
    await page.press('#point-index', 'ArrowLeft');
    check('摘要趋势：同一时刻可以用键盘逐个查看，序号限制在选区内',
      await page.inputValue('#point-index') === '2' && await page.locator('#point-index option').count() === 2 &&
      await page.textContent('#point-detail strong') === '发现总数 35' &&
      (await page.innerText('#point-detail')).includes('区间首份'));
    await rows.first().getByRole('button').press('Enter');
    await page.keyboard.press('Control+z');
    check('摘要趋势：快捷键按原序号插回同一时刻的记录，恢复折叠前的范围控件',
      (await values()).join() === '35,42' && await page.isVisible('#range-panel') &&
      await page.inputValue('#range-start') === '2' && await undo.isHidden() &&
      await page.inputValue('#point-index') === '2' && await page.textContent('#point-detail strong') === '发现总数 35');
    await rows.last().getByRole('button').press('Enter');
    await page.click('#btn-clear');
    await page.keyboard.press('Control+z');
    check('摘要趋势：清空后画布和标签均已擦除，旧记录无法撤销',
      await undo.isHidden() && !await rows.count() && !await page.textContent('#removed-summary') &&
      await page.locator('#range-start option, #range-end option').count() === 0 && !await page.textContent('#range-note') &&
      !await page.inputValue('#filter-threshold') && !await page.inputValue('#filter-completeness') &&
      !await page.locator('#point-index option').count() && !await page.textContent('#point-detail') &&
      await chartsCleared() && await metricsCleared());
    await importFiles(batch.slice(0, 2));
    await rows.first().getByRole('button').click();
    check('摘要趋势：仅剩一份时保留计数并隐藏折线图及区间统计',
      await rows.count() === 1 && await chartsCleared() && await metricsCleared() && !(await overview()).length &&
      (await page.innerText('#feedback')).includes('再追加一份') && await page.isDisabled('#btn-metric-csv'));
    await page.emulateMedia({ media: 'print' });
    check('摘要趋势：移除到单份时停用打印，直接打印也隐藏内容',
      await page.isDisabled('#btn-print') && await page.isHidden('body'));
    await page.emulateMedia({ media: 'screen' });
    await rows.first().getByRole('button').press('Enter');
    check('摘要趋势：移除最后一份聚焦撤销按钮，仍可主动清空', await page.isHidden('#timeline') &&
      await page.isEnabled('#btn-clear') && await undo.evaluate((el) => document.activeElement === el));
    await page.keyboard.press('Enter');
    await page.keyboard.press('Meta+z');
    check('摘要趋势：连续移除只允许撤销一次', (await values()).join() === '47' && await undo.isHidden() &&
      await rows.first().getByRole('button').evaluate((el) => document.activeElement === el));
    await page.waitForSelector('#btn-pick:visible');
    const [append] = await Promise.all([page.waitForEvent('filechooser'), page.press('#btn-pick', 'Enter')]);
    await append.setFiles(Array.from({ length: 29 }, (_, i) => sample(i === 28 ? Number.MAX_SAFE_INTEGER : i + 1, i + 2)));
    await rows.nth(29).waitFor();
    check('摘要趋势：追加至 30 份时停用导入，焦点转向指标选择', await rows.count() === 30 &&
      await page.isDisabled('#btn-pick') && await page.evaluate(() => document.activeElement.id === 'metric'));
    check('摘要趋势：320px 下完整显示最大安全整数及差值', (await values()).at(-1) === String(Number.MAX_SAFE_INTEGER) &&
      (await deltas()).at(-1) === '+' + (Number.MAX_SAFE_INTEGER - 28) && await page.evaluate(() =>
        document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('#points tr:last-child :is(.value, .delta)')].every((el) => el.scrollWidth <= el.clientWidth)));
    await expandMetrics.focus();
    await page.locator('#point-index').evaluate((el) => el.scrollIntoView({ block: 'end' }));
    await page.keyboard.press('Tab');
    await page.keyboard.press('End');
    check('摘要趋势：键盘进入逐点查看时换行的数值和差值随选框一起可见',
      await page.inputValue('#point-index') === '30' && await page.locator('#point-reader').evaluate((el) =>
        document.activeElement.id === 'point-index' && el.getBoundingClientRect().bottom <= innerHeight + 1 &&
        el.innerText.includes('+9007199254740963')));
    await page.keyboard.press('Home');
    const peak = await chart.evaluate((canvas) => {
      canvas.scrollIntoView({ block: 'end' });
      const rect = canvas.getBoundingClientRect();
      return { x: rect.right - 6, y: rect.top + 12, scrollY };
    });
    await page.mouse.move(peak.x, peak.y);
    check('摘要趋势：鼠标移到峰值可更新读数，页面保持原滚动位置',
      await page.inputValue('#point-index') === '30' && await page.evaluate(() => scrollY) === peak.scrollY);
    check('摘要趋势：当前指标 CSV 完整保留 16 位整数和差值',
      (await downloadText(page, '#btn-metric-csv')).trim().endsWith('30,低,完整,9007199254740991,9007199254740963'));
    await expandMetrics.press('Enter');
    check('摘要趋势：窄屏概览完整显示最大安全整数，数字不重叠',
      (await metrics.innerText()).includes(String(Number.MAX_SAFE_INTEGER)) && await metrics.evaluate((panel) =>
        document.documentElement.scrollWidth <= innerWidth &&
        [...panel.querySelectorAll('button, button span')].every((el) => el.scrollWidth <= el.clientWidth)));
    await page.emulateMedia({ media: null });
    const multiPage = (await page.pdf({ format: 'A4' })).toString('latin1');
    check('摘要趋势：30 份记录跨页打印，图表和最大安全整数峰值同步更新',
      multiPage.match(/\/Type\s*\/Page\b/g)?.length > 1 && multiPage.includes('/Width ' + width) &&
      (await paper.getAttribute('aria-label')).includes('最高 ' + Number.MAX_SAFE_INTEGER));
    await page.click('#btn-clear');
    check('摘要趋势：清空后移除记录并归还焦点', !await rows.count() && await page.isEnabled('#btn-pick') &&
      await page.evaluate(() => document.activeElement.id === 'btn-pick'));
    await checkHiddenTime(page, importFiles, check, shots);

    // 阻塞第一份的读取，确认用户清空后，迟到的整批结果不会重新显示。
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function () {
        FileReader.prototype.readAsArrayBuffer = read;
        const { onload, onerror } = this;
        window.finishRead = () => {
          onload.call(this);
          onerror.call(this);
        };
      };
    });
    await page.setInputFiles('#files', batch.slice(0, 2));
    await page.click('#btn-clear');
    await page.evaluate(() => window.finishRead());
    await importFiles(batch.slice(3, 5));
    check('摘要趋势：清空读取中的文件后只保留最新批次',
      (await values()).join() === '60,75' && await page.isHidden('#btn-cancel-import') && await page.isHidden('#error'));
    await importFiles([batch[5]]);
    await rows.last().getByRole('button').press('Enter');
    await expandMetrics.press('Enter');
    await page.check('#hide-time');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await page.press('#btn-pick', 'Control+z');
    check('摘要趋势：离开清空、处理全程无网络访问，页面和日志省略文件名与来源',
      !await page.isChecked('#hide-time') && !await rows.count() && await undo.isHidden() && await metricsCleared() &&
      await page.isHidden('#timeline') && requests.every((url) => workerModules.has(url)) && !logs.length &&
      protectedText(await page.content() + page.url()) && await page.getAttribute('#btn-sessions', 'href') === '../sessions/sessions.html');
  } finally {
    await page.close();
  }
}

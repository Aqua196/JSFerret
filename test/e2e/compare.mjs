import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { anonymizeReport, MAX_REPORT_BYTES } from '../../src/core/anonymize.js';
import { exportSummaryCollection, exportSummaryFile, SUMMARY_MAX_BYTES } from '../../src/core/summary.js';

async function captureComparison(page, destination, width) {
  // 用一个完整视口拍摄，避免分段截图时在底部重复页头。
  await page.setViewportSize({ width, height: 2400 });
  const height = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  await page.screenshot({ path: destination, clip: { x: 0, y: 0, width, height } });
}

async function delayFiles(page, files, selector = '#file-pair') {
  // 双选逐份处理。只拦截第一份，后续导入按正常时序完成。
  await page.evaluate(() => {
    const OriginalWorker = window.Worker;
    window.Worker = class extends OriginalWorker {
      postMessage(...args) {
        window.Worker = OriginalWorker;
        this.postMessage = super.postMessage;
        window.finishReads = () => {
          delete window.finishReads;
          if (this.stopped) this.dispatchEvent(new MessageEvent('message', { data: { error: 'processing' } }));
          else super.postMessage(...args);
          return !!this.stopped;
        };
      }
      terminate() {
        this.stopped = true;
        super.terminate();
      }
    };
  });
  await page.setInputFiles(selector, files);
  await page.waitForFunction(() => !!window.finishReads);
}

export async function checkComparison({ context, popup, original, report, shots, check, protectedText }) {
  await popup.click('#tab-api');
  await popup.selectOption('#min-conf', 'high');
  await popup.click('#btn-export');
  const [download] = await Promise.all([popup.waitForEvent('download'), popup.click('[data-export="summary"]')]);
  const next = await readFile(await download.path(), 'utf8');
  const delta = JSON.parse(next).counts.api - JSON.parse(original).counts.api;
  const [page] = await Promise.all([context.waitForEvent('page'), popup.click('#btn-sessions')]);
  await page.waitForSelector('.expires time');
  check('会话管理：正在保留的报告有具体清理时间', !!await page.locator('.expires time').first().getAttribute('datetime'));
  await page.click('#btn-compare');
  await page.waitForSelector('#pick-a');
  const requests = [];
  const workerModules = new Set([
    'redact/worker.js', 'core/anonymize.js', 'core/summary.js', 'core/findings.js', 'core/json-limits.js',
  ].map((name) => new URL('../' + name, page.url()).href));
  page.on('request', (request) => {
    if (request.method() !== 'GET' || !workerModules.has(request.url())) requests.push(request.url());
  });
  const file = (text) => ({ name: 'private-query-marker.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  const savePair = async (source = page) => {
    const [download] = await Promise.all([source.waitForEvent('download'), source.press('#btn-collection', 'Enter')]);
    return { filename: download.suggestedFilename(), text: await readFile(await download.path(), 'utf8') };
  };
  const savedPairMatches = async (a, b) => {
    const { filename, text } = await savePair();
    return filename === 'jsferret-collection.json' && text === exportSummaryCollection([a, b]) && protectedText(text);
  };
  const currentCsv = page.getByRole('button', { name: '下载当前对比 CSV（无时间）' });
  const datedDownloads = async () =>
    await page.getByRole('button', { name: /下载全部指标 CSV\s*（含 UTC 时间）/ }).isVisible() &&
    await page.getByRole('button', { name: /保存匿名合集 JSON\s*（含 UTC 时间）/ }).isVisible() &&
    await currentCsv.isVisible();
  const undatedDownloads = async () =>
    await page.getByRole('button', { name: /下载全部指标 CSV\s*（无时间）/ }).isVisible() &&
    await page.getByRole('button', { name: /保存序列 JSON\s*（无时间）/ }).isVisible() &&
    await currentCsv.isVisible();
  const saveCurrent = async () => {
    const [download] = await Promise.all([page.waitForEvent('download'), currentCsv.press('Enter')]);
    const text = await readFile(await download.path(), 'utf8');
    return { filename: download.suggestedFilename(), text, rows: text.trimEnd().split('\r\n') };
  };
  const converted = anonymizeReport(report);
  const noDetails = (text) => protectedText(text) && !text.includes('localhost') && !text.includes('/api/');
  const organize = page.locator('#save-pair #btn-redact');
  const transferred = async (expected, hidden = false) => {
    const [target] = await Promise.all([page.waitForEvent('popup'), organize.press('Enter')]);
    try {
      await target.waitForSelector('#result:visible, #error:not(:empty)');
      if (await target.isHidden('#result')) return false;
      const { filename, text } = await savePair(target);
      return target.url() === new URL('../redact/redact.html', page.url()).href &&
        await target.evaluate(() => !window.opener && !history.state) &&
        await target.locator('#summary option').count() === 2 && await target.inputValue('#summary') === '0' &&
        await target.isChecked('#hide-time') === hidden && await target.isDisabled('#hide-time') === hidden &&
        (!hidden || !await target.locator('time, [datetime]').count()) &&
        filename === (hidden ? 'jsferret-sequence.json' : 'jsferret-collection.json') &&
        text === expected && noDetails(text + await target.content());
    } finally {
      await target.close();
    }
  };
  const convertedCount = async (count) => await page.isVisible('#feedback') &&
    (await page.innerText('#feedback')).includes(`脱敏 ${count} 份完整报告`);
  await page.setInputFiles('#file-a', file(report.padEnd(SUMMARY_MAX_BYTES + 1)));
  await page.waitForSelector('#meta-a time');
  check('摘要对比：单侧直接脱敏超过 32 KiB 的完整报告，页面省略文件名和原文',
    await page.isHidden('#comparison') && await convertedCount(1) && !await page.textContent('#error-a') &&
    await page.getAttribute('#meta-a time', 'datetime') === converted.exportedAt &&
    !await page.inputValue('#file-a') && noDetails(await page.content()));
  await page.setInputFiles('#file-b', file(next));
  await page.waitForSelector('#comparison');
  check('摘要对比：完整报告与摘要混合比较，导出仅保留匿名统计',
    await savedPairMatches(converted, JSON.parse(next)) && noDetails(await page.content()));
  await page.click('#btn-clear');
  await page.setInputFiles('#file-a', file(original));
  await page.waitForSelector('#meta-a time');
  await page.setInputFiles('#file-pair', file(next));
  await page.waitForSelector('#error-pair:not(:empty)');
  check('同时导入：只选单份摘要时提示单侧导入并保留基准',
    /只有一份摘要.*单独导入.*已保留原摘要/.test(await page.innerText('#error-pair')) &&
    await page.getAttribute('#meta-a time', 'datetime') === JSON.parse(original).exportedAt &&
    !await page.textContent('#meta-b') && await page.isHidden('#comparison'));
  check('摘要对比：单份摘要时隐藏整理入口并禁用保存合集',
    await organize.isHidden() && await page.isHidden('#btn-collection') && await page.isDisabled('#btn-collection'));
  await page.emulateMedia({ media: 'print' });
  check('摘要对比：单份摘要无法打印，浏览器直接打印也隐藏内容',
    await page.isDisabled('#btn-print') && await page.isHidden('body'));
  await page.emulateMedia({ media: 'screen' });
  await page.setInputFiles('#file-b', file(next));
  await page.waitForSelector('#comparison');
  const value = () => page.textContent('[data-metric="counts.api"] .delta');
  check('摘要对比：读取两份真实导出，按 B 减 A 显示计数差值', delta !== 0 && Number(await value()) === delta);
  check('摘要对比：全部指标 CSV 和合集 JSON 提示含 UTC 时间，当前对比 CSV 提示无时间', await datedDownloads());
  check('摘要对比：键盘保存两份独立摘要，保留原始导出时间和计数',
    await savedPairMatches(JSON.parse(original), JSON.parse(next)));
  const warnings = await page.textContent('#warnings');
  check('摘要对比：提示阈值不一致与报告缺失', warnings.includes('置信度不同') && warnings.includes('不完整'));
  await captureComparison(page, path.join(shots, 'compare.png'), 1000);
  await page.click('#btn-swap');
  check('摘要对比：交换顺序后差值反转', Number(await value()) === -delta);
  await page.emulateMedia({ colorScheme: 'dark' });
  await captureComparison(page, path.join(shots, 'compare-dark.png'), 320);
  await page.setViewportSize({ width: 280, height: 640 });
  check('摘要对比：280 像素宽时导出按钮与时间说明完整可见',
    await page.evaluate(() => ['btn-csv', 'btn-print', 'btn-collection'].every((id) => {
      const button = document.getElementById(id);
      return button.scrollWidth <= button.clientWidth;
    })));
  check('摘要对比：280 像素宽时两种当前对比下载并排显示，文字完整',
    await page.locator('.current-exports').evaluate((group) => {
      const [csv, html] = group.querySelectorAll('button');
      return document.documentElement.scrollWidth <= innerWidth && csv.offsetTop === html.offsetTop &&
        csv.scrollWidth <= csv.clientWidth && html.scrollWidth <= html.clientWidth;
    }));
  await page.setViewportSize({ width: 320, height: 740 });
  check('摘要对比：窄屏布局可读，文件比较在本地完成', !requests.length &&
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // 打印对话框会占用 Chromium 的打印通道，键盘入口与下方的实际 PDF 渲染分开验证。
  await page.evaluate(() => {
    window.printCalls = 0;
    window.print = () => { window.printCalls++; };
  });
  await page.press('#btn-print', 'Enter');
  check('摘要对比：键盘调用一次原生打印入口', await page.evaluate(() => window.printCalls === 1));
  await page.emulateMedia({ media: 'print', colorScheme: 'dark' });
  const printed = await page.innerText('body');
  const pdf = await page.pdf({ format: 'A4' });
  check('摘要对比：浅色打印保留顺序、阈值警告与四组计数，隐藏操作和导入来源',
    pdf.subarray(0, 5).toString() === '%PDF-' && await page.evaluate(() => getComputedStyle(document.body).colorScheme === 'light') &&
    ['基准 A', '对比 B', '置信度不同', '不完整', '差值为 B − A'].every((text) => printed.includes(text)) &&
    await page.locator('#tables table:visible').count() === 4 && Number(await value()) === -delta &&
    !await page.locator('button:visible, a:visible').count() && !printed.includes('localhost') && protectedText(printed));
  await page.emulateMedia({ media: 'screen' });
  await page.setInputFiles('#file-a', file(next.padEnd(SUMMARY_MAX_BYTES + 1)));
  await page.waitForSelector('#error-a:not(:empty)');
  check('摘要对比：超限文件保留有效对比，明确提示仍是原摘要', await page.isVisible('#comparison') &&
    await page.isEnabled('#btn-print') && Number(await value()) === -delta &&
    /32 KiB.*已保留原摘要/.test(await page.textContent('#error-a')) &&
    !await page.textContent('#feedback') && !await page.inputValue('#file-a') && await page.isVisible('#meta-b time'));
  await page.setInputFiles('#file-a', file(next.padEnd(SUMMARY_MAX_BYTES)));
  await page.waitForSelector('#comparison');
  await page.click('#btn-clear');
  check('摘要对比：清空后移除内容并恢复键盘焦点', await page.isHidden('#comparison') &&
    await page.isDisabled('#btn-print') && !await page.locator('#tables tr').count() &&
    await page.isVisible('#pair-guide[open]') &&
    await page.evaluate(() => document.activeElement.id === 'pick-a'));

  const first = { ...JSON.parse(original), exportedAt: '2026-01-01T12:00:00.000Z' };
  const middle = { ...JSON.parse(next), exportedAt: '2026-02-02T12:00:00.000Z' };
  const last = { ...middle, exportedAt: '2026-03-03T12:00:00.000Z' };
  const collection = exportSummaryCollection([last, first, middle]);
  const selected = (side) => page.getAttribute('#meta-' + side + ' time', 'datetime');
  const full = (exportedAt) => JSON.stringify({ ...JSON.parse(report), exportedAt });
  const earlierReport = full(first.exportedAt);
  const laterReport = full(last.exportedAt);
  await page.setInputFiles('#file-pair', [file(laterReport), file(earlierReport)]);
  await page.waitForSelector('#comparison');
  check('同时导入：两份完整报告按时间排序，只保存转换后的摘要',
    await convertedCount(2) && await savedPairMatches(anonymizeReport(earlierReport), anonymizeReport(laterReport)) &&
    !await page.inputValue('#file-pair') && noDetails(await page.content()));
  await page.check('#changes-only');
  await page.setInputFiles('#file-pair', [file(earlierReport), file(Buffer.alloc(MAX_REPORT_BYTES + 1))]);
  await page.waitForSelector('#error-pair:not(:empty)');
  check('同时导入：第二份超过 16 MiB 保留旧对比和筛选，不显示成功提示',
    /第 2 个文件.*16 MiB.*已保留原摘要/.test(await page.innerText('#error-pair')) &&
    !await page.textContent('#feedback') && await page.isChecked('#changes-only') &&
    await selected('a') === first.exportedAt && await selected('b') === last.exportedAt && noDetails(await page.content()));
  await page.setInputFiles('#file-pair', [file(laterReport), file(exportSummaryFile([first], { hideTime: true }))]);
  await page.waitForSelector('#comparison');
  check('同时导入：完整报告加无时间序列沿用选择顺序，自动省略双方时间',
    await convertedCount(1) && await undatedDownloads() && await page.isDisabled('#hide-time') &&
    !await page.locator('time, [datetime]').count() && noDetails(await page.content()) &&
    (await savePair()).text === exportSummaryFile([anonymizeReport(laterReport), first], { hideTime: true }));
  await delayFiles(page, [file(earlierReport)], '#file-a');
  await page.setInputFiles('#file-a', file(laterReport));
  await page.waitForSelector('#comparison');
  check('摘要对比：同侧重新选择时终止旧文件的脱敏，迟到消息不影响新结果',
    await page.evaluate(() => window.finishReads()) && await convertedCount(1) && !await page.textContent('#error-a') &&
    (await savePair()).text === exportSummaryFile([anonymizeReport(laterReport), first], { hideTime: true }));
  await delayFiles(page, [file(laterReport)], '#file-b');
  await page.setInputFiles('#file-pair', [file(earlierReport), file(JSON.stringify(middle))]);
  await page.waitForSelector('#comparison');
  check('摘要对比：整组导入打断单侧读取，保留隐藏选择和按时间排序的匿名统计',
    await page.evaluate(() => window.finishReads()) && await convertedCount(1) && !await page.textContent('#error-b') &&
    (await savePair()).text === exportSummaryFile([anonymizeReport(earlierReport), middle], { hideTime: true }));
  await page.click('#btn-clear');
  await delayFiles(page, [file(collection)], '#file-b');
  await page.setInputFiles('#file-a', file('{'));
  await page.waitForSelector('#error-a:not(:empty)');
  await page.evaluate(() => window.finishReads());
  await page.waitForSelector('#meta-b time');
  check('摘要对比：并行导入时 B 侧合集保留 A 侧读取失败提示，等待重新选择基准',
    await page.isHidden('#comparison') && !await page.textContent('#meta-a') &&
    (await page.innerText('#error-a')).includes('格式不符') && await selected('b') === last.exportedAt &&
    await page.isDisabled('#btn-csv'));
  await page.click('#btn-clear');
  const [fromA] = await Promise.all([page.waitForEvent('filechooser'), page.press('#pick-a', 'Enter')]);
  await fromA.setFiles(file(collection));
  await page.waitForSelector('#collection-b');
  check('摘要合集：键盘导入直达差值，替换范围常驻，排序规则可以展开',
    await page.isVisible('#changes-only:focus') && await page.isHidden('#pair-guide p') &&
    (await page.innerText('#pair-hint')).includes('替换 A、B'));
  await page.press('#pair-hint', 'Enter');
  check('摘要合集：使用键盘查看文件大小与排序规则',
    await page.isVisible('#pair-guide[open]') && /16 MiB.*32 KiB/.test(await page.innerText('#pair-guide')));
  check('摘要合集：空白页导入一份合集后对比最早和最新两项，窄屏无溢出',
    await selected('a') === first.exportedAt && await selected('b') === last.exportedAt &&
    await page.locator('.source option').count() === 6 && Number(await value()) === delta &&
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const filter = page.getByRole('checkbox', { name: '仅看变化' });
  const metrics = page.locator('#tables tbody tr');
  const total = await metrics.count();
  const changed = await page.locator('#tables .changed').count();
  await filter.press('Space');
  check('摘要对比：空格键只显示有变化的指标，更新统计并保留焦点',
    await filter.isChecked() && changed > 0 && changed < total && await metrics.count() === changed &&
    (await page.textContent('#change-summary')).includes(`${changed} 项有变化`) &&
    await page.evaluate(() => document.activeElement.id === 'changes-only' && document.documentElement.scrollWidth <= innerWidth));
  await page.selectOption('#collection-b', '0');
  const empty = await saveCurrent();
  check('摘要对比：相同摘要显示无变化提示并收起所有空表',
    await filter.isChecked() && !await page.locator('#tables table').count() &&
    (await page.textContent('#change-summary')).includes('均无变化'));
  check('当前对比 CSV：空筛选只包含表头、阈值和报告状态',
    empty.rows.length === 3 && empty.rows[1].startsWith('摘要,最低置信度,') && empty.rows[2].startsWith('摘要,报告状态,'));
  await page.selectOption('#collection-b', '1');
  await page.click('#btn-swap');
  check('摘要合集：切换和交换时两侧选择独立，差值随之更新',
    await selected('a') === middle.exportedAt && await selected('b') === first.exportedAt &&
    await page.inputValue('#collection-a') === '1' && Number(await value()) === -delta &&
    await filter.isChecked() && await metrics.count() === changed);
  check('整理 A、B：键盘打开新标签，按交换后的顺序交接两份完整统计，保留原页筛选',
    await organize.isVisible() && (await organize.innerText()).includes('整理 A、B') &&
    await transferred(exportSummaryCollection([middle, first])) && await filter.isChecked() && await metrics.count() === changed);
  await page.setInputFiles('#file-b', file('{'));
  await page.waitForSelector('#error-b:not(:empty)');
  check('摘要对比：替换失败保留原来的合集选项、筛选和可下载差值',
    await selected('a') === middle.exportedAt && await selected('b') === first.exportedAt &&
    await page.inputValue('#collection-a') === '1' && await page.inputValue('#collection-b') === '0' &&
    (await page.textContent('#error-b')).includes('格式不符') &&
    await filter.isChecked() && await metrics.count() === changed && await page.isEnabled('#btn-csv'));
  await page.press('#btn-swap', 'Enter');
  check('摘要对比：交换后清除先前的导入错误，保留筛选并反转差值',
    !await page.textContent('#error-a') && !await page.textContent('#error-b') &&
    await selected('a') === first.exportedAt && await selected('b') === middle.exportedAt &&
    await filter.isChecked() && Number(await value()) === delta);
  await page.press('#btn-swap', 'Enter');
  const pair = [file(JSON.stringify(last)), file(JSON.stringify(first))];
  await page.setInputFiles('#file-pair', [pair[0], file(collection)]);
  await page.waitForSelector('#error-pair:not(:empty)');
  const pairError = await page.textContent('#error-pair');
  check('同时导入：指出合集所在位置和单独导入方法，保留两侧原选项、差值和筛选',
    await page.inputValue('#collection-a') === '1' && await page.inputValue('#collection-b') === '0' &&
    await filter.isChecked() && Number(await value()) === -delta && await page.isEnabled('#btn-csv') &&
    ['第 2 个文件', '合集', '单独导入', '已保留原摘要'].every((word) => pairError.includes(word)) &&
    protectedText(await page.content()));
  check('摘要对比：交换和筛选后按 A、B 顺序仅保存当前两份摘要', await savedPairMatches(middle, first));
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#btn-csv')]);
  const contents = await readFile(await csv.path(), 'utf8');
  await filter.press('Tab');
  check('当前对比 CSV：键盘从筛选直接进入下载，读屏关联筛选结果',
    await page.isVisible('#btn-current-csv:focus') && await currentCsv.getAttribute('aria-describedby') === 'change-summary');
  const current = await saveCurrent();
  const allRows = contents.trimEnd().split('\r\n');
  check('当前对比 CSV：跟随交换和筛选，保留报告状态及阈值，始终省略时间',
    current.filename === 'jsferret-compare-current.csv' && current.rows.length === changed + 3 &&
    current.rows.join('\r\n') === allRows.filter((row, index) => index !== 1 && !row.endsWith(',0')).join('\r\n') &&
    !/导出时间|UTC|2026[-/]/.test(current.text) && protectedText(current.text));
  await page.emulateMedia({ media: 'print' });
  check('摘要对比：筛选后 CSV 仍含全部指标，打印保留筛选范围及变化项',
    (await page.textContent('#btn-csv')).includes('全部指标') && contents.trimEnd().split('\r\n').length === total + 4 &&
    await page.locator('#tables tbody tr:visible').count() === changed && !await page.locator('#changes-only:visible').count() &&
    (await page.innerText('#change-summary')).includes(`已隐藏 ${total - changed} 项`));
  check('摘要合集：CSV 和打印只包含当前两项', contents.includes(middle.exportedAt + ',' + first.exportedAt) &&
    !contents.includes(last.exportedAt) && protectedText(contents) && !await page.locator('select:visible').count() &&
    await page.locator('.source time:visible').count() === 2 &&
    (await page.innerText('#meta-a')).includes('第 2 / 3 份') && (await page.innerText('#meta-b')).includes('第 1 / 3 份'));
  await page.emulateMedia({ media: 'screen' });
  const hideTime = page.getByRole('checkbox', { name: '隐藏导出时间' });
  await hideTime.press('Space');
  check('摘要对比：手动隐藏时间后两种 CSV 和序列 JSON 均提示无时间', await undatedDownloads());
  const sources = page.locator('.sources');
  check('摘要对比：隐藏导出时间后页面、选项和辅助文字仅保留编号及统计',
    await hideTime.isChecked() && await page.isEnabled('#btn-collection') && await page.isVisible('#btn-collection') &&
    (await page.innerText('#btn-collection')).includes('无时间') &&
    !await page.locator('time, [datetime]').count() && !/2026[-/]|UTC/.test(await sources.ariaSnapshot()) &&
    (await sources.locator('option').allTextContents()).every((text) => /^第 [123] \/ 3 份$/.test(text)) &&
    await page.textContent('#error-pair') === pairError && await filter.isChecked() && Number(await value()) === -delta &&
    await page.evaluate(() => document.activeElement.id === 'hide-time' && document.documentElement.scrollWidth <= innerWidth));
  const [privateCsv] = await Promise.all([page.waitForEvent('download'), page.click('#btn-csv')]);
  const withoutTime = await readFile(await privateCsv.path(), 'utf8');
  check('摘要对比：隐藏时间的 CSV 只省去导出时间行，保留完整指标',
    withoutTime === contents.split('\r\n').filter((row) => !row.startsWith('摘要,导出时间')).join('\r\n') &&
    !withoutTime.includes('UTC') && !withoutTime.includes(first.exportedAt) && protectedText(withoutTime));
  const sequence = await savePair();
  check('摘要对比：隐藏时间后按当前 A、B 顺序保存两份统计，JSON 省去时间字段',
    sequence.filename === 'jsferret-sequence.json' && !sequence.text.includes('exportedAt') &&
    sequence.text === exportSummaryFile([middle, first], { hideTime: true }) && protectedText(sequence.text));
  check('整理 A、B：手动隐藏时间后交接无时间序列，接收页锁定时间隐藏',
    await transferred(sequence.text, true));
  await page.selectOption('#collection-a', '2');
  await page.click('#btn-swap');
  await page.emulateMedia({ media: 'print' });
  const privatePrint = await page.innerText('body');
  check('摘要对比：隐藏时间后可改选和交换，打印保留对应编号和筛选',
    !/2026[-/]|UTC|隐藏导出时间/.test(privatePrint) && (await page.innerText('#meta-a')).includes('第 1 / 3 份') &&
    (await page.innerText('#meta-b')).includes('第 3 / 3 份') && Number(await value()) === delta &&
    await page.locator('#tables tbody tr:visible').count() === changed);
  await page.emulateMedia({ media: 'screen' });
  await page.setInputFiles('#file-b', file(original));
  await page.waitForSelector('#comparison');
  check('摘要对比：替换文件后仍隐藏时间并可保存无时间序列',
    await hideTime.isChecked() && !await page.locator('time').count() && await page.isEnabled('#btn-collection') &&
    (await page.innerText('#btn-collection')).includes('无时间'));
  await hideTime.uncheck();
  await page.waitForSelector('#meta-b time');
  check('摘要对比：恢复显示后取回原始时间，更换文件时恢复全部指标',
    await selected('a') === first.exportedAt && await selected('b') === JSON.parse(original).exportedAt &&
    await page.isEnabled('#btn-collection') && !await filter.isChecked() && await metrics.count() === total);
  await page.setInputFiles('#file-a', file(collection));
  await page.waitForSelector('#collection-a:enabled');
  check('摘要合集：替换单侧后保留另一侧已有的单份摘要',
    await selected('b') === JSON.parse(original).exportedAt && !await page.locator('#collection-b option').count());
  const legacy = { ...first, version: 0, incomplete: true, frozen: null, slim: null,
    truncatedFiles: null, droppedFiles: null, droppedFindings: null };
  await page.setInputFiles('#file-b', file(JSON.stringify(legacy)));
  await page.waitForSelector('#meta-b time');
  await filter.press('Space');
  check('摘要对比：筛选时保留旧版缺失项并解释无法比较的原因',
    await page.locator('#tables table').count() === 1 && await metrics.count() === 3 &&
    (await page.locator('#tables .delta').allTextContents()).every((text) => text === '—') &&
    (await page.textContent('#change-summary')).includes('0 项有变化，3 项无法比较') &&
    (await page.textContent('#warnings')).includes('旧版报告缺少部分统计'));
  const missing = await saveCurrent();
  check('当前对比 CSV：保留旧版三项未知计数，差值留空',
    missing.rows.length === 6 && missing.rows[2].includes('旧版') &&
    missing.rows.slice(3).every((row) => row.startsWith('截断与丢弃,') && row.endsWith(',,')));
  await hideTime.check();
  const legacySequence = await savePair();
  await page.click('#btn-clear');
  check('摘要合集：清空时移除所有选项和时间并禁用导出',
    !await page.locator('option, time').count() && await page.isDisabled('#btn-csv') && await page.isDisabled('#btn-print') &&
    !await hideTime.isChecked() && !await page.isChecked('#changes-only') && !await page.textContent('#change-summary'));
  const timeLocked = async () => await hideTime.isChecked() && await hideTime.isDisabled() &&
    await page.isVisible('#undated-hint') && !await page.locator('time, [datetime]').count() &&
    !/1970|2026[-/]|UTC/.test(await sources.ariaSnapshot());
  await page.setInputFiles('#file-b', file(legacySequence.text));
  await page.waitForSelector('#comparison');
  await filter.press('Space');
  check('无时间序列：旧版报告再次导入仍保留三项未知差值',
    await timeLocked() && await metrics.count() === 3 &&
    (await page.locator('#tables .delta').allTextContents()).every((text) => text === '—') &&
    (await page.textContent('#warnings')).includes('旧版报告缺少部分统计'));
  await page.click('#btn-clear');
  await page.setInputFiles('#file-a', file(sequence.text));
  await page.waitForSelector('#comparison');
  check('无时间序列：重新导入保留顺序和差值，整页锁定隐藏时间',
    await timeLocked() && Number(await value()) === -delta &&
    await page.inputValue('#collection-a') === '0' && await page.inputValue('#collection-b') === '1' &&
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.selectOption('#collection-b', '0');
  check('无时间序列：切换编号后按新选择计算和保存', Number(await value()) === 0 &&
    (await savePair()).text === exportSummaryFile([middle, middle], { hideTime: true }));
  await page.click('#btn-clear');
  const single = file(exportSummaryFile([first], { hideTime: true }));
  await delayFiles(page, [pair[0], single]);
  await page.press('#session-a', 'Enter');
  await page.waitForSelector('#session-picker[open]');
  await page.evaluate(() => window.finishReads());
  await page.waitForSelector('#comparison');
  check('混合双选：按文件顺序比较，自动隐藏时间并清除读取期间打开的会话列表',
    await timeLocked() && Number(await value()) === -delta && await page.isHidden('#session-picker') &&
    !await page.locator('.candidate').count() && protectedText(await page.content()));
  await page.click('#btn-swap');
  const mixed = await savePair();
  check('混合双选：交换后两份摘要均省略导出时间',
    await timeLocked() && await undatedDownloads() && mixed.filename === 'jsferret-sequence.json' && !mixed.text.includes('exportedAt') &&
    mixed.text === exportSummaryFile([first, last], { hideTime: true }) && protectedText(mixed.text));
  check('整理 A、B：一侧缺少时间时，交接的两份统计都省略时间', await transferred(mixed.text, true));
  await page.setInputFiles('#file-a', file('{'));
  await page.waitForSelector('#error-a:not(:empty)');
  check('混合双选：替换失败保留隐藏状态和原差值', await timeLocked() && Number(await value()) === delta);
  await page.setInputFiles('#file-a', pair[1]);
  await page.waitForSelector('#comparison');
  check('混合双选：补齐时间后解锁，用户主动取消前仍隐藏导出时间',
    await hideTime.isEnabled() && await hideTime.isChecked() && await undatedDownloads() &&
    !await page.locator('time, #undated-hint').count());
  await hideTime.uncheck();
  check('混合双选：恢复原始时间后仍可保存普通合集',
    await datedDownloads() && await selected('a') === first.exportedAt && await selected('b') === last.exportedAt &&
    await savedPairMatches(first, last));
  await page.setInputFiles('#file-b', single);
  await page.waitForSelector('#comparison');
  check('混合对比：单侧换成无时间摘要也会重新锁定', await timeLocked());
  await page.setInputFiles('#file-a', file(collection));
  await page.waitForSelector('#collection-a');
  check('混合对比：A 侧合集默认选最早一份，选项仅显示编号',
    await timeLocked() && Number(await value()) === 0 && await page.inputValue('#collection-a') === '0' &&
    (await sources.locator('option').allTextContents()).join() === '第 1 / 3 份,第 2 / 3 份,第 3 / 3 份' &&
    (await savePair()).text === exportSummaryFile([first, first], { hideTime: true }));
  const mixedFiles = { a: single, b: file(exportSummaryCollection([last, first])) };
  for (const [ready, later] of [['a', 'b'], ['b', 'a']]) {
    for (const concurrent of [false, true]) {
      await page.click('#btn-clear');
      if (concurrent) await delayFiles(page, [mixedFiles[later]], '#file-' + later);
      await page.setInputFiles('#file-' + ready, mixedFiles[ready]);
      await page.waitForSelector('#meta-' + ready + ' > span:last-child');
      if (concurrent) await page.evaluate(() => window.finishReads());
      else await page.setInputFiles('#file-' + later, mixedFiles[later]);
      await page.waitForSelector('#comparison');
      check(`混合对比：${concurrent ? '并发读取' : '逐侧导入'}且 ${ready.toUpperCase()} 先完成时，B 侧均选最新一份`,
        await timeLocked() && Number(await value()) === delta && await page.inputValue('#collection-b') === '1' &&
        (await savePair()).text === exportSummaryFile([first, last], { hideTime: true }));
    }
  }
  await page.setInputFiles('#file-a', pair[1]);
  await page.waitForSelector('#comparison');
  await hideTime.uncheck();
  check('混合对比：补齐时间并恢复显示后保留合集的时间顺序',
    await selected('b') === last.exportedAt && Number(await value()) === delta);
  // 模拟接收页尚未就绪，核对上一次点击注册的交接监听器已断开。
  const deferTransfer = () => organize.evaluate((link) => {
    const open = window.open;
    const listen = window.addEventListener;
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 10000) window.expireTransfer = callback;
      return schedule(callback, delay, ...args);
    };
    window.open = () => window;
    window.addEventListener = (type, callback, options) => {
      if (type === 'message') window.pendingTransfer = options.signal;
      listen.call(window, type, callback, options);
    };
    try {
      link.click();
      return window.pendingTransfer?.aborted === false;
    } finally {
      window.open = open;
      window.addEventListener = listen;
      window.setTimeout = schedule;
    }
  });
  const cancelled = () => page.evaluate(() => window.pendingTransfer?.aborted === true);
  const beforeRetry = await deferTransfer();
  const retried = await transferred((await savePair()).text);
  await page.evaluate(() => window.expireTransfer());
  check('整理 A、B：先前标签超时不覆盖重试成功的状态',
    beforeRetry && retried && await cancelled() && !await page.textContent('#transfer-error'));
  const beforeSelection = await deferTransfer();
  await page.selectOption('#collection-b', '0');
  check('整理 A、B：改选合集条目时中止原交接', beforeSelection && await cancelled() && !await page.textContent('#error'));
  check('混合对比：选择合集首份对应最早时间', await selected('b') === first.exportedAt && Number(await value()) === 0);
  const beforeClear = await deferTransfer();
  await page.click('#btn-clear');
  check('整理 A、B：清空时中止原交接并移除入口', beforeClear && await cancelled() && await organize.isHidden() &&
    !await page.textContent('#error'));
  check('混合对比：清空时解除限制并重置时间选项', await hideTime.isEnabled() && !await hideTime.isChecked() &&
    await hideTime.getAttribute('aria-describedby') === 'time-hint' && await page.isHidden('#save-pair'));
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.press('#pick-pair', 'Enter')]);
  await chooser.setFiles(pair);
  await page.waitForSelector('#comparison');
  check('同时导入：键盘多选按导出时间排序，文件名和输入控件已清空',
    chooser.isMultiple() && await selected('a') === first.exportedAt && await selected('b') === last.exportedAt &&
    await page.isVisible('#changes-only:focus') &&
    Number(await value()) === delta && !await page.inputValue('#file-pair') && protectedText(await page.content()) &&
    !await page.locator('.source option').count() && !requests.length);
  const sameTime = [file(JSON.stringify({ ...last, exportedAt: first.exportedAt })), pair[1]];
  await page.setInputFiles('#file-pair', sameTime);
  await page.waitForSelector('#comparison');
  check('同时导入：时间相同按文件顺序对比', Number(await value()) === -delta);
  const [group] = await Promise.all([page.waitForEvent('filechooser'), page.press('#pick-pair', 'Enter')]);
  await group.setFiles(file(collection));
  await page.waitForSelector('#collection-b');
  check('同时导入：键盘选择一个合集即可替换两侧，默认按时间对比首尾',
    await page.isVisible('#changes-only:focus') && await sources.locator('option').count() === 6 &&
    await selected('a') === first.exportedAt && await selected('b') === last.exportedAt &&
    Number(await value()) === delta && !await page.inputValue('#file-pair'));
  await page.selectOption('#collection-a', '1');
  await page.selectOption('#collection-b', '0');
  await filter.check();
  await page.setInputFiles('#file-pair', single);
  await page.waitForSelector('#error-pair:not(:empty)');
  check('同时导入：单项无时间序列无法覆盖已独立改选的两侧、筛选或隐私设置',
    await page.inputValue('#collection-a') === '1' && await page.inputValue('#collection-b') === '0' &&
    await filter.isChecked() && !await hideTime.isChecked() && Number(await value()) === -delta &&
    await savedPairMatches(middle, first));
  await page.focus('#pick-b');
  await page.locator('#pair-hint').evaluate((hint, text) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([text], 'private-query-marker.json', { type: 'application/json' }));
    hint.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, exportSummaryFile([last, middle, first], { hideTime: true }));
  await page.waitForSelector('#undated-hint');
  check('同时导入：拖入无时间序列保留文件顺序和原焦点，两侧只显示编号',
    await timeLocked() && await page.inputValue('#collection-a') === '0' && await page.inputValue('#collection-b') === '2' &&
    await page.isVisible('#pick-b:focus') && !await filter.isChecked() && Number(await value()) === -delta &&
    protectedText(await page.content()));
  await delayFiles(page, [file(collection)]);
  check('同时导入：等待新合集时锁定两侧选择和下载',
    await page.isDisabled('#collection-a') && await page.isDisabled('#collection-b') &&
    await organize.isHidden() && await page.isDisabled('#btn-collection') && await page.isDisabled('#btn-current-csv'));
  await page.setInputFiles('#file-pair', sameTime);
  await page.waitForSelector('#comparison');
  check('同时导入：新双选完成后先前合集的迟到结果无法覆盖两侧',
    await page.evaluate(() => window.finishReads()) && !await sources.locator('option').count() &&
    await hideTime.isEnabled() && await hideTime.isChecked() &&
    Number(await value()) === -delta);
  await hideTime.uncheck();
  await delayFiles(page, pair);
  await page.setInputFiles('#file-b', file(JSON.stringify(middle)));
  await page.waitForSelector('#comparison');
  check('同时导入：随后替换单侧时，先前的异步读取不会覆盖任一侧',
    await page.evaluate(() => window.finishReads()) && await selected('b') === middle.exportedAt && Number(await value()) === 0);
  await delayFiles(page, pair);
  check('同时导入：读取期间禁用保存合集', await page.isDisabled('#btn-collection'));
  await page.press('#btn-clear', 'Enter');
  check('同时导入：读取时清空，迟到的结果无法恢复计数',
    await page.evaluate(() => window.finishReads()) && await page.isHidden('#comparison') && !await page.locator('time').count() &&
    await page.isDisabled('#btn-csv') && await page.isDisabled('#btn-collection'));
  const large = (ok, ms) => ({ ...first, exportedAt: `2026-11-01T08:30:00.${ms}Z`, files: { ...first.files, ok } });
  const bigCollection = exportSummaryCollection([large(123456789, 100), large(7000000000000123, 900)]);
  await page.setInputFiles('#file-a', file(bigCollection));
  await page.waitForSelector('#comparison');
  const times = await page.locator('.source time').allTextContents();
  check('摘要对比：同一秒的两份导出可用毫秒和 UTC 偏移分辨',
    times[0].includes('.100') && times[1].includes('.900') && times.every((t) => t.includes('UTC')) &&
    (await page.locator('.source time').allInnerTexts()).every((t) => t.startsWith('UTC')) &&
    (await page.getAttribute('#collection-b option:checked', 'aria-label')).includes('.900 UTC'));
  check('摘要对比：窄屏长整数单行完整显示，保持表格内和页面宽度',
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('#tables td')].every((cell) => cell.scrollWidth <= cell.clientWidth &&
        getComputedStyle(cell).whiteSpace === 'nowrap')) &&
    await page.textContent('[data-metric="files.ok"] .delta') === '+6999999876543334');
  await delayFiles(page, [file(report)], '#file-b');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  check('摘要对比：离开时终止单侧读取并清空结果，只允许加载同扩展的本地转换模块',
    await page.evaluate(() => window.finishReads()) && await page.isHidden('#comparison') &&
    !await page.locator('time, #tables tr').count() && !await page.textContent('#error-b') &&
    noDetails(await page.content()) && !requests.length);
  await page.close();
}

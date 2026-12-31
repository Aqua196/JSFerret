import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exportSummaryCollection, parseSummary, parseSummaryFile } from '../../src/core/summary.js';
import { exportTrendsCSV } from '../../src/shared/report-csv.js';
import { exportReportHTML } from '../../src/shared/report-html.js';

async function dropFile(page, target, text) {
  return page.locator(target).evaluate((element, content) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([content], 'test.json', { type: 'application/json' }));
    const drag = (node, type) => node.dispatchEvent(new DragEvent(type, {
      dataTransfer: transfer, bubbles: true, cancelable: true,
    }));
    // 从外层替换区移到目标，只有最终落点应该高亮并处理文件。
    drag(document.getElementById('source'), 'dragenter');
    drag(element, 'dragenter');
    drag(element, 'dragover');
    const active = [...document.querySelectorAll('.dragging')].map((area) => area.id);
    drag(element, 'drop');
    return active;
  }, text);
}

export async function checkRedaction({ context, popup, report, shots, check, protectedText }) {
  const [page] = await Promise.all([context.waitForEvent('page'), popup.click('#btn-sessions')]);
  const current = JSON.parse(report);
  const marker = 'private-route-marker';
  const safe = (text) => protectedText(text) && !text.includes(marker) && !text.includes('localhost') &&
    !text.includes('/api/') && !text.includes('private-query-marker');
  const file = (text) => ({ name: 'private-query-marker.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  const load = async (text) => {
    await page.setInputFiles('#file', file(text));
    await page.waitForSelector('#result:visible, #error:not(:empty)');
  };
  const save = async () => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-download')]);
    const text = await readFile(await download.path(), 'utf8');
    return { filename: download.suggestedFilename(), text, summary: parseSummary(text) };
  };
  const cleared = () => page.evaluate(() => document.querySelector('#result').hidden &&
    document.querySelector('#import-progress').hidden && !document.querySelector('#file-progress[max]') &&
    !document.querySelector('#tables tr') && !document.querySelector('#meta').textContent &&
    !document.querySelector('#print-batch article') && !document.querySelector('#print-all').checked &&
    !document.querySelector('#organize[open], #organize-list li') && document.querySelector('#organized').hidden &&
    document.querySelector('#btn-download').disabled && document.querySelector('#btn-print').disabled &&
    document.querySelector('#btn-csv').disabled && document.querySelector('#btn-html').disabled &&
    document.querySelector('#btn-trends').hidden &&
    document.querySelector('#btn-csv').textContent === '下载 CSV' &&
    document.querySelector('#btn-download').textContent === '下载摘要 JSON' &&
    document.querySelector('#btn-collection').hidden && !document.querySelector('#summary option') &&
    !document.querySelector('#file').value);
  const openTool = async (tool) => {
    const [target] = await Promise.all([page.waitForEvent('popup'), page.press('#btn-' + tool, 'Enter')]);
    await target.waitForURL('**/src/' + tool + '/' + tool + '.html', { waitUntil: 'domcontentloaded' });
    return target;
  };
  const storage = (target) => target.evaluate(() => JSON.stringify([
    Object.entries(localStorage).sort(), Object.entries(sessionStorage).sort(),
  ]));
  let beforeTransfer;
  const transient = async (target) => safe(await target.content()) && await storage(target) === beforeTransfer &&
    target.evaluate(() => !window.opener && !location.search && !location.hash && !history.state);
  try {
    await page.click('#btn-redact');
    await page.waitForURL('**/src/redact/redact.html', { waitUntil: 'domcontentloaded' });
    beforeTransfer = await storage(page);
    const calls = [];
    const logs = [];
    page.on('request', (request) => calls.push(request.url()));
    page.on('console', (message) => logs.push(message.text()));
    page.on('pageerror', (error) => logs.push(error.message));
    await page.emulateMedia({ media: 'print' });
    check('报告脱敏：选择前通过浏览器快捷键打印也隐藏正文', await page.isHidden('body') && await cleared());
    await page.emulateMedia({ media: 'screen', colorScheme: 'light' });

    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.press('#btn-pick', 'Enter')]);
    await chooser.setFiles(file(report));
    await page.waitForSelector('#result');
    check('报告预览：键盘选择单份文件后直达摘要，保留追加和替换提示',
      await page.isVisible('#result-title:focus') && await page.isHidden('#hint p') &&
      /追加.*替换整批/.test(await page.innerText('#replace-note')));
    await page.press('#replace-note', 'Enter');
    check('报告预览：可用键盘展开文件要求', await page.isVisible('#hint p') &&
      (await page.innerText('#hint p')).includes('16 MiB'));
    const saved = await save();
    check('报告预览：单份 CSV 与摘要 JSON 的下载按钮标明含 UTC 时间',
      await page.getByRole('button', { name: /下载 CSV\s*（含 UTC 时间）/ }).isVisible() &&
      await page.getByRole('button', { name: /下载摘要 JSON\s*（含 UTC 时间）/ }).isVisible());
    check('报告脱敏：完整报告在本地转换，匿名下载保留原时间、阈值、发现和文件计数',
      saved.summary?.version === 1 && saved.summary.exportedAt === current.exportedAt &&
      saved.summary.minConfidence === current.minConfidence && saved.summary.counts.api === current.counts.api &&
      Object.values(saved.summary.files).reduce((a, b) => a + b, 0) === current.files.length &&
      /^jsferret-summary-\d{8}-\d{6}\.json$/.test(saved.filename) && safe(saved.text) &&
      safe(await page.content()) && !await page.inputValue('#file'));
    await page.setViewportSize({ width: 980, height: 920 });

    await load(saved.text);
    const reopened = await save();
    check('报告预览：单份统计摘要可单独打开、打印和下载', reopened.text === saved.text &&
      await page.isEnabled('#btn-print') && await page.isHidden('#preview') && safe(await page.content()));
    const active = await dropFile(page, '#btn-append', exportSummaryCollection([saved.summary, saved.summary]));
    await page.waitForSelector('#summary option:nth-child(3)', { state: 'attached' });
    check('报告预览：拖到追加按钮只追加一次，自动预览新增首份',
      active.join() === 'btn-append' && !await page.locator('.dragging').count() &&
      await page.inputValue('#summary') === '1' && await page.locator('#summary option').count() === 3 &&
      (await page.textContent('#feedback')).includes('已在末尾追加 2 份，共 3 份'));
    await page.emulateMedia({ media: 'print' });
    check('报告预览：同一导出时间的多份摘要单独打印时保留当前序号和时间',
      await page.isHidden('#preview') && (await page.innerText('#meta')).includes('第 2 / 3 份') &&
      await page.getAttribute('#meta time', 'datetime') === saved.summary.exportedAt &&
      (await page.innerText('#meta time')).includes('UTC'));
    await page.emulateMedia({ media: 'screen' });
    check('报告预览：返回屏幕后只在选择器展示带时间摘要的序号',
      await page.inputValue('#summary') === '1' && !(await page.innerText('#meta')).includes('第 2 / 3 份'));
    await page.press('#btn-organize', 'Enter');
    const blocked = await dropFile(page, '#btn-append', saved.text);
    check('报告预览：整理时拖入文件不会改变当前预览或打断对话框',
      !blocked.length && await page.isVisible('#organize') && await page.locator('#summary option').count() === 3);
    await page.keyboard.press('Escape');
    await page.focus('#btn-pick');
    const replacing = await dropFile(page, '#source', saved.text);
    await page.waitForSelector('#result');
    check('报告预览：拖到外层区域会替换整批并保留原焦点', replacing.join() === 'source' &&
      await page.isVisible('#btn-pick:focus') &&
      await page.locator('#summary option').count() === 1 && await page.isHidden('#preview'));
    const [more] = await Promise.all([page.waitForEvent('filechooser'), page.press('#btn-append', 'Enter')]);
    const later = { ...saved.summary, exportedAt: '2030-08-13T10:11:12.345Z' };
    await more.setFiles([file(JSON.stringify(later)), file(report)]);
    await page.waitForSelector('#summary option:nth-child(3)', { state: 'attached' });
    check('报告预览：追加混合输入后自动预览第一份新增摘要',
      await page.inputValue('#summary') === '1' && await page.getAttribute('#meta time', 'datetime') === later.exportedAt &&
      await page.isVisible('#summary:focus') && (await page.textContent('#feedback')).includes('共 3 份') &&
      !await page.inputValue('#append-files') && !await page.isVisible('#btn-restore'));
    await page.check('#print-all');
    await page.press('#hide-time', 'Space');
    check('报告预览：隐藏时间后区分本份与整批下载，CSV 和 JSON 均提示无时间',
      await page.getByRole('button', { name: /下载全部 CSV\s*（无时间）/ }).isVisible() &&
      await page.getByRole('button', { name: /下载本份 JSON\s*（无时间）/ }).isVisible() &&
      await page.getByRole('button', { name: /下载全部 JSON\s*（无时间）/ }).isVisible());
    check('报告预览：切换隐藏时间同步清除选择器、元数据和批量打印中的时间',
      await page.isEnabled('#btn-download') && await page.isEnabled('#btn-collection') &&
      await page.isVisible('#btn-compare') && await page.isVisible('#btn-trends') &&
      await page.isEnabled('#btn-csv') && await page.isChecked('#print-all') &&
      !await page.locator('time, [datetime]').count() && !(await page.content()).includes('2030') &&
      (await page.textContent('#meta')).includes('第 2 / 3 份'));
    await page.emulateMedia({ media: 'print' });
    check('报告预览：隐藏时间时合并打印用序号区分各份',
      await page.locator('#print-batch article:visible').count() === 3 &&
      !(await page.innerText('body')).includes('UTC') && (await page.innerText('body')).includes('第 3 / 3 份'));
    await page.emulateMedia({ media: 'screen' });
    const privateSingle = await save();
    const [privateGroup] = await Promise.all([page.waitForEvent('download'), page.press('#btn-collection', 'Enter')]);
    const privateText = await readFile(await privateGroup.path(), 'utf8');
    check('报告预览：隐藏时间后下载的单份与整批均为无时间序列，文件名省略日期',
      privateSingle.filename === 'jsferret-sequence.json' && privateGroup.suggestedFilename() === privateSingle.filename &&
      !/exportedAt|2030/.test(privateText + privateSingle.text) && safe(privateText + privateSingle.text) &&
      parseSummaryFile(privateSingle.text)?.length === 1 && parseSummaryFile(privateText)?.length === 3);
    for (const [view, result] of [['compare', '#comparison'], ['trends', '#timeline']]) {
      const privatePage = await openTool(view);
      try {
        await privatePage.waitForSelector(result);
        check(`报告预览：${view} 仅收到无时间序列，工具无法重新显示原导出时间`,
          await privatePage.isDisabled('#hide-time') && await privatePage.isChecked('#hide-time') &&
          !await privatePage.locator('time, [datetime]').count() && await transient(privatePage));
      } finally {
        await privatePage.close();
      }
    }
    await page.setInputFiles('#append-files', [file(report), file(marker)]);
    await page.waitForSelector('#btn-restore');
    check('报告预览：追加无效文件时清空打印与下载，允许恢复上一批',
      await cleared() && safe(await page.content()) && (await page.innerText('#btn-restore')).includes('3 份'));
    await load('{}');
    await page.press('#btn-restore', 'Enter');
    const restoredFocus = await page.evaluate(() => document.activeElement.id === 'summary');
    const [hidden] = await Promise.all([page.waitForEvent('download'), page.press('#btn-csv', 'Enter')]);
    const anonymous = await readFile(await hidden.path(), 'utf8');
    check('报告预览：误选恢复沿用隐藏时间，CSV 只写序号并保留原始计数',
      await page.isChecked('#hide-time') && !await page.locator('time').count() &&
      anonymous === exportTrendsCSV([saved.summary, later, saved.summary], { hideTime: true }));
    await page.press('#hide-time', 'Space');
    check('报告预览：恢复显示后整批 CSV、本份 JSON 和合集 JSON 均标明含 UTC 时间',
      await page.getByRole('button', { name: /下载全部 CSV\s*（含 UTC 时间）/ }).isVisible() &&
      await page.getByRole('button', { name: /下载本份 JSON\s*（含 UTC 时间）/ }).isVisible() &&
      await page.getByRole('button', { name: /下载合集 JSON\s*（含 UTC 时间）/ }).isVisible());
    check('报告预览：连续失败后仅恢复已通过校验的匿名统计，保留预览位置和键盘焦点',
      await page.locator('#summary option').count() === 3 && await page.inputValue('#summary') === '1' &&
      restoredFocus && !await page.isChecked('#print-all') &&
      !await page.textContent('#error') && await page.isHidden('#btn-restore') &&
      (await save()).summary?.exportedAt === later.exportedAt);
    await load('{}');
    await page.click('#btn-clear');
    await load('{}');
    check('报告预览：主动清空时也清除恢复记录', await cleared() && await page.isHidden('#btn-restore') &&
      !await page.textContent('#btn-restore'));
    const { version, frozen, slim, truncatedFiles, ...early } = saved.summary;
    await load(JSON.stringify(early));
    check('报告预览：无版本号摘要保留旧格式和未知计数', (await page.innerText('#warning')).includes('旧版摘要') &&
      (await save()).summary?.truncatedFiles === null && await page.locator('td').getByText('—').count() === 1);
    const common = {
      ...saved.summary, minConfidence: 'low', incomplete: true, frozen: false, slim: false,
      truncatedFiles: 0, droppedFiles: 0, droppedFindings: 0,
      counts: { api: 1, url: 0, domain: 0, ip: 0, secret: 0, pii: 0 },
      confidence: { high: 1, medium: 0, low: 0 },
      files: { ok: 1, cached: 0, queued: 0, running: 0, skipped: 0, blocked: 0, error: 0 },
    };
    const legacyCounts = {
      ...early, minConfidence: common.minConfidence, incomplete: true,
      droppedFiles: 0, droppedFindings: 0, counts: common.counts, confidence: common.confidence, files: common.files,
    };
    const changed = [
      common, legacyCounts, { ...common, minConfidence: 'high' }, { ...common, incomplete: false },
      { ...common, frozen: true }, { ...common, slim: true }, { ...common, droppedFiles: 1 },
      { ...common, droppedFindings: 1 }, { ...common, truncatedFiles: 1 },
      { ...common, counts: { ...common.counts, api: 0, url: 1 } },
      { ...common, confidence: { ...common.confidence, high: 0, medium: 1 } },
      { ...common, files: { ...common.files, ok: 0, cached: 1 } },
    ];
    await load(exportSummaryCollection(changed));
    await page.press('#btn-organize', 'Enter');
    check('整理摘要：总数相同但明细计数、阈值、状态或旧版缺失值不同，省略分组提示',
      await page.isHidden('#organize-matches') && await page.isHidden('#organize-first') &&
      !await page.locator('.organize-group').count());
    await page.keyboard.press('Escape');
    const reverseKeys = (item) => Object.fromEntries(Object.entries(item).reverse());
    const reordered = reverseKeys({
      ...common, exportedAt: later.exportedAt, counts: reverseKeys(common.counts),
      confidence: reverseKeys(common.confidence), files: reverseKeys(common.files),
    });
    await load(exportSummaryCollection([common, legacyCounts, reordered, ...changed.slice(2), legacyCounts]));
    const matches = page.locator('#organize-list .organize-group');
    const keepFirst = page.getByRole('button', { name: '每组保留首份' });
    const checked = page.locator('#organize-list input:checked');
    await page.press('#btn-organize', 'Enter');
    check('整理摘要：导出时间不同或字段顺序不同，仍按统计和状态分组',
      (await matches.allTextContents()).join() === 'A 组,B 组,A 组,B 组' &&
      await page.locator('#organize-list time').count() === changed.length + 2 &&
      await keepFirst.getAttribute('aria-describedby') === 'organize-matches');
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    check('整理摘要：键盘保留每组勾选首份后焦点稳定，反馈取消数量，未分组项保持勾选',
      await page.isVisible('#organize-first:focus') && await keepFirst.isDisabled() &&
      await checked.count() === changed.length && await page.isChecked('#organize-list li:first-child input') &&
      await page.isChecked('#organize-list li:nth-child(2) input') &&
      (await page.textContent('#organize-status')).includes('已取消勾选 2 份'));
    await page.keyboard.press('Escape');
    check('整理摘要：取消批量勾选操作后整批保留，焦点返回整理按钮',
      await page.isVisible('#btn-organize:focus') && await page.isHidden('#organized') &&
      await page.locator('#summary option').count() === changed.length + 2);
    await page.check('#hide-time');
    await page.press('#btn-organize', 'Enter');
    check('整理摘要：隐藏时间后分组可由读屏识别，默认保留所有摘要',
      (await matches.allTextContents()).join() === 'A 组,B 组,A 组,B 组' &&
      await page.getByRole('checkbox', { name: /A 组/ }).count() === 2 && await page.isChecked('#organize-all') &&
      await page.isDisabled('#organize-apply') && !await page.locator('time, [datetime]').count() &&
      /忽略导出时间.*内容可能不同/.test(await page.innerText('#organize-matches')));
    await page.press('#organize-reverse', 'Enter');
    await page.press('#organize-list li:first-child input', 'Space');
    await page.press('#organize-list li:nth-child(2) input', 'Space');
    check('整理摘要：倒序并手动调整勾选时分组跟随原摘要',
      (await matches.allTextContents()).join() === 'B 组,A 组,B 组,A 组');
    await keepFirst.press('Enter');
    check('整理摘要：按倒序保留各组首个已勾选项，手动取消的同组项和独立项均不重选',
      await checked.count() === changed.length - 1 && await keepFirst.isDisabled() &&
      await page.locator('#organize-all').evaluate((box) => box.indeterminate) &&
      await page.locator('#organize-list li').evaluateAll((rows) => rows.every((row, index) =>
        Number(row.dataset.index) === rows.length - index - 1 &&
        row.querySelector('input').checked === (index >= 2 && index < rows.length - 1))) &&
      (await page.textContent('#organize-status')).includes('已取消勾选 1 份') &&
      !await page.locator('time, [datetime]').count());
    await page.press('#organize-list li:last-child input', 'Space');
    check('整理摘要：可以手动重选并再次按组整理', await keepFirst.isEnabled() &&
      await checked.count() === changed.length);
    await keepFirst.press('Enter');
    await page.press('#organize-apply', 'Enter');
    check('整理摘要：仅在应用后更新预览，保持隐藏时间',
      await page.locator('#summary option').count() === changed.length - 1 &&
      await page.isChecked('#hide-time') && !await page.locator('time, [datetime]').count());
    await page.keyboard.press('Control+z');
    await page.uncheck('#hide-time');
    const firstTime = await page.getAttribute('#meta time', 'datetime');
    await page.selectOption('#summary', '2');
    check('整理摘要：撤销后保留两份同组摘要各自的原时间',
      await page.locator('#summary option').count() === changed.length + 2 && firstTime === common.exportedAt &&
      await page.getAttribute('#meta time', 'datetime') === later.exportedAt);
    await load(saved.text.padEnd(32769));
    check('报告预览：摘要超过 32 KiB 时禁止下载', await cleared() && (await page.innerText('#error')).includes('32 KiB'));
    const full = exportSummaryCollection(Array(30).fill(saved.summary));
    await load(full);
    const fullDrop = await dropFile(page, '#btn-append', saved.text);
    check('报告预览：处理满 30 份仍可下载与替换，隐藏追加入口', await page.isHidden('#btn-append') &&
      !fullDrop.length && await page.locator('#summary option').count() === 30 &&
      await page.isEnabled('#btn-collection') && await page.isEnabled('#btn-pick'));
    await page.setViewportSize({ width: 320, height: 242 });
    await page.press('#btn-organize', 'Enter');
    check('整理摘要：短窗中 30 份统计相同的摘要仍可分别勾选',
      await matches.count() === 30 && await page.locator('#organize-list input:checked').count() === 30 &&
      await page.locator('#organize').evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth));
    await page.locator('#organize-list select').last().selectOption('2');
    check('整理摘要：短窗中可将相同的第 30 份移动到第 2 份，焦点完整可见',
      await page.locator('#organize-list li:nth-child(2) select:focus').evaluate((field) => {
        const rect = field.getBoundingClientRect();
        const list = field.closest('ol').getBoundingClientRect();
        return field.closest('li').dataset.index === '29' && rect.top >= Math.max(0, list.top) &&
          rect.bottom <= Math.min(innerHeight, list.bottom);
      }));
    await page.press('#organize-apply', 'Enter');
    check('整理摘要：30 份相同统计在移动后仍独立保留', await page.locator('#summary option').count() === 30 &&
      await page.isVisible('#btn-undo-organize') && await page.isHidden('#btn-append'));
    await page.press('#btn-organize', 'Enter');
    await keepFirst.press('Enter');
    check('整理摘要：短窗中 30 份同组可一次保留首份，状态与应用按钮可见',
      await checked.count() === 1 && await page.isChecked('#organize-list li:first-child input') &&
      (await page.textContent('#organize-status')).includes('已取消勾选 29 份') &&
      await page.locator('#organize').evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth &&
        dialog.scrollHeight <= dialog.clientHeight));
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 980, height: 920 });
    await page.setInputFiles('#file', [file(full), file(saved.text)]);
    await page.waitForSelector('#error:not(:empty)');
    check('报告预览：按合集展开后的总份数检查上限，整批取消',
      await cleared() && (await page.innerText('#error')).includes('第 2 份文件') && (await page.innerText('#error')).includes('30 份'));
    await load(`{"tool":"JSFerret","page":"${marker}",bad}`);
    check('报告脱敏：格式错误提示省略输入原文和文件名', await cleared() && safe(await page.content()));
    const invalid = Buffer.from(JSON.stringify({ ...current, page: { url: marker } }));
    invalid[invalid.indexOf(marker)] = 0xff;
    await load(invalid);
    check('报告脱敏：即使出现在会被省略的字段中，损坏的 UTF-8 也会拒绝', await cleared() && await page.isVisible('#error'));
    await page.evaluate(() => {
      const input = document.getElementById('file');
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(16 * 1024 * 1024 + 1)], 'private-query-marker.json'));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change'));
    });
    check('报告脱敏：超过 16 MiB 时停止读取', await cleared() && (await page.innerText('#error')).includes('16 MiB'));
    await page.setInputFiles('#file', Array.from({ length: 31 }, () => file('{}')));
    check('报告脱敏：超过 30 份在读取前拒绝，清空上批所有选择',
      await cleared() && (await page.innerText('#error')).includes('30 份'));
    await page.setInputFiles('#file', [file(report), file(marker), file(report)]);
    await page.waitForSelector('#error:not(:empty)');
    check('报告脱敏：第二份无效时整批失败，提示序号并禁止导出前一份',
      await cleared() && (await page.innerText('#error')).includes('第 2 份') && safe(await page.content()));

    // 最早的完整 JSON 报告包含站点、标题和原始发现值，缺少截断与丢弃计数。
    const legacy = {
      tool: current.tool, exportedAt: current.exportedAt, minConfidence: current.minConfidence,
      page: { url: `https://${marker}.test/${marker}`, title: marker },
      counts: current.counts, findings: current.findings, files: current.files,
    };
    legacy.findings.api.push({ value: marker, confidence: 'high', count: 1 });
    legacy.counts.api++;
    for (const entry of legacy.files) delete entry.truncated;
    await load(JSON.stringify(legacy));
    const converted = await save();
    check('报告脱敏：旧版保留未知计数，页面和下载内容省略原始地址、标题和发现',
      converted.summary?.version === 0 && converted.summary.droppedFiles === null &&
      converted.summary.droppedFindings === null && converted.summary.truncatedFiles === null &&
      (await page.innerText('#warning')).includes('旧版') && await page.locator('td').getByText('—').count() === 3 &&
      safe(converted.text + converted.filename + await page.content()));
    await page.setInputFiles('#file', [file(report), file(JSON.stringify(legacy))]);
    await page.waitForSelector('#preview');
    await page.locator('body').screenshot({ path: path.join(shots, 'redact.png') });
    const before = await save();
    await page.selectOption('#summary', '1');
    const after = await save();
    const [collection] = await Promise.all([page.waitForEvent('download'), page.press('#btn-collection', 'Enter')]);
    const content = await readFile(await collection.path(), 'utf8');
    const batch = parseSummaryFile(content);
    check('报告脱敏：切换预览只改变单份下载，合集保留新旧两份及原顺序',
      before.text === saved.text && after.text === converted.text && batch?.length === 2 &&
      batch[0].version === 1 && batch[1].version === 0 && batch[1].counts.api === batch[0].counts.api + 1 &&
      collection.suggestedFilename() === 'jsferret-collection.json' && safe(content + await page.content()));
    const [csv] = await Promise.all([page.waitForEvent('download'), page.press('#btn-csv', 'Enter')]);
    const rows = await readFile(await csv.path(), 'utf8');
    check('报告预览：批量 CSV 与命令行共用统计口径并按导入顺序保留两份报告',
      csv.suggestedFilename() === 'jsferret-summaries.csv' && rows === exportTrendsCSV(batch) && safe(rows));
    const [html] = await Promise.all([page.waitForEvent('download'), page.press('#btn-html', 'Enter')]);
    const documentText = await readFile(await html.path(), 'utf8');
    check('报告预览：静态 HTML 保存全部统计，页面显示时间时也省略时间和来源',
      html.suggestedFilename() === 'jsferret-report.html' && documentText === exportReportHTML(batch) &&
      safe(documentText) && !documentText.includes(current.exportedAt) && await page.isVisible('#meta time') &&
      (await page.innerText('#btn-html')).includes('2 份'));
    await page.check('#hide-time');
    await page.press('#btn-organize', 'Enter');
    await page.press('#organize-reverse', 'Enter');
    await page.press('#organize-apply', 'Enter');
    const reversed = await openTool('compare');
    try {
      await reversed.waitForSelector('#comparison');
      check('整理摘要：倒序并省略时间后原预览跟随位置，对比使用新顺序且不含时间',
        await transient(reversed) && await reversed.isDisabled('#hide-time') &&
        await reversed.textContent('[data-metric="counts.api"] .delta') === '-1' &&
        await page.inputValue('#summary') === '0' && (await page.innerText('#next-order')).includes('按当前顺序') &&
        !await page.locator('time, [datetime]').count());
    } finally {
      await reversed.close();
    }
    await page.press('#btn-undo-organize', 'Enter');
    await page.uncheck('#hide-time');
    check('整理摘要：撤销后原预览位置和顺序恢复，时间排序规则可见',
      await page.inputValue('#summary') === '1' && (await page.innerText('#next-order')).includes('按原导出时间') &&
      await page.isHidden('#organized'));
    const trends = await openTool('trends');
    try {
      await trends.locator('#points tr').nth(1).waitFor();
      check('报告脱敏：新标签页直接显示整批趋势，原预览保留当前选择',
        await transient(trends) && await page.inputValue('#summary') === '1' &&
        (await trends.locator('#points .value').allInnerTexts()).map(Number).every(Number.isFinite));
      await trends.setInputFiles('#files', file(saved.text));
      await trends.locator('#points tr').nth(2).waitFor();
      await trends.click('#btn-range');
      await trends.selectOption('#range-start', '2');
      const [paired] = await Promise.all([trends.waitForEvent('popup'), trends.press('#btn-compare', 'Enter')]);
      try {
        await paired.waitForSelector('#comparison');
        check('摘要趋势：新标签页只接收选中区间，保留相同时间的导入顺序和源页范围',
          await transient(paired) && await paired.locator('.source option').count() === 4 &&
          await paired.textContent('[data-metric="counts.api"] .delta') === '-1' &&
          await trends.inputValue('#range-start') === '2' && await trends.locator('#points tr').count() === 2);
      } finally {
        await paired.close();
      }
      await trends.reload();
      check('报告脱敏：重载新标签页清空已接收的统计',
        await trends.isHidden('#timeline') && !await trends.locator('#points tr').count());
    } finally {
      await trends.close();
    }
    const pair = await openTool('compare');
    try {
      await pair.waitForSelector('#comparison');
      check('报告脱敏：新标签页从同一合集取两份摘要对比，保留旧版未知项',
        await transient(pair) && await pair.locator('.source option').count() === 4 &&
        Number(await pair.textContent('[data-metric="counts.api"] .delta')) === 1 &&
        await pair.textContent('[data-metric="droppedFiles"] .delta') === '—');
    } finally {
      await pair.close();
    }
    for (const [colorScheme, name] of [['light', '浅色'], ['dark', '深色']]) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width: 320, height: 760 });
      check(`报告脱敏：320px ${name}下表格和操作栏宽度适配`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('#result > .heading button')].every((button) =>
            button.scrollWidth <= button.clientWidth)));
    }
    await page.screenshot({ path: path.join(shots, 'redact-dark.png'), fullPage: true });
    await page.evaluate(() => {
      window.printCalls = 0;
      window.print = () => { window.printCalls++; };
    });
    await page.press('#btn-print', 'Enter');
    await page.emulateMedia({ media: 'print', colorScheme: 'dark' });
    const printed = await page.innerText('body');
    const pdf = await page.pdf({ format: 'A4' });
    check('报告脱敏：键盘打印生成 A4 浅色摘要，保留警告和四组计数，隐藏导入和操作',
      await page.evaluate(() => window.printCalls === 1 && getComputedStyle(document.body).colorScheme === 'light') &&
      pdf.subarray(0, 5).toString() === '%PDF-' && printed.includes('旧版') && safe(printed) &&
      await page.locator('#tables table:visible').count() === 4 && !await page.locator('button:visible, a:visible').count());
    await page.emulateMedia({ media: 'screen' });
    await page.press('#print-all', 'Space');
    check('报告脱敏：合并打印保留屏幕上的当前预览，窄屏操作栏适配',
      await page.isHidden('#print-batch') && await page.inputValue('#summary') === '1' &&
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.emulateMedia({ media: 'print' });
    const combined = await page.pdf({ format: 'A4' });
    const pages = await page.locator('#print-batch article:visible').allInnerTexts();
    check('报告脱敏：两份摘要按顺序各占一页，打印时隐藏控件和文件名',
      pages.length === 2 && pages[0].includes('第 1 / 2 份') && pages[1].includes('旧版') &&
      safe(pages.join('')) && await page.locator('table:visible').count() === 8 &&
      !await page.locator('a:visible, button:visible, input:visible, select:visible').count() &&
      combined.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length === 2);
    await page.emulateMedia({ media: 'screen' });
    await page.click('#btn-clear');
    check('报告脱敏：清空后移除旧内容并恢复键盘焦点',
      await cleared() && await page.isVisible('#hint p') && await page.isHidden('#replace-note') &&
      await page.evaluate(() => document.activeElement.id === 'btn-pick'));
    // 暂停第二个文件，模拟用户在第一份已校验、整批尚未完成时取消。
    await page.evaluate(() => {
      const Reader = window.FileReader;
      let count = 0;
      window.FileReader = class extends Reader {
        readAsArrayBuffer(blob) {
          if (++count === 1) return super.readAsArrayBuffer(blob);
          window.FileReader = Reader;
          window.lateRead = this.onload;
        }
        abort() {
          window.readAborted = true;
          super.abort();
        }
      };
    });
    await page.setInputFiles('#file', [file(saved.text), file(marker), file(report)]);
    await page.waitForSelector('#file-progress[value="1"]');
    await page.press('#btn-pick', 'Tab');
    check('报告脱敏：进度按已处理的文件数显示，未完成时禁止导出',
      await page.getAttribute('#file-progress', 'max') === '3' && (await page.innerText('#feedback')).includes('2 / 3') &&
      await page.isHidden('#result') && await page.isDisabled('#btn-download') && await page.isVisible('#btn-cancel-import:focus'));
    await page.keyboard.press('Enter');
    await page.evaluate(() => window.lateRead());
    check('报告脱敏：取消首批导入停止读取，丢弃半批统计并回到文件选择',
      await page.evaluate(() => window.readAborted) && await cleared() && await page.isVisible('#btn-pick:focus') &&
      await page.isDisabled('#btn-clear') && await page.isHidden('#btn-restore') && !await page.textContent('#error'));
    await load(exportSummaryCollection([later, saved.summary, converted.summary]));
    await page.press('#btn-organize', 'Enter');
    await page.press('#organize-reverse', 'Enter');
    await page.uncheck('#organize-list li:first-child input');
    await page.press('#organize-apply', 'Enter');
    await page.check('#print-all');
    await page.evaluate(() => {
      const OriginalWorker = window.Worker;
      window.Worker = class extends OriginalWorker {
        postMessage() {
          window.Worker = OriginalWorker;
          window.lateReply = () => this.onmessage({ data: { error: 'processing' } });
        }
        terminate() {
          window.workerStopped = true;
          super.terminate();
        }
      };
    });
    await page.setInputFiles('#append-files', file(report));
    await page.waitForSelector('#btn-cancel-import');
    await page.waitForFunction(() => typeof window.lateReply === 'function');
    await page.check('#hide-time');
    await page.click('#btn-cancel-import');
    await page.evaluate(() => window.lateReply());
    check('报告脱敏：取消追加终止处理，恢复整理后的选择与隐私设置，取消合并打印',
      await page.evaluate(() => window.workerStopped) && await page.isVisible('#summary:focus') &&
      await page.inputValue('#summary') === '1' && await page.locator('#summary option').count() === 2 &&
      await page.isChecked('#hide-time') && !await page.isChecked('#print-all') && await page.isHidden('#btn-cancel-import') &&
      !await page.locator('time, #print-batch article').count() && !await page.textContent('#error'));
    await page.keyboard.press('Control+z');
    await page.uncheck('#hide-time');
    check('报告脱敏：取消追加后仍可撤销整理并恢复原选中项',
      await page.inputValue('#summary') === '0' && await page.locator('#summary option').count() === 3 &&
      await page.getAttribute('#meta time', 'datetime') === later.exportedAt);
    // 保留旧读取的回调，分别在清空和更换文件后送达。新任务不能接收其内容或失败原因。
    await page.evaluate(() => {
      const Reader = window.FileReader;
      window.lateReads = [];
      let count = 0;
      window.FileReader = class extends Reader {
        readAsArrayBuffer(blob) {
          if (++count > 2) {
            window.FileReader = Reader;
            return super.readAsArrayBuffer(blob);
          }
          const { onload, onerror } = this;
          window.lateReads.push(() => {
            onload.call(this);
            onerror.call(this);
          });
        }
      };
    });
    await page.setInputFiles('#file', file(marker));
    await page.click('#btn-clear');
    await page.evaluate(() => window.lateReads.shift()());
    check('报告脱敏：清空忽略迟到的文件读取和错误', await cleared() && !await page.textContent('#error'));
    await page.setInputFiles('#file', file(marker));
    await load(report);
    await page.evaluate(() => window.lateReads.shift()());
    check('报告脱敏：更换文件后仅保留新预览', (await save()).text === saved.text && !await page.textContent('#error'));
    await load(report);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    check('报告脱敏：页面离开时丢弃摘要', await cleared());
    await load(report);
    check('报告脱敏：处理过程无网络访问，日志和地址省略输入原文',
      calls.every((url) => url.startsWith('chrome-extension:') || url.startsWith('blob:chrome-extension:')) &&
      safe(calls.join('\n') + logs.join('\n') + page.url()));
    const single = await openTool('compare');
    try {
      await single.waitForSelector('#meta-a time');
      check('报告脱敏：单份只填基准，地址、历史和浏览器存储省略输入内容',
        await transient(single) && await single.isHidden('#comparison') && await page.isHidden('#btn-trends') &&
        await single.getAttribute('#meta-a time', 'datetime') === current.exportedAt);
      await single.setInputFiles('#file-b', file(converted.text));
      await single.waitForSelector('#comparison');
      check('报告脱敏：匿名下载可直接导入对比页，旧版丢弃计数的差值仍未知',
        await single.textContent('[data-metric="droppedFiles"] .delta') === '—' &&
        Number(await single.textContent('[data-metric="counts.api"] .delta')) === 1);
    } finally {
      await single.close();
    }
    // 让新页面在相同文件被重新导入后才就绪。上一批的接收方必须已经断开。
    await page.evaluate(() => {
      window.open = () => window;
      const original = window.addEventListener.bind(window);
      window.addEventListener = (type, callback, options) => {
        if (type === 'message') window.pendingTransfer = options.signal;
        original(type, callback, options);
      };
    });
    await page.click('#btn-compare');
    await page.check('#hide-time');
    check('报告预览：开启隐藏导出时间时撤销待发送的匿名摘要',
      await page.evaluate(() => window.pendingTransfer.aborted) && await page.isVisible('#btn-compare'));
    await page.uncheck('#hide-time');
    await page.click('#btn-compare');
    await load(report);
    check('报告脱敏：重选相同报告也会立即撤销旧交接', await page.evaluate(() => window.pendingTransfer.aborted));
    await page.evaluate(() => { window.open = () => null; });
    await page.click('#btn-compare');
    check('报告脱敏：浏览器阻止新标签时保留预览和下载入口', await page.isVisible('#transfer-error') &&
      await page.isEnabled('#btn-download') && await page.isVisible('#result'));
  } finally {
    await page.close();
  }
}

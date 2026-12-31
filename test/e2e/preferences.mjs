import { readFile } from 'node:fs/promises';
import { checkPatternReview } from './options.mjs';

async function focusVisible(opts, selector) {
  return opts.locator(selector).evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const top = document.getElementById('section-nav').getBoundingClientRect().bottom;
    const bottom = document.querySelector('.save-bar').getBoundingClientRect().top;
    return element === document.activeElement && bounds.top >= top && bounds.bottom <= bottom;
  });
}

async function checkSettingsNavigation(opts, check) {
  const viewport = opts.viewportSize();
  try {
    await opts.press('#section-links a[href="#display"]', 'Enter');
    check('设置分区：键盘跳转到标题并标出当前分区', await focusVisible(opts, '#display') &&
      await opts.getAttribute('#section-links [aria-current="location"]', 'href') === '#display');
    await opts.keyboard.press('Tab');
    check('设置分区：按 Tab 后首个设置项在可视范围内', await focusVisible(opts, '[name="minConfidence"]'));

    await opts.setViewportSize({ width: 780, height: 580 });
    await opts.evaluate(() => scrollTo(0, 0));
    await opts.press('[name="scopeMode"]:checked', 'Tab');
    check('设置分区：Tab 进入多行输入框时，保存栏不遮挡输入区域', await focusVisible(opts, '[name="whitelist"]'));

    await opts.press('#section-links a[href="#rules"]', 'Enter');
    await opts.keyboard.press('Tab');
    await opts.keyboard.press('Enter');
    check('设置分区：键盘直接跳过长表，当前分区跟随输入焦点', await focusVisible(opts, '#custom-rules') &&
      await opts.getAttribute('#section-links [aria-current="location"]', 'href') === '#rules');

    await opts.setViewportSize({ width: 320, height: 640 });
    await opts.selectOption('#section-select', 'backup');
    await opts.evaluate(() => scrollTo(0, 0));
    await opts.press('#btn-jump', 'Enter');
    check('设置分区：窄屏滚动不改变待跳转目标，标题无遮挡', await focusVisible(opts, '#backup') &&
      await opts.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await opts.emulateMedia({ media: 'print', colorScheme: 'dark' });
    check('设置打印：深色主题使用浅色纸张，隐藏名单、地址、自定义内容和操作栏',
      await opts.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'light') &&
      await opts.locator('textarea:visible, #scope-preview:visible, #section-nav:visible, .save-bar:visible').count() === 0);
  } finally {
    await opts.emulateMedia({ media: 'screen', colorScheme: null });
    await opts.setViewportSize(viewport);
  }
}

async function checkDraftChanges(opts, check, original) {
  const viewport = opts.viewportSize();
  const open = opts.locator('#btn-changes');
  const dialog = opts.locator('#changes');
  const rule = opts.locator('[data-rule-id]').first();
  const initialRule = await rule.isChecked();
  const number = opts.locator('[name="maxSourcemapSizeMB"]');
  const retention = opts.locator('[name="retentionMinutes"]');
  const action = (name) => dialog.getByRole('button', { name, exact: true });
  try {
    await opts.setViewportSize({ width: 320, height: 640 });
    await opts.fill('[name="whitelist"]', 'private-site-marker.invalid');
    await opts.fill('[name="customRules"]', 'private-rule-marker');
    await rule.click();
    await retention.selectOption('60');
    await number.fill('');
    await number.pressSequentially('1e');
    await open.press('Enter');
    const contents = await dialog.evaluate((element) => element.outerHTML);
    const snapshot = await dialog.ariaSnapshot();
    check('修改概览：窄屏提示 5 项改动，正确显示清理期限和未输入完整的数字',
      await dialog.locator('li').count() === 5 && snapshot.includes('未保存的修改（5）') &&
      snapshot.includes('关闭标签页或浏览器时 → 1 小时') && snapshot.includes('未输入完整') &&
      await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth && element.clientWidth <= innerWidth));
    check('修改概览：仅显示名单和规则的字段名或序号',
      !/private-site-marker|private-rule-marker/.test(contents + snapshot) &&
      !(contents + snapshot).includes(await rule.getAttribute('data-rule-id')) &&
      original.whitelist.every((site) => !(contents + snapshot).includes(site)));
    await opts.keyboard.press('Escape');
    check('修改概览：Esc 关闭后回到原按钮', await dialog.isHidden() &&
      await open.evaluate((element) => element === document.activeElement));
    await open.press('Enter');
    await action('定位自定义规则').press('Enter');
    check('修改概览：键盘定位保留草稿并避开导航和保存栏', await focusVisible(opts, '#custom-rules') &&
      await opts.inputValue('#custom-rules') === 'private-rule-marker');
    await open.press('Enter');
    await action('还原会话自动清理').press('Enter');
    check('修改概览：单独还原后焦点留在列表，保留其他项未完成的输入',
      await retention.inputValue() === String(original.retentionMinutes) && await number.evaluate((field) => field.validity.badInput) &&
      await dialog.locator('.restore:focus').count() === 1 && await dialog.locator('li').count() === 4);
    await action('还原内置规则 · 第 1 项').click();
    check('修改概览：还原单条规则同步勾选状态', await rule.isChecked() === initialRule && await dialog.locator('li').count() === 3);
    await opts.emulateMedia({ media: 'print' });
    check('修改概览：打印隐藏弹窗', await dialog.isHidden());
    await opts.emulateMedia({ media: 'screen' });
    await action('还原自定义规则').click();
    await action('还原白名单').click();
    await dialog.locator('.restore').press('Enter');
    const saved = await opts.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
    check('修改概览：逐项还原后关闭弹窗并移至状态提示，本地存储未改动',
      await dialog.isHidden() && await open.isHidden() && await opts.locator('#save-status:focus').count() === 1 &&
      await number.inputValue() === String(original.maxSourcemapSizeMB) && await opts.inputValue('#custom-rules') === original.customRules &&
      await opts.inputValue('[name="whitelist"]') === original.whitelist.join('\n') && JSON.stringify(saved) === JSON.stringify(original));
  } finally {
    await opts.emulateMedia({ media: 'screen' });
    await opts.setViewportSize(viewport);
  }
}

async function checkBackupSelection(opts, check, file) {
  const backup = JSON.parse(file.buffer.toString());
  const minConfidence = backup.preferences.minConfidence === 'high' ? 'medium' : 'high';
  Object.assign(backup.preferences, { minConfidence, retentionMinutes: 15 });
  const input = opts.locator('#backup-file');
  const preview = opts.locator('#backup-preview');
  const selectAll = preview.getByRole('checkbox', { name: '全选偏好' });
  const selectConfidence = preview.getByRole('checkbox', { name: '最低置信度' });
  const confidence = opts.locator('[name="minConfidence"]');
  const retention = opts.locator('[name="retentionMinutes"]');
  const number = opts.locator('[name="maxSourcemapSizeMB"]');
  const apply = opts.locator('#btn-backup-apply');
  const load = async () => {
    await input.setInputFiles({ ...file, buffer: Buffer.from(JSON.stringify(backup)) });
    await preview.waitFor();
  };
  const status = await opts.textContent('#save-status');
  await load();
  await opts.keyboard.press('Tab');
  check('备份选择：导入默认勾选全部差异，按 Tab 到全选框',
    await selectAll.evaluate((element) => element.checked && document.activeElement === element) &&
    await preview.locator('tbody input:checked').count() === 2);
  await selectAll.press('Space');
  check('备份选择：全部取消时停用应用，选择过程不修改草稿',
    await apply.isDisabled() && await opts.isHidden('#btn-changes') && await opts.textContent('#save-status') === status);
  await selectConfidence.press('Space');
  await selectConfidence.press('Enter');
  check('备份选择：选中部分时全选框为混合状态，回车不会提交设置',
    await selectAll.evaluate((element) => element.indeterminate) && await apply.isEnabled() &&
    (await opts.textContent('#backup-status')).includes('1 / 2') && await opts.textContent('#save-status') === status);
  const [copy] = await Promise.all([opts.waitForEvent('download'), opts.press('#btn-backup-export', 'Enter')]);
  check('备份选择：导出当前草稿保留正在预览的差异、勾选与计数',
    (await readFile(await copy.path())).equals(file.buffer) && await preview.isVisible() && await apply.isEnabled() &&
    await selectConfidence.isChecked() && await selectAll.evaluate((element) => element.indeterminate) &&
    (await opts.innerText('#backup-status')).includes('1 / 2') && await opts.isVisible('#backup-export-status'));
  await load();
  check('备份选择：重新导入相同文件重置上次的选项', await selectAll.isChecked() &&
    await preview.locator('tbody input:checked').count() === 2);

  await retention.selectOption('60');
  check('备份选择：手动编辑后旧预览失效', await preview.isHidden() && await apply.isDisabled());
  const equivalent = backup.preferences.maxSourcemapSizeMB + 'e0';
  await number.fill(equivalent);
  await load();
  await preview.getByRole('checkbox', { name: '会话自动清理' }).press('Space');
  await apply.press('Enter');
  check('备份选择：仅应用勾选项，保留未选草稿和数值相等的原始输入',
    await confidence.inputValue() === minConfidence && await retention.inputValue() === '60' &&
    await number.inputValue() === equivalent && await opts.locator('#btn-backup-import:focus').count() === 1);

  await number.fill('');
  await number.pressSequentially('1e');
  await load();
  await selectAll.press('Space');
  await preview.getByRole('checkbox', { name: '会话自动清理' }).press('Space');
  await opts.press('#btn-backup-export', 'Enter');
  check('备份选择：导出校验失败时保留已选偏好，可继续应用',
    await opts.isVisible('#backup-export-status.error') && await number.evaluate((field) => field.validity.badInput) &&
    await preview.isVisible() && await preview.locator('tbody input:checked').count() === 1 && await apply.isEnabled());
  await apply.press('Enter');
  check('备份选择：应用清理期限保留未选的未完成数字和离页提醒',
    await retention.inputValue() === '15' && !await opts.textContent('#backup-export-status') &&
    await number.evaluate((field) => field.validity.badInput) &&
    await opts.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));

  await input.setInputFiles(file);
  await apply.click();
  check('备份选择：恢复原偏好后清除草稿提示', await opts.isHidden('#btn-changes') && await preview.isHidden());
}

async function checkDraftMerge(opts, other, check, original) {
  const viewport = opts.viewportSize();
  const number = opts.locator('[name="maxSourcemapSizeMB"]');
  const retention = opts.locator('[name="retentionMinutes"]');
  const merge = opts.locator('#btn-merge');
  const dialog = opts.locator('#merge');
  const saved = () => other.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  const changeElsewhere = async (patch) => {
    const settings = { ...await saved(), ...patch };
    await other.evaluate((settings) => chrome.storage.local.set({ settings }), settings);
  };
  const chooseDraft = (name) => dialog.getByRole('group', { name }).getByRole('radio', { name: /本页草稿/ }).check();
  const apply = async () => {
    await opts.click('#btn-merge-apply');
    await merge.waitFor({ state: 'hidden' });
  };
  try {
    const confidence = original.minConfidence === 'high' ? 'medium' : 'high';
    const initialLimit = Number(await number.inputValue());
    await number.fill('');
    await number.pressSequentially('1e');
    await other.selectOption('[name="minConfidence"]', confidence);
    await other.click('#btn-save');
    await merge.waitFor();
    await merge.press('Enter');
    await merge.waitFor({ state: 'hidden' });
    await number.press('2');
    check('合并草稿：不同项自动合并，未输完的数字可继续输入，等待单独保存',
      await number.inputValue() === '1e2' && await opts.inputValue('[name="minConfidence"]') === confidence &&
      (await saved()).maxSourcemapSizeMB === initialLimit && await opts.isEnabled('#btn-save'));
    await retention.selectOption('60');
    await changeElsewhere({ retentionMinutes: 15, maxSourcemapSizeMB: 42 });
    await merge.waitFor();
    await merge.press('Enter');
    await dialog.waitFor();
    check('合并草稿：同项分歧逐项确认，默认采用其他页面已保存值',
      await dialog.locator('fieldset').count() === 2 && await dialog.locator('input[value="saved"]:checked').count() === 2 &&
      (await dialog.ariaSnapshot()).includes('已保存 15 分钟'));
    await opts.keyboard.press('Escape');
    check('合并草稿：Esc 保留草稿和冲突，并归还焦点', await opts.locator('#btn-merge:focus').count() === 1 &&
      await opts.isDisabled('#btn-save') && await number.inputValue() === '1e2' && await retention.inputValue() === '60');
    await merge.click();
    await chooseDraft('会话自动清理');
    await changeElsewhere({ retentionMinutes: 240 });
    await dialog.waitFor({ state: 'hidden' });
    check('合并草稿：再次更新让旧选择失效，继续保留原始输入', await opts.locator('#btn-merge:focus').count() === 1 &&
      await opts.isDisabled('#btn-save') && await number.inputValue() === '1e2' && await retention.inputValue() === '60');
    await merge.click();
    await chooseDraft('会话自动清理');
    await apply();
    check('合并草稿：逐项采用两边的值，最新存储在保存前保持原样',
      await number.inputValue() === '42' && await retention.inputValue() === '60' && (await saved()).retentionMinutes === 240 &&
      await opts.locator('#save-status:focus').count() === 1);
    await opts.click('#btn-changes');
    await opts.getByRole('button', { name: '还原会话自动清理' }).click();
    check('合并草稿：逐项还原使用新版基线', await retention.inputValue() === '240' && await opts.isHidden('#btn-changes'));

    const legacy = [...original.whitelist, 'first.invalid,second.invalid', 'third.invalid\nfourth.invalid'];
    await changeElsewhere({ whitelist: legacy });
    await opts.waitForFunction(() => document.querySelector('[name="whitelist"]').value.includes('first.invalid'));
    const list = opts.locator('[name="whitelist"]');
    const depth = opts.locator('[name="chunkDepth"]');
    await list.fill((await list.inputValue()) + '\nprivate-local.invalid');
    await opts.fill('#custom-rules', 'private-local-rule');
    await depth.fill('');
    await depth.pressSequentially('1e');
    await changeElsewhere({ whitelist: [...original.whitelist, 'private-remote.invalid'], blacklist: [...original.blacklist, 'private-block.invalid'],
      disabledRules: ['private-remote-rule'], fetchChunks: false });
    await opts.setViewportSize({ width: 320, height: 640 });
    await merge.click();
    await dialog.waitFor();
    const contents = await dialog.evaluate((element) => element.outerHTML) + await dialog.ariaSnapshot();
    check('合并草稿：冲突组隐藏名单和规则原文，窄屏按钮和选项可见',
      await dialog.locator('fieldset').count() === 3 && !/private-|first\.invalid/.test(contents) &&
      await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= innerWidth));
    await chooseDraft('运行范围');
    await chooseDraft('分包选项');
    await apply();
    check('合并草稿：名单、规则及联动开关按组选择，未输入完整的数字仍可编辑',
      await opts.inputValue('[name="blacklist"]') === original.blacklist.join('\n') && await opts.inputValue('#custom-rules') === original.customRules &&
      await depth.evaluate((field) => !field.disabled && field.validity.badInput));
    await depth.fill(String(original.chunkDepth));
    await opts.click('#btn-save');
    await opts.waitForSelector('#save-status.ok');
    const merged = await saved();
    check('合并草稿：保存后沿用旧数组边界并保留选中的规则版本',
      JSON.stringify(merged.whitelist) === JSON.stringify([...legacy, 'private-local.invalid']) &&
      JSON.stringify(merged.disabledRules) === JSON.stringify(['private-remote-rule']));

    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-reset');
    await changeElsewhere({ retentionMinutes: 15 });
    await merge.click();
    await opts.waitForSelector('#merge-reset');
    await opts.click('#btn-merge-cancel');
    check('合并草稿：取消合并保留撤销重置入口', await opts.isVisible('#btn-undo-reset'));
    await merge.click();
    await apply();
    check('合并草稿：确认合并后旧的重置记录失效', await opts.isHidden('#btn-undo-reset') && await retention.inputValue() === '15');
    await changeElsewhere(original);
    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-reload');
    await opts.waitForSelector('#save-status.ok');
  } finally {
    await opts.setViewportSize(viewport);
  }
}

async function checkDeferredNumbers(opts, check, original) {
  const page = await opts.context().newPage();
  const local = page.locator('[name="localOnly"]');
  const chunks = page.locator('[name="fetchChunks"]');
  const depth = page.locator('[name="chunkDepth"]');
  const loaded = page.locator('[name="maxLoadedScripts"]');
  const interval = page.locator('[name="requestIntervalMs"]');
  const status = page.locator('#save-status');
  try {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(opts.url());
    await page.waitForSelector('#btn-save:enabled');
    await depth.fill('11');
    await chunks.uncheck();
    check('设置草稿：关闭分包保留超限深度并提示沿用原值', await depth.isDisabled() &&
      await depth.inputValue() === '11' && (await status.innerText()).includes('沿用原值'));
    await loaded.fill('');
    await loaded.pressSequentially('1e');
    await interval.fill('');
    await page.fill('[name="maxActiveFetches"]', '2.5');
    await page.fill('[name="maxFileSizeMB"]', '8');
    await local.check();
    await page.click('#btn-backup-export');
    check('设置草稿：仅本地处理保留未输完的数字，阻止导出无效偏好',
      await local.isChecked() && await loaded.isDisabled() && await loaded.evaluate((field) => field.validity.badInput) &&
      await page.isVisible('#backup-export-status.error'));
    await page.click('#btn-save');
    await status.filter({ hasText: '其他设置已保存' }).waitFor();
    const saved = await page.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
    check('设置草稿：仅本地处理与有效修改可保存，空白、超限、小数及未完成项保留原存储值',
      saved.localOnly && !saved.fetchChunks && saved.maxFileSizeMB === 8 &&
      ['maxLoadedScripts', 'chunkDepth', 'requestIntervalMs', 'maxActiveFetches'].every((name) => saved[name] === original[name]) &&
      await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))));
    await page.click('#btn-reset');
    check('设置草稿：重置前提示还原已停用的未完成数字', await page.isVisible('#btn-changes:focus') &&
      (await status.innerText()).includes('查看修改'));
    await page.keyboard.press('Enter');
    check('设置草稿：窄屏逐项标出仅保留在本页的数字',
      await page.locator('#change-list li').filter({ hasText: '仅保留在本页' }).count() === 4 &&
      await page.locator('#changes').evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth &&
        document.documentElement.scrollWidth <= innerWidth));
    await page.keyboard.press('Escape');
    await local.uncheck();
    await chunks.check();
    await loaded.press('2');
    check('设置草稿：重新启用后可接着输入，其他临时值仍在',
      await loaded.inputValue() === '1e2' && await interval.inputValue() === '' && await depth.inputValue() === '11' &&
      await page.inputValue('[name="maxActiveFetches"]') === '2.5');
    await page.click('#btn-changes');
    await page.getByRole('button', { name: '还原仅本地处理' }).click();
    check('设置草稿：单独还原开关时保留关联项草稿', await local.isChecked() &&
      await depth.isDisabled() && await depth.inputValue() === '11' && await interval.inputValue() === '');
  } finally {
    await page.close();
    await opts.evaluate((settings) => chrome.storage.local.set({ settings }), original);
    await opts.waitForFunction(() => !document.querySelector('[name="localOnly"]').checked);
  }
}

async function checkDraftProtection(opts, check, original, file) {
  const other = await opts.context().newPage();
  const guarded = () => opts.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const retention = opts.locator('[name="retentionMinutes"]');
  const text = opts.locator('[name="customRules"]');
  const unfinished = ' [\n  ';
  const changed = original.minConfidence === 'high' ? 'medium' : 'high';
  async function saveElsewhere(confidence) {
    await other.selectOption('[name="minConfidence"]', confidence);
    await other.click('#btn-save');
    await other.waitForSelector('#save-status.ok');
  }
  try {
    await other.goto(opts.url().split('#')[0] + '#backup');
    await other.waitForSelector('#rule-table table');
    check('设置分区：带锚点打开时，规则表加载后目标标题仍在可视范围内', await focusVisible(other, '#backup'));
    check('设置草稿：还原到原值后解除离页提醒', !await guarded());
    const number = opts.locator('[name="maxSourcemapSizeMB"]');
    await number.fill('');
    await number.pressSequentially('1e');
    await opts.click('#btn-reset');
    check('设置草稿：未输完的数字保留原文并定位输入框',
      await focusVisible(opts, '[name="maxSourcemapSizeMB"]') && await number.evaluate((field) => field.validity.badInput));
    await number.fill(String(original.maxSourcemapSizeMB));
    await retention.selectOption('60');
    await text.fill(unfinished);
    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-reset');
    check('设置草稿：重置后可撤销，原设置未写入', await guarded() && await opts.isVisible('#btn-undo-reset') &&
      await other.inputValue('[name="retentionMinutes"]') === String(original.retentionMinutes));
    await retention.selectOption('15');
    opts.once('dialog', (dialog) => dialog.dismiss());
    await opts.click('#btn-undo-reset');
    check('设置草稿：取消撤销时保留重置后的编辑', await retention.inputValue() === '15');
    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-undo-reset');
    check('设置草稿：撤销重置完整恢复未完成的原文', await text.inputValue() === unfinished &&
      await retention.inputValue() === '60' && await guarded());

    await opts.click('#btn-changes');
    await saveElsewhere(changed);
    await opts.waitForSelector('#btn-reload');
    check('修改概览：查看草稿时能得知其他页面已保存新设置', await opts.isVisible('#changes-conflict') &&
      await opts.isDisabled('#btn-save') && await retention.inputValue() === '60');
    const viewport = opts.viewportSize();
    await opts.setViewportSize({ width: 320, height: 224 });
    await opts.locator('#change-list .restore').last().focus();
    check('修改概览：小窗口下冲突信息不会遮住键盘操作', await opts.locator('.restore:focus').evaluate((button) => {
      const box = button.closest('dialog').getBoundingClientRect();
      const item = button.getBoundingClientRect();
      return item.top >= box.top && item.bottom <= box.bottom && button.closest('ul').clientHeight > 0;
    }));
    await opts.setViewportSize(viewport);
    await opts.click('#btn-close-changes');
    opts.once('dialog', (dialog) => dialog.dismiss());
    await opts.click('#btn-reload');
    check('设置冲突：阻止旧页面覆盖新设置，取消载入后保留草稿', await opts.isDisabled('#btn-save') &&
      await text.inputValue() === unfinished && await guarded());
    await saveElsewhere(original.minConfidence);
    await opts.waitForSelector('#btn-reload', { state: 'hidden' });
    check('设置冲突：另一页还原保存值后可继续编辑', await opts.isEnabled('#btn-save') && await retention.inputValue() === '60');
    await opts.locator('#backup-file').setInputFiles(file);
    await opts.press('#backup-all', 'Space');
    await saveElsewhere(changed);
    await opts.waitForSelector('#btn-reload');
    check('备份选择：其他页面保存后关闭预览，焦点移到冲突提示并保留本地草稿',
      await opts.isHidden('#backup-preview') && await opts.isDisabled('#btn-backup-apply') &&
      await opts.isDisabled('#btn-backup-import') && await opts.locator('#save-status:focus').count() === 1 &&
      await retention.inputValue() === '60' && await text.inputValue() === unfinished);
    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-reload');
    await opts.waitForSelector('#save-status.ok');
    check('设置冲突：确认载入后采用新值并解除离页提醒', !await guarded() &&
      await opts.inputValue('[name="minConfidence"]') === changed && await text.inputValue() === original.customRules);
    await saveElsewhere(original.minConfidence);
    await opts.waitForFunction((value) => document.querySelector('[name="minConfidence"]').value === value, original.minConfidence);
    check('设置同步：未编辑的页面跟随另一页保存的值', await opts.isHidden('#btn-reload') && !await guarded());
    await retention.selectOption('60');
    await saveElsewhere(changed);
    await opts.waitForSelector('#btn-merge');
    await retention.focus();
    await retention.selectOption(String(original.retentionMinutes));
    await opts.waitForSelector('#btn-save:enabled');
    check('设置冲突：手动选回载入值时同步另一页保存的修改', !await guarded() && await opts.isHidden('#btn-merge') &&
      await opts.inputValue('[name="minConfidence"]') === changed &&
      await retention.evaluate((field) => document.activeElement === field));
    await number.fill('');
    await saveElsewhere(original.minConfidence);
    await opts.waitForSelector('#btn-merge');
    await number.pressSequentially(String(original.maxSourcemapSizeMB) + '0');
    check('设置冲突：输入途经原值时可连续键入，保留手动合并入口',
      await number.inputValue() === String(original.maxSourcemapSizeMB) + '0' && await opts.isVisible('#btn-merge'));
    await number.fill(String(original.maxSourcemapSizeMB));
    const toggle = opts.locator('[name="accumulateAcrossPages"]');
    await toggle.click();
    await toggle.click();
    await opts.waitForSelector('#btn-save:enabled');
    check('设置冲突：手动切回原开关后解除冲突', !await guarded() && await opts.isHidden('#btn-reload') &&
      await opts.inputValue('[name="minConfidence"]') === original.minConfidence);
    await retention.selectOption('60');
    await number.fill('48');
    await opts.click('#btn-changes');
    await saveElsewhere(changed);
    await opts.waitForSelector('#changes-conflict');
    await opts.getByRole('button', { name: '还原会话自动清理' }).press('Enter');
    check('设置冲突：部分还原保留剩余草稿及旧基线',
      await guarded() && await opts.isVisible('#changes-conflict') && await number.inputValue() === '48' &&
      await opts.inputValue('[name="minConfidence"]') === original.minConfidence);
    await opts.locator('#change-list .restore').press('Enter');
    await opts.waitForSelector('#btn-save:enabled');
    check('设置冲突：最后一项还原后同步其他窗口最新值，聚焦同步提示',
      await opts.inputValue('[name="minConfidence"]') === changed && await opts.isHidden('#btn-reload') && !await guarded() &&
      await opts.isVisible('#save-status:focus') && (await opts.innerText('#save-status')).includes('同步最新设置'));
    opts.once('dialog', (dialog) => dialog.accept());
    await opts.click('#btn-reset');
    await saveElsewhere(original.minConfidence);
    await opts.waitForSelector('#btn-merge');
    await opts.click('#btn-undo-reset');
    await opts.waitForSelector('#btn-save:enabled');
    check('设置冲突：撤销重置回到无修改状态时同步最新值',
      !await guarded() && await opts.isHidden('#btn-merge') && await opts.isVisible('#save-status:focus') &&
      await opts.inputValue('[name="minConfidence"]') === original.minConfidence);
    await checkDraftMerge(opts, other, check, original);
  } finally {
    await other.close();
    await opts.evaluate((settings) => chrome.storage.local.set({ settings }), original);
  }
}

async function checkLegacyScope(opts, check, original) {
  const whitelist = opts.locator('textarea[name="whitelist"]');
  const preview = opts.locator('#scope-preview');
  const setSettings = (settings) => opts.evaluate((settings) => chrome.storage.local.set({ settings }), settings);
  const legacy = [...original.whitelist, 'first.invalid,second.invalid', 'third.invalid\nfourth.invalid'];
  try {
    await setSettings({ ...original, whitelist: legacy });
    await opts.reload();
    await opts.waitForSelector('#form:not([inert])');
    await whitelist.fill((await whitelist.inputValue()) + '\nnew.invalid,added.invalid');
    for (const host of ['first.invalid', 'third.invalid', 'fourth.invalid']) {
      await preview.fill(host);
      check(`旧名单：编辑相邻行不会为 ${host} 新增授权`,
        await opts.getAttribute('#scope-preview-result', 'data-reason') === 'not-whitelisted');
    }
    await opts.click('#btn-save');
    await opts.waitForSelector('#save-status.ok');
    const saved = await opts.evaluate(async () => (await chrome.storage.local.get('settings')).settings.whitelist);
    check('旧名单：保留原数组边界，只拆分新输入的主机',
      JSON.stringify(saved) === JSON.stringify([...legacy, 'new.invalid', 'added.invalid']));
    const invalid = 'https://invalid..test/private-path-marker';
    await preview.fill(invalid);
    check('授权预览：粘贴无效地址时清除私密路径', !(await preview.inputValue()).includes('private-path-marker'));
    await preview.fill('');
    await preview.pressSequentially(invalid);
    await preview.blur();
    check('授权预览：手动输入无效地址失焦后清除私密路径', !(await preview.inputValue()).includes('private-path-marker'));
  } finally {
    await setSettings(original);
  }
}

export async function checkPreferences({ opts, check }) {
  const retention = opts.locator('[name="retentionMinutes"]');
  const whitelist = opts.locator('textarea[name="whitelist"]');
  const backup = opts.locator('#backup-file');
  const saved = () => opts.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  const original = await saved();
  const [download] = await Promise.all([opts.waitForEvent('download'), opts.click('#btn-backup-export')]);
  const buffer = await readFile(await download.path());
  const parsed = JSON.parse(buffer.toString());
  check('备份：导出草稿中的偏好，排除站点、权限和规则', parsed.preferences.retentionMinutes === 0 &&
    download.suggestedFilename() === 'jsferret-preferences.json' &&
    !/localhost|jsferret-demo|whitelist|blacklist|fetchChunks|localOnly|customRules/.test(buffer.toString()));
  const file = { name: 'backup.json', mimeType: 'application/json', buffer };
  await retention.selectOption('60');
  await backup.setInputFiles(file);
  await opts.waitForSelector('#backup-preview');
  check('备份：导入预览只显示有变化的偏好', await opts.locator('#backup-preview tbody tr').count() === 1 &&
    await retention.inputValue() === '60');
  await opts.click('#btn-backup-cancel');
  check('备份：取消后保留编辑中的值', await retention.inputValue() === '60' && await opts.isHidden('#backup-preview'));
  parsed.preferences.whitelist = ['private.invalid'];
  await backup.setInputFiles({ ...file, buffer: Buffer.from(JSON.stringify(parsed)) });
  await opts.waitForSelector('#backup-status.error');
  check('备份：拒绝额外的授权字段', await opts.isHidden('#backup-preview') &&
    await whitelist.inputValue() === original.whitelist.join('\n') && !(await opts.content()).includes('private.invalid'));
  await backup.setInputFiles(file);
  await opts.click('#btn-backup-apply');
  check('备份：仅应用到草稿，原站点权限保持一致', await retention.inputValue() === '0' &&
    await whitelist.inputValue() === original.whitelist.join('\n') &&
    JSON.stringify(await saved()) === JSON.stringify(original));
  await checkSettingsNavigation(opts, check);
  await checkPatternReview(opts, check, original);
  await checkDraftChanges(opts, check, original);
  await checkBackupSelection(opts, check, file);
  await checkDeferredNumbers(opts, check, original);
  await checkDraftProtection(opts, check, original, file);
  await checkLegacyScope(opts, check, original);
}

export async function checkLocalOnly({ opts, popup, page, site, tabId, waitUntil, check }) {
  const localOnly = opts.locator('[name="localOnly"]');
  const inline = opts.locator('[name="analyzeInline"]');
  await localOnly.check();
  await opts.fill('#scope-preview', page.url());
  check('仅本地处理：禁用网络相关选项并保留原值', await opts.isDisabled('[name="analyzeExternal"]') &&
    await opts.isChecked('[name="analyzeExternal"]') && await opts.isDisabled('[name="fetchChunks"]') &&
    await opts.isChecked('[name="fetchChunks"]') && await opts.isDisabled('[name="guessSourcemap"]') &&
    await opts.isEnabled('[name="parseSourcemap"]') && await opts.getAttribute('#scope-preview-result', 'data-reason') === 'local-only');
  await inline.uncheck();
  check('仅本地处理：没有可处理内容时给出提示', await opts.isVisible('#local-only-warning') &&
    await opts.getAttribute('#scope-preview-result', 'data-reason') === 'local-empty');
  await inline.check();
  await opts.selectOption('[name="retentionMinutes"]', '60');
  await opts.click('#btn-save');
  const snapshot = () => popup.evaluate(async (key) => (await chrome.storage.session.get(key))[key], 'tab:' + tabId);
  await waitUntil(async () => (await snapshot())?.paused, '保存仅本地模式后清空旧结果并暂停');
  site.log.length = 0;
  await page.reload();
  await waitUntil(async () => (await snapshot())?.findings.some((f) => f.value === '/api/spa/late-endpoint'), '本地模式已处理延迟内联内容');
  const state = await snapshot();
  check('仅本地处理：内联脚本和内联 map 正常处理', state.files.length > 0 &&
    state.files.every((file) => file.kind === 'inline' || file.inlineMap) && state.files.some((file) => file.inlineMap));
  check('仅本地处理：页面正常加载外链，扩展对站点的请求数为零', site.log.some((e) => e.dest === 'script') &&
    !site.log.some((e) => e.dest === 'empty') && !state.stats.loaded && !state.stats.active);
  await popup.waitForFunction(() => document.getElementById('retention').textContent.includes('自动清理'));
  check('仅本地处理：弹窗同步权限和自动清理时间', (await popup.textContent('#scope-pill')).includes('仅本地'));
}

export async function checkPatternReview(opts, check, original) {
  const viewport = opts.viewportSize();
  const white = opts.locator('[name="whitelist"]');
  const black = opts.locator('[name="blacklist"]');
  const panel = opts.locator('#pattern-review');
  const header = panel.locator('summary');
  const status = panel.locator('#pattern-status');
  const rows = panel.locator('li button');
  const saved = () => opts.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  const selection = (field) => field.evaluate((element) => {
    if (element !== document.activeElement) return null;
    return element.value.slice(element.selectionStart, element.selectionEnd);
  });
  const draft = [
    '# private-marker,skip.invalid', '', ' keep.invalid ', 'https://KEEP.invalid:443/private-marker?q=secret',
    'site.private.invalid', '*.private.invalid', '*.example.invalid', 'left.invalid,right.invalid', 'other.invalid', 'bad host',
  ];
  const blocked = ['*.private.invalid', 'example.invalid', 'foo.private.invalid', 'EXAMPLE.invalid'];
  const requests = [];
  const record = (request) => requests.push(request.url());
  opts.on('request', record);
  try {
    await opts.setViewportSize({ width: 320, height: 640 });
    await header.press('Enter');
    await status.filter({ hasText: /未发现|待核对/ }).waitFor();
    check('名单检查：键盘展开已保存的名单，保持原有保存状态',
      await opts.isHidden('#btn-changes') && await opts.locator('#pattern-review[open]').isVisible());
    await white.fill(draft.join('\n'));
    await black.fill(blocked.join('\n'));
    await status.filter({ hasText: '共 6 行待核对' }).waitFor();
    const notes = await rows.allTextContents();
    check('名单检查：各行分开列出重复、通配覆盖、全部排除和格式问题，保留空行与注释行号',
      notes.length === 6 && notes[0].includes('白名单第 4 行与第 3 行重复') &&
      /第 5 行.*覆盖.*被黑名单第 1 行排除/.test(notes[1]) && notes[2].includes('白名单第 6 行') &&
      notes[3].includes('第 10 行格式有误') && notes[4].includes('黑名单第 3 行') &&
      notes[5].includes('黑名单第 4 行与第 2 行重复'));
    const view = await panel.evaluate((element) => element.outerHTML) + await panel.ariaSnapshot();
    check('名单检查：窄屏完整显示，结果与读屏说明只含行号和原因',
      !/private-marker|\.invalid|bad host|secret/.test(view) &&
      await opts.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await rows.first().focus();
    await opts.keyboard.down('Enter');
    await opts.keyboard.down('Enter');
    await opts.keyboard.up('Enter');
    check('名单检查：长按回车定位白名单原文，保留注释、无效输入和草稿标记',
      await selection(white) === draft[3] && await white.inputValue() === draft.join('\n') &&
      await opts.isVisible('#save-status.dirty') && await opts.isHidden('#pattern-errors'));
    await rows.last().press('Space');
    check('名单检查：空格定位黑名单，检查保留草稿和原设置',
      await selection(black) === blocked[3] && await black.inputValue() === blocked.join('\n') &&
      JSON.stringify(await saved()) === JSON.stringify(original));
    await opts.emulateMedia({ media: 'print' });
    check('名单检查：打印隐藏核对内容', await panel.isHidden());
    await opts.emulateMedia({ media: 'screen' });

    await black.fill('');
    await white.fill(Array.from({ length: 15 }, (_, index) => 'private.invalid:' + (index + 1)).join('\n'));
    await status.filter({ hasText: '共 14 行待核对' }).waitFor();
    await opts.press('#pattern-next', 'Enter');
    check('名单检查：大名单分页，翻页后键盘焦点落在本页首项',
      await rows.count() === 6 && await rows.first().evaluate((button) => button === document.activeElement) &&
      await opts.isDisabled('#pattern-next') && await opts.isEnabled('#pattern-previous'));
    await white.evaluate((field) => { field.scrollTop = 0; });
    await rows.last().press('Enter');
    check('名单检查：跳到末行时选中文本，并滚动至输入框可见区域',
      await selection(white) === 'private.invalid:15' && await white.evaluate((field) => field.scrollTop > 0));
    await white.fill('single.invalid');
    await status.filter({ hasText: '未发现' }).waitFor();
    check('名单检查：草稿修正后移除旧结果和翻页按钮，全程本地处理',
      !await rows.count() && await opts.isHidden('#pattern-pager') && !requests.length);
  } finally {
    opts.off('request', record);
    await opts.emulateMedia({ media: 'screen' });
    if (await opts.isVisible('#pattern-review[open]')) await header.press('Enter');
    await white.fill(original.whitelist.join('\n'));
    await black.fill(original.blacklist.join('\n'));
    await opts.setViewportSize(viewport);
  }
}

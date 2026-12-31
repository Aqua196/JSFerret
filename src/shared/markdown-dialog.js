import { downloadText, h } from './dom.js';
import { markdownText, previewNotes, selectPreviewRows, spreadsheetText } from './report-markdown.js';

const privacyNote = '仅含匿名统计，已省略导出时间。';

// 打印会隐藏操作区。部分浏览器切回屏幕时将焦点留在 body 上。
function retainPrintFocus(dialog) {
  let lastFocused;
  const media = matchMedia('print');
  dialog.addEventListener('focusin', (event) => { lastFocused = event.target; });
  function restore() {
    if (!media.matches && dialog.open && document.activeElement === document.body) lastFocused?.focus();
  }
  media.addEventListener('change', restore);
  dialog.addEventListener('close', () => media.removeEventListener('change', restore), { once: true });
}

function renderPreview(report) {
  const article = h('article', { id: 'markdown-content', tabindex: 0, autofocus: true, 'aria-label': '分享预览' });
  if (!report) return article;
  const { title, details, headings, rows } = report;
  article.append(h('h3', {}, title), ...details.map((line) => h('p', {}, line)),
    ...previewNotes(report).map((note) => h('p', { class: 'hint' }, note)));
  if (!rows.length) return article;
  const wide = rows.some((row) => row.slice(1).some((value) => String(value).length > 7));
  const tableClass = wide ? 'wide' : headings.length > 2 && 'multiple';
  const header = h('tr', {}, headings.map((label) => h('th', { scope: 'col' }, label)));
  const body = rows.map(([label, ...values]) => h('tr', {},
    h('th', { scope: 'row' }, label),
    values.map((value, index) => h('td', { 'data-label': headings[index + 1] }, value ?? '—'))));
  article.append(h('table', { 'aria-label': title, class: tableClass },
    h('thead', {}, header), h('tbody', {}, body)));
  return article;
}

function chooseMetrics(report, current, finish) {
  const included = new Set(current.rows);
  const all = h('input', { type: 'checkbox', 'aria-controls': 'markdown-metrics' });
  const checks = report.rows.map((row) => h('input', { type: 'checkbox', checked: included.has(row) }));
  const list = h('div', { id: 'markdown-metrics', role: 'group', 'aria-label': '可分享的指标' },
    checks.map((check, index) => h('label', {}, check, report.rows[index][0])));
  const status = h('span', { role: 'status', 'aria-atomic': 'true' });
  const apply = h('button', { type: 'button', class: 'primary' }, '应用');
  const cancel = h('button', { type: 'button', onclick: () => finish() }, '取消');
  const picker = h('div', { id: 'markdown-pick' },
    h('div', { class: 'heading' }, h('label', {}, all, '全选'), status), list,
    h('div', { class: 'heading' }, cancel, apply));

  function update() {
    const count = checks.filter((check) => check.checked).length;
    all.checked = count === checks.length;
    all.indeterminate = count > 0 && !all.checked;
    apply.disabled = !count;
    status.textContent = count ? `已选 ${count} / ${checks.length} 项` : '请至少选择一项';
  }

  all.addEventListener('change', () => {
    for (const check of checks) check.checked = all.checked;
    update();
  });
  list.addEventListener('change', update);
  apply.addEventListener('click', () => {
    const view = selectPreviewRows(report, (_, index) => checks[index].checked);
    if (view) finish(view);
  });
  update();
  return picker;
}

/** 每次打开都从当前选择生成一份快照。关闭后丢弃正文和复制状态。 */
export function bindMarkdown(button, { title, filename, render }) {
  let active = null;
  function close() {
    if (!active) return;
    active.close();
    active.querySelector('textarea').value = '';
    active.replaceChildren();
    active.remove();
    active = null;
    button.focus({ preventScroll: true });
    const bounds = button.getBoundingClientRect();
    if (bounds.top < 0 || bounds.bottom > innerHeight) button.scrollIntoView({ block: 'nearest' });
  }

  button.addEventListener('click', () => {
    if (button.disabled || active) return;
    const report = render();
    let current = report;
    let text;
    let article = renderPreview(current);
    let sourceVisible = false;
    const preview = h('textarea', { readonly: true, hidden: true, autocomplete: 'off', spellcheck: 'false' });
    const status = h('p', { id: 'markdown-note', role: 'status', 'aria-atomic': 'true' });
    const format = h('select', { 'aria-label': '分享格式', autocomplete: 'off', disabled: !report },
      h('option', { value: 'md' }, 'Markdown'),
      h('option', { value: 'tsv' }, '表格 TSV'));
    const copy = h('button', { type: 'button', class: 'primary', disabled: !report });
    const save = h('button', { type: 'button', disabled: !report });
    const toggle = h('button', { type: 'button', disabled: !report }, '查看原文');
    const choose = h('button', { type: 'button', hidden: !report || report.rows.length < 2 }, '选择指标');
    const heading = h('div', { class: 'heading' },
      h('h2', { id: 'markdown-title' }, title + ' · 分享预览'),
      choose, h('button', { type: 'button', onclick: close }, '关闭'));
    const actions = h('div', { class: 'heading markdown-actions' }, format, toggle, save, copy);
    const dialog = h('dialog', {
      id: 'markdown-preview', 'aria-labelledby': 'markdown-title', 'aria-describedby': 'markdown-note',
    }, heading, article, preview, status, actions);

    function updateFormat() {
      const spreadsheet = format.value === 'tsv';
      text = spreadsheet ? spreadsheetText(current) : markdownText(current);
      copy.textContent = spreadsheet ? '复制表格' : '复制 Markdown';
      save.textContent = '下载 .' + format.value;
      preview.setAttribute('aria-label', spreadsheet ? 'TSV 源文' : 'Markdown 源文');
      // 文件保留 BOM，剪贴板和手动复制使用相同的无 BOM 文字。
      preview.value = text?.replace(/^\uFEFF/, '') || '';
      preview.setSelectionRange(0, 0);
      preview.scrollTop = 0;
      preview.scrollLeft = 0;
      status.textContent = spreadsheet ? '已省略时间。可粘贴到电子表格，未知值留空。' : privacyNote;
      if (!text) status.textContent = '生成失败，请重新导入摘要。';
    }
    format.addEventListener('change', updateFormat);

    function showSource(source) {
      sourceVisible = source;
      article.hidden = source;
      preview.hidden = !source;
      toggle.textContent = source ? '查看排版' : '查看原文';
      (source ? preview : article).focus();
    }

    function finishSelection(result) {
      dialog.querySelector('#markdown-pick').remove();
      actions.hidden = false;
      choose.hidden = false;
      if (result) current = result;
      updateFormat();
      if (result) {
        const next = renderPreview(current);
        article.replaceWith(next);
        article = next;
        showSource(false);
        return;
      }
      article.hidden = sourceVisible;
      preview.hidden = !sourceVisible;
      choose.focus();
    }

    choose.addEventListener('click', () => {
      const picker = chooseMetrics(report, current, finishSelection);
      article.hidden = true;
      preview.hidden = true;
      choose.hidden = true;
      actions.hidden = true;
      status.textContent = '只分享勾选的指标，保留报告状态和最低置信度。';
      status.before(picker);
      picker.querySelector('input').focus();
    });
    toggle.addEventListener('click', () => showSource(!sourceVisible));
    copy.addEventListener('click', async () => {
      if (copy.hasAttribute('aria-disabled')) return;
      copy.setAttribute('aria-disabled', 'true');
      choose.disabled = true;
      format.disabled = true;
      status.textContent = '正在复制…';
      try {
        await navigator.clipboard.writeText(preview.value);
        if (dialog.open) status.textContent = format.value === 'tsv' ? '已复制表格。' : '已复制 Markdown。';
      } catch {
        if (!dialog.open) return;
        showSource(true);
        preview.select();
        status.textContent = '已选中全文，请按 Ctrl+C 或 ⌘C 复制。';
      } finally {
        copy.removeAttribute('aria-disabled');
        choose.disabled = false;
        format.disabled = false;
      }
    });
    save.addEventListener('click', () => {
      try {
        const name = filename + '.' + format.value;
        const type = format.value === 'tsv' ? 'text/tab-separated-values' : 'text/markdown';
        downloadText(name, text, type);
        status.textContent = '已开始下载 ' + name + '。';
      } catch {
        status.textContent = '下载失败，可复制后在本地保存。';
      }
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (dialog.querySelector('#markdown-pick')) finishSelection();
      else close();
    });
    // 阻止预览中的撤销快捷键改变背后的摘要选择。
    dialog.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') event.stopPropagation();
    });
    active = dialog;
    document.body.append(dialog);
    updateFormat();
    retainPrintFocus(dialog);
    dialog.showModal();
  });
  return close;
}

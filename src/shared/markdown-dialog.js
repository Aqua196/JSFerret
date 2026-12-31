import { downloadText, h } from './dom.js';
import { markdownText } from './report-markdown.js';

function renderPreview(report) {
  const article = h('article', { id: 'markdown-content', tabindex: 0, autofocus: true, 'aria-label': '分享预览' });
  if (!report) return article;
  const { title, details, notes, headings, rows } = report;
  article.append(h('h3', {}, title), ...details.map((line) => h('p', {}, line)),
    ...notes.map((note) => h('p', { class: 'hint' }, note)));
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
    const text = markdownText(report);
    const article = renderPreview(report);
    const preview = h('textarea', {
      readonly: true, hidden: true, autocomplete: 'off', spellcheck: 'false',
      'aria-label': 'Markdown 源文', value: text || '',
    });
    const status = h('p', { id: 'markdown-note', role: 'status', 'aria-atomic': 'true' },
      text ? '仅含匿名统计，已省略导出时间。' : '生成失败，请重新导入摘要。');
    const copy = h('button', { type: 'button', class: 'primary', disabled: !text }, '复制 Markdown');
    const save = h('button', { type: 'button', disabled: !text }, '下载 .md');
    const toggle = h('button', { type: 'button', disabled: !text }, '查看原文');
    const heading = h('div', { class: 'heading' },
      h('h2', { id: 'markdown-title' }, title + ' · Markdown'),
      h('button', { type: 'button', onclick: close }, '关闭'));
    const dialog = h('dialog', {
      id: 'markdown-preview', 'aria-labelledby': 'markdown-title', 'aria-describedby': 'markdown-note',
    }, heading, article, preview, status, h('div', { class: 'heading markdown-actions' }, toggle, save, copy));

    function showSource(source) {
      article.hidden = source;
      preview.hidden = !source;
      toggle.textContent = source ? '查看排版' : '查看原文';
      (source ? preview : article).focus();
    }

    toggle.addEventListener('click', () => showSource(preview.hidden));
    copy.addEventListener('click', async () => {
      if (copy.hasAttribute('aria-disabled')) return;
      copy.setAttribute('aria-disabled', 'true');
      status.textContent = '正在复制…';
      try {
        await navigator.clipboard.writeText(preview.value);
        if (dialog.open) status.textContent = '已复制 Markdown。';
      } catch {
        if (!dialog.open) return;
        showSource(true);
        preview.select();
        status.textContent = '已选中全文，请按 Ctrl+C 或 ⌘C 复制。';
      } finally {
        copy.removeAttribute('aria-disabled');
      }
    });
    save.addEventListener('click', () => {
      try {
        downloadText(filename, preview.value, 'text/markdown');
        status.textContent = '已开始下载 ' + filename + '。';
      } catch {
        status.textContent = '下载失败，可复制后在本地保存。';
      }
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close();
    });
    // 阻止预览中的撤销快捷键改变背后的摘要选择。
    dialog.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') event.stopPropagation();
    });
    active = dialog;
    document.body.append(dialog);
    preview.setSelectionRange(0, 0);
    dialog.showModal();
  });
  return close;
}

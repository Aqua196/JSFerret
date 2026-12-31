import { h } from '../shared/dom.js';

const PAGE_SIZE = 8;

function selectLine(field, line) {
  const rows = field.value.split('\n');
  let start = 0;
  for (let index = 0; index < line - 1; index++) start += rows[index].length + 1;
  field.focus({ preventScroll: true });
  field.setSelectionRange(start, start + rows[line - 1].length, 'backward');
  // 展开检查时每行只占一行高度。按全文实际高度定位，避免长名单中累积行距舍入误差。
  field.scrollTop = (line - 0.5) / rows.length * field.scrollHeight - field.clientHeight / 2;
  field.scrollLeft = 0;
  field.scrollIntoView({ block: 'center', inline: 'nearest' });
}

export function setupPatternReview(form, readIssues) {
  const panel = document.getElementById('pattern-review');
  const status = document.getElementById('pattern-status');
  const list = document.getElementById('pattern-issues');
  const pager = document.getElementById('pattern-pager');
  const previous = document.getElementById('pattern-previous');
  const next = document.getElementById('pattern-next');
  let timer;
  let issues = [];
  let start = 0;

  function showPage(offset) {
    start = offset;
    const end = Math.min(start + PAGE_SIZE, issues.length);
    const total = issues.length;
    pager.hidden = total <= PAGE_SIZE;
    previous.disabled = start === 0;
    next.disabled = end === total;
    const range = pager.hidden ? '' : `，当前第 ${start / PAGE_SIZE + 1} / ${Math.ceil(total / PAGE_SIZE)} 页`;
    status.textContent = total ? `共 ${total} 行待核对${range}。选择行号可定位到原文。`
      : '未发现重复、通配覆盖或被黑名单完全排除的行。';
    list.replaceChildren(...issues.slice(start, end).map(({ name, line, reason }) => {
      const label = name === 'whitelist' ? '白名单' : '黑名单';
      return h('li', null, h('button', { type: 'button', onclick: () => selectLine(form.elements[name], line) },
        h('strong', null, `${label}第 ${line} 行`), h('span', null, reason)));
    }));
  }

  function turnPage(offset) {
    showPage(offset);
    list.querySelector('button').focus();
  }
  previous.addEventListener('click', () => turnPage(start - PAGE_SIZE));
  next.addEventListener('click', () => turnPage(start + PAGE_SIZE));

  // 长按回车定位时，焦点已经转到文本框，重复按键可能用换行替换所选条目。
  let locating = false;
  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (!event.repeat) locating = panel.contains(event.target);
    else if (locating) event.preventDefault();
  });

  function check() {
    clearTimeout(timer);
    if (!panel.open) return;
    issues = readIssues();
    showPage(0);
  }

  // 折叠时不解析。编辑和整份草稿替换时立即撤下旧行号，连续输入结束后再检查。
  function refresh() {
    clearTimeout(timer);
    issues = [];
    list.replaceChildren();
    pager.hidden = true;
    status.textContent = panel.open ? '正在检查…' : '';
    if (panel.open) timer = setTimeout(check, 180);
  }
  panel.addEventListener('toggle', () => {
    if (panel.open) check();
    else refresh();
  });
  return refresh;
}

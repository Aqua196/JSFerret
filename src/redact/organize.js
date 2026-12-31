import { h } from '../shared/dom.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { reportStatus } from '../shared/report-metrics.js';
import { formatReportTime } from '../shared/report-time.js';

function sum(group) {
  return Object.values(group).reduce((total, value) => total + value, 0);
}

function makeRow(summary, index, current, hideTime) {
  const name = `原第 ${index + 1} 份`;
  const counts = `发现 ${sum(summary.counts)} · 文件 ${sum(summary.files)}`;
  const status = `最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]} · ${reportStatus(summary)}`;
  return h('li', { dataset: { index } },
    h('label', {},
      h('input', { type: 'checkbox', checked: true, autocomplete: 'off' }),
      h('span', { class: 'organize-details' },
        h('strong', {}, name, current && h('span', { class: 'chip accent' }, '当前预览')),
        h('span', {}, counts),
        !hideTime && h('time', { datetime: summary.exportedAt }, formatReportTime(summary.exportedAt)),
        h('span', { class: 'hint' }, status))),
    h('select', { 'aria-label': name + '的新序号', autocomplete: 'off' }),
  );
}

// 草稿中只移动行和切换勾选。即使计数、时间完全相同，也按原下标区分两份摘要。
export function createOrganizer(dialog, onApply) {
  const $ = (name) => dialog.querySelector('#organize-' + name);
  const list = $('list');
  const all = $('all');
  const apply = $('apply');

  function selected() {
    return Array.from(list.children).filter((row) => row.querySelector('input').checked);
  }

  function update(message = '') {
    const kept = selected();
    const count = kept.length;
    const total = list.childElementCount;
    all.checked = count === total;
    all.indeterminate = count > 0 && count < total;
    apply.disabled = !count || (count === total && kept.every((row, i) => Number(row.dataset.index) === i));
    $('status').textContent = message + (count ? `保留 ${count} / ${total} 份` : '请至少保留一份摘要');
    for (const row of list.children) {
      const field = row.querySelector('select');
      const index = kept.indexOf(row);
      field.hidden = index === -1;
      if (field.hidden) continue;
      if (field.length !== count) {
        field.replaceChildren(...kept.map((_, i) => h('option', { value: i + 1 }, `第 ${i + 1} 份`)));
      }
      field.selectedIndex = index;
      field.disabled = count < 2;
    }
  }

  all.addEventListener('change', () => {
    for (const box of list.querySelectorAll('input')) box.checked = all.checked;
    update();
  });
  list.addEventListener('change', ({ target }) => {
    if (!target.matches('select')) return update();
    const row = target.closest('li');
    const kept = selected();
    const to = target.selectedIndex;
    const before = kept.indexOf(row) > to ? kept[to] : kept[to].nextElementSibling;
    list.insertBefore(row, before);
    update(`原第 ${Number(row.dataset.index) + 1} 份移到第 ${to + 1} 份。`);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  });

  function reorder(rows, message) {
    list.replaceChildren(...rows);
    list.scrollTop = 0;
    update(message);
  }
  $('original').addEventListener('click', () => {
    reorder(Array.from(list.children).sort((a, b) => a.dataset.index - b.dataset.index), '已恢复原序。');
  });
  $('time').addEventListener('click', () => {
    if ($('time').hidden) return;
    const time = (row) => Date.parse(row.querySelector('time').dateTime);
    reorder(Array.from(list.children).sort((a, b) => time(a) - time(b)), '已按时间升序排列。');
  });
  $('reverse').addEventListener('click', () => reorder(Array.from(list.children).reverse(), '已倒序排列。'));

  function close() {
    dialog.close();
    list.replaceChildren();
    $('status').textContent = '';
    all.checked = false;
    all.indeterminate = false;
    apply.disabled = true;
  }
  $('cancel').addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  apply.addEventListener('click', () => {
    const indices = selected().map((row) => Number(row.dataset.index));
    close();
    onApply(indices);
  });

  function open(summaries, current, hideTime) {
    $('time').hidden = hideTime;
    list.replaceChildren(...summaries.map((item, index) => makeRow(item, index, current === index, hideTime)));
    update();
    dialog.showModal();
    list.scrollTop = 0;
  }
  return { open, close };
}

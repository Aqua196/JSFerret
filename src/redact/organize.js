import { summaryCompleteness, summaryMetrics } from '../core/summary.js';
import { h } from '../shared/dom.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { REPORT_METRICS, reportStatus } from '../shared/report-metrics.js';
import { formatReportTime } from '../shared/report-time.js';

// 只按固定顺序读取统计和状态，保留旧版的未知值。组号跟随原始行，排序、取消勾选时不变。
function groupRows(summaries) {
  const groups = new Map();
  const rows = summaries.map((summary, index) => {
    const metrics = summaryMetrics(summary);
    const signature = JSON.stringify([
      summary.minConfidence, summaryCompleteness(summary), summary.frozen, summary.slim,
      ...REPORT_METRICS.map(({ group, key }) => metrics[group][key]),
    ]);
    const row = { summary, index, metrics };
    if (!groups.has(signature)) groups.set(signature, []);
    groups.get(signature).push(row);
    return row;
  });
  let groupCount = 0;
  for (const matches of groups.values()) {
    if (matches.length < 2) continue;
    // 每批最多 30 份，至多 15 组。用字母与列表中的原序号和新序号区分。
    const letter = String.fromCharCode('A'.charCodeAt(0) + groupCount);
    for (const row of matches) row.group = letter;
    groupCount++;
  }
  return { rows, groupCount };
}

function makeRow({ summary, index, metrics, group = '' }, current, hideTime) {
  const name = `原第 ${index + 1} 份`;
  const counts = `发现 ${metrics.counts.total} · 文件 ${metrics.files.total}`;
  const status = `最低置信度为${CONFIDENCE_TEXT[summary.minConfidence]} · ${reportStatus(summary)}`;
  return h('li', { dataset: { index, group } },
    h('label', {},
      h('input', { type: 'checkbox', checked: true, autocomplete: 'off' }),
      h('span', { class: 'organize-details' },
        h('strong', {}, name,
          group && h('span', { class: 'chip organize-group' }, `${group} 组`),
          current && h('span', { class: 'chip accent' }, '当前预览')),
        h('span', {}, counts),
        !hideTime && h('time', { datetime: summary.exportedAt }, formatReportTime(summary.exportedAt)),
        h('span', { class: 'hint' }, status))),
    h('select', { 'aria-label': name + '的新序号', autocomplete: 'off' }),
  );
}

function laterInGroup(rows) {
  const seen = new Set();
  const later = [];
  for (const row of rows) {
    const { group } = row.dataset;
    if (!group) continue;
    if (seen.has(group)) later.push(row);
    else seen.add(group);
  }
  return later;
}

// 草稿中只移动行和切换勾选。即使计数、时间完全相同，也按原下标区分两份摘要。
export function createOrganizer(dialog, onApply) {
  const $ = (name) => dialog.querySelector('#organize-' + name);
  const list = $('list');
  const all = $('all');
  const first = $('first');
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
    // 操作后保留键盘焦点，重新勾选同组摘要时即可再次使用。
    first.setAttribute('aria-disabled', String(!laterInGroup(kept).length));
    apply.disabled = !count || (count === total && kept.every((row, i) => Number(row.dataset.index) === i));
    const status = count ? `保留 ${count} / ${total} 份` : '请至少保留一份摘要';
    $('status').replaceChildren(message, h('span', {}, status));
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
  first.addEventListener('click', () => {
    const later = laterInGroup(selected());
    if (!later.length) return;
    for (const row of later) row.querySelector('input').checked = false;
    update(`已取消勾选 ${later.length} 份。`);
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
    $('matches').hidden = true;
    first.hidden = true;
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
    const { rows, groupCount } = groupRows(summaries);
    $('time').hidden = hideTime;
    $('matches').hidden = !groupCount;
    first.hidden = !groupCount;
    list.replaceChildren(...rows.map((row) => makeRow(row, current === row.index, hideTime)));
    update();
    dialog.showModal();
    list.scrollTop = 0;
  }
  return { open, close };
}

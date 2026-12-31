// file:// 下仅在内存里转交经过校验的统计。地址和导航历史只记录工具名。
import { exampleCollection } from './example.js';
import { cancelFilePicker } from '../../src/shared/file-input.js';

const pages = {
  redact: () => import('../../src/redact/redact.js'),
  compare: () => import('../../src/compare/compare.js'),
  trends: () => import('../../src/trends/trends.js'),
};
const heading = document.querySelector('h1');
const exampleNote = document.getElementById('example-note');
const tryExample = document.getElementById('try-example');
const resetExample = document.getElementById('reset-example');
const exampleTips = {
  redact: '试试整理摘要、切换预览或合并打印。',
  compare: '交换 A 和 B，或勾选“仅看变化”查看差值。',
  trends: '至少保留 2 份即可查看指标波动、对比首尾。',
};
const panels = new Map();
let active = null;
let originalPrivacy = false;

function requestedView() {
  const query = location.hash.slice(1) || location.search;
  const requested = new URLSearchParams(query).get('view');
  return Object.hasOwn(pages, requested) ? requested : 'redact';
}

function plainClick(event) {
  return event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}

function makePanel(view) {
  const panel = document.createElement('div');
  panel.append(document.getElementById(view).content);
  for (const element of panel.querySelectorAll('.extension-only')) element.remove();
  // 从开始导入到明确清空期间保留工作区，包括失败后仍可恢复的上一批摘要。
  panel.addEventListener('change', ({ target }) => {
    if (target.type === 'file' && target.files.length) tryExample.hidden = true;
  }, true);
  panel.addEventListener('drop', ({ target, dataTransfer }) => {
    if (target.closest('.drop-area') && dataTransfer?.files.length) tryExample.hidden = true;
  }, true);
  panel.addEventListener('click', ({ target }) => {
    // 移除最后一份时表格会隐藏，但仍有可撤销的摘要。
    const cancelledEmpty = target.id === 'btn-cancel-import' &&
      !panel.querySelector(':is(#result, #timeline, #undo-removal):not([hidden])');
    if (target.id === 'btn-clear' || cancelledEmpty) {
      tryExample.hidden = !exampleNote.hidden;
    }
  });
  // 即使控件在刷新后重新启用，也禁止把示例下载成可混入其他批次的文件。
  const exports = '#btn-download, #btn-collection, #btn-csv, #btn-current-csv, #btn-metric-csv, #btn-html, #btn-markdown, #btn-png';
  for (const button of panel.querySelectorAll(exports)) {
    button.classList.add('download');
    button.addEventListener('click', (event) => {
      if (!exampleNote.hidden) event.stopImmediatePropagation();
    }, true);
  }
  if (view === 'redact') {
    panel.querySelector('#next span').textContent = '直接使用匿名摘要';
    const note = document.createElement('span');
    note.id = 'example-single';
    note.textContent = '对比和趋势至少需要 2 份示例，可撤销整理或重置示例。';
    panel.querySelector('#organized-status').after(note);
  } else {
    const note = document.createElement('p');
    note.id = 'transfer-note';
    note.className = 'hint';
    if (view === 'compare') {
      note.textContent = '仅转交 A、B 两份摘要，离开后清空当前对比。';
      panel.querySelector('#save-pair').append(note);
    } else {
      note.textContent = '仅转交当前显示的摘要，离开后清空整条时间线。';
      panel.querySelector('#timeline > .heading').after(note);
    }
  }
  for (const target of Object.keys(pages)) {
    const link = panel.querySelector('#btn-' + target);
    if (!link) continue;
    link.href = '#view=' + target;
    if (view !== 'redact') {
      link.title = link.title.replace('在新标签页', '');
      link.setAttribute('aria-describedby', view === 'trends' ? 'timeline-title transfer-note' : 'transfer-note');
    }
    link.addEventListener('click', (event) => {
      if (!plainClick(event)) return;
      event.preventDefault();
      const text = active.module.summaryText();
      if (!text) return;
      history.pushState(null, '', link.hash);
      show(target, text);
    });
  }
  const timeHint = panel.querySelector('#time-hint').textContent;
  return { view, panel, timeHint, tab: document.querySelector('[data-view="' + view + '"]') };
}

function prepareExample() {
  const example = !exampleNote.hidden;
  for (const input of active.panel.querySelectorAll('input[type=file]')) input.disabled = example;
  active.panel.querySelector('#time-hint').textContent = example ? '勾选后，预览、打印和转交均省略导出时间。' : active.timeHint;
  if (active.view === 'redact') {
    active.panel.querySelector('#source-title').textContent = example ? '预览设置' : '打开报告与匿名摘要';
  }
  resetExample.hidden = !example;
  document.getElementById('example-tip').textContent = example ? exampleTips[active.view] : '';
  document.title = 'JSFerret ' + active.tab.textContent + (example ? ' · 示例数据' : '');
  heading.textContent = document.title;
}

function focusTitle() {
  window.scrollTo(0, 0);
  heading.focus({ preventScroll: true });
}

async function show(view, text) {
  if (active?.view === view) return;
  const previous = active;
  const hideTime = !exampleNote.hidden && previous?.panel.querySelector('#hide-time').checked;
  if (previous) {
    previous.module.clear();
    previous.tab.removeAttribute('aria-current');
    for (const area of previous.panel.querySelectorAll('.dragging')) area.classList.remove('dragging');
  }
  if (!panels.has(view)) panels.set(view, makePanel(view));
  active = panels.get(view);
  active.tab.setAttribute('aria-current', 'page');
  (previous?.panel || document.getElementById('loading')).replaceWith(active.panel);
  prepareExample();
  active.panel.querySelector('#btn-pick, #pick-pair').after(tryExample);
  tryExample.hidden = !!text || !exampleNote.hidden;
  // 模块只在第一次显示时绑定控件。再次进入时复用已清空的视图。
  active.module ??= await pages[view]();
  if (!text && !exampleNote.hidden) text = exampleCollection();
  if (hideTime) active.panel.querySelector('#hide-time').checked = true;
  if (text) await active.module.importSummaryText(text);
  if (previous) focusTitle();
}

// 仅在工具空闲且没有可恢复内容时提供示例。
tryExample.addEventListener('click', async () => {
  if (!active?.module || tryExample.hidden || !exampleNote.hidden) return;
  cancelFilePicker();
  originalPrivacy = active.panel.querySelector('#hide-time').checked;
  tryExample.hidden = true;
  exampleNote.hidden = false;
  prepareExample();
  await active.module.importSummaryText(exampleCollection());
  focusTitle();
});
resetExample.addEventListener('click', async () => {
  if (exampleNote.hidden) return;
  const hideTime = active.panel.querySelector('#hide-time');
  const hidden = hideTime.checked;
  active.module.clear();
  hideTime.checked = hidden;
  await active.module.importSummaryText(exampleCollection());
  focusTitle();
});
function exitExample() {
  if (exampleNote.hidden) return;
  active.module.clear();
  exampleNote.hidden = true;
  tryExample.hidden = false;
  prepareExample();
  if (originalPrivacy) {
    const hideTime = active.panel.querySelector('#hide-time');
    hideTime.checked = true;
    hideTime.dispatchEvent(new Event('change'));
    originalPrivacy = false;
  }
  focusTitle();
}
document.getElementById('exit-example').addEventListener('click', exitExample);
window.addEventListener('pagehide', () => {
  exitExample();
  tryExample.hidden = false;
});

// 返回工具时预览已清空，原先的滚动位置可能让新聚焦的标题移出屏幕。
history.scrollRestoration = 'manual';
document.querySelector('nav').addEventListener('click', (event) => {
  if (plainClick(event) && active.tab.contains(event.target)) event.preventDefault();
});
window.addEventListener('hashchange', () => show(requestedView()));
await show(requestedView());

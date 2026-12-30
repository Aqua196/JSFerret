// file:// 下仅在内存里转交经过校验的统计。地址和导航历史只记录工具名。
const pages = {
  redact: () => import('../../src/redact/redact.js'),
  compare: () => import('../../src/compare/compare.js'),
  trends: () => import('../../src/trends/trends.js'),
};
const heading = document.querySelector('h1');
const panels = new Map();
let active = null;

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
  if (view === 'redact') panel.querySelector('#next span').textContent = '直接使用匿名摘要';
  if (view === 'trends') {
    panel.querySelector('#btn-compare').title = '将当前区间转入摘要对比，离开后清空时间线';
  }
  if (view === 'redact' || view === 'trends') {
    for (const target of view === 'redact' ? ['compare', 'trends'] : ['compare']) {
      const link = panel.querySelector('#btn-' + target);
      link.href = '#view=' + target;
      link.addEventListener('click', (event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        const text = active.module.summaryText();
        if (!text) return;
        history.pushState(null, '', link.hash);
        show(target, text);
      });
    }
  }
  return { view, panel, tab: document.querySelector('[data-view="' + view + '"]') };
}

async function show(view, text) {
  if (active?.view === view) return;
  const previous = active;
  if (previous) {
    previous.module.clear();
    previous.tab.removeAttribute('aria-current');
    for (const area of previous.panel.querySelectorAll('.dragging')) area.classList.remove('dragging');
  }
  if (!panels.has(view)) panels.set(view, makePanel(view));
  active = panels.get(view);
  active.tab.setAttribute('aria-current', 'page');
  document.title = 'JSFerret ' + active.tab.textContent;
  heading.textContent = document.title;
  (previous?.panel || document.getElementById('loading')).replaceWith(active.panel);
  // 模块只在第一次显示时绑定控件。再次进入时复用已清空的视图。
  active.module ??= await pages[view]();
  if (text) await active.module.importSummaryText(text);
  if (previous) {
    window.scrollTo(0, 0);
    heading.focus({ preventScroll: true });
  }
}

// 返回工具时预览已清空，原先的滚动位置可能让新聚焦的标题移出屏幕。
history.scrollRestoration = 'manual';
document.querySelector('nav').addEventListener('click', (event) => {
  if (plainClick(event) && active.tab.contains(event.target)) event.preventDefault();
});
window.addEventListener('hashchange', () => show(requestedView()));
await show(requestedView());

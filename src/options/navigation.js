import { h } from '../shared/dom.js';

// 两种布局共用分区顺序。窄屏使用原生选择框，用户确认后才移动焦点。
export function setupNavigation(form) {
  const nav = document.getElementById('section-nav');
  const picker = document.getElementById('section-select');
  const footer = document.querySelector('.save-bar');
  const headings = [...form.querySelectorAll('section > h2')];
  const links = headings.map((heading) => {
    const title = heading.firstChild.textContent.trim();
    picker.append(h('option', { value: heading.id }, title));
    return h('a', { href: '#' + heading.id }, title);
  });
  document.getElementById('section-links').append(...links);
  // 选择后可能发生滚动或窗口缩放，保留用户选中的目标直到按下“前往”。
  let choosing = false;
  picker.addEventListener('change', () => { choosing = true; });
  document.getElementById('btn-jump').addEventListener('click', () => {
    choosing = false;
    links[picker.selectedIndex].click();
  });

  let active;
  function highlight() {
    const navBottom = Math.max(0, nav.getBoundingClientRect().bottom);
    const bottom = Math.min(innerHeight, footer.getBoundingClientRect().top);
    const atEnd = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
    // 页面末尾几个标题可能同时可见，优先标记键盘或链接实际到达的分区。
    const focused = document.activeElement.closest('section')?.querySelector('h2');
    const position = focused && document.activeElement.getBoundingClientRect();
    const visible = position && position.top >= navBottom && position.bottom <= bottom;
    const current = headings.findLastIndex((heading) => heading.getBoundingClientRect().top <= navBottom + 26);
    const index = visible ? headings.indexOf(focused) : atEnd ? headings.length - 1 : Math.max(0, current);
    if (!choosing && picker.selectedIndex !== index) picker.selectedIndex = index;
    if (active === index) return;
    links[active]?.removeAttribute('aria-current');
    links[index].setAttribute('aria-current', 'location');
    active = index;
  }

  const sizes = new ResizeObserver(() => {
    const root = document.documentElement.style;
    root.setProperty('--nav-height', nav.offsetHeight + 'px');
    root.setProperty('--save-height', footer.offsetHeight + 'px');
    highlight();
  });
  sizes.observe(nav);
  sizes.observe(footer);
  window.addEventListener('scroll', highlight, { passive: true });
  form.addEventListener('focusin', (event) => {
    choosing = false;
    // Tab 聚焦时让输入框避开保存栏。鼠标按住选字时避免移动输入框。
    if (event.target.matches(':focus-visible:not(:active)')) {
      event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    highlight();
  });
  highlight();

  // 初次打开带锚点的网址时，规则表异步加载可能将页尾的目标推离屏幕。
  return function alignInitialSection() {
    if (document.activeElement !== document.body || form.inert) return;
    const target = [...headings, form.elements.customRules].find((item) => '#' + item.id === location.hash);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    target.focus({ preventScroll: true });
  };
}

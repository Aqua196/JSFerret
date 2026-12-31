// 极简 DOM 构造函数。
//
// 安全约定：扩展页面（popup / options）是特权上下文，而展示的数据全部来自不可信的网页。
// 所以 UI 代码一律用这个 h() 构造元素——字符串子节点通过 append() 变成文本节点，
// 永远不会被当作 HTML 解析。项目中不使用 innerHTML / insertAdjacentHTML。

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'hidden') el.hidden = !!v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

/** 把 text 中出现的 needle 用 <mark> 包起来（全部是文本节点，安全）。 */
export function highlight(text, needle) {
  const s = String(text || '');
  if (!needle) return [s];
  const out = [];
  let i = 0;
  const lower = s.toLowerCase();
  const n = String(needle).toLowerCase();
  for (;;) {
    const j = lower.indexOf(n, i);
    if (j === -1 || !n) break;
    if (j > i) out.push(s.slice(i, j));
    out.push(h('mark', null, s.slice(j, j + n.length)));
    i = j + n.length;
  }
  if (i < s.length) out.push(s.slice(i));
  return out;
}

/** 右下角的短暂提示。 */
export function toast(message, { error = false, ms = 1800 } = {}) {
  let box = document.getElementById('toast');
  if (!box) {
    box = h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(box);
  }
  box.textContent = message;
  box.className = error ? 'show error' : 'show';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    box.className = '';
  }, ms);
}

/** 触发浏览器下载（Blob + <a download>，不需要 downloads 权限）。 */
export function downloadText(filename, text, type = 'text/plain') {
  downloadBlob(filename, new Blob([text], { type: `${type};charset=utf-8` }));
}

export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

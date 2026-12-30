// webpack 分包（chunk）地址还原 + 通用 JS 引用解析。
//
// 背景：webpack 打包的站点只在用户访问某个功能时才加载对应的 chunk，
// 不点到的功能（比如管理后台）的接口就藏在没加载过的 chunk 里。
// chunk 的文件名由运行时里的一个函数生成，例如（webpack 5 生产模式真实输出）：
//
//   r.u=e=>"static/js/"+(884===e?"admin":e)+"."+{500:"afb11226",884:"2d783432"}[e]+".chunk.js"
//   r.p="/"
//
// webpack 4：
//   function(e){return o.p+"js/"+({0:"admin"}[e]||e)+"."+{0:"de194356",2:"fcd1de1c"}[e]+".js"}
//
// 我们不执行页面代码（CSP 不允许，也不安全），而是用一个很小的表达式解析器把它拆成：
//   字符串常量 / chunkId / {id: 值} 映射 / (id===N ? A : B) 条件
// 的拼接，然后枚举所有已知的 chunkId 生成文件名，再拼上 publicPath（r.p）得到完整 URL。
// chunkId 来自映射表的 key、条件里的 N，以及代码里的 __webpack_require__.e(ID) 调用。
//
// 支持的形式见 test/unit/webpack.test.js，样例取自真实 webpack 4/5 的构建产物。

import { safeURL } from './domain.js';

const IDENT_RE = /[A-Za-z_$][\w$]*/y;

function skipWs(s, i) {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
      continue;
    }
    // 跳过 /* ... */ 注释（开发模式产物里有 /*! import() */）
    if (c === 47 && s.charCodeAt(i + 1) === 42) {
      const e = s.indexOf('*/', i + 2);
      if (e === -1) return s.length;
      i = e + 2;
      continue;
    }
    break;
  }
  return i;
}

function readString(s, i) {
  const q = s[i];
  if (q !== '"' && q !== "'" && q !== '`') return null;
  let j = i + 1;
  let out = '';
  while (j < s.length && s[j] !== q) {
    if (s[j] === '\\') {
      out += s[j + 1] || '';
      j += 2;
      continue;
    }
    if (q === '`' && s[j] === '$' && s[j + 1] === '{') return null; // 模板插值不支持
    out += s[j];
    j++;
  }
  if (j >= s.length) return null;
  return { value: out, end: j + 1 };
}

function readIdent(s, i) {
  IDENT_RE.lastIndex = i;
  const m = IDENT_RE.exec(s);
  return m ? { value: m[0], end: i + m[0].length } : null;
}

function readKey(s, i) {
  const str = readString(s, i);
  if (str) return str;
  const num = /\d+/y;
  num.lastIndex = i;
  const m = num.exec(s);
  if (m) return { value: m[0], end: i + m[0].length };
  return readIdent(s, i);
}

/** 解析 {k:"v",...}，值必须全是字符串。返回 { map, end } 或 null。 */
function parseObject(s, i) {
  if (s[i] !== '{') return null;
  const map = new Map();
  i = skipWs(s, i + 1);
  if (s[i] === '}') return { map, end: i + 1 };
  for (let guard = 0; guard < 100000; guard++) {
    const k = readKey(s, i);
    if (!k) return null;
    i = skipWs(s, k.end);
    if (s[i] !== ':') return null;
    i = skipWs(s, i + 1);
    const v = readString(s, i);
    if (!v) return null;
    map.set(k.value, v.value);
    i = skipWs(s, v.end);
    if (s[i] === ',') {
      i = skipWs(s, i + 1);
      if (s[i] === '}') return { map, end: i + 1 }; // 尾逗号
      continue;
    }
    if (s[i] === '}') return { map, end: i + 1 };
    return null;
  }
  return null;
}

/**
 * 表达式解析器。ctx = { param }，param 是 chunkId 参数名；为 null 时取第一次出现的索引变量（webpack 4）。
 * Part 类型：
 *   { t: 'str', v }                       字符串常量
 *   { t: 'id' }                           chunkId 本身
 *   { t: 'map', m: Map, fallback: bool }  {..}[id]，fallback 表示 ({..}[id]||id)
 *   { t: 'cond', key, then: Part[], else: Part[] }   (id===key ? then : else)
 */
function parseExpr(s, i, ctx, depth = 0) {
  if (depth > 20) return null;
  i = skipWs(s, i);
  // 条件表达式：  884===e ? A : B    或    e===884 ? A : B
  const cond = parseCondHead(s, i, ctx);
  if (cond) {
    const thenR = parseAlt(s, cond.end, ctx, depth + 1);
    if (!thenR) return null;
    let j = skipWs(s, thenR.end);
    if (s[j] !== ':') return null;
    const elseR = parseExpr(s, j + 1, ctx, depth + 1);
    if (!elseR) return null;
    return { parts: [{ t: 'cond', key: cond.key, then: thenR.parts, else: elseR.parts }], end: elseR.end };
  }
  return parseAlt(s, i, ctx, depth);
}

function parseCondHead(s, i, ctx) {
  // 形式 1：  KEY === IDENT ?
  let k = readKey(s, i);
  if (k) {
    let j = skipWs(s, k.end);
    if (s.startsWith('===', j) || s.startsWith('==', j)) {
      j = skipWs(s, j + (s.startsWith('===', j) ? 3 : 2));
      const id = readIdent(s, j);
      if (id && (ctx.param === null || id.value === ctx.param) && /^[\w"'-]+$/.test(k.value) && k.value !== id.value) {
        let q = skipWs(s, id.end);
        if (s[q] === '?') {
          if (ctx.param === null) ctx.param = id.value;
          return { key: k.value, end: q + 1 };
        }
      }
      // 形式 2：  IDENT === KEY ?
      if (ctx.param !== null && k.value === ctx.param) {
        const k2 = readKey(s, j);
        if (k2) {
          const q = skipWs(s, k2.end);
          if (s[q] === '?') return { key: k2.value, end: q + 1 };
        }
      }
    }
  }
  return null;
}

function parseAlt(s, i, ctx, depth) {
  const left = parseConcat(s, i, ctx, depth);
  if (!left) return null;
  let j = skipWs(s, left.end);
  if (s.startsWith('||', j)) {
    const right = parseConcat(s, j + 2, ctx, depth);
    if (!right) return null;
    // 只支持  map || id  的形式（webpack 的 "有名字用名字，否则用 id"）
    if (left.parts.length === 1 && left.parts[0].t === 'map' && right.parts.length === 1 && right.parts[0].t === 'id') {
      return { parts: [{ t: 'map', m: left.parts[0].m, fallback: true }], end: right.end };
    }
    return null;
  }
  return left;
}

function parseConcat(s, i, ctx, depth) {
  const parts = [];
  let t = parseTerm(s, i, ctx, depth);
  if (!t) return null;
  parts.push(...t.parts);
  let end = t.end;
  for (;;) {
    const j = skipWs(s, end);
    if (s[j] === '+' && s[j + 1] !== '+' && s[j + 1] !== '=') {
      t = parseTerm(s, j + 1, ctx, depth);
      if (!t) return null;
      parts.push(...t.parts);
      end = t.end;
      continue;
    }
    return { parts, end };
  }
}

function parseIndex(s, i, ctx) {
  // [id]
  if (s[i] !== '[') return null;
  const j = skipWs(s, i + 1);
  const id = readIdent(s, j);
  if (!id) return null;
  const k = skipWs(s, id.end);
  if (s[k] !== ']') return null;
  if (ctx.param === null) ctx.param = id.value;
  if (id.value !== ctx.param) return null;
  return { end: k + 1 };
}

function parseTerm(s, i, ctx, depth) {
  i = skipWs(s, i);
  const c = s[i];
  // 字符串
  const str = readString(s, i);
  if (str) return { parts: [{ t: 'str', v: str.value }], end: str.end };
  // 对象 {..}[id]
  if (c === '{') {
    const obj = parseObject(s, i);
    if (!obj) return null;
    const idx = parseIndex(s, skipWs(s, obj.end), ctx);
    if (!idx) return null;
    return { parts: [{ t: 'map', m: obj.map, fallback: false }], end: idx.end };
  }
  // 括号
  if (c === '(') {
    const inner0 = skipWs(s, i + 1);
    // ({..})[id] 形式
    if (s[inner0] === '{') {
      const obj = parseObject(s, inner0);
      if (obj) {
        const close = skipWs(s, obj.end);
        if (s[close] === ')') {
          const idx = parseIndex(s, skipWs(s, close + 1), ctx);
          if (idx) return { parts: [{ t: 'map', m: obj.map, fallback: false }], end: idx.end };
        }
      }
    }
    const inner = parseExpr(s, i + 1, ctx, depth + 1);
    if (!inner) return null;
    const close = skipWs(s, inner.end);
    if (s[close] !== ')') return null;
    return { parts: inner.parts, end: close + 1 };
  }
  // 标识符：只接受 chunkId 参数本身
  const id = readIdent(s, i);
  if (id) {
    if (ctx.param === null) ctx.param = id.value;
    if (id.value === ctx.param) return { parts: [{ t: 'id' }], end: id.end };
    return null;
  }
  return null;
}

/** 用一个 chunkId 展开模板；某个映射查不到且没有 fallback 时返回 null（说明这个 id 不属于这个模板）。 */
export function expandParts(parts, id) {
  let out = '';
  for (const p of parts) {
    if (p.t === 'str') out += p.v;
    else if (p.t === 'id') out += id;
    else if (p.t === 'map') {
      if (p.m.has(id)) out += p.m.get(id);
      else if (p.fallback) out += id;
      else return null;
    } else if (p.t === 'cond') {
      const sub = expandParts(String(p.key) === String(id) ? p.then : p.else, id);
      if (sub === null) return null;
      out += sub;
    }
  }
  return out;
}

/** 模板中出现过的所有 chunkId（映射表的 key、条件里的值）。 */
export function idsFromParts(parts, into = new Set()) {
  for (const p of parts) {
    if (p.t === 'map') for (const k of p.m.keys()) into.add(k);
    else if (p.t === 'cond') {
      into.add(String(p.key));
      idsFromParts(p.then, into);
      idsFromParts(p.else, into);
    }
  }
  return into;
}

/** 模板转为可 JSON 序列化的形式（Map → 数组），用于存入 storage。 */
export function serializeParts(parts) {
  return parts.map((p) => {
    if (p.t === 'map') return { t: 'map', m: [...p.m.entries()], fallback: p.fallback };
    if (p.t === 'cond') return { t: 'cond', key: p.key, then: serializeParts(p.then), else: serializeParts(p.else) };
    return p;
  });
}

export function deserializeParts(parts) {
  return parts.map((p) => {
    if (p.t === 'map') return { t: 'map', m: new Map(p.m), fallback: p.fallback };
    if (p.t === 'cond') return { t: 'cond', key: p.key, then: deserializeParts(p.then), else: deserializeParts(p.else) };
    return p;
  });
}

function hasDynamicPart(parts) {
  return parts.some((p) => p.t !== 'str');
}

// webpack 5：  X.u = e => EXPR   /   X.u = function(e){ return EXPR }   /   X.u = (e) => { return EXPR }
const WP5_U_RE = /([A-Za-z_$][\w$]*)\.u\s*=\s*(?:function\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s*|\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*(?:\{\s*return\s*)?)/g;
// webpack 4：  X.p + EXPR （jsonpScriptSrc）
const WP4_P_RE = /([A-Za-z_$][\w$]*)\.p\s*\+\s*/g;
// publicPath 字面量：  X.p = "..."
const PUBLIC_PATH_LITERAL_RE = /([A-Za-z_$][\w$]*)\.p\s*=\s*(["'])([^"'\\\n]*)\2/g;
// 自动 publicPath（webpack 5 output.publicPath: 'auto'）：  X.p = e + "../../"
const PUBLIC_PATH_AUTO_RE = /([A-Za-z_$][\w$]*)\.p\s*=\s*[A-Za-z_$][\w$]*(?:\s*\+\s*(["'])([^"'\\\n]*)\2)?\s*[,;})]/g;
// chunk 加载调用：  X.e(123)  /  __webpack_require__.e(/*! import() */ "src_a_js")
const CHUNK_CALL_RE = /[A-Za-z_$][\w$]*\.e\(\s*(?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/\s*)?(\d+|"[^"\\\n]{1,200}"|'[^'\\\n]{1,200}')\s*\)/g;

function findPublicPath(code, owner, nearIndex) {
  let best = null;
  PUBLIC_PATH_LITERAL_RE.lastIndex = 0;
  let m;
  while ((m = PUBLIC_PATH_LITERAL_RE.exec(code)) !== null) {
    if (m[1] !== owner) continue;
    const dist = Math.abs(m.index - nearIndex);
    if (!best || dist < best.dist) best = { type: 'literal', value: m[3], dist };
  }
  if (best) return { type: best.type, value: best.value };
  if (code.includes('Automatic publicPath')) {
    PUBLIC_PATH_AUTO_RE.lastIndex = 0;
    while ((m = PUBLIC_PATH_AUTO_RE.exec(code)) !== null) {
      if (m[1] === owner) return { type: 'auto', value: m[3] || '' };
    }
  }
  return null;
}

/**
 * 分析一段代码中的 webpack 运行时信息。
 * 返回 { templates: [{ parts, publicPath, kind }], chunkIds: string[] }
 *   publicPath: { type: 'literal' | 'auto', value } 或 null（同文件里没找到）
 */
export function analyzeWebpack(code, { maxTemplates = Infinity, maxIds = Infinity } = {}) {
  const templates = [];
  const chunkIds = new Set();
  if (!code) return { templates, chunkIds: [] };

  const tryTemplate = (start, param, owner, kind) => {
    const ctx = { param };
    const r = parseExpr(code, start, ctx);
    if (!r || !hasDynamicPart(r.parts)) return;
    // 至少有一个分支能展开成 .js 文件名，才认为是 JS chunk 模板（排除 miniCssF 等）
    const probeIds = [...idsFromParts(r.parts)];
    const probe = expandParts(r.parts, probeIds[0] ?? '0');
    const tail = r.parts[r.parts.length - 1];
    const endsJs = (probe && /\.m?js$/.test(probe)) || (tail.t === 'str' && /\.m?js$/.test(tail.v));
    if (!endsJs) return;
    templates.push({ parts: r.parts, publicPath: findPublicPath(code, owner, start), kind });
  };

  WP5_U_RE.lastIndex = 0;
  let m;
  while (templates.length < maxTemplates && (m = WP5_U_RE.exec(code)) !== null) {
    tryTemplate(m.index + m[0].length, m[2] || m[3], m[1], 'webpack5');
  }
  WP4_P_RE.lastIndex = 0;
  while (templates.length < maxTemplates && (m = WP4_P_RE.exec(code)) !== null) {
    tryTemplate(m.index + m[0].length, null, m[1], 'webpack4');
  }
  CHUNK_CALL_RE.lastIndex = 0;
  while (chunkIds.size < maxIds && (m = CHUNK_CALL_RE.exec(code)) !== null) {
    chunkIds.add(m[1].replace(/^["']|["']$/g, ''));
  }
  return { templates, chunkIds: [...chunkIds] };
}

/** publicPath → 绝对基准 URL。字面量相对于页面解析（webpack 的行为）；auto 相对于运行时脚本所在目录。 */
export function resolvePublicPath(publicPath, { scriptUrl, pageUrl }) {
  if (publicPath && publicPath.type === 'literal') {
    return safeURL(publicPath.value, pageUrl)?.href || null;
  }
  if (publicPath && publicPath.type === 'auto') {
    const dir = safeURL('.', scriptUrl || pageUrl);
    return dir ? safeURL(publicPath.value || '', dir)?.href || null : null;
  }
  // 未找到：退回到站点根目录
  return safeURL('/', pageUrl)?.href || null;
}

/**
 * 用模板和 chunkId 集合生成 chunk 的绝对 URL。
 *   template  { parts, baseUrl }
 *   ids       额外已知的 chunkId（来自 .e() 调用）
 */
export function expandTemplate(template, ids = []) {
  const all = idsFromParts(template.parts, new Set(ids.map(String)));
  const urls = new Set();
  for (const id of all) {
    const path = expandParts(template.parts, id);
    if (!path || !/\.m?js(?:\?|$)/.test(path)) continue;
    const u = safeURL(path, template.baseUrl);
    if (u) urls.add(u.href);
  }
  return [...urls];
}

/**
 * 代码字符串里出现的 JS 文件引用（如 Vite 的 "assets/Home-abc.js"、import("./x.js")、
 * Next.js 的 "static/chunks/pages/admin-xx.js"）→ 候选绝对 URL（按可能性排序，最多 2 个）。
 */
export function resolveJsRef(ref, { scriptUrl, pageUrl }) {
  const r = String(ref || '').trim();
  const base = scriptUrl || pageUrl;
  const out = [];
  const push = (u) => {
    if (u && !out.includes(u.href)) out.push(u.href);
  };
  if (/^(?:https?:)?\/\//i.test(r)) {
    push(safeURL(r, pageUrl));
  } else if (r.startsWith('/')) {
    push(safeURL(r, pageUrl));
    if (scriptUrl && safeURL(scriptUrl)?.origin !== safeURL(pageUrl)?.origin) push(safeURL(r, scriptUrl));
  } else if (r.startsWith('./') || r.startsWith('../')) {
    push(safeURL(r, base));
  } else if (r.includes('/')) {
    // 裸相对路径：如果第一段目录出现在脚本路径里，就以那里为前缀
    //   脚本 /app/assets/index-1.js  +  "assets/About-2.js"   →  /app/assets/About-2.js
    //   脚本 /_next/static/chunks/main.js  +  "static/chunks/pages/a.js"  →  /_next/static/chunks/pages/a.js
    const s = safeURL(base);
    const first = r.split('/')[0];
    if (s) {
      const idx = s.pathname.indexOf('/' + first + '/');
      if (idx !== -1) push(safeURL(s.pathname.slice(0, idx + 1) + r, s));
    }
    push(safeURL(r, base));
  } else {
    push(safeURL(r, base));
  }
  return out.slice(0, 2);
}

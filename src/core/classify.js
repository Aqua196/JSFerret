// 字符串字面量分类：一个字面量是 完整URL / API 路径 / 裸域名 / JS 文件引用，还是噪音。
// 也负责从 URL 中派生出域名、内网 IP 等附带发现。

import { isIPv4, ipv4Kind, isValidHostname, isLikelyBareDomain, rootDomain } from './domain.js';

// 路径里允许出现的字符（URL 合法字符的子集 + 模板占位符 {}）。
// 刻意不含 ( ) [ ] * ^ | \ 和空白：含这些的多半是正则、glob 或文案。
const PATH_CHARS_RE = /^[A-Za-z0-9_\-.~%!$&+,;=:@{}/?#]+$/;
const TWO_LETTERS_RE = /[A-Za-z]{2}/;
const URL_PREFIX_RE = /^(?:https?|wss?):\/\//i;
const URL_SPLIT_RE = /^([a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)(.*)$/i;

/** 取路径的扩展名（小写，不含点）；没有扩展名返回 ''。 */
export function pathExtension(pathLike) {
  const path = pathLike.split(/[?#]/)[0];
  const last = path.slice(path.lastIndexOf('/') + 1);
  const dot = last.lastIndexOf('.');
  if (dot <= 0) return '';
  return last.slice(dot + 1).toLowerCase();
}

/** 去掉 URL 末尾常见的"粘连"标点，例如句号、逗号、未配对的括号、转义残留。 */
export function trimUrl(raw) {
  let s = raw;
  // 去掉 JSON 转义残留，如 "...\n"、"...&"
  s = s.replace(/\\[nrt]$/, '');
  for (let k = 0; k < 4; k++) {
    const before = s;
    s = s.replace(/[.,;:!?'"`>\\$]+$/, '');
    if (s.endsWith(')') && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) s = s.slice(0, -1);
    if (s.endsWith(']') && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) s = s.slice(0, -1);
    if (s === before) break;
  }
  return s;
}

/** 规范化 URL 用于去重：协议和主机小写，去掉仅有的根路径 "/"。 */
export function normalizeUrl(u) {
  const m = URL_SPLIT_RE.exec(u);
  if (!m) return u;
  const scheme = (m[1] || '').toLowerCase();
  const host = m[2].toLowerCase();
  const rest = m[3] === '/' ? '' : m[3];
  return `${scheme}//${host}${rest}`;
}

function confidenceMax(a, b) {
  const rank = { low: 1, medium: 2, high: 3 };
  return rank[a] >= rank[b] ? a : b;
}

/**
 * 解析 URL 字符串并产出发现：URL 本身 + 主机（域名或内网 IP）。
 * 噪音主机（w3.org、reactjs.org…）整体丢弃；第三方主机降为 low；
 * 指向静态资源（图片/字体/样式）的 URL 只保留其域名。
 */
export function findingsFromUrl(raw, filters, { label = 'URL', confidence = 'medium' } = {}) {
  const url = trimUrl(raw);
  const m = URL_SPLIT_RE.exec(url);
  if (!m) return [];
  let hostport = m[2];
  if (!hostport) return [];
  const at = hostport.lastIndexOf('@');
  if (at !== -1) hostport = hostport.slice(at + 1); // 账号密码交给 url-credentials 规则
  const pm = /^(.*?)(?::(\d{1,5}))?$/.exec(hostport);
  const host = pm[1].toLowerCase();
  const port = pm[2] || '';
  const out = [];
  const isTemplateHost = host.includes('{');

  if (!isTemplateHost) {
    if (!isValidHostname(host)) return [];
    if (filters.isNoiseHost(host)) return [];
  }
  const thirdParty = !isTemplateHost && filters.isThirdPartyHost(host);
  const path = m[3] || '';
  const ext = pathExtension(path);
  const isStatic = ext && filters.staticExtensions.has(ext);

  if (!isStatic) {
    let conf = thirdParty ? 'low' : confidence;
    if (!thirdParty && filters.apiPathIndicatorRes.some((re) => re.test(path))) conf = confidenceMax(conf, 'high');
    out.push({ category: 'url', value: normalizeUrl(url), label: thirdParty ? '第三方 URL' : label, confidence: conf });
  }

  if (!isTemplateHost) {
    if (isIPv4(host)) {
      const kind = ipv4Kind(host);
      if (kind !== 'public') {
        out.push({ category: 'ip', value: port ? `${host}:${port}` : host, label: '内网 IP（来自 URL）', confidence: kind === 'loopback' ? 'low' : 'high' });
      }
    } else {
      const single = !host.includes('.');
      out.push({
        category: 'domain',
        value: host,
        root: rootDomain(host),
        label: thirdParty ? '第三方域名' : single ? '内部主机名' : '域名',
        confidence: thirdParty || host === 'localhost' ? 'low' : single ? 'medium' : 'medium',
      });
    }
  }
  return out;
}

function matchesAny(res, s) {
  for (const re of res) if (re.test(s)) return true;
  return false;
}

/**
 * 对一个字符串字面量分类。
 *   value          字面量内容（已反转义，模板占位符已变为 {name}）
 *   contextBefore  字面量前面的一小段源码（用于判断 axios.get( / url: / path: 等上下文）
 * 返回发现数组；category 可能是 api / url / domain / ip，或内部使用的 jsref（JS 文件引用）。
 */
export function classifyLiteral(value, contextBefore, filters, { urlRuleEnabled = true } = {}) {
  let v = value.trim();
  if (v.length < 2 || v.length > 2048) return [];
  if (/\s/.test(v)) return [];

  // 1. 完整 URL。普通 URL 已由全文规则 url-absolute 抓取（它能看到注释里的 URL），
  //    这里只处理全文正则抓不完整的情况：含模板占位符的 URL，或规则被禁用时。
  if (URL_PREFIX_RE.test(v)) {
    // 指向 .js 的完整 URL 同时作为 chunk 候选（是否允许请求由 fetch-policy 决定）
    const jsref = /\.m?js$/i.test(v.split(/[?#]/)[0]) && !v.includes('{') ? [{ category: 'jsref', value: v }] : [];
    if (urlRuleEnabled && !v.includes('{')) return jsref;
    return [...jsref, ...findingsFromUrl(v, filters)];
  }
  // 协议相对 URL：//cdn.example.com/x
  if (v.startsWith('//')) {
    if (/^\/\/[a-z0-9.-]+\.[a-z]{2,24}(?::\d+)?(?:[/?#]|$)/i.test(v)) return findingsFromUrl(v, filters);
    return [];
  }

  // 2. 去掉开头的占位符：`${baseUrl}/user/list` → /user/list
  if (v[0] === '{') {
    const stripped = v.replace(/^(?:\{[\w$]*\})+/, '');
    if (stripped.startsWith('/')) v = stripped;
  }

  // 3. 裸域名 / host:port
  if (v[0] !== '/' && !v.includes('/')) {
    const hostOnly = v.replace(/:\d{1,5}$/, '');
    if (isLikelyBareDomain(hostOnly) && !filters.isNoiseHost(hostOnly)) {
      const ext = hostOnly.split('.').pop();
      if (filters.staticExtensions.has(ext) || filters.codeExtensions.has(ext)) return [];
      const thirdParty = filters.isThirdPartyHost(hostOnly);
      return [{ category: 'domain', value: hostOnly, root: rootDomain(hostOnly), label: thirdParty ? '第三方域名' : '域名', confidence: thirdParty ? 'low' : 'medium' }];
    }
    return [];
  }

  // 4. JS 文件引用（给 chunk 发现用，不作为接口展示）
  const ext = pathExtension(v);
  if (ext === 'js' || ext === 'mjs') {
    const p = v.split(/[?#]/)[0];
    if (/^[\w./@~+-]+$/.test(p) && !p.includes('node_modules') && !p.includes('{')) {
      return [{ category: 'jsref', value: v }];
    }
    return [];
  }
  // 5. 模块路径（./xx、../xx）、源码文件、静态资源：丢弃
  if (v.startsWith('./') || v.startsWith('../')) return [];
  if (ext && (filters.staticExtensions.has(ext) || filters.codeExtensions.has(ext))) return [];

  // 6. 路径语法检查
  if (!PATH_CHARS_RE.test(v)) return [];
  if (!TWO_LETTERS_RE.test(v)) return [];
  if (matchesAny(filters.ignorePathRes, v)) return [];
  const leadingSlash = v[0] === '/';
  if (!leadingSlash) {
    // "data:image/png"、"mailto:x"、"text/html" 这类：第一段里有冒号 → 是 scheme
    const firstSeg = v.split('/')[0];
    if (firstSeg.includes(':')) return [];
  }
  if (v === '/' || v.startsWith('/*') || v.includes('*/')) return [];

  const ctx = contextBefore || '';
  const inApiContext = matchesAny(filters.apiContextRes, ctx);
  const inRouteContext = !inApiContext && matchesAny(filters.routeContextRes, ctx);
  const hasApiIndicator = matchesAny(filters.apiPathIndicatorRes, v);
  const isSensitive = matchesAny(filters.sensitivePathRes, v);

  // 不以 / 开头的相对路径（api/user/list）噪音很大（模块名 lodash/fp、MIME 类型等），
  // 只有在请求上下文里或带明显接口特征时才接受，并补上前导 /。
  if (!leadingSlash) {
    if (!inApiContext && !hasApiIndicator) return [];
    v = '/' + v;
  }

  // 规范化：去掉 #片段（但保留 hash 路由 /#/xxx）、去掉末尾的 / 和 ?
  if (!v.startsWith('/#')) v = v.replace(/#.*$/, '');
  v = v.replace(/[?&]+$/, '');
  if (v.length > 1) v = v.replace(/\/+$/, '');
  if (v.length < 2) return [];

  const segments = v.split(/[?#]/)[0].split('/').filter(Boolean);
  let confidence;
  let label;
  if (isSensitive) {
    confidence = 'high';
    label = '敏感路径';
  } else if (inApiContext || hasApiIndicator) {
    confidence = 'high';
    label = '接口';
  } else if (inRouteContext) {
    confidence = 'low';
    label = '前端路由';
  } else if (segments.length >= 2 || v.includes('?')) {
    confidence = 'medium';
    label = '路径';
  } else {
    confidence = 'low';
    label = '路径';
  }
  return [{ category: 'api', value: v, label, confidence }];
}

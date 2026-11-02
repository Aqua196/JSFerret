// Sourcemap：找到 .map 的地址、解码内联 map、解析出源码。
//
// 我们只关心 map 里的 sources（源码路径）和 sourcesContent（源码全文），
// 对每个源码文件跑一遍提取引擎即可；不需要解析 mappings（VLQ 位置映射），
// 因为我们并不需要把压缩代码的位置映射回源码。
//
// 规范：https://tc39.es/source-map/  （sourceMappingURL 注释、SourceMap 响应头、index map 的 sections）

import { safeURL } from './domain.js';

// 只看文件末尾一段：规范要求注释在最后，且这样能避免匹配到 source-map 库代码里的字符串
const TAIL_LENGTH = 4096;
const COMMENT_RE = /(?:\/\/|\/\*)\s*[#@]\s*sourceMappingURL\s*=\s*([^\s'"`*]+)\s*(?:\*\/)?\s*$/gm;

/**
 * 从 JS 源码末尾找 sourceMappingURL。返回原始引用字符串（可能是相对路径或 data: URI），没有则返回 null。
 * 支持 //# 和旧式 //@，以及 /*# ... *\/。
 */
export function findSourceMapRef(code) {
  if (!code) return null;
  // data: URI 内联 map 可能很长（超过 TAIL_LENGTH），单独从最后一个注释位置截取
  const idx = Math.max(code.lastIndexOf('sourceMappingURL'), -1);
  if (idx === -1) return null;
  const start = Math.max(0, Math.min(idx - 8, code.length - TAIL_LENGTH));
  const tail = code.slice(start);
  let last = null;
  COMMENT_RE.lastIndex = 0;
  let m;
  while ((m = COMMENT_RE.exec(tail)) !== null) last = m[1];
  if (!last) return null;
  // 排除拼接产生的假引用，如  "//# sourceMappingURL="+e
  if (/^[+'"`]/.test(last)) return null;
  return last;
}

export function isDataUri(ref) {
  return /^data:/i.test(ref || '');
}

/** 解码 data: URI，返回文本（支持 base64 与百分号编码）。失败返回 null。 */
export function decodeDataUri(uri) {
  const m = /^data:([^,]*?)(;base64)?,(.*)$/is.exec(uri || '');
  if (!m) return null;
  try {
    if (m[2]) {
      const bin = atob(m[3].replace(/\s+/g, ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
    return decodeURIComponent(m[3]);
  } catch {
    return null;
  }
}

/** 解析 map 引用为绝对 URL（相对于脚本 URL）。 */
export function resolveSourceMapUrl(ref, scriptUrl) {
  const u = safeURL(ref, scriptUrl);
  return u ? u.href : null;
}

/** 没有注释时猜测的 map 地址：去掉查询串和片段，加 .map。 */
export function guessSourceMapUrl(scriptUrl) {
  const u = safeURL(scriptUrl);
  if (!u) return null;
  u.search = '';
  u.hash = '';
  return u.href + '.map';
}

function joinSourceRoot(root, source) {
  if (!root) return source;
  if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith('/')) return source;
  return root.replace(/\/?$/, '/') + source;
}

/**
 * 解析 sourcemap 文本。返回 { file, sources: [{ path, content }] }；
 * content 为 null 表示 map 里没有附带源码（只能拿到文件路径列表）。
 * 支持 index map（sections）。解析失败抛出错误。
 */
export function parseSourceMap(text) {
  let t = String(text || '');
  // 有的服务会加 XSSI 防护前缀  )]}'
  t = t.replace(/^\)\]\}'[^\n]*\n/, '');
  const json = JSON.parse(t);
  const sources = [];
  const visit = (map, depth) => {
    if (!map || typeof map !== 'object' || depth > 5) return;
    if (Array.isArray(map.sections)) {
      for (const s of map.sections) visit(s && s.map, depth + 1);
      return;
    }
    const list = Array.isArray(map.sources) ? map.sources : [];
    const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
    for (let i = 0; i < list.length; i++) {
      const path = joinSourceRoot(map.sourceRoot, String(list[i] ?? ''));
      const content = typeof contents[i] === 'string' ? contents[i] : null;
      sources.push({ path, content });
    }
  };
  visit(json, 0);
  if (!Array.isArray(json.sources) && !Array.isArray(json.sections)) {
    throw new Error('不是 sourcemap（缺少 sources/sections 字段）');
  }
  return { file: typeof json.file === 'string' ? json.file : '', sources };
}

/**
 * 判断一个源码路径是否应跳过分析：
 *   - webpack 运行时自身（webpack/bootstrap、webpack/runtime/...）
 *   - node_modules（第三方库，噪音大；可在设置中开启）
 */
export function shouldSkipSource(path, { includeNodeModules = false } = {}) {
  const p = String(path || '');
  if (/(?:^|\/)webpack\/(?:bootstrap|runtime|universalModuleDefinition)/.test(p)) return true;
  if (/^\(?webpack\)?[/:]/.test(p) && /\(webpack\)/.test(p)) return true;
  if (!includeNodeModules && /(?:^|[/\\])node_modules[/\\]/.test(p)) return true;
  return false;
}

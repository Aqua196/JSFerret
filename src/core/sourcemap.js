// Sourcemap：找到 .map 的地址、解码内联 map、解析出源码。
//
// 我们只关心 map 里的 sources（源码路径）和 sourcesContent（源码全文），
// 对每个源码文件跑一遍提取引擎即可；不需要解析 mappings（VLQ 位置映射），
// 因为我们并不需要把压缩代码的位置映射回源码。
//
// 规范：https://tc39.es/source-map/  （sourceMappingURL 注释、SourceMap 响应头、index map 的 sections）

import { safeURL } from './domain.js';
import { checkJsonStructure } from './json-limits.js';

// 只看文件末尾一段：规范要求注释在最后，且这样能避免匹配到 source-map 库代码里的字符串
const TAIL_LENGTH = 4096;
const COMMENT_RE = /(?:\/\/|\/\*)\s*[#@]\s*sourceMappingURL\s*=\s*([^\s'"`*]+)\s*(?:\*\/\s*)?$/gm;
const DEFAULT_BYTES = 32 * 1024 * 1024;
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_PATH_TOTAL = 512 * 1024;
const MAX_SOURCES = 2000;
const MAX_SECTIONS = 4096;
const MAX_SECTION_DEPTH = 5;
const MAX_JSON_ITEMS = 250000;

function byteLimit(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('无效的 sourcemap 大小上限');
  return Math.min(maxBytes, MAX_BYTES);
}

// 按 UTF-8 字节核验，避免为了测量大小再复制一份完整字节数组。
function checkSize(text, limit) {
  if (text.length * 3 <= limit) return;
  if (text.length > limit) throw new RangeError('sourcemap 超过大小上限');
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else {
      bytes += 4;
      i++;
    }
    if (bytes > limit) throw new RangeError('sourcemap 超过大小上限');
  }
}

/**
 * 从 JS 源码末尾找 sourceMappingURL。返回原始引用字符串（可能是相对路径或 data: URI），没有则返回 null。
 * 支持 //# 和旧式 //@，以及 /*# ... *\/。
 */
export function findSourceMapRef(code) {
  if (typeof code !== 'string' || !code) return null;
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

/** 解码 data: URI。格式错误返回 null，超过资源上限抛 RangeError。 */
export function decodeDataUri(uri, { maxBytes = DEFAULT_BYTES } = {}) {
  if (typeof uri !== 'string' || !isDataUri(uri)) return null;
  const comma = uri.indexOf(',');
  if (comma === -1) return null;
  const limit = byteLimit(maxBytes);
  if (comma > 4096 || uri.length - comma - 1 > 3 * limit + 4096) {
    throw new RangeError('内联 sourcemap 超过大小上限');
  }
  const data = uri.slice(comma + 1);
  try {
    if (/;base64$/i.test(uri.slice(0, comma))) {
      const encoded = data.replace(/\s+/g, '');
      const length = encoded.replace(/={1,2}$/, '').length;
      if (Math.floor(length * 3 / 4) > limit) throw new RangeError('内联 sourcemap 超过大小上限');
      const bin = atob(encoded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    const text = decodeURIComponent(data);
    checkSize(text, limit);
    return text;
  } catch (error) {
    if (error instanceof RangeError) throw error;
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

function readMap(text, maxBytes) {
  if (typeof text !== 'string') throw new SyntaxError('不是 sourcemap 文本');
  checkSize(text, byteLimit(maxBytes));
  // 有的服务会加 XSSI 防护前缀  )]}'
  const body = text.replace(/^\)\]\}'[^\n]*\n/, '');
  checkJsonStructure(body, MAX_JSON_ITEMS);
  try {
    return JSON.parse(body);
  } catch {
    // 浏览器的原始异常可能回显源码或地址。
    throw new SyntaxError('sourcemap JSON 格式错误');
  }
}

/**
 * 解析 sourcemap 文本。返回 { file, sources: [{ path, content }], sourcesTotal, sourcesWithContent, truncated }；
 * content 为 null 表示 map 里没有附带源码（只能拿到文件路径列表）。
 * 数量为已遍历分段内的原始计数。遇到残缺分段或路径超限时保留可用记录并标明截断。
 */
export function parseSourceMap(text, { maxBytes = DEFAULT_BYTES } = {}) {
  const json = readMap(text, maxBytes);
  if (!Array.isArray(json?.sources) && !Array.isArray(json?.sections)) {
    throw new SyntaxError('不是 sourcemap（缺少 sources/sections 字段）');
  }
  const sources = [];
  let sourcesTotal = 0;
  let sourcesWithContent = 0;
  let pathLength = 0;
  let sections = 0;
  let truncated = false;

  const visit = (map, depth) => {
    if (!map || typeof map !== 'object' || depth > MAX_SECTION_DEPTH) {
      truncated = true;
      return;
    }
    if (Array.isArray(map.sections)) {
      for (const section of map.sections) {
        if (++sections > MAX_SECTIONS) {
          truncated = true;
          break;
        }
        visit(section?.map, depth + 1);
      }
      return;
    }
    if (!Array.isArray(map.sources)) {
      truncated = true;
      return;
    }
    const list = map.sources;
    const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
    if (map.sourcesContent != null && !Array.isArray(map.sourcesContent)) truncated = true;
    const root = map.sourceRoot ?? '';
    const usableRoot = typeof root === 'string' && root.length <= MAX_PATH_LENGTH;
    const prefix = usableRoot && root && !root.endsWith('/') ? root + '/' : root;
    sourcesTotal += list.length;
    for (let i = 0; i < list.length; i++) {
      const content = typeof contents[i] === 'string' ? contents[i] : null;
      if (content) sourcesWithContent++;
      if (contents[i] != null && content === null) truncated = true;
      const source = list[i] ?? '';
      if (sources.length >= MAX_SOURCES || !usableRoot ||
          typeof source !== 'string' || source.length > MAX_PATH_LENGTH) {
        truncated = true;
        continue;
      }
      const absolute = source.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(source);
      const path = absolute ? source : prefix + source;
      if (path.length > MAX_PATH_LENGTH || pathLength + path.length > MAX_PATH_TOTAL) {
        truncated = true;
        continue;
      }
      pathLength += path.length;
      sources.push({ path, content });
    }
  };
  visit(json, 0);
  const file = typeof json.file === 'string' ? json.file : '';
  if (file.length > MAX_PATH_LENGTH) truncated = true;
  return { file: file.length > MAX_PATH_LENGTH ? '' : file, sources, sourcesTotal, sourcesWithContent, truncated };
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

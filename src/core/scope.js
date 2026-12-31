// 作用域：插件在哪些站点运行、在哪些站点允许"主动拉取"（chunk / sourcemap）。
//
// 规则：
//   1. 总开关关闭 → 不运行
//   2. 只处理 http/https 页面
//   3. 命中黑名单 → 不运行（黑名单优先级最高）
//   4. 白名单模式：必须命中白名单才运行；全部站点模式：除黑名单外都运行
//   5. 主动拉取（active）无论哪种模式都要求命中白名单——新请求只发往你明确授权的目标
//
// 匹配语法（每行一个）：
//   example.com      只匹配 example.com 本身
//   *.example.com    匹配 example.com 及其所有子域
//   10.0.0.5         IP 精确匹配
//   可以带 HTTP(S) 协议、端口和路径，# 开头为注释

import { isIPv4, safeURL } from './domain.js';

/** 把一条模式规范化为 { wildcard, host }，不合法时返回 null。 */
export function parsePattern(line) {
  const text = String(line || '').trim().toLowerCase();
  const bare = text.replace(/^https?:\/\//, '');
  const authority = bare.split(/[/?#]/, 1)[0];
  const match = /^(\*?\.)?(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::(\d+))?$/.exec(authority);
  if (!match) return null;
  const [, prefix, rawHost, port] = match;
  if (Number(port) > 65535) return null;
  // 保留旧版 .example.com 简写，但粘贴 URL 时不把开头的点解释为通配授权。
  if (prefix === '.' && bare !== text) return null;
  const wildcard = !!prefix;
  const host = rawHost.replace(/\.$/, '');
  if (host.startsWith('[')) {
    const url = safeURL('http://' + host);
    return url && !wildcard ? { wildcard, host: url.hostname } : null;
  }
  if (host.length > 253 || host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  // 禁止浏览器自动展开数字地址（例如 127.1）以及将 IP 当作通配后缀。
  if (/(?:^|\.)(?:\d+|0x[a-f0-9]*)$/.test(host) && (wildcard || !isIPv4(host))) return null;
  return { wildcard, host };
}

// 裸主机可用逗号分隔。路径、查询、片段和注释里的逗号都属于本条输入。
function splitPatternLine(line) {
  const boundary = line.search(/[/?#]/);
  if (boundary < 0) return line.split(',');
  const items = line.slice(0, boundary).split(',');
  items[items.length - 1] += line.slice(boundary);
  return items;
}

/** 解析多行文本（或数组）为模式字符串数组，同时返回不合法的行。 */
export function parsePatternList(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split(/[\r\n]+/).flatMap(splitPatternLine);
  const patterns = new Set();
  const invalid = [];
  for (const raw of lines) {
    const t = String(raw).trim();
    if (!t || t.startsWith('#')) continue;
    const p = parsePattern(t);
    if (!p) invalid.push(t);
    else patterns.add((p.wildcard ? '*.' : '') + p.host);
  }
  return { patterns: [...patterns], invalid };
}

export function hostMatchesPattern(host, pattern) {
  // 既有规范化条目直接匹配。新表单收紧语法后，旧版保存的黑名单仍须生效。
  const stored = /^(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)$/.exec(pattern || '');
  const p = stored ? { wildcard: !!stored[1], host: stored[2] } : parsePattern(pattern);
  if (!p) return false;
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (h === p.host) return true;
  return p.wildcard && h.endsWith('.' + p.host);
}

export function hostMatchesList(host, list) {
  return (list || []).some((p) => hostMatchesPattern(host, p));
}

/**
 * 计算某个页面 URL 的作用域。
 * 返回 { enabled, active, reason, host }
 *   enabled  是否做被动分析
 *   active   是否允许主动拉取（chunk / sourcemap）
 *   reason   enabled=false 时的原因：disabled / protocol / blacklist / not-whitelisted / invalid-url
 */
export function evaluateScope(pageUrl, settings) {
  let url;
  try {
    url = new URL(pageUrl);
  } catch {
    return { enabled: false, active: false, reason: 'invalid-url', host: '' };
  }
  const host = url.hostname.toLowerCase();
  if (!settings.enabled) return { enabled: false, active: false, reason: 'disabled', host };
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { enabled: false, active: false, reason: 'protocol', host };
  if (hostMatchesList(host, settings.blacklist)) return { enabled: false, active: false, reason: 'blacklist', host };
  const whitelisted = hostMatchesList(host, settings.whitelist);
  if (settings.scopeMode === 'whitelist' && !whitelisted) {
    return { enabled: false, active: false, reason: 'not-whitelisted', host };
  }
  return { enabled: true, active: whitelisted, reason: whitelisted ? 'whitelisted' : 'all-sites', host };
}

/** Cross-origin frames need their own explicit grant as well as the top page's scope. */
export function evaluateFrameScope(pageUrl, frameUrl, settings) {
  const page = evaluateScope(pageUrl, settings);
  if (!page.enabled) return page;
  const frame = evaluateScope(frameUrl, settings);
  if (!frame.enabled || new URL(pageUrl).origin === new URL(frameUrl).origin) return frame;
  return frame.active ? { ...frame, active: page.active } : { ...frame, enabled: false, reason: 'not-whitelisted' };
}

/** 发现可能合并了多个来源，任何一个来源撤权均使这一页的旧结果失效。 */
export function lostAccess(tab, next, prev) {
  const scope = evaluateScope(tab.pageUrl, next);
  if (!scope.enabled || (tab.scope?.active && !scope.active)) return true;
  // 切换时中断队列，包括尚未向后台发送第一批外链的旧收集器。
  if (next.localOnly && prev && !prev.localOnly) return true;
  if ((prev?.analyzeInline && !next.analyzeInline) || (prev?.analyzeExternal && !next.analyzeExternal)) return true;
  for (const origin of tab.frameOrigins || []) {
    if (!evaluateFrameScope(tab.pageUrl, origin, next).enabled) return true;
  }
  for (const origin of tab.activeOrigins || []) {
    if (next.localOnly || !origin || !evaluateFrameScope(tab.pageUrl, origin, next).active) return true;
  }
  return (tab.files || []).some((file) => {
    if (file.frame && !evaluateFrameScope(tab.pageUrl, file.frame, next).enabled) return true;
    if (file.kind === 'inline') return !next.analyzeInline;
    if (next.localOnly && !file.inlineMap) return true;
    if (file.kind === 'loaded' && !next.analyzeExternal) return true;
    if (file.kind === 'chunk' && !next.fetchChunks) return true;
    if (file.kind === 'sourcemap') {
      if (!next.parseSourcemap || (file.guessed && !next.guessSourcemap)) return true;
      if ((prev?.sourcemapNodeModules || file.includesModules) && !next.sourcemapNodeModules) return true;
    }
    if (file.status === 'blocked' || file.status === 'skipped' || file.inlineMap) return false;
    const host = safeURL(file.resourceOrigin || file.url)?.hostname;
    if (!host) return file.kind === 'loaded' && !!file.redacted;
    return hostMatchesList(host, next.blacklist) ||
      ((file.granted || hostMatchesList(host, prev?.whitelist)) && !hostMatchesList(host, next.whitelist));
  });
}

export const SCOPE_REASON_TEXT = {
  disabled: '插件总开关已关闭',
  protocol: '非 http/https 页面',
  blacklist: '当前站点在黑名单中',
  'not-whitelisted': '当前站点不在白名单中',
  'invalid-url': '无法识别的页面地址',
  whitelisted: '白名单站点（被动分析 + 允许主动拉取）',
  'all-sites': '全部站点模式（仅被动分析；主动拉取需加入白名单）',
};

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
//   可以带协议/端口/路径（会被忽略），# 开头为注释

/** 把一条模式规范化为 { wildcard, host }，不合法时返回 null。 */
export function parsePattern(line) {
  let s = String(line || '').trim().toLowerCase();
  if (!s || s.startsWith('#')) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // 协议
  s = s.split(/[/?#]/)[0]; // 路径
  s = s.replace(/:\d+$/, ''); // 端口
  let wildcard = false;
  if (s.startsWith('*.')) {
    wildcard = true;
    s = s.slice(2);
  } else if (s.startsWith('.')) {
    wildcard = true;
    s = s.slice(1);
  }
  if (!wildcard && /^\[[a-f0-9:.]+\]$/.test(s)) {
    try {
      return { wildcard: false, host: new URL(`http://${s}`).hostname };
    } catch {
      return null;
    }
  }
  if (!/^[a-z0-9.-]+$/.test(s) || s.startsWith('.') || s.endsWith('.') || s.includes('..')) return null;
  return { wildcard, host: s };
}

/** 解析多行文本（或数组）为模式字符串数组，同时返回不合法的行。 */
export function parsePatternList(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split(/[\r\n,]+/);
  const patterns = [];
  const invalid = [];
  for (const raw of lines) {
    const t = String(raw).trim();
    if (!t || t.startsWith('#')) continue;
    const p = parsePattern(t);
    if (!p) invalid.push(t);
    else {
      const norm = (p.wildcard ? '*.' : '') + p.host;
      if (!patterns.includes(norm)) patterns.push(norm);
    }
  }
  return { patterns, invalid };
}

export function hostMatchesPattern(host, pattern) {
  const p = parsePattern(pattern);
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

export const SCOPE_REASON_TEXT = {
  disabled: '插件总开关已关闭',
  protocol: '非 http/https 页面',
  blacklist: '当前站点在黑名单中',
  'not-whitelisted': '当前站点不在白名单中',
  'invalid-url': '无法识别的页面地址',
  whitelisted: '白名单站点（被动分析 + 允许主动拉取）',
  'all-sites': '全部站点模式（仅被动分析；主动拉取需加入白名单）',
};

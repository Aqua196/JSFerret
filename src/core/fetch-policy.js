// 拉取闸门：插件发出的每一个网络请求都必须先经过 checkFetch()。
//
// 这是需求里"边界"的代码化：
//   - 只拉 JS 和 sourcemap 这类静态资源，绝不请求提取出来的接口；
//   - 防止恶意页面借插件之手（插件有跨域权限、会带 cookie）去请求任意 URL。
//     例如页面把 //# sourceMappingURL= 写成 https://bank.example/transfer?to=x，
//     如果不加限制，插件就会替攻击者发出这个请求。
//
// 三种请求：
//   loaded     页面自己已经加载过的脚本（重新拉一次拿内容）：
//              只要求路径像 .js（防止重拉 JSONP 这类"以脚本形式加载的接口"）
//   chunk      从代码里推断出的、页面尚未加载的 JS：
//              路径必须是 .js/.mjs，且与页面或引用它的脚本同站点，或命中白名单
//   sourcemap  .map 文件：路径必须以 .map 结尾，站点要求同 chunk
// 另外：公网页面推断出的 URL 不允许指向内网/本机（防止借插件探测内网）。

import { isSameSite, isPrivateHost, safeURL } from './domain.js';
import { hostMatchesList } from './scope.js';

/** URL 路径是否为 JS 文件。兼容 combo 地址：https://g.alicdn.com/??a.js,b.js */
export function looksLikeJsUrl(u) {
  const url = typeof u === 'string' ? safeURL(u) : u;
  if (!url) return false;
  if (/\.m?js$/i.test(url.pathname)) return true;
  // combo 服务：路径是目录，查询串里列出多个 .js
  return url.search.startsWith('??') && /\.js(?:,|$)/i.test(url.search);
}

export function looksLikeMapUrl(u) {
  const url = typeof u === 'string' ? safeURL(u) : u;
  return !!url && /\.map$/i.test(url.pathname);
}

/**
 * 检查一次拉取是否被允许。
 *   url          要请求的地址
 *   kind         'loaded' | 'chunk' | 'sourcemap'
 *   pageUrl      所属页面
 *   referrerUrl  引用它的脚本（chunk/sourcemap 时）
 *   whitelist    白名单模式列表
 * 返回 { ok, reason, credentials }，credentials 为 'include'（与页面同站点）或 'omit'。
 */
export function checkFetch({ url, kind, pageUrl, referrerUrl, whitelist = [] }) {
  const target = safeURL(url);
  if (!target) return { ok: false, reason: '无效 URL' };
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { ok: false, reason: `不支持的协议 ${target.protocol}` };
  if (target.username || target.password) return { ok: false, reason: 'URL 含账号密码' };
  const page = safeURL(pageUrl);
  const ref = safeURL(referrerUrl || '');
  const host = target.hostname;
  const sameSiteAsPage = !!page && isSameSite(host, page.hostname);
  const credentials = sameSiteAsPage ? 'include' : 'omit';

  if (kind === 'loaded') {
    if (!looksLikeJsUrl(target)) return { ok: false, reason: '路径不是 .js（可能是 JSONP 等接口），按边界规则不重新请求' };
    return { ok: true, reason: '页面已加载的脚本', credentials };
  }

  if (kind === 'chunk') {
    if (!looksLikeJsUrl(target)) return { ok: false, reason: '推断出的地址不是 .js' };
  } else if (kind === 'sourcemap') {
    if (!looksLikeMapUrl(target)) return { ok: false, reason: 'sourcemap 地址不以 .map 结尾' };
  } else {
    return { ok: false, reason: `未知请求类型 ${kind}` };
  }

  const sameSiteAsRef = !!ref && isSameSite(host, ref.hostname);
  const whitelisted = hostMatchesList(host, whitelist);
  if (!sameSiteAsPage && !sameSiteAsRef && !whitelisted) {
    return { ok: false, reason: '目标与页面/引用脚本不同站点，且不在白名单' };
  }
  if (isPrivateHost(host) && page && !isPrivateHost(page.hostname) && !whitelisted) {
    return { ok: false, reason: '公网页面推断出的内网地址，不请求' };
  }
  return { ok: true, reason: sameSiteAsPage ? '同站点' : sameSiteAsRef ? '与引用脚本同站点' : '白名单', credentials };
}

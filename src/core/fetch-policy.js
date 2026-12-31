// 拉取闸门：插件发出的每一个网络请求都必须先经过 checkFetch()。
//
// 这是需求里"边界"的代码化：
//   - 只拉 JS 和 sourcemap 这类静态资源，绝不请求提取出来的接口；
//   - 防止恶意页面借插件之手（插件有跨域权限、会带 cookie）去请求任意 URL。
//     例如页面把 //# sourceMappingURL= 写成 https://bank.example/transfer?to=x，
//     如果不加限制，插件就会替攻击者发出这个请求。
//
// 三种请求：
//   loaded     浏览器已加载的 .js/.mjs。
//   chunk      推断出的 .js/.mjs，跨源目标需要白名单授权。
//   sourcemap  .map 文件，目标作用域要求与 chunk 相同。
// 所有类型都遵守黑名单及内网字面地址限制。

import { isPrivateHost, safeURL } from './domain.js';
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
 *   frameUrl     收集到资源的 frame URL
 *   whitelist    白名单模式列表
 * 目标与页面及来源 frame 都同源时，credentials 为 'include'。
 */
export function checkFetch({ url, kind, pageUrl, frameUrl = pageUrl, whitelist = [], blacklist = [] }) {
  const target = safeURL(url);
  if (!target) return { ok: false, reason: '无效 URL' };
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { ok: false, reason: `不支持的协议 ${target.protocol}` };
  if (target.username || target.password) return { ok: false, reason: 'URL 含账号密码' };
  const page = safeURL(pageUrl);
  const frame = safeURL(frameUrl);
  const host = target.hostname;
  const sameOrigin = target.origin === page?.origin;
  const credentials = sameOrigin && target.origin === frame?.origin ? 'include' : 'omit';
  const whitelisted = hostMatchesList(host, whitelist);
  if (hostMatchesList(host, blacklist)) return { ok: false, reason: '目标在黑名单中' };
  if (isPrivateHost(host) && (!page || !isPrivateHost(page.hostname) || !frame || !isPrivateHost(frame.hostname)) && !whitelisted) {
    return { ok: false, reason: '内网地址需要显式授权' };
  }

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

  if ((!sameOrigin || target.origin !== frame?.origin) && !whitelisted) {
    return { ok: false, reason: '跨源主动拉取需要显式授权' };
  }
  return { ok: true, reason: sameOrigin ? '同源' : '白名单', credentials };
}

// 主机名 / IP 相关的纯函数。不依赖 chrome.*，可在 Node 中直接单测。

import { STRONG_TLDS, CC_TLDS, MULTI_PART_SUFFIXES } from './tld.js';

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** 拆分 "host:port"，返回 { host, port }（port 可能为 ''）。 */
export function splitHostPort(s) {
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(s);
  return { host: m[1], port: m[2] || '' };
}

/** 是否为合法 IPv4（每段 0-255，不允许前导 0 的多位数，如 "01"）。 */
export function isIPv4(s) {
  const m = IPV4_RE.exec(s);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const part = m[i];
    if (part.length > 1 && part[0] === '0') return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

/**
 * IPv4 分类。返回 'private' | 'loopback' | 'linklocal' | 'cgnat' | 'unspecified' | 'public'；
 * 不是合法 IPv4 时返回 null。
 */
export function ipv4Kind(s) {
  if (!isIPv4(s)) return null;
  const [a, b] = s.split('.').map(Number);
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return 'linklocal';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a === 0) return 'unspecified';
  return 'public';
}

/** 内网地址（含回环、链路本地、运营商级 NAT）。 */
export function isInternalIPv4(s) {
  const k = ipv4Kind(s);
  return k !== null && k !== 'public';
}

/**
 * 主机名语法检查（用于 URL 中的 host）。允许单段主机名（如 "intranet"、"localhost"），
 * 因为 http://intranet:8080 这种内部主机名本身就是有价值的发现。
 */
export function isValidHostname(host) {
  if (!host || host.length > 253) return false;
  const h = host.toLowerCase();
  if (isIPv4(h)) return true;
  const labels = h.split('.');
  for (const label of labels) {
    if (!LABEL_RE.test(label)) return false;
  }
  // 多段时最后一段必须是字母（排除 "1.2.3" 这种）
  if (labels.length > 1 && !/^[a-z]{2,24}$/.test(labels[labels.length - 1])) return false;
  return true;
}

/**
 * 判断一个"裸字符串"是不是域名（没有协议头，比如 JS 里的 "api.target.com"）。
 * 比 isValidHostname 严格得多：要求全小写、后缀在精简表里，国家后缀要求至少 3 段。
 */
export function isLikelyBareDomain(s) {
  if (!s || s.length > 253 || s !== s.toLowerCase()) return false;
  const labels = s.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (STRONG_TLDS.has(tld)) return true;
  if (CC_TLDS.has(tld)) return labels.length >= 3;
  return false;
}

/** 根域名（registrable domain）。IP 和单段主机名原样返回。 */
export function rootDomain(host) {
  if (!host) return '';
  const h = host.toLowerCase().replace(/\.$/, '');
  if (isIPv4(h)) return h;
  const labels = h.split('.');
  if (labels.length <= 2) return h;
  // 从长到短匹配多段后缀（最长的是 blob.core.windows.net，4 段）
  for (let n = Math.min(4, labels.length - 1); n >= 2; n--) {
    if (MULTI_PART_SUFFIXES.has(labels.slice(-n).join('.'))) return labels.slice(-(n + 1)).join('.');
  }
  return labels.slice(-2).join('.');
}

/** 两个主机是否同根域（同站点）。 */
export function isSameSite(hostA, hostB) {
  if (!hostA || !hostB) return false;
  return rootDomain(hostA) === rootDomain(hostB);
}

/** 主机是否为本机/内网（localhost、*.local、内网 IP）。 */
export function isPrivateHost(host) {
  const h = (host || '').toLowerCase().replace(/\.$/, '');
  const ip6 = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  // Treat IPv6 literals outside the global unicast range as local or special-use.
  if (ip6.includes(':')) return !/^[23][a-f0-9]{3}:/.test(ip6) || ip6.startsWith('2001:db8:');
  if (!h.includes('.') || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  return isInternalIPv4(h);
}

/** 安全地解析 URL，失败返回 null。 */
export function safeURL(input, base) {
  try {
    return new URL(input, base);
  } catch {
    return null;
  }
}

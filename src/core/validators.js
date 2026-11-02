// 校验器注册表。
//
// 为什么规则里的"校验逻辑"是名字而不是代码：MV3 扩展的 CSP 禁止 eval / new Function，
// JSON 里写的 JS 代码无法执行。所以 rules.json 里写 "validators": ["idcardCN", {"name":"minEntropy","value":3.5}]，
// 由这里的同名函数实现。新增规则只需改 JSON；只有需要新的校验算法时才要在这里加函数。
//
// 校验器签名： fn(value, ctx, arg) => boolean | { ok, confidence?, note? }
//   value  规则捕获到的值
//   ctx    { text, start, end, before(n), after(n), filters }   start/end 是整个匹配在 text 中的位置
//   arg    JSON 中的 value 参数（可选）
// 返回对象时可以顺便调整置信度（比如手机号不在引号里就降为 low）或附加说明（JWT 的 alg）。

import { ipv4Kind, splitHostPort } from './domain.js';

/** 香农熵（每字符比特数）。随机密钥一般 > 3.5，单词/占位符很低。 */
export function shannonEntropy(s) {
  if (!s) return 0;
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  const len = [...s].length;
  for (const count of freq.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function base64UrlDecode(s) {
  let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function tryJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// 身份证前两位（省级行政区代码）
const ID_PROVINCES = new Set([
  '11', '12', '13', '14', '15', '21', '22', '23', '31', '32', '33', '34', '35', '36', '37',
  '41', '42', '43', '44', '45', '46', '50', '51', '52', '53', '54', '61', '62', '63', '64',
  '65', '71', '81', '82', '83', '91',
]);
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';

/** GB 11643 身份证校验：省份代码 + 合法日期 + 校验位。 */
export function isValidChineseId(raw) {
  const v = String(raw).toUpperCase();
  if (!/^\d{17}[\dX]$/.test(v)) return false;
  if (!ID_PROVINCES.has(v.slice(0, 2))) return false;
  const y = Number(v.slice(6, 10));
  const m = Number(v.slice(10, 12));
  const d = Number(v.slice(12, 14));
  const nowYear = new Date().getFullYear();
  if (y < 1900 || y > nowYear || m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d > daysInMonth) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(v[i]) * ID_WEIGHTS[i];
  return ID_CHECK[sum % 11] === v[17];
}

const PHONE_PREFIX_RE = /^1(?:3\d|4[5-9]|5[0-35-9]|6[2567]|7[0-8]|8\d|9[0-35-9])\d{8}$/;

function looksSequential(digits) {
  return /0123456|1234567|2345678|3456789|9876543|8765432|7654321/.test(digits);
}

export const VALIDATORS = {
  /** 熵下限。arg 默认 3.0。 */
  minEntropy(value, ctx, arg = 3.0) {
    return shannonEntropy(value) >= Number(arg);
  },

  /** 排除占位值：your_key、xxxx、example、****、${var} 等（列表见 filters.json）。 */
  notPlaceholder(value, ctx) {
    return !ctx.filters.isPlaceholder(value);
  },

  /** 18 位身份证：校验位正确则高置信。 */
  idcardCN(value) {
    return isValidChineseId(value) ? { ok: true, confidence: 'high' } : false;
  },

  /**
   * 中国大陆手机号：号段合法、不是 13800138000 这类示例号、不是连续/重复数字。
   * 出现在引号里（字符串）时为 medium，裸数字（多半是代码里的常量）降为 low。
   */
  phoneCN(value, ctx) {
    const digits = value.replace(/\D/g, '').slice(-11);
    if (!PHONE_PREFIX_RE.test(digits)) return false;
    if (/(\d)\1{6,}/.test(digits) || looksSequential(digits)) return false;
    if (ctx.filters.placeholderPhones.has(digits)) return false;
    const prev = ctx.before(1);
    const quoted = prev === '"' || prev === "'" || prev === '`' || prev === '>' || /[:：]\s*$/.test(ctx.before(3));
    return { ok: true, confidence: quoted ? 'medium' : 'low' };
  },

  /** JWT：头部必须能 base64url 解码成带 alg 字段的 JSON，载荷是 JSON 对象。附带 alg/过期时间说明。 */
  jwt(value) {
    const parts = value.split('.');
    if (parts.length !== 3) return false;
    let header;
    let payload;
    try {
      header = tryJson(base64UrlDecode(parts[0]));
      payload = tryJson(base64UrlDecode(parts[1]));
    } catch {
      return false;
    }
    if (!header || typeof header.alg !== 'string') return false;
    if (!payload || typeof payload !== 'object') return false;
    const notes = [`alg=${header.alg}`];
    if (typeof payload.exp === 'number') {
      const d = new Date(payload.exp * 1000);
      if (!Number.isNaN(d.getTime())) notes.push(`exp=${d.toISOString().slice(0, 10)}`);
    }
    for (const k of ['iss', 'sub', 'aud', 'role', 'username', 'user_name']) {
      if (payload[k] !== undefined && typeof payload[k] !== 'object') notes.push(`${k}=${String(payload[k]).slice(0, 40)}`);
    }
    return { ok: true, note: notes.join(' ') };
  },

  /** 内网 IPv4（可带端口）。127.x 回环地址降为 low。 */
  privateIPv4(value) {
    const { host, port } = splitHostPort(value);
    if (port && Number(port) > 65535) return false;
    const kind = ipv4Kind(host);
    if (kind === 'private' || kind === 'cgnat' || kind === 'linklocal') return true;
    if (kind === 'loopback') return { ok: true, confidence: 'low' };
    return false;
  },

  /** 排除版本号上下文：version: "10.0.0.1"、v10.1.2.3。 */
  notVersionContext(value, ctx) {
    return !/(?:version|ver|v)\W{0,4}$/i.test(ctx.before(24));
  },

  /** 邮箱：顶级域必须是字母且不是文件扩展名（排除 logo@2x.png），排除示例域名。 */
  email(value, ctx) {
    const at = value.lastIndexOf('@');
    if (at <= 0) return false;
    const domain = value.slice(at + 1).toLowerCase();
    const tld = domain.split('.').pop();
    if (!/^[a-z]{2,24}$/.test(tld)) return false;
    if (ctx.filters.staticExtensions.has(tld) || ctx.filters.codeExtensions.has(tld)) return false;
    if (ctx.filters.placeholderEmailDomains.has(domain)) return false;
    if (ctx.filters.isPlaceholder(value.slice(0, at))) return false;
    return true;
  },

  /** HTTP Basic 认证：base64 解码后必须是 user:pass 形式。 */
  base64Credential(value) {
    let decoded;
    try {
      decoded = atob(value);
    } catch {
      return false;
    }
    const m = /^([\x20-\x7e]{1,64}):([\x20-\x7e]*)$/.exec(decoded);
    if (!m) return false;
    return { ok: true, note: `user=${m[1]}` };
  },

  /** URL 内嵌账号密码：密码部分不能是占位符或模板变量（mysql://user:password@host、${pwd}）。 */
  urlCredential(value, ctx) {
    const m = /\/\/([^:@/]*):([^@/]*)@/.exec(value);
    if (!m) return false;
    const pass = m[2];
    if (!pass || /[{}$<>]/.test(pass)) return false;
    if (ctx.filters.isPlaceholder(pass) || /^(?:pass(?:word)?|pwd|secret|xxx+|\*+)$/i.test(pass)) return false;
    return { ok: true, note: `user=${m[1]}` };
  },

  /**
   * 通用"密码/密钥赋值"的值过滤，去掉最常见的误报：
   *   - 标识符或 i18n key：access_token、login.password、userToken、ACCESS_TOKEN
   *   - 含中文（界面文案）、含 ${...}、看起来是路径/URL
   *   - 占位值
   */
  genericSecret(value, ctx) {
    const v = String(value);
    if (v.length < 6) return false;
    if (/[　-鿿＀-￯]/.test(v)) return false;
    if (v.includes('${') || v.startsWith('{{') || v.startsWith('/') || /^https?:/i.test(v)) return false;
    if (/^[a-z]+(?:[._-][a-z]+)*$/.test(v)) return false; // 小写单词/点分 key
    if (/^[A-Z]+(?:_[A-Z]+)*$/.test(v)) return false; // 常量名
    if (/^[a-z]+(?:[A-Z][a-z]*)+$/.test(v)) return false; // camelCase 标识符
    if (/^[A-Z][a-z]+(?:[A-Z][a-z]*)*$/.test(v)) return false; // PascalCase 单词
    if (/^(?:[a-z]+-)+[a-z]+$/i.test(v)) return false; // Admin-Token 这类 header 名
    if (ctx.filters.isPlaceholder(v)) return false;
    return true;
  },
};

export const VALIDATOR_NAMES = Object.keys(VALIDATORS);

/** 把规则里的 validators 字段规范化为 [{ name, arg }]，并检查名字是否存在。 */
export function normalizeValidatorSpec(spec, ruleId = '?') {
  if (spec === undefined) return [];
  if (!Array.isArray(spec)) throw new Error(`规则 ${ruleId}: validators 必须是数组`);
  return spec.map((item) => {
    const name = typeof item === 'string' ? item : item && item.name;
    const arg = typeof item === 'object' && item !== null ? item.value : undefined;
    if (!name || !VALIDATORS[name]) {
      throw new Error(`规则 ${ruleId}: 未知校验器 "${name}"，可用：${VALIDATOR_NAMES.join(', ')}`);
    }
    return { name, arg };
  });
}

/** 依次执行校验器，任一失败即失败；后面的校验器可以覆盖前面给出的置信度/说明。 */
export function runValidators(list, value, ctx) {
  let confidence;
  let note;
  for (const { name, arg } of list) {
    const r = VALIDATORS[name](value, ctx, arg);
    if (!r) return { ok: false };
    if (typeof r === 'object') {
      if (r.ok === false) return { ok: false };
      if (r.confidence) confidence = r.confidence;
      if (r.note) note = r.note;
    }
  }
  return { ok: true, confidence, note };
}

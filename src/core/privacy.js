// 所有离开分析后台的数据都经过同一份字段白名单。旧快照和直接调用导出函数也适用。
import { safeURL } from './domain.js';
import { CATEGORIES, CONFIDENCE_RANK } from './findings.js';

const HIDDEN = '已脱敏';
const PRIVATE = new Set(['secret', 'pii']);
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;
const MAX_FIELD = 4096;
const FILE_KINDS = new Set(['inline', 'loaded', 'chunk', 'sourcemap']);
const FILE_STATUSES = new Set(['ok', 'cached', 'queued', 'running', 'skipped', 'blocked', 'error']);

function records(value) {
  return Array.isArray(value) ? value.filter((v) => v && typeof v === 'object' && !Array.isArray(v)) : [];
}

function origins(value) {
  return Array.isArray(value) || value instanceof Set ? [...value] : [];
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

// 先在全部置信度下取敏感值，再处理其他类别里重复出现的同一段文本。
// 长值用前缀索引，避免对每个文件路径逐条扫描数千个敏感值。
function privateText(findings) {
  const prefixes = new Map();
  const short = new Map();
  for (const f of findings) {
    if (!PRIVATE.has(f.category) || !f.value || f.value === HIDDEN) continue;
    if (typeof f.value !== 'string' || f.value.length > MAX_FIELD * 3) return () => true;
    const value = (decode(f.value) || f.value).normalize('NFKC').toLowerCase();
    if (value.length < 8) {
      if (!short.has(value.length)) short.set(value.length, new Set());
      short.get(value.length).add(value);
      continue;
    }
    const key = value.slice(0, 8);
    if (!prefixes.has(key)) prefixes.set(key, []);
    const bucket = prefixes.get(key);
    if (bucket.length <= 16) bucket.push(value);
  }
  return (value) => {
    if (!value || typeof value !== 'string' || value.length > MAX_FIELD || CONTROL.test(value)) return true;
    const decoded = decode(value);
    if (decoded === null || CONTROL.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) return true;
    const text = decoded.normalize('NFKC').toLowerCase();
    for (const [length, values] of short) {
      for (let i = 0; i + length <= text.length; i++) {
        if (values.has(text.slice(i, i + length))) return true;
      }
    }
    for (let i = 0; i + 8 <= text.length && prefixes.size; i++) {
      const matches = prefixes.get(text.slice(i, i + 8));
      if (matches && (matches.length > 16 || matches.some((s) => text.startsWith(s, i)))) return true;
    }
    return false;
  };
}

function httpOrigin(value) {
  if (typeof value !== 'string') return '';
  const url = safeURL(value);
  return url && /^https?:$/.test(url.protocol) ? url.origin : '';
}

// 报告尚未落盘时，内存中的新一批敏感项也会使先前保存的站点标识失效。
export function hasPrivateOrigin(url, findings) {
  const origin = httpOrigin(url);
  return !!origin && privateText(findings)(origin);
}

// 仅保留 HTTP(S) 主机、端口与路径。保留路径里的模板占位符。
function publicPath(value, privateValue) {
  if (privateValue(value)) return HIDDEN;
  // 内联文件可能来自旧版快照，其中包含完整页面地址。保留固定编号即可。
  const inline = /#inline-\d+(?:#inline-sourcemap)?$/.exec(value);
  if (inline && httpOrigin(value)) {
    const label = httpOrigin(value) + '/' + inline[0];
    return privateValue(label) ? HIDDEN : label;
  }
  const clean = value.split(/[?#]/, 1)[0];
  const decoded = decode(clean);
  if (!decoded || /[\\?#@]/.test(decoded.normalize('NFKC'))) return HIDDEN;
  if (/^(https?:)?\/\//i.test(clean)) {
    const relative = clean.startsWith('//');
    const url = safeURL(relative ? 'https:' + clean : clean);
    if (!url || url.username || url.password) return HIDDEN;
    const path = (relative ? '//' + url.host : url.origin) + url.pathname.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
    return privateValue(path) ? HIDDEN : path;
  }
  // 源码路径有时使用 webpack:// 前缀。丢弃无法安全解析的协议和用户信息。
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^webpack:\/\//i.test(clean)) return HIDDEN;
  return clean;
}

function safeReason(reason, privateValue) {
  if (!reason || privateValue(reason)) return undefined;
  // 浏览器异常、JSON 解析错误等可能回显响应内容。
  const error = /^(网络错误|读取失败|sourcemap 解析失败|不支持的协议|猜测的 \.map 不存在)/.exec(reason);
  if (error) return error[1];
  if (/[?#@/]/.test(reason)) return undefined;
  return reason.slice(0, 160);
}

function number(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function sanitizeSnapshot(snapshot) {
  if (!snapshot) return null;
  const findings = records(snapshot.findings);
  const files = records(snapshot.files);
  const stats = snapshot.stats || {};
  // 上限之外的敏感值不另做备份。连来源主机也可能含有这些值，统一隐藏。
  const privateValue = privateText(findings);
  const pageOrigin = httpOrigin(snapshot.pageUrl);
  const privacyLimited = !!(snapshot.privacyLimited ?? stats.droppedFindings) || (!!pageOrigin && privateValue(pageOrigin));
  const path = (value) => privacyLimited ? HIDDEN : publicPath(value, privateValue);
  const label = (value) => privacyLimited || privateValue(value) ? undefined : value.slice(0, 128);
  const safeOrigin = (url) => {
    if (privacyLimited) return '';
    const origin = httpOrigin(url);
    return origin && !privateValue(origin) ? origin : '';
  };
  const result = {
    tabId: number(snapshot.tabId),
    documentId: typeof snapshot.documentId === 'string' ? snapshot.documentId : null,
    token: !!snapshot.token,
    pageUrl: safeOrigin(snapshot.pageUrl),
    startedAt: number(snapshot.startedAt),
    updatedAt: number(snapshot.updatedAt),
    paused: !!snapshot.paused,
    expired: !!snapshot.expired,
    frozen: !!snapshot.frozen,
    privacyLimited,
    slim: !!snapshot.slim,
    storageError: !!snapshot.storageError,
    stats: {
      loaded: number(stats.loaded) || 0, active: number(stats.active) || 0, pending: number(stats.pending) || 0,
      droppedFiles: number(stats.droppedFiles) || 0, droppedFindings: number(stats.droppedFindings) || 0,
    },
    findings: [],
    files: [],
  };
  if (result.paused || result.storageError) return result;
  for (const f of findings) {
    if (!CATEGORIES.includes(f.category)) continue;
    const value = PRIVATE.has(f.category) || f.redacted ? HIDDEN : path(f.value);
    result.findings.push({
      key: 'finding:' + result.findings.length,
      category: f.category, value, redacted: value === HIDDEN,
      confidence: typeof f.confidence === 'string' && Object.hasOwn(CONFIDENCE_RANK, f.confidence) ? f.confidence : 'low',
      label: label(f.label), ruleId: label(f.ruleId),
      root: f.category === 'domain' && value !== HIDDEN ? label(f.root) : undefined,
      count: number(f.count) || 1,
      sources: privacyLimited ? [] : records(f.sources).slice(0, 3).map((s) => ({
        file: path(s.file), line: number(s.line), via: s.via ? path(s.via) : undefined,
      })),
    });
  }
  for (const f of files) {
    const url = path(f.url);
    const redacted = url === HIDDEN;
    result.files.push({
      id: 'file:' + result.files.length,
      url, redacted, kind: FILE_KINDS.has(f.kind) ? f.kind : undefined,
      status: FILE_STATUSES.has(f.status) ? f.status : 'error',
      granted: !!f.granted,
      resourceOrigin: redacted && f.kind === 'loaded' ? safeOrigin(f.resourceOrigin || f.url) : undefined,
      at: number(f.at), bytes: number(f.bytes), findings: number(f.findings),
      reason: privacyLimited ? undefined : safeReason(f.reason, privateValue),
      from: f.from ? path(f.from) : undefined,
      frame: safeOrigin(f.frame) || undefined,
      depth: number(f.depth), guessed: !!f.guessed, truncated: !!f.truncated,
      inlineMap: f.kind === 'sourcemap' && (!!f.inlineMap || (typeof f.url === 'string' && f.url.endsWith('#inline-sourcemap'))),
      includesModules: !!f.includesModules,
      sources: !privacyLimited && Array.isArray(f.sources) ? f.sources.slice(0, 2000).map(path) : undefined,
      sourcesTotal: number(f.sourcesTotal),
      sourcesWithContent: number(f.sourcesWithContent), analyzedSources: number(f.analyzedSources),
    });
  }
  // 老版本可能只保存了主动请求来源。缺少 frameOrigins 也必须复核远程文件的授权。
  if (!privacyLimited) {
    result.frameOrigins = origins(snapshot.frameOrigins).map(safeOrigin);
    const active = origins(snapshot.activeOrigins).map(safeOrigin);
    for (const [i, f] of result.files.entries()) {
      if (f.kind !== 'chunk' && f.kind !== 'sourcemap') continue;
      if (f.inlineMap || ['blocked', 'skipped'].includes(f.status)) continue;
      if (!files[i].redacted || !active.length) active.push(safeOrigin(files[i].url));
    }
    result.activeOrigins = [...new Set(active)];
  }
  return result;
}

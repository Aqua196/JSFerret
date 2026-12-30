// 导出格式化（纯函数，弹窗里调用，单测覆盖）。
//
//   exportSummary   固定枚举计数和导出状态
//   exportJSON      脱敏后的发现、文件记录和元数据
//   exportTXT       按类别分组的可读文本
//   exportApiPaths  仅保留可公开的路径，一行一个
//   exportFullUrls  拼成完整 URL，一行一个（相对路径用 base 补全；外加与 base 同根域的完整 URL）
//
// 所有导出都遵循同一个置信度过滤（minConfidence），与弹窗里选择的一致。

import { CATEGORIES, CATEGORY_LABELS, CONFIDENCE_RANK, confidenceAtLeast, countByCategory, sortFindings } from './findings.js';
import { rootDomain, safeURL } from './domain.js';
import { sanitizeSnapshot } from './privacy.js';
import { incomplete } from './report.js';
import { SUMMARY_FILE_STATUSES } from './summary.js';

export function filterFindings(findings, { minConfidence = 'low', category, search } = {}) {
  const q = (search || '').trim().toLowerCase();
  return findings.filter((f) => {
    if (category && f.category !== category) return false;
    if (!confidenceAtLeast(f.confidence, minConfidence)) return false;
    if (q) {
      const hay = `${f.value}\n${f.label || ''}\n${f.note || ''}\n${(f.sources || []).map((s) => s.file).join('\n')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function groupByCategory(findings) {
  const groups = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  for (const f of findings) if (groups[f.category]) groups[f.category].push(f);
  for (const c of CATEGORIES) groups[c] = sortFindings(groups[c]);
  return groups;
}

/** 摘要只序列化预定义的字段与计数，不包含主机、路径、规则、值或来源。 */
export function exportSummary(snapshot, { minConfidence = 'low', now = new Date() } = {}) {
  const state = sanitizeSnapshot(snapshot);
  const threshold = Object.hasOwn(CONFIDENCE_RANK, minConfidence) ? minConfidence : 'low';
  const findings = filterFindings(state.findings, { minConfidence: threshold });
  return JSON.stringify({
    tool: 'JSFerret',
    format: 'summary',
    version: 1,
    exportedAt: now.toISOString(),
    minConfidence: threshold,
    incomplete: incomplete(state),
    frozen: state.frozen,
    slim: state.slim,
    truncatedFiles: state.files.filter((file) => file.truncated).length,
    counts: countByCategory(findings),
    confidence: Object.fromEntries(Object.keys(CONFIDENCE_RANK).map((level) =>
      [level, findings.filter((f) => f.confidence === level).length])),
    files: Object.fromEntries(SUMMARY_FILE_STATUSES.map((status) => [status, state.files.filter((f) => f.status === status).length])),
    droppedFindings: state.stats.droppedFindings,
    droppedFiles: state.stats.droppedFiles,
  }, null, 2);
}

export function exportJSON(state, { minConfidence = 'low', now = new Date() } = {}) {
  state = sanitizeSnapshot(state);
  const findings = filterFindings(state.findings || [], { minConfidence });
  const groups = groupByCategory(findings);
  const out = {
    tool: 'JSFerret',
    exportedAt: now.toISOString(),
    page: { url: state.pageUrl },
    redacted: true,
    privacyLimited: state.privacyLimited,
    incomplete: incomplete(state),
    frozen: state.frozen,
    slim: state.slim,
    droppedFindings: state.stats.droppedFindings,
    droppedFiles: state.stats.droppedFiles,
    minConfidence,
    counts: Object.fromEntries(CATEGORIES.map((c) => [c, groups[c].length])),
    findings: {},
    files: (state.files || []).map((f) => ({
      url: f.url,
      kind: f.kind,
      status: f.status,
      truncated: f.truncated || undefined,
      reason: f.reason || undefined,
      bytes: f.bytes || undefined,
      findings: f.findings || 0,
      from: f.from || undefined,
      sources: f.sources && f.sources.length ? f.sources : undefined,
    })),
  };
  for (const c of CATEGORIES) {
    out.findings[c] = groups[c].map((f) => ({
      value: f.value,
      redacted: f.redacted || undefined,
      label: f.label,
      confidence: f.confidence,
      count: f.count,
      ruleId: f.ruleId || undefined,
      root: f.root || undefined,
      sources: f.sources,
    }));
  }
  return JSON.stringify(out, null, 2);
}

export function exportTXT(state, { minConfidence = 'low', now = new Date() } = {}) {
  state = sanitizeSnapshot(state);
  const groups = groupByCategory(filterFindings(state.findings || [], { minConfidence }));
  const lines = [
    '# JSFerret 脱敏报告',
    `# 页面: ${state.pageUrl || ''}`,
    `# 时间: ${now.toISOString()}`,
    `# 置信度 >= ${minConfidence}`,
    `# 处理状态: ${incomplete(state) ? '部分结果缺失或仍在处理中' : '已完成'}`,
    ...(state.privacyLimited ? ['# 隐私保护已隐藏站点、路径、标签和来源详情。'] : []),
    '',
  ];
  for (const c of CATEGORIES) {
    const list = groups[c];
    if (!list.length) continue;
    lines.push(`## ${CATEGORY_LABELS[c]} (${list.length})`);
    for (const f of list) {
      const extra = [f.confidence, f.label].filter(Boolean).join(' | ');
      lines.push(`${f.value}\t[${extra}]`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function uniqueSorted(list) {
  return [...new Set(list)].sort();
}

/** 纯接口路径列表（api 类别），一行一个。 */
export function exportApiPaths(findings, { minConfidence = 'low' } = {}) {
  const safe = sanitizeSnapshot({ findings });
  const paths = filterFindings(safe.findings, { minConfidence, category: 'api' }).filter((f) => !f.redacted).map((f) => f.value);
  return uniqueSorted(paths).join('\n') + (paths.length ? '\n' : '');
}

/**
 * 完整 URL 列表：
 *   - api 类别的路径用 base（默认是页面 origin）补全
 *   - url 类别中 http(s) 且与 base 同根域的 URL 原样加入（其他站点的 URL 不是测试目标，不导出）
 */
export function exportFullUrls(findings, { base, minConfidence = 'low' } = {}) {
  const baseUrl = safeURL(base);
  if (!baseUrl || !/^https?:$/.test(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) return '';
  const safe = sanitizeSnapshot({ findings });
  const origin = baseUrl.origin;
  // base 可以带路径前缀（例如网关前缀 https://x.com/gateway），拼接时保留
  const prefix = baseUrl.pathname.replace(/\/+$/, '');
  const baseRoot = rootDomain(baseUrl.hostname);
  const out = [];
  for (const f of filterFindings(safe.findings, { minConfidence })) {
    if (f.redacted) continue;
    if (f.category === 'api') {
      out.push(origin + prefix + (f.value.startsWith('/') ? f.value : '/' + f.value));
    } else if (f.category === 'url') {
      let v = f.value;
      if (v.startsWith('//')) v = baseUrl.protocol + v;
      const u = safeURL(v.replace(/\{[^}]*\}/g, 'x'));
      if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) continue;
      if (rootDomain(u.hostname) !== baseRoot) continue;
      out.push(v);
    }
  }
  const list = uniqueSorted(out);
  return list.join('\n') + (list.length ? '\n' : '');
}

/** 导出文件名：jsferret-<host>-<yyyymmdd-hhmmss>.<ext> */
export function exportFileName(pageUrl, ext, now = new Date()) {
  const host = (safeURL(pageUrl)?.hostname || 'page').replace(/[^a-z0-9.-]/gi, '_');
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  if (ext === 'summary.json') return `jsferret-summary-${ts}.json`;
  return `jsferret-${host}-${ts}.${ext}`;
}

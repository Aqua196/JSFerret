// 导出格式化（纯函数，弹窗里调用，单测覆盖）。
//
//   exportJSON      全部数据 + 元数据，适合存档/二次处理
//   exportTXT       按类别分组的可读文本
//   exportApiPaths  纯路径，一行一个（可直接当 Burp Intruder / Yakit 字典）
//   exportFullUrls  拼成完整 URL，一行一个（相对路径用 base 补全；外加与 base 同根域的完整 URL）
//
// 所有导出都遵循同一个置信度过滤（minConfidence），与弹窗里选择的一致。

import { CATEGORIES, CATEGORY_LABELS, confidenceAtLeast, sortFindings } from './findings.js';
import { rootDomain, safeURL } from './domain.js';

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

export function exportJSON(state, { minConfidence = 'low', now = new Date() } = {}) {
  const findings = filterFindings(state.findings || [], { minConfidence });
  const groups = groupByCategory(findings);
  const out = {
    tool: 'JSFerret',
    exportedAt: now.toISOString(),
    page: { url: state.pageUrl || '', title: state.title || '' },
    minConfidence,
    counts: Object.fromEntries(CATEGORIES.map((c) => [c, groups[c].length])),
    findings: {},
    files: (state.files || []).map((f) => ({
      url: f.url,
      kind: f.kind,
      status: f.status,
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
      label: f.label,
      confidence: f.confidence,
      count: f.count,
      ruleId: f.ruleId || undefined,
      note: f.note || undefined,
      root: f.root || undefined,
      sources: f.sources,
    }));
  }
  return JSON.stringify(out, null, 2);
}

export function exportTXT(state, { minConfidence = 'low', now = new Date() } = {}) {
  const groups = groupByCategory(filterFindings(state.findings || [], { minConfidence }));
  const lines = [
    '# JSFerret 导出',
    `# 页面: ${state.pageUrl || ''}`,
    `# 时间: ${now.toISOString()}`,
    `# 置信度 >= ${minConfidence}`,
    '',
  ];
  for (const c of CATEGORIES) {
    const list = groups[c];
    if (!list.length) continue;
    lines.push(`## ${CATEGORY_LABELS[c]} (${list.length})`);
    for (const f of list) {
      const extra = [f.confidence, f.label, f.note].filter(Boolean).join(' | ');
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
  const paths = filterFindings(findings, { minConfidence, category: 'api' }).map((f) => f.value);
  return uniqueSorted(paths).join('\n') + (paths.length ? '\n' : '');
}

/**
 * 完整 URL 列表：
 *   - api 类别的路径用 base（默认是页面 origin）补全
 *   - url 类别中 http(s) 且与 base 同根域的 URL 原样加入（其他站点的 URL 不是测试目标，不导出）
 */
export function exportFullUrls(findings, { base, minConfidence = 'low' } = {}) {
  const baseUrl = safeURL(base);
  if (!baseUrl) return '';
  const origin = baseUrl.origin;
  // base 可以带路径前缀（例如网关前缀 https://x.com/gateway），拼接时保留
  const prefix = baseUrl.pathname.replace(/\/+$/, '');
  const baseRoot = rootDomain(baseUrl.hostname);
  const out = [];
  for (const f of filterFindings(findings, { minConfidence })) {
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
  return `jsferret-${host}-${ts}.${ext}`;
}

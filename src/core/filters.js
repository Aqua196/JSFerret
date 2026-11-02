// 把 rules/filters.json（误报过滤表）编译成便于查询的结构。
// 过滤表是数据而不是代码，方便直接编辑 JSON 调整误报，而不用改 JS。

function hostSuffixMatcher(list) {
  const items = (list || []).map((h) => String(h).toLowerCase().replace(/^\*\./, ''));
  return (host) => {
    const h = String(host || '').toLowerCase();
    for (const item of items) {
      if (h === item || h.endsWith('.' + item)) return true;
    }
    return false;
  };
}

function compileRegexList(list, flags, field) {
  return (list || []).map((src, idx) => {
    try {
      return new RegExp(src, flags);
    } catch (e) {
      throw new Error(`filters.json: ${field}[${idx}] 不是合法正则: ${e.message}`);
    }
  });
}

/** 编译过滤表。任何一项不合法都会抛出带位置信息的错误。 */
export function compileFilters(json = {}) {
  const placeholderRes = compileRegexList(json.placeholderPatterns, 'i', 'placeholderPatterns');
  const placeholderValues = new Set((json.placeholderValues || []).map((v) => String(v).toLowerCase()));
  return {
    staticExtensions: new Set((json.staticExtensions || []).map((e) => e.toLowerCase())),
    codeExtensions: new Set((json.codeExtensions || []).map((e) => e.toLowerCase())),
    isNoiseHost: hostSuffixMatcher(json.noiseHosts),
    isThirdPartyHost: hostSuffixMatcher(json.thirdPartyHosts),
    placeholderEmailDomains: new Set((json.placeholderEmailDomains || []).map((d) => d.toLowerCase())),
    placeholderPhones: new Set(json.placeholderPhones || []),
    ignorePathRes: compileRegexList(json.ignorePathPatterns, '', 'ignorePathPatterns'),
    apiContextRes: compileRegexList(json.apiContextPatterns, '', 'apiContextPatterns'),
    routeContextRes: compileRegexList(json.routeContextPatterns, '', 'routeContextPatterns'),
    apiPathIndicatorRes: compileRegexList(json.apiPathIndicators, 'i', 'apiPathIndicators'),
    sensitivePathRes: compileRegexList(json.sensitivePathPatterns, 'i', 'sensitivePathPatterns'),
    /** 是否为占位/示例值（your_key、xxxx、example 等）。 */
    isPlaceholder(value) {
      const v = String(value);
      if (placeholderValues.has(v.toLowerCase())) return true;
      return placeholderRes.some((re) => re.test(v));
    },
  };
}

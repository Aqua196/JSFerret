// 设置的默认值与规范化（纯函数）。读写 chrome.storage 的部分在 src/shared/storage.js。

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  // 'whitelist'：只在白名单站点运行（默认，最安全）；'all'：除黑名单外所有站点都做被动分析
  scopeMode: 'whitelist',
  whitelist: [],
  blacklist: [],

  analyzeInline: true, // 分析内联 <script>
  analyzeExternal: true, // 重新拉取页面已加载的外链 JS 并分析
  fetchChunks: false, // 主动拉取 webpack/Vite 等尚未加载的分包（需白名单）
  parseSourcemap: false, // 解析 sourcemap（远程 .map 需白名单；内联 data: map 不需要）
  guessSourcemap: false, // 没有 sourceMappingURL 注释时也尝试 xxx.js.map（会产生页面未请求过的 URL）
  sourcemapNodeModules: false, // sourcemap 中 node_modules 下的源码也分析（噪音大、耗时）

  maxLoadedScripts: 300, // 每个页面最多重新拉取多少个已加载脚本
  maxActiveFetches: 100, // 每个页面最多主动拉取多少次（chunk + sourcemap，含失败）
  requestIntervalMs: 300, // 主动拉取的请求间隔
  maxFileSizeMB: 10, // 单个 JS 文件大小上限
  maxSourcemapSizeMB: 30, // 单个 .map 文件大小上限
  chunkDepth: 3, // chunk 递归发现的最大深度

  accumulateAcrossPages: false, // 同一标签页跳转到同站点新页面时保留之前的结果
  minConfidence: 'low', // 角标计数与弹窗默认显示的最低置信度

  customRules: '', // 自定义规则（JSON 文本）
  disabledRules: [], // 禁用的内置规则 id
});

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function stringList(v) {
  if (!Array.isArray(v)) return [];
  return v.map((s) => String(s).trim()).filter(Boolean);
}

/** 把任意输入（旧版本设置、手动编辑的值）规范化为完整、合法的设置对象。 */
export function normalizeSettings(input) {
  const s = { ...DEFAULT_SETTINGS, ...(input && typeof input === 'object' ? input : {}) };
  const d = DEFAULT_SETTINGS;
  return {
    enabled: s.enabled !== false,
    scopeMode: s.scopeMode === 'all' ? 'all' : 'whitelist',
    whitelist: stringList(s.whitelist),
    blacklist: stringList(s.blacklist),
    analyzeInline: !!s.analyzeInline,
    analyzeExternal: !!s.analyzeExternal,
    fetchChunks: !!s.fetchChunks,
    parseSourcemap: !!s.parseSourcemap,
    guessSourcemap: !!s.guessSourcemap,
    sourcemapNodeModules: !!s.sourcemapNodeModules,
    maxLoadedScripts: clampInt(s.maxLoadedScripts, 0, 5000, d.maxLoadedScripts),
    maxActiveFetches: clampInt(s.maxActiveFetches, 0, 5000, d.maxActiveFetches),
    requestIntervalMs: clampInt(s.requestIntervalMs, 0, 60000, d.requestIntervalMs),
    maxFileSizeMB: clampInt(s.maxFileSizeMB, 1, 100, d.maxFileSizeMB),
    maxSourcemapSizeMB: clampInt(s.maxSourcemapSizeMB, 1, 200, d.maxSourcemapSizeMB),
    chunkDepth: clampInt(s.chunkDepth, 1, 10, d.chunkDepth),
    accumulateAcrossPages: !!s.accumulateAcrossPages,
    minConfidence: ['low', 'medium', 'high'].includes(s.minConfidence) ? s.minConfidence : 'low',
    customRules: typeof s.customRules === 'string' ? s.customRules : '',
    disabledRules: stringList(s.disabledRules),
  };
}

/** 修改这些字段需要重建提取引擎。 */
export const ENGINE_FIELDS = ['customRules', 'disabledRules'];

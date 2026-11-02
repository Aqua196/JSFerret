// 域名后缀相关的静态数据。
//
// 为什么不用完整的 Public Suffix List：完整列表约 200KB，而我们只需要两件事：
//   1. 判断字符串字面量里"裸出现"的 a.b.c 是不是域名（而不是 JS 属性链 e.target.id）；
//   2. 计算根域名（registrable domain），用于"同根域"标注和子域名分组。
// 这两件事用一份精简表就能覆盖绝大多数场景，代价是冷门后缀可能分组不准（见 DESIGN.md）。

// 强后缀：裸域名（没有协议头、单独作为字符串出现）只要以这些结尾就接受，2 段即可（如 "target.com"）。
// 刻意排除了与常见 JS 属性名/文件扩展名冲突的后缀：id name host app info top link style date menu
// click group center show run live mobile network events page zone work win data map md rs sh pl py ts js。
// 其中 id（印尼）尤其要排除——e.target.id 是最常见的误报来源。
export const STRONG_TLDS = new Set([
  'com', 'net', 'org', 'edu', 'gov', 'mil', 'int', 'biz', 'asia', 'mobi', 'pro',
  'xyz', 'vip', 'club', 'site', 'online', 'ltd', 'wang', 'shop', 'store', 'cloud',
  'tech', 'dev', 'icu', 'xin', 'ren', 'website', 'space', 'press', 'email', 'wiki',
  'cn', 'io', 'co', 'cc', 'ai', 'me', 'tv', 'hk', 'tw', 'mo', 'jp', 'kr', 'sg', 'uk', 'us', 'eu',
]);

// 国家/地区二级后缀：裸域名以这些结尾时要求至少 3 段（如 "www.example.de"），
// 以排除 "lang.de"、"locale.fr" 这类 i18n key。
export const CC_TLDS = new Set([
  'my', 'th', 'vn', 'ph', 'in', 'au', 'nz', 'de', 'fr', 'it', 'es', 'pt', 'nl', 'be',
  'ch', 'at', 'se', 'no', 'dk', 'fi', 'ie', 'ru', 'ua', 'by', 'kz', 'uz', 'tr', 'ir',
  'il', 'sa', 'ae', 'qa', 'eg', 'za', 'ng', 'ke', 'br', 'ar', 'mx', 'cl', 'pe', 'ca',
  'cz', 'sk', 'hu', 'ro', 'bg', 'gr', 'hr', 'si', 'lt', 'lv', 'ee', 'pk', 'bd', 'lk',
  'np', 'mm', 'kh', 'mn', 've', 'uy', 'ec', 'bo', 'la', 'ly', 'gg', 'fm', 'so', 'to',
  'vc', 'ws',
]);

// 多段公共后缀：计算根域名时，这些后缀前面还要再多取一段。
// 例如 a.b.example.com.cn 的根域名是 example.com.cn，而不是 com.cn。
// 末尾几项是常见的托管平台（每个子域名属于不同的人，应视为独立站点）。
export const MULTI_PART_SUFFIXES = new Set([
  // 中国大陆
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'bj.cn', 'sh.cn', 'tj.cn', 'cq.cn', 'he.cn', 'sx.cn', 'nm.cn', 'ln.cn', 'jl.cn',
  'hl.cn', 'js.cn', 'zj.cn', 'ah.cn', 'fj.cn', 'jx.cn', 'sd.cn', 'ha.cn', 'hb.cn',
  'hn.cn', 'gd.cn', 'gx.cn', 'hi.cn', 'sc.cn', 'gz.cn', 'yn.cn', 'xz.cn', 'sn.cn',
  'gs.cn', 'qh.cn', 'nx.cn', 'xj.cn',
  // 港澳台
  'com.hk', 'org.hk', 'net.hk', 'edu.hk', 'gov.hk', 'com.mo',
  'com.tw', 'org.tw', 'net.tw', 'edu.tw', 'gov.tw', 'idv.tw',
  // 其他常见
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr', 'ne.kr', 'ac.kr', 'go.kr',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'org.nz',
  'com.sg', 'edu.sg', 'gov.sg', 'com.my', 'co.th', 'in.th', 'ac.th',
  'co.id', 'or.id', 'ac.id', 'go.id', 'com.vn', 'com.ph', 'co.in', 'net.in', 'org.in',
  'com.br', 'com.mx', 'com.ar', 'co.za', 'com.tr', 'com.ua', 'com.ru', 'com.pk',
  'com.sa', 'com.eg', 'com.ng',
  // 托管平台
  'github.io', 'gitee.io', 'vercel.app', 'netlify.app', 'herokuapp.com', 'pages.dev',
  'workers.dev', 'web.app', 'firebaseapp.com', 'appspot.com', 'cloudfront.net',
  'azurewebsites.net', 'blob.core.windows.net',
]);

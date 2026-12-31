// 本地测试站点。所有开发和测试都只针对它，不访问任何真实网站。
//
//   node test/site/server.mjs [端口]      （默认 8848）
//   然后在装了插件的浏览器里打开 http://localhost:8848/ ，并把 localhost 加入白名单。
//
// 站点模拟的场景见 test/site/README.md。
// 文件里的 __FAKE_XXX__ 占位符在返回时替换为 test/helpers/fake.js 生成的假密钥，
// 仓库里不保存完整的"像真密钥"的字符串。
// 每个请求都会被记录（含 Sec-Fetch-* 头），E2E 测试通过 /__log 检查插件发出了哪些请求。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE } from '../helpers/fake.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function fakeValues(port) {
  return {
    PORT: String(port),
    ALIYUN_AK: FAKE.aliyunAkId(),
    TENCENT_ID: FAKE.tencentSecretId(),
    HUAWEI_AK: FAKE.huaweiAk(),
    GOOGLE_KEY: FAKE.googleKey(),
    JWT: FAKE.jwt(),
    WECOM_WEBHOOK: FAKE.wecomWebhook(),
    DINGTALK_WEBHOOK: FAKE.dingtalkWebhook(),
    PASSWORD: FAKE.password(),
  };
}

function substitute(text, values) {
  return text.replace(/__FAKE_([A-Z_]+)__/g, (m, k) => (k in values ? values[k] : m));
}

function sourceMap(file, sources) {
  return JSON.stringify({ version: 3, file, sources: sources.map((s) => s.path), sourcesContent: sources.map((s) => s.content), names: [], mappings: '' });
}

/** 动态生成的 sourcemap（内容里要替换假密钥，所以不放静态文件）。 */
function dynamicMaps(values) {
  return {
    '/static/js/main.js.map': sourceMap('main.js', [
      { path: 'webpack://demo/webpack/bootstrap', content: '// webpack runtime\nvar __webpack_modules__ = {};' },
      {
        path: 'webpack://demo/./src/api/hidden.js',
        content: [
          '// 只存在于源码里的调试接口，压缩后的 main.js 中已被 tree-shaking 掉',
          'export const debugDump = () => request.get("/api/internal/debug/dump");',
          `export const obsConfig = { ak: "${values.HUAWEI_AK}", endpoint: "obs.cn-north-4.myhuaweicloud.com" };`,
        ].join('\n'),
      },
      { path: 'webpack://demo/./node_modules/axios/lib/core/Axios.js', content: 'fetch("/api/should-not-appear-node-modules")' },
      { path: 'webpack://demo/./src/views/Login.vue', content: null },
    ]),
    '/static/js/vendor.js.map': sourceMap('vendor.js', [
      { path: 'webpack://demo/./src/vendor-src.js', content: 'export const v = () => fetch("/api/vendor/from-header-map");' },
    ]),
  };
}

function inlineMapDataUri() {
  const json = sourceMap('inline.js', [{ path: 'src/inline-original.js', content: 'fetch("/api/inline-map/secret-route")' }]);
  return 'data:application/json;charset=utf-8;base64,' + Buffer.from(json).toString('base64');
}

export function createSiteServer() {
  const log = [];
  let port = 0;

  const server = http.createServer((req, res) => {
    const host = req.headers.host;
    if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) {
      res.writeHead(400);
      return res.end();
    }
    let url;
    try {
      url = new URL(req.url, `http://${host}`);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const entry = {
      t: Date.now(),
      method: req.method,
      host: url.host,
      path: url.pathname,
      search: url.search,
      dest: req.headers['sec-fetch-dest'] || '',
      mode: req.headers['sec-fetch-mode'] || '',
      site: req.headers['sec-fetch-site'] || '',
      origin: req.headers.origin || '',
    };

    // 内部接口：E2E 读取/清空请求日志（不记录）
    if (url.pathname === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(log));
    }
    if (url.pathname === '/__log/reset') {
      log.length = 0;
      res.writeHead(204);
      return res.end();
    }
    log.push(entry);
    if (log.length > 5000) log.shift();
    const values = fakeValues(port);

    // JSONP 接口：页面以 <script> 方式加载，插件不应该重新请求它
    if (url.pathname === '/api/jsonp') {
      const cb = (url.searchParams.get('callback') || 'cb').replace(/[^\w$]/g, '');
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end(`${cb}({"user":"demo","notice":"/api/jsonp/should-not-be-refetched"})`);
    }

    const maps = dynamicMaps(values);
    if (maps[url.pathname]) {
      res.writeHead(200, { 'content-type': TYPES['.map'] });
      return res.end(maps[url.pathname]);
    }

    const file = path.join(ROOT, path.normalize(url.pathname === '/' ? '/index.html' : url.pathname));
    if (file.startsWith(ROOT) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ext = path.extname(file);
      const headers = { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-cache' };
      // 明确允许本地测试页读取加载状态，避免断言依赖授权回包和 load 事件的先后顺序。
      if (url.pathname === '/cdn/lib.js') {
        headers['Access-Control-Allow-Origin'] = `http://localhost:${port}`;
        headers['Timing-Allow-Origin'] = `http://localhost:${port}`;
      }
      // vendor.js 不写 sourceMappingURL 注释，而是通过响应头声明 sourcemap
      if (url.pathname === '/static/js/vendor.js') headers.SourceMap = 'vendor.js.map';
      let body = substitute(fs.readFileSync(file, 'utf8'), values);
      body = body.replace('__INLINE_MAP_DATAURI__', inlineMapDataUri());
      res.writeHead(200, headers);
      return res.end(body);
    }

    // SPA 回退：任何不存在的路径都返回首页 HTML + 200（很多真实站点就是这样）
    res.writeHead(200, { 'content-type': TYPES['.html'] });
    res.end(substitute(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), values).replace('__INLINE_MAP_DATAURI__', inlineMapDataUri()));
  });

  return {
    log,
    listen(p = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => {
          server.off('error', reject);
          port = server.address().port;
          resolve(port);
        });
      });
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// 直接运行：node test/site/server.mjs [port]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = createSiteServer();
  const p = await site.listen(Number(process.argv[2]) || 8848);
  console.log(`JSFerret 测试站点已启动：http://localhost:${p}/`);
  console.log('（127.0.0.1 与 localhost 被浏览器视为不同站点，用于模拟跨域 CDN）');
}

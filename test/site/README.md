# 本地测试站点

```bash
node test/site/server.mjs        # 默认 http://localhost:8848/
```

在装了 JSFerret 的浏览器中：设置页把 `localhost` 加入白名单，开启"拉取 webpack 分包"和"解析 sourcemap"，然后打开 http://localhost:8848/ 。

| 场景 | 位置 | 预期结果 |
|---|---|---|
| 内联配置 | `index.html` | 阿里云 AK、JWT、`192.168.10.5:3306`、OSS Bucket、`api.jsferret-demo.com` |
| JSON 状态 | `index.html` `type="application/json"` | 邮箱、手机号、身份证号 |
| 内联 data: sourcemap | `index.html` | `/api/inline-map/secret-route`（无网络请求） |
| webpack 运行时 | `static/js/runtime.js` | 还原出 42(admin)、55、77、99 四个 chunk 地址 |
| 页面已加载的 chunk | `77.bbb222.chunk.js`（加载后删除 script 标签） | 通过 Resource Timing 发现，`/api/v1/report/export` |
| 未加载的 chunk | `admin.aaa111.chunk.js`、`55.ccc333.chunk.js` | `/api/admin/users/delete`、腾讯云 SecretId、钉钉 webhook |
| 不存在的 chunk | `99.ddd444.chunk.js` | 服务器返回 HTML（SPA 回退），插件识别并标记失败 |
| 递归引用 | admin chunk 中的 `"static/js/deep-nested.js"` | `/api/deep/nested-endpoint` |
| sourcemap 注释 | `main.js` → `main.js.map` | `/api/internal/debug/dump`、华为云 AK；node_modules 源码默认跳过 |
| sourcemap 响应头 | `vendor.js`（`SourceMap:` 头） | `/api/vendor/from-header-map` |
| 跨域 CDN 脚本 | `http://127.0.0.1:<端口>/cdn/lib.js` | `10.20.30.40:8080`、`intranet-api.jsferret-demo.com` |
| 越界引用 | `main.js` 中的 `127.0.0.1/cdn/should-not-fetch.js` | 被拉取闸门拦截，从不请求 |
| JSONP | `/api/jsonp?callback=cb` | 插件不重新请求（不是 .js 路径） |
| iframe | `frame.html` | 企业微信 webhook、`/api/frame/inner-notify` |
| SPA 动态脚本 | 1.5 秒后插入的内联脚本 | `/api/spa/late-endpoint` |

`main.js` 里的接口调用都写在从不执行的函数中——页面本身不会请求任何接口，
E2E 测试据此断言"插件从未请求过任何提取出的接口"。

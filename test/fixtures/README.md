# 测试样本说明

`webpack/` 下的 JS 不是手写的近似代码，而是用真实打包工具对一个很小的示例项目构建出来的产物，
用于验证 `src/core/webpack.js` 能否从**真实**运行时代码中还原出所有 chunk 地址。

示例项目（4 个文件）：

```js
// src/index.js
export function go(n) {
  if (n === 1) return import(/* webpackChunkName: "admin" */ './admin.js');
  if (n === 2) return import('./user.js');
  return import('./report.js');     // report.js 内部又 import('./deep.js')
}
```

| 目录 | 工具与配置 | 覆盖的形式 |
|---|---|---|
| `wp5-cra/` | webpack 5，`publicPath: '/'`，`chunkFilename: 'static/js/[name].[contenthash:8].chunk.js'` | 单个命名 chunk 生成三元表达式 `(884===e?"admin":e)`；附带 `admin.chunk.js.map` 用于 sourcemap 测试 |
| `wp5-auto/` | webpack 5，`publicPath: 'auto'` | 自动 publicPath：`r.p=e+"../../"` |
| `wp5-noh/` | webpack 5，`chunkFilename: '[id].js'` | 没有映射表，chunkId 只能从 `.e(ID)` 调用中收集，且分布在多个文件里 |
| `wp5-dev/` | webpack 5，`mode: 'development'` | 未压缩代码、字符串 chunkId、`/*! import() */` 注释 |
| `wp5-runtime/` | webpack 5，`runtimeChunk: 'single'` | 模板在 runtime.js，chunkId 在 main.js |
| `wp4/` | webpack 4 | `o.p+"js/"+({0:"admin"}[e]\|\|e)+"."+{...}[e]+".js"` |
| `vite/` | Vite 5，`base: '/app/'` | `__vite__mapDeps([...])` 与 `import("./X.js")` |

构建产物末尾的 `//# sourceMappingURL=` 注释已删除（`wp5-cra/admin.chunk.js.map` 单独保留）。
这些文件只包含示例项目自身的代码和打包器生成的运行时，不含任何第三方网站的内容。

测试中用到的密钥类样本全部由 `test/helpers/fake.js` 在运行时生成，仓库里不存在完整的密钥字面量。
身份证号使用 GB 11643 标准文本中的示例号码。

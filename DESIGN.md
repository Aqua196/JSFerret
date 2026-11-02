# JSFerret 设计文档

这份文档解释 JSFerret 的整体架构，以及每个关键设计决策：为什么这样做、考虑过哪些备选方案、已知有哪些局限。目标是让你只读这一份文档加上源码，就能完全理解这个项目，并且可以放心地修改它。

**建议阅读顺序**：先读第 3、4 节建立整体印象；再按需查阅第 5 节的设计决策；最后对照第 6 节读 `src/core/extractor.js`，它是整个项目的核心。

---

## 目录

1. [目标与非目标](#1-目标与非目标)
2. [目录与模块](#2-目录与模块)
3. [架构总览](#3-架构总览)
4. [一次页面访问的完整流程](#4-一次页面访问的完整流程)
5. [关键设计决策](#5-关键设计决策)
6. [提取引擎详解](#6-提取引擎详解)
7. [规则格式与扩展](#7-规则格式与扩展)
8. [核心数据结构](#8-核心数据结构)
9. [资源上限一览](#9-资源上限一览)
10. [安全模型](#10-安全模型)
11. [测试策略](#11-测试策略)
12. [已知局限汇总](#12-已知局限汇总)
13. [后续可以做的事](#13-后续可以做的事)

---

## 1. 目标与非目标

**目标**

- 用户正常浏览时，自动从页面 JS 中提取接口、URL、域名、内网 IP 和敏感信息，不需要额外操作。
- 可选地挖掘页面没有加载的代码，包括 webpack 分包和 sourcemap 里的源码。
- 规则可扩展：加一条规则只需改 JSON，并配上测试样例。
- 结果可用：去重、分类、给出置信度，可以导出给 Burp、Yakit 等工具。
- 守住边界：只拉取静态资源，绝不请求提取出的接口；数据不离开本机。
- 代码可读：原生 JavaScript，不需要构建工具，核心逻辑都是可以单测的纯函数。

**非目标**

- 不做主动扫描、不探测接口、不做 fuzz。这些应该交给 Burp、Yakit 这类工具，由使用者自己控制。
- 不执行页面代码，也不做数据流分析（比如推算 `baseURL + path` 的最终值）。
- 不替代人工审计。结果是线索，需要人来判断。

---

## 2. 目录与模块

```
manifest.json                  MV3 清单：权限、content script、service worker、弹窗/设置页
rules/
  rules.json                   检测规则（声明式，52 条）
  filters.json                 误报过滤表（静态资源、噪音域名、占位符、上下文模式……）
src/
  core/                        ★ 纯函数，不调用任何 chrome.* 接口，Node 和浏览器共用，全部有单测
    extractor.js               提取引擎：两层提取 + 时间预算（第 6 节）
    strings.js                 JS 字符串字面量扫描器 + 简单拼接合并
    classify.js                字面量分类：接口 / URL / 域名 / JS 引用 / 噪音
    validators.js              校验器注册表（身份证校验位、JWT、熵、手机号……）
    rules.js                   规则 JSON 的校验与编译
    filters.js                 过滤表编译
    findings.js                发现的数据结构、去重键、合并、计数
    domain.js / tld.js         主机名、IP、根域名、精简后缀表
    webpack.js                 webpack 运行时解析、chunk 地址还原、JS 引用解析
    sourcemap.js               sourceMappingURL 识别、data: 解码、map 解析
    scope.js                   白名单 / 黑名单与作用域判断
    fetch-policy.js            ★ 拉取闸门：所有网络请求的唯一入口检查
    settings.js                设置默认值与规范化
    export.js                  导出格式化
  content/collector.js         content script：只收集脚本（普通脚本，不能用 import）
  background/
    service-worker.js          入口：消息路由、标签页生命周期、引擎加载
    pipeline.js                分析流水线：拉取 → 分析 → 合并 → 发现新的分包或 map
    fetcher.js                 请求队列（Lane）与带上限的下载
    tab-state.js               每个标签页的状态，及其在 storage.session 中的持久化
    badge.js                   角标
  shared/                      扩展页面共用：消息常量、storage 封装、DOM 工具、格式化、样式
  popup/                       弹窗（也可作为独立页面打开）
  options/                     设置页
test/
  unit/                        node:test 单元测试
  helpers/fake.js              运行时生成假密钥（仓库里不存在完整的密钥字面量）
  fixtures/webpack/            真实 webpack 4/5、Vite 构建产物
  site/                        本地测试站点
  e2e/run.mjs                  Playwright 端到端测试
tools/build-icons.mjs          从 SVG 生成图标
```

**分层原则**：`core/` 不依赖任何浏览器扩展 API，`background/`、`popup/`、`options/` 都依赖 `core/`，反过来不行。这样最容易出错的逻辑（正则、解析、分类、闸门）都可以在 Node 里快速测试。

---

## 3. 架构总览

```
┌─────────────────────── 网页（每个 frame 一份） ───────────────────────┐
│  content/collector.js        运行于 document_start，隔离环境（isolated world）│
│   · 内联 <script> 文本（DOMContentLoaded 后读取）                          │
│   · 外链脚本 URL：script[src] / link[modulepreload|preload|prefetch]       │
│                  + PerformanceObserver(resource) ← 能看到已被删除的标签     │
│   · MutationObserver：SPA 后续插入的脚本                                   │
│   · 不分析、不发请求；每 ~600ms 批量发一次消息                              │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ runtime.sendMessage  PAGE_INIT / SCRIPTS
┌──────────────▼───────────────────── service worker ─────────────────────┐
│ service-worker.js  消息路由；用 token 判断是否换了页面；作用域判断          │
│ pipeline.js                                                               │
│   内联脚本 ───────────────────────────────┐                               │
│   已加载脚本 → 闸门 → loadedLane(并发4) → 下载 ─┼→ extractor → 合并到标签页  │
│                                            │       │                      │
│              ┌─────────────────────────────┘       ├→ webpack 运行时 / JS 引用│
│              │                                     │    → 闸门 → activeLane   │
│              │                                     │      (串行+间隔+预算)    │
│              │                                     └→ sourceMappingURL      │
│              │                                          → 闸门 → activeLane  │
│              └── LRU 缓存（URL → 分析结果）                                 │
│ tab-state.js  标签页状态 ⇄ chrome.storage.session（防抖写入）               │
│ badge.js      角标                                                        │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ chrome.storage.session  tab:<id>      chrome.storage.local  settings
┌──────────────▼──────────────┐         ┌──────────────────────────────────┐
│ popup：读快照 + 监听变化     │         │ options：读写设置                   │
│ 搜索/筛选/复制/导出          │         │ service worker 监听变化后立即生效    │
└─────────────────────────────┘         └──────────────────────────────────┘
```

### 三个运行环境各自负责什么

| 组件 | 运行在哪里 | 负责 | 不负责 |
|---|---|---|---|
| **content script**（`collector.js`） | 每个页面、每个 frame 的隔离环境 | 收集内联脚本文本和外链脚本 URL；跟踪 SPA 后续加载；页面换了时通知后台 | 分析（会占用页面主线程）；网络请求（受页面 CORS 限制，也不该由页面发出） |
| **service worker**（`background/`） | 扩展后台，全局一个 | 作用域判断、拉取闸门、请求队列与限速、提取分析、去重合并、分包与 sourcemap 发现、持久化、角标 | 渲染 UI |
| **popup / options** | 扩展页面（特权上下文） | 展示结果、筛选、复制、导出；编辑设置 | 分析；网络请求（只有"重新扫描"会通过消息请后台去做） |

**为什么这样划分**：
- 页面里只做最轻的工作，不影响被测网站的性能和行为。
- 所有"会对外产生影响"的操作，也就是网络请求，集中在后台一个地方，由一个闸门统一把关，容易审计。
- UI 只读数据，与分析解耦。即使 service worker 正在休眠，打开弹窗也能立刻看到结果。

### 权限说明

| 权限 | 用途 |
|---|---|
| `host_permissions: http://*/*, https://*/*` | content script 注入；service worker 跨域读取 CDN 上的 JS / map（有 host 权限的扩展请求不受 CORS 限制） |
| `storage` | 设置（local）与结果（session） |
| `scripting` | 弹窗"重新扫描"时，给插件安装之前就打开的页面补注入 collector |

没有申请 `webRequest`、`debugger`、`downloads`、`tabs`。`tabs` 不需要，因为有 host 权限就能读到标签页的 URL。

---

## 4. 一次页面访问的完整流程

以"在白名单站点上打开一个页面"为例：

1. **document_start**：collector 注入，生成一个随机 `token`，代表"这个文档"。如果页面处于预渲染状态，先等 `prerenderingchange`。
2. collector 发送 `PAGE_INIT {token, url}`。后台（`service-worker.js`）收到后：
   - 计算作用域 `evaluateScope(url, settings)`，得到 `{enabled, active}`。
   - 如果来自顶层 frame（`sender.frameId === 0`），并且 token 和标签页状态里记录的不同，说明换了页面：作废旧任务（`pipeline.cancelTab`），并清空状态（`tab.reset`，`generation++`）。开启了"跨页面累积"并且是同站点时则保留结果。
   - 回复 `{enabled, analyzeInline, analyzeExternal}`。
3. 如果 `enabled` 为 false，collector 什么都不做，只保留 `RESEND` 监听（以后加入白名单时可以被唤醒）。否则开始收集：
   - 立即注册 `PerformanceObserver({type:'resource', buffered:true})`，拿到之前和之后加载的所有脚本资源；
   - `DOMContentLoaded` 时扫描 DOM：内联脚本文本、`script[src]`、`link[rel=modulepreload|preload|prefetch][as=script]`；
   - `MutationObserver` 只处理 `DOMContentLoaded` 之后新插入的节点（原因见 D2）。
4. 收集到的内容每隔约 600ms 批量通过 `SCRIPTS {token, inline:[{hash,text}], external:[url]}` 发给后台。顶层 frame 的消息如果 token 过期，就丢弃。
5. 后台 `pipeline.handleScripts`：
   - **外链 URL**：按 URL 去重（`tab.seen`），然后用闸门检查（`kind: 'loaded'`，见 D10）。命中缓存就直接用缓存，不发请求；否则检查每页上限，放入 `loadedLane`。
   - **内联脚本**：按哈希去重后直接分析，不需要网络。
6. 下载完成（`fetcher.fetchText`：大小上限、HTML 识别）后进入 `analyzeText`：
   - `extractor.analyze()` 跑两层提取（第 6 节）；
   - 同时跑 `analyzeWebpack()` 和 `findSourceMapRef()`；
   - 结果写入 LRU 缓存。
7. `applyResult`：
   - 把发现合并进标签页（`mergeFindings`），更新文件记录，防抖写入 `storage.session`，更新角标；
   - 如果开了分包功能并且 `scope.active`：把 webpack 模板和 chunkId 累积到标签页，展开出 chunk URL；JS 引用解析成候选 URL；全部经闸门检查后放入 `activeLane`；
   - 如果开了 sourcemap 功能：内联 `data:` map 直接解码处理；远程 map 需要 `scope.active`，经闸门检查后放入 `activeLane`。
8. `activeLane` 串行执行，两次请求之间间隔 `requestIntervalMs`，每页有次数预算。拉到的 chunk 回到第 6 步（递归深度 +1）；拉到的 map 由 `processSourcemap` 逐个源码文件分析。
9. 弹窗打开时读取 `storage.session` 中的 `tab:<id>`，并监听它的变化来实时刷新。

### 消息协议

| 消息 | 方向 | 内容 | 回复 |
|---|---|---|---|
| `jsf:page-init` | collector → 后台 | `{token, isTop, url}` | `{enabled, analyzeInline, analyzeExternal}` |
| `jsf:scripts` | collector → 后台 | `{token, isTop, frameUrl, inline:[{hash,text,type}], external:[url]}` | `{ok}` |
| `jsf:resend` | 后台 → collector（所有 frame） | — | `{ok}`；collector 清空已发送记录、换新 token、重新开始 |
| `jsf:rescan` | 弹窗 → 后台 | `{tabId}` | `{ok, error?}`；清空状态与缓存，发 `resend`，失败就注入 collector |
| `jsf:clear` | 弹窗 → 后台 | `{tabId}` | `{ok}`；只清空结果 |

后台只处理 `sender.id === chrome.runtime.id` 的消息。网页本身无法向扩展发送 `runtime` 消息：清单里没有声明 `externally_connectable`，content script 又运行在隔离环境中。

---

## 5. 关键设计决策

每一条的格式都是：**决策 → 为什么 → 备选方案 → 已知局限**。

### D1. 外链 JS 的内容：由 service worker 按原 URL 重新获取

**决策**：collector 只把脚本 URL 交给后台，后台用 `fetch` 再请求一次，拿到内容后分析。

**为什么**：
- MV3 扩展拿不到浏览器已经下载过的响应体。`webRequest` 只能看到请求头，看不到响应体。
- content script 发出的 `fetch` 受页面 CORS 限制（Chrome 85 起），跨域 CDN 上的 JS 读不到。
- service worker 有 host 权限，可以跨域读取。

**备选方案**：

| 方案 | 不采用的原因 |
|---|---|
| `chrome.debugger` + `Network.getResponseBody` | 页面顶部会出现"正在调试"黄条，侵入性强；同一个页面只能被一个调试器附加，会和 DevTools 冲突 |
| DevTools 面板 + `devtools.network.onRequestFinished` / `getContent()` | 必须一直开着 DevTools，不符合"正常浏览时被动收集" |
| 只分析内联脚本 | 绝大多数接口在外链 bundle 里 |

**已知局限**：
- 每个外链 JS 会多出一次请求。地址和页面刚请求过的一样，不会产生新的 URL。
- 请求头和浏览器的原始请求不同：`Sec-Fetch-Site: none`、`Sec-Fetch-Mode: cors`、`Sec-Fetch-Dest: empty`（E2E 中实测），并且不带页面的 Referer。WAF 或日志可以识别出来。
- HTTP 缓存按顶层站点分区，扩展的请求通常命中不了页面的缓存。代码里写了 `cache: 'force-cache'`，但实际效果有限。
- Cookie：与页面同站点的请求带 `credentials: 'include'`，跨站的 CDN 请求用 `omit`。需要特殊鉴权（比如签名 URL 已过期）的 JS 可能拿不到。
- 如果用户不能接受这一点，可以在设置里关闭"分析页面已加载的外链 JS"，只分析内联脚本。

### D2. 收集脚本 URL：DOM + Resource Timing + MutationObserver

**决策**：三种来源都用，按 URL 去重。

**为什么**：
- **只看 DOM 不够**。webpack 和 Vite 加载完 chunk 后会把 `<script>` 标签删掉，`import()` 加载的模块脚本也不出现在 DOM 里。
- **Resource Timing**（`PerformanceObserver` 的 `resource` 类型，`initiatorType === 'script'` 或路径是 `.js`）能看到所有已经加载的脚本资源。设置 `buffered: true` 可以拿到注册之前的记录。
- **MutationObserver** 负责后续插入的内联脚本。

**内联脚本的读取时机**：解析器插入 `<script>` 元素时，元素的文本可能还没写完整，MutationObserver 的回调可能读到一半。所以在 `DOMContentLoaded` 之前一律不读，等它触发时统一扫描。之后新插入的脚本才由 MutationObserver 处理。

**备选方案**：用 `chrome.webRequest.onCompleted`（`types: ['script']`）在后台观察。它更完整，能看到 Service Worker 发出的请求。不采用的原因是：
- 需要额外的 `webRequest` 权限；
- 每个站点的每个脚本请求都会唤醒 service worker，包括非白名单站点；
- 页面自己的 Service Worker 从缓存返回的脚本，`webRequest` 反而看不到。

**已知局限**：
- Web Worker、Service Worker 内部加载的脚本，以及 `eval` / `new Function` 动态生成的代码，都收集不到。
- `fetch` 加载、存入 `localStorage` 后再执行的代码（某些"离线包"方案）也收集不到。

### D3. 分析在 service worker 里做

**决策**：content script 只收集，提取分析放在 service worker 里。

**为什么**：
- 不占用被测页面的主线程。几 MB 的 bundle 跑几十条正则可能要几百毫秒，放在页面里会卡顿。
- 同一个 CDN 脚本在多个标签页之间只分析一次（LRU 缓存）。
- 网络请求本来就必须在后台做（D1），分析放在一起可以少传一次大文本。

**备选方案**：
- 在 content script 里分析：页面会卡，而且没办法跨标签页缓存。
- offscreen document + Web Worker：可以多线程，service worker 本身不能创建 Worker。但需要额外的 `offscreen` 权限和一层消息转发，复杂度明显更高，留作以后的改进。

**已知局限**：service worker 是单线程。处理一个大文件时，其他标签页的分析要排队。缓解措施有：
- 单文件大小上限，默认 10MB；
- 每个文件有分析时间预算（15 秒），sourcemap 合计 30 秒；
- 每条规则有匹配次数上限；
- 所有正则必须是线性复杂度，用 ReDoS 测试保证（D16）；
- 处理文件之间让出事件循环。

### D4. 两层提取：全文规则层 + 字符串字面量层

**决策**：
- **规则层**：`rules.json` 里的正则在**全文**上跑，用来找密钥、个人信息、内网 IP、存储桶和完整 URL。
- **字面量层**：先扫描出所有字符串字面量，再交给分类器判断它是 API 路径、裸域名、JS 文件引用，还是噪音。

**为什么分两层**：
- 密钥可能出现在注释、正则或任何地方，并且它们的格式本身就很有辨识度（如 `LTAI…`、`AKID…`、`eyJ…`），适合在全文上跑。
- 路径和域名的辨识度很低。全文正则会把 `e.target.value`（以为是域名）、`a/b/c`（除法）、`application/json`（MIME 类型）都当成结果。只在字符串字面量里找，误报会大幅下降。
- 字面量层还能利用"字面量前面的代码"作为上下文，比如 `axios.get(`、`url:`、`path:`，这正是区分接口和前端路由的关键信号（D7）。

**为什么 URL 两层都处理**：全文规则能看到注释里的 URL，比如文档链接、开发者留下的内网地址；字面量层能处理模板 URL `` `https://${host}/api` ``。为了不重复计数，字面量层跳过普通的绝对 URL。指向 `.js` 的绝对 URL 除外，它们会作为分包候选。

### D5. 自己写一个线性的字符串字面量扫描器

**决策**：`strings.js` 是一个手写的状态机，逐个字符扫描，识别 `'…'`、`"…"`、`` `…` ``，跳过注释和正则字面量；模板字符串的 `${}` 可以嵌套。

**为什么不用一个"匹配引号"的正则**：压缩后的代码通常只有一行。只要遇到一个正则字面量 `/["']/`，或者注释里有一个单引号，简单正则就会错位：之后所有代码都被当成字符串，所有字符串都被当成代码，整个文件的结果全错。

**为什么不用完整的 JS 解析器（acorn、esprima 等）**：
- 需要引入依赖，并且要打包才能在扩展里用，违背"无构建"的目标；
- 页面脚本可能有语法错误，或者用了解析器还不支持的新语法，严格解析器遇到就整体失败；
- 我们只需要字面量，不需要完整的 AST。

**正则和除号怎么区分**：沿用经典的启发式规则——看上一个有意义的 token：
- 如果是标识符、数字、字符串、`)` 或 `]`，那么 `/` 是除号；
- 否则（运算符、`(`、`,`、`=`、`{`、`}`，以及 `return`、`typeof`、`case` 等关键字）`/` 是正则的开头。

**已知局限**：
- `a++ / 2`、`}` 后面紧跟除号这类写法会误判。误判的影响范围最多是一个正则的长度（上限 8KB）；正则不能跨行，遇到换行就放弃。
- 拼接合并（`"/api/" + id + "/x"` → `/api/{id}/x`）只处理"字符串 + 简单标识符 + 字符串"这种形式，不做数据流分析。

### D6. 规则用声明式 JSON，校验逻辑通过"校验器名字"引用

**决策**：规则里只写数据。需要额外校验时写校验器的名字，比如 `"validators": ["idcardCN", {"name":"minEntropy","value":3.5}]`，由 `validators.js` 里的同名函数执行。

**为什么**：
- MV3 扩展页面的 CSP 禁止 `eval` 和 `new Function`，JSON 里写的 JS 代码根本没办法执行。
- 即使能执行也不应该这么做：允许自定义规则执行任意代码，等于给了一个代码注入入口。
- 大多数新规则只需要正则加上已有的校验器（熵、占位符、上下文）。真正需要新算法的情况很少，那时在 `validators.js` 里加一个函数并写好测试即可。

**备选方案**：
- 规则直接写成 JS 模块：更灵活，但用户改规则就得改代码，也没办法在设置页里粘贴自定义规则；
- 只用正则、不要校验器：身份证、手机号、JWT 的误报率会高得不可接受。

**校验器可以做三件事**：
- 否决一次匹配（返回 `false`）；
- 调整置信度：例如手机号不在引号里时降为 low，身份证校验位通过时升为 high，127.x 的回环地址降为 low；
- 附加说明：例如 JWT 的 `alg=HS256 exp=2030-01-01 role=admin`，Basic 认证的 `user=admin`。

### D7. 置信度：三档，由规则给出、校验器与上下文调整

**决策**：每条发现的置信度是 `high`、`medium` 或 `low` 之一。

| 来源 | 规则 |
|---|---|
| 密钥规则 | 有固定前缀、格式明确的（`LTAI`、`AKID`、`ghp_`、webhook URL、JWT）为 high；靠上下文关键字识别的（`secretKey: "…"`）为 medium；通用赋值（`password: "…"`、`token: "…"`）为 low |
| 接口路径 | 前面紧挨着请求上下文（`axios.get(`、`fetch(`、`url:`、`$.ajax`、`.open("POST",`），或路径带接口特征（`/api/`、`/v1/`、`.do`、`.action`、`.php`），为 high；命中敏感路径（swagger、actuator、druid……）也为 high；路由上下文（`path:`、`router.push(`）为 low，并标为"前端路由"；其余多段路径为 medium，单段路径为 low |
| 域名/URL | 默认 medium；第三方主机（统计、CDN）为 low；存储桶规则为 high |

**为什么只分三档、不用 0~1 的分数**：分数看起来精确，其实是凭感觉定的，用户也很难决定阈值。三档足够用来筛选（"中及以上"），也足够用来排序。

**合并时取最高**：同一个值被多条规则或多处命中时，保留最高的置信度，标签也跟着置信度最高的那条走。

### D8. 误报过滤：数据驱动的过滤表 + 精简后缀表

**决策**：所有"什么算噪音"的判断都放在 `rules/filters.json`，引擎代码里不写死具体的值。

| 字段 | 作用 |
|---|---|
| `staticExtensions` | 图片、字体、样式、音视频：路径直接丢弃，URL 只保留其域名 |
| `codeExtensions` | `.vue`、`.ts`、`.map` 等源码文件：不当作接口 |
| `noiseHosts` | w3.org、reactjs.org、github.com……：URL 和域名都丢弃 |
| `thirdPartyHosts` | 统计、CDN：保留，但降为 low，并标为"第三方" |
| `placeholderPatterns` / `placeholderValues` | `your_key`、`xxxx`、`example`、`${...}`、`<token>` |
| `placeholderEmailDomains` / `placeholderPhones` | example.com、13800138000 |
| `ignorePathPatterns` | MIME 类型、日期格式、`node_modules`、只由占位符组成的路径…… |
| `apiContextPatterns` / `routeContextPatterns` | 判断接口还是路由的上下文（作用于字面量前 60 个字符） |
| `apiPathIndicators` / `sensitivePathPatterns` | 接口特征 / 敏感路径特征 |

**裸域名为什么特别严格**（`tld.js`）：字符串里出现的 `a.b.c` 大多数是属性链或 i18n key。所以只有满足以下条件才接受：
- 全部小写；
- 后缀在精简后缀表里；
- 国家后缀（`.de` 等）要求至少三段，以排除 `lang.de`；
- 特意排除了和常见属性名冲突的后缀：`.id`、`.name`、`.app`、`.top`、`.info`……

URL 里的主机名不受这个限制，因为 `scheme://` 已经足以证明它是主机名。

**为什么不用完整的 Public Suffix List**：完整列表大约 200KB，而我们只需要两件事：裸域名判断，以及计算根域名（用于"同根域"标注）。精简表覆盖了国内外常见的多段后缀（`com.cn`、`co.uk`……）和托管平台（`github.io`、`vercel.app`……）。

**已知局限**：
- 冷门后缀的根域名可能算错（例如 `a.b.example.gov.xx`）；
- 用了冷门后缀的裸域名字符串会被漏掉，但同一个主机只要出现在完整 URL 里就不受影响。

**校准方式**：开发时在 React、Vue、jQuery、axios、lodash、moment、ECharts、Element Plus、crypto-js、jsencrypt 的压缩包（合计约 3MB）上跑过一遍。目前密钥类误报为 0；路径类只剩 1 条 low（`/page`）；其余只有 crypto-js 文件头里作者的邮箱和 axios 里的 `http://localhost`（都是真实存在的字符串，不算错判）。期间据此修了两处问题：
- jsencrypt 里"生成 PEM"的代码被私钥规则误报，改为限制密钥正文只能包含 base64 / PEM 头部字符；
- 加入了 `npms.io` 噪音域名，并过滤只由占位符组成的路径。

### D9. 去重与合并

**决策**：去重键是 `类别 + 规范化后的值`。规范化规则：
- 域名、邮箱转小写；
- URL 的协议和主机转小写，去掉单独的根路径 `/`；
- 路径去掉末尾的 `/`、`?`、`#片段`（`/#/` 开头的 hash 路由除外），去掉开头的模板占位符（`{baseUrl}/user` → `/user`）。

每条发现记录：
- 出现次数（跨文件累加）；
- 最高的置信度；
- 前 3 处来源（文件、行号、前后 40 个字符的片段，sourcemap 来源还会记录来自哪个 `.map`）。

单个文件内部先去重一次，合并到标签页时再去重一次。

**为什么只保留 3 处来源**：`storage.session` 的配额默认是 10MB，所有标签页共用。一条发现加上 3 个片段大约 500 字节，每个标签页上限 5000 条，大约 2.5MB。超出配额时会自动"精简"：只保留 1 处来源、截短片段，然后重试（见 `tab-state.js` 的 `slimSnapshot`）。

### D10. 作用域：默认白名单；主动拉取永远要求白名单

**决策**：
- 默认是"仅白名单站点"模式。刚安装时插件在任何站点都不运行，弹窗里一键就能把当前站点加入白名单。
- 也可以切换为"全部站点（排除黑名单）"，这时所有站点都做被动分析。但**主动拉取**（分包、远程 sourcemap、猜测的 map）**无论哪种模式都要求站点命中白名单**。
- 黑名单优先级最高。

**为什么**：
- 被动分析只处理浏览器本来就加载了的内容（加上 D1 那次重复获取），风险很低；
- 主动拉取会产生页面从未发出过的请求，应该只发往使用者明确确认过授权的目标；
- 内联 `data:` sourcemap 不产生网络请求，所以只要开启了 sourcemap 解析就处理，不要求白名单。

**实现方式**：content script 静态注册在所有 http/https 页面上，启动时问一次后台"我要不要工作"，不在范围内就什么都不做。

**备选方案**：用 `chrome.scripting.registerContentScripts` 按白名单动态注册，非白名单页面完全不注入。这样更省资源，但"全部站点排除黑名单"模式不好表达；修改白名单后还要重新注册，而已经打开的页面又需要单独处理。复杂度换来的收益有限。

**已知局限**：修改设置后，已经打开的页面要点"重新扫描"或刷新才能按新作用域工作。

### D11. 拉取闸门：把"边界"写进代码

**决策**：插件的每一个网络请求，都必须先调用 `core/fetch-policy.js` 的 `checkFetch()`。这个函数是纯函数，有完整的单测。

| 请求类型 | 条件 |
|---|---|
| `loaded`（页面已加载的脚本） | http/https；路径以 `.js` 或 `.mjs` 结尾（兼容 `??a.js,b.js` 这种 combo 地址）。**JSONP 这类"以脚本方式加载的接口"不会被重新请求。** |
| `chunk`（推断出的分包） | 路径必须是 `.js` 或 `.mjs`；并且与页面同站点、或与引用它的脚本同站点、或命中白名单 |
| `sourcemap` | 路径必须以 `.map` 结尾；站点条件同上 |
| 所有类型 | URL 里不能有账号密码；公网页面推断出的内网或本机地址不请求，除非命中白名单 |

**威胁模型**：页面是不可信的，而插件拥有跨域读取的权限，并且会带上 cookie。如果没有闸门，恶意页面可以借插件之手：
- 把 `//# sourceMappingURL=` 写成 `https://bank.example/transfer?to=attacker`，让插件带着用户的 cookie 去发这个请求，构成 CSRF；
- 写一段假的 webpack 运行时，把 publicPath 指向 `http://192.168.1.1/`，让插件去探测内网；
- 让插件去请求一个"接口"，从而违反我们的边界承诺。

闸门把能请求的东西限定为"同站点或白名单内、路径是 .js 或 .map 的资源"。

**另外两道保护**：
- 下载器会识别 HTML 响应（`content-type` 或正文开头），直接丢弃。SPA 服务器对不存在的路径常常返回 `index.html` 和 200，不识别的话会把首页当成 chunk 去分析，还会产生一堆"成功"的假象。
- 同一个 URL 每页只请求一次（`tab.seen`）。

**已知局限**：
- 用的是 `redirect: 'follow'`。如果 `.js` 地址被服务器重定向到别处，插件会跟随过去。这是服务器的行为，并且结果是 HTML 时会被丢弃。在扩展环境中，`redirect: 'manual'` 拿不到 `Location` 头，所以无法在跟随之前检查目标地址。
- 严格要求以 `.map` 结尾，意味着少数用无扩展名地址提供 sourcemap 的站点会被漏掉。这是有意的取舍。

### D12. webpack 分包还原：静态解析运行时，不执行页面代码

**决策**：在代码里找到 chunk 文件名函数，用一个很小的表达式解析器（`webpack.js` 中的 `parseExpr`）把它拆成以下几种部件的拼接：

| 部件 | 例子 |
|---|---|
| 字符串常量 | `"static/js/"` |
| chunkId 本身 | `e` |
| 映射表查找 | `{500:"afb11226"}[e]`，或 `({0:"admin"}[e]\|\|e)` |
| 条件表达式 | `(884===e?"admin":e)`，Next.js 还会放在顶层 |

然后枚举所有已知的 chunkId，代入生成文件名，再拼上 publicPath。

chunkId 来自三处：
- 映射表的 key；
- 条件表达式里的值；
- 所有分析过的代码中的 `X.e(ID)` 调用。这一部分在标签页范围内累积，因为 runtime 和调用点可能在不同文件，而且被拉下来的 chunk 里还可能有新的 `.e()` 调用。

publicPath 的取法：
- 同一个 owner（`r.u` 对应 `r.p`）的字面量 `r.p="/"`，按 webpack 的行为相对于页面解析；
- `output.publicPath: 'auto'` 时，运行时里是 `r.p=e+"../../"`，相对于运行时脚本所在目录解析；
- 都没找到时，退回站点根目录。

**为什么不执行运行时代码**：
- MV3 的 CSP 不允许 `eval`；
- 执行页面代码本身就是安全风险；
- 运行时依赖 `document`、`self.webpackChunk` 等环境，在后台模拟这些环境既复杂又脆弱。

**如何保证正确**：没有用手写的近似代码，而是用真实的 webpack 4、webpack 5（5 种配置）和 Vite 5 对一个示例项目构建，把产物作为测试样本（`test/fixtures/README.md`）。每种配置都能 100% 还原出所有 chunk 地址。开发过程中还据此发现了三种手写样本里想不到的形式：
- 单个命名 chunk 会编译成三元表达式，而不是映射表；
- 开发模式下 chunkId 是字符串，`.e()` 调用里还夹着 `/*! import() */` 注释；
- `runtimeChunk: 'single'` 时，模板和 chunkId 分布在不同的文件里。

**通用 JS 引用**（Vite 的 `__vite__mapDeps(["assets/X.js"])`、`import("./X.js")`、Next.js 的 `_buildManifest.js`）不依赖运行时格式，由字面量层识别出 `.js` 字符串后，交给 `resolveJsRef()` 生成最多 2 个候选地址，依次尝试：

| 引用形式 | 解析方式 |
|---|---|
| `./`、`../` 开头 | 相对于脚本 |
| `/` 开头 | 相对于页面的 origin；如果脚本在 CDN 上，再加一个脚本 origin 的候选 |
| `assets/X.js` 这种裸相对路径 | 如果第一段目录出现在脚本路径里，就以那里为前缀（`/app/assets/index.js` + `assets/X.js` → `/app/assets/X.js`）；否则相对于脚本目录 |

**已知局限**：
- 自定义的 `chunkFilename` 函数、混淆过的运行时，以及 Module Federation 的远程入口、SystemJS 等其他加载器，可能还原不出来；
- 裸相对路径的候选地址可能 404。这会占用主动拉取预算，所以预算对失败的请求也计数；
- 递归深度默认 3 层。

### D13. Sourcemap：只用 sources 和 sourcesContent

**决策**：
- 找 map 的方式：文件末尾的 `//# sourceMappingURL=`（也兼容旧式 `//@` 和 `/*# */`）、`SourceMap` 或 `X-SourceMap` 响应头、内联的 `data:` URI。
- 解析后对每个有 `sourcesContent` 的源码文件跑一遍提取引擎。发现的来源显示为源码路径（如 `webpack://demo/./src/api/user.js:12`），并注明来自哪个 `.map`。
- 支持 index map（`sections`）、`sourceRoot` 和 XSSI 前缀 `)]}'`。

**为什么不解析 mappings（VLQ）**：我们不需要把压缩代码的位置映射回源码，直接分析源码全文就够了。省掉 VLQ 解码，代码简单很多。

**为什么默认跳过 `node_modules` 下的源码**：
- 第三方库的源码量通常远大于业务代码，误报也多（库的文档 URL、测试用例）；
- 想要的话可以在设置里打开。

**找注释时为什么只看文件末尾**：规范要求注释在最后。只看末尾一段，能避免匹配到 source-map 库代码里的 `"//# sourceMappingURL="+url` 字符串。另外还会排除值以引号或 `+` 开头的假引用。

**已知局限**：
- map 里没有 `sourcesContent` 时只能拿到文件路径列表（"JS 文件"标签页会显示这些路径，也有一定价值）；
- 单个 map 的上限是 30MB，分析时间上限 30 秒。

### D14. 状态存储：内存 + storage.session；设置存 storage.local

**决策**：

| 数据 | 存在哪里 | 原因 |
|---|---|---|
| 设置 | `chrome.storage.local` | 需要持久保存；在扩展页面里能直接读写，service worker 监听 `onChanged` 实时更新 |
| 每个标签页的结果 | 内存中的 `TabState`，防抖 400ms 写入 `chrome.storage.session` 的 `tab:<id>` | 见下 |
| 分析结果缓存（URL → 发现） | service worker 内存中的 LRU（200 条） | 丢了只是重新计算 |

**为什么结果要写进 `storage.session`**：
- MV3 的 service worker 空闲约 30 秒就会被浏览器回收，全局变量随之丢失。写进 `storage.session` 后，被唤醒时可以恢复（`getTab` 会懒加载）；
- 弹窗直接读 `storage.session` 并监听变化，不依赖 service worker 是否醒着，打开就能显示；
- `storage.session` 在内存中，关闭浏览器就清除，符合"数据只在本地、不长期留存"的预期。

**备选方案**：
- IndexedDB：容量大、能持久保存，适合以后做"按站点汇总的历史记录"，但第一版不需要持久化；
- 弹窗通过消息向后台要数据：会把 service worker 唤醒，而且弹窗和后台之间多了一层耦合。

**service worker 保活**：
- 每个扩展 API 调用都会重置空闲计时，正常处理时 `storage` 写入已经足够；
- 但分析一个大 sourcemap 期间可能长时间没有 API 调用，所以 `pipeline.js` 在有任务时每 20 秒调用一次无副作用的 `chrome.runtime.getPlatformInfo()` 续命，空闲后停止（`track()`）。

**已知局限**：
- service worker 万一在任务进行中被回收，队列会丢失。恢复时会把"排队中"和"处理中"的文件标记为中断，提示用户重新扫描；
- LRU 缓存会随 service worker 回收而丢失，只影响性能。

### D15. 页面生命周期：token、SPA、往返缓存、预渲染

**决策**：每个文档的 collector 启动时生成一个随机 token。后台只认顶层 frame（`sender.frameId === 0`）发来的 token：token 变了就意味着换了页面，作废旧任务（`generation++`，同时丢弃队列中这个标签页的任务）并清空结果。

各种情况的处理：

| 情况 | 处理 |
|---|---|
| SPA 内部路由（pushState） | 不会重新执行 content script，token 不变，结果继续累积；新加载的脚本由两个 Observer 收集 |
| 往返缓存（bfcache）恢复 | 页面不重新执行 content script，但后台的状态已经属于别的页面。collector 监听 `pageshow` 事件，`persisted` 为 true 时换一个新 token 重新开始 |
| 预渲染（Speculation Rules） | 页面在用户真正打开之前就已经运行。collector 检测到 `document.prerendering` 时，等 `prerenderingchange` 事件再开始，避免提前覆盖当前标签页的结果 |
| iframe | 每个 frame 一个 collector，结果并入所属标签页。子 frame 沿用顶层页面的作用域 |
| 跨页面累积（可选） | 新 token、同站点、并且两个页面都在作用域内时，保留结果 |

**为什么不用 `sender.documentId`**：用它也可以实现，但要求 Chrome 106 以上。自己生成 token 更直观，还能在 bfcache 恢复时主动换掉。

**过期消息**：
- 顶层 frame 发来的 `SCRIPTS` 如果 token 不匹配，直接丢弃；
- 队列里的任务记录了创建时的 `generation`，执行前和每个 `await` 之后都会检查，过期就放弃；
- 子 frame 没有这种校验（它们拿不到顶层页面的 token），极端情况下旧页面的 iframe 消息可能混进来。

### D16. 队列、限速、预算与 ReDoS 防护

**两条队列**（`fetcher.js` 的 `Lane`）：

| 队列 | 并发 | 间隔 | 说明 |
|---|---|---|---|
| `loadedLane` | 4 | 无 | 页面刚刚请求过这些地址，再请求一次相当于正常浏览 |
| `activeLane` | 1 | `requestIntervalMs`（默认 300ms） | 页面没请求过的地址，要克制 |

`activeLane` 按优先级排序，数字越小越先：webpack 还原出的 chunk（0）、sourcemap（1）、代码中的 JS 引用（2）、猜测的 map（3）。

**每页预算**：

| 项目 | 默认值 | 说明 |
|---|---|---|
| 主动拉取 | 100 次 | 含失败。候选地址 404 也计数，防止无限试探 |
| 重新获取已加载脚本 | 300 个 | 命中缓存不计数 |

**ReDoS 防护**：页面 JS 是不可信输入，恶意页面可以构造让某个正则回溯爆炸的字符串，把 service worker 卡死。对策有三条：
- 所有规则的量词都有上限（`{1,64}`，而不是 `+`），并避免可以重叠的相邻量词；
- `test/unit/redos.test.js` 用 19 种病态输入（每种 100KB）跑每一条规则，任何一条超过 400ms 都算测试失败。新增规则会被自动纳入检查；
- 每个文件有时间预算，每条规则有匹配次数上限（300）。

### D17. UI：弹窗直接读 storage；所有网页数据当作文本渲染

**决策**：
- 弹窗读 `storage.session` 中的 `tab:<id>`，并监听它的变化，变化时防抖 250ms 重新渲染；
- 通过 `?tabId=` 参数，弹窗也可以作为独立页面打开（"新标签页"按钮）：Chrome 弹窗失去焦点就会关闭，最大只有 800×600，独立页面适合长时间查看；
- 所有 DOM 都通过 `shared/dom.js` 的 `h()` 构造，字符串子节点一律是文本节点。**整个项目不使用 `innerHTML`**。

**为什么严格禁止 innerHTML**：
- 扩展页面是特权上下文，可以调用 `chrome.*` 接口，而展示的数据全部来自不可信的网页；
- 一个值为 `<img src=x onerror=…>` 的"接口"如果被当成 HTML 渲染，CSP 虽然能挡住脚本执行，但仍然可以注入元素，用来伪造界面或者泄露信息；
- E2E 测试会检查结果列表里没有 `img`、`script`、`iframe` 元素。

**交互细节**：
- 同根域的域名和 URL 排在前面；
- 搜索会匹配值、标签、说明和来源文件；
- 导出和复制遵循当前的置信度筛选（复制还遵循搜索）；
- 列表每次渲染 300 条，点"显示更多"再加载；
- 按 `/` 聚焦搜索框。

### D18. 导出格式

| 格式 | 设计考虑 |
|---|---|
| JSON | 包含全部类别、来源和文件列表，以及导出时间、页面地址、置信度阈值等元数据，便于脚本二次处理 |
| TXT | 按类别分组，每行"值 + [置信度 \| 标签 \| 说明]"，便于人工阅读和写报告 |
| 接口路径列表 | 只有 api 类别，排序去重，一行一个，可以直接当作 Intruder 或 Web Fuzzer 的字典 |
| 完整 URL 列表 | api 路径加上前缀（默认是页面 origin，可以改成网关地址，比如 `https://gw.target.com/prefix`），再加上 url 类别中与前缀同根域的 http(s) URL。其他站点的 URL 不是测试目标，所以不导出 |

占位符 `{id}` 原样保留，因为替换成什么值取决于具体的测试。下载用 `Blob` 加 `<a download>`，不需要 `downloads` 权限。

### D19. 不用构建工具：原生 ES 模块

**决策**：
- service worker 用 `"type": "module"` 加载；
- 弹窗和设置页用 `<script type="module">`；
- `core/` 在浏览器和 Node 22 中都能直接 `import`（相对路径都带 `.js` 扩展名，只用两边都有的全局对象：`atob`、`TextDecoder`、`URL`）。

**唯一的例外**：MV3 的静态 content script 不支持 ES 模块，所以 `collector.js` 是一个自包含的普通脚本，消息常量从 `shared/messages.js` 复制了一份，文件里注明了"两边一起改"。它刻意不依赖 `core/`，因为它只做收集。

**规则 JSON 的加载**：service worker 用 `fetch(chrome.runtime.getURL('rules/rules.json'))` 读取。没有用 `import … with { type: 'json' }`，因为 JSON 模块要 Chrome 123 才支持，而我们的最低版本是 110。

**代价**：
- 不能用 npm 包。所有功能都是自己实现的，所以才有手写扫描器、精简后缀表这些取舍；
- 没有类型检查，靠单测覆盖弥补。

### D20. 测试策略

见第 11 节。

---

## 6. 提取引擎详解

入口是 `createEngine({rules, filters, customRules, disabledRules})`，它返回一个对象，核心方法是 `analyze(text, {file, via, deadline, ...})`，输出 `{findings, jsRefs, truncated, stats}`。

### 6.1 规则层

```
norm = normalizeEscapes(text)          // "https:\/\/x.com" → "https://x.com"
for rule of 启用的规则:
  if 超过 deadline: truncated = true; break
  for match of rule.regex (全局匹配):
    value = match[rule.group].trim()
    ctx   = { before(n), after(n), filters, ... }   // 给校验器看上下文
    v     = runValidators(rule.validators, value, ctx)
    if !v.ok: continue
    if rule.category == 'url':  交给 findingsFromUrl()：去噪、派生域名 / 内网 IP
    else: 加入 { category, value, label: rule.name, ruleId, confidence: v.confidence ?? rule.confidence, note }
```

### 6.2 字面量层

```
lits = joinConcatenations(text, scanStringLiterals(text))
for lit of lits:
  context = 字面量前面 60 个字符的源码
  for f of classifyLiteral(lit.value, context, filters):
    if f.category == 'jsref': jsRefs.add(f.value)   // 给分包发现用，不展示
    else: 加入 f
```

`classifyLiteral` 的判断顺序：

1. 含空白，或长度 < 2 / > 2048 → 丢弃
2. 以 `http(s)://` 或 `ws(s)://` 开头：
   - 指向 `.js` 的 → 作为 jsref；
   - 含占位符 `{x}` 的 → 生成 URL 发现（普通 URL 已经由规则层处理）。
3. `//host/…` 协议相对 URL → 生成 URL 发现
4. 去掉开头的占位符：`{base}/user` → `/user`
5. 不含 `/` → 判断是不是裸域名（`isLikelyBareDomain`，见 D8），不是就丢弃
6. 以 `.js` 或 `.mjs` 结尾 → jsref
7. `./`、`../` 开头的模块路径，以及静态资源、源码扩展名 → 丢弃
8. 路径语法检查：
   - 只允许 URL 字符和 `{}`，不能有 `()[]*^|\`；
   - 至少包含两个连续字母；
   - 命中 `ignorePathPatterns` 就丢弃；
   - 第一段含 `:` 的（`data:`、`mailto:`）丢弃。
9. 不以 `/` 开头的相对路径，必须有请求上下文或接口特征，否则丢弃；通过的补上前导 `/`
10. 规范化，然后按 D7 给出置信度和标签：敏感路径 / 接口 / 前端路由 / 路径

### 6.3 一个例子

```js
http.post(`/api/order/${e.orderId}/cancel`)
```

1. 扫描器得到模板字面量，值为 `/api/order/{orderId}/cancel`；
2. 上下文是 `…http.post(`，命中 `apiContextPatterns`；
3. 分类器判定为接口，置信度 high；
4. 生成发现 `{category:'api', value:'/api/order/{orderId}/cancel', label:'接口', confidence:'high', sources:[{file, line, snippet}]}`。

---

## 7. 规则格式与扩展

### 7.1 规则字段（`rules/rules.json` → `rules[]`）

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✓ | 唯一，小写字母、数字、连字符。自定义规则用同一个 id 会覆盖内置规则 |
| `name` | ✓ | 展示名，显示为发现的"标签" |
| `category` | ✓ | `api` `url` `domain` `ip` `secret` `pii` 之一 |
| `pattern` | ✓ | JS 正则源码。**JSON 里反斜杠要写两次**：`\\b` 表示 `\b` |
| `confidence` | ✓ | `high` `medium` `low` |
| `flags` | | 只允许 `i` `m` `s` `u`，`g` 会自动加上 |
| `group` | | 取第几个捕获组作为值，默认 0（整个匹配）。适合"上下文 + 值"的写法：`secretKey\s*:\s*"([A-Za-z0-9]{32})"` |
| `validators` | | 校验器列表，元素可以是 `"name"`，也可以是 `{"name": "...", "value": 参数}` |
| `description` | | 说明 |
| `enabled` | | `false` 表示默认禁用 |

**编写注意**：
- **量词一定要有上限**（`{16,64}`，而不是 `+`），否则 ReDoS 测试会报错；
- 关键字匹配时注意大小写：`i` 标志会作用于整个正则，包括值的字符类。不希望值也忽略大小写时，用 `[Ss]ecret_?[Kk]ey` 这种写法；
- 用 `(?<![\w.])`、`(?!\w)` 这样的边界，防止匹配到更长 token 的一部分。

### 7.2 可用的校验器（`src/core/validators.js`）

| 名字 | 参数 | 作用 |
|---|---|---|
| `minEntropy` | 下限，默认 3.0 | 香农熵（每字符比特数）。随机密钥一般大于 3.5，单词和占位符很低 |
| `notPlaceholder` | | 排除 `filters.json` 中定义的占位值 |
| `genericSecret` | | 通用"密码/密钥赋值"的值过滤：排除标识符、i18n key、常量名、中文文案、`${}`、路径 |
| `idcardCN` | | 省份代码 + 合法日期 + GB 11643 校验位。通过就升为 high |
| `phoneCN` | | 号段、示例号、连续或重复数字。不在引号里就降为 low |
| `jwt` | | header 能 base64url 解码出带 `alg` 的 JSON，payload 是 JSON 对象。附带 alg、exp、sub、role 等说明 |
| `privateIPv4` | | 内网、CGNAT、链路本地地址；127.x 降为 low |
| `notVersionContext` | | 前面是 `version`、`ver`、`v` 时否决（`version: "10.0.0.1"`） |
| `email` | | 顶级域必须是字母且不能是文件扩展名（排除 `logo@2x.png`），排除示例域名 |
| `base64Credential` | | 解码后必须是 `user:pass` 的形式 |
| `urlCredential` | | URL 里的密码不能是占位符或模板变量 |

新增校验器：在 `VALIDATORS` 里加一个函数 `(value, ctx, arg) => boolean | {ok, confidence?, note?}`，并在 `test/unit/validators.test.js` 里加测试。

### 7.3 新增一条规则的完整步骤

1. 在 `rules/rules.json` 里加一条规则。
2. 在 `test/unit/rules.test.js` 的 `CASES` 里加至少一个 `match`（源码片段和期望值）和一个 `noMatch`。如果样例本身像真密钥，请在 `test/helpers/fake.js` 里用拼接方式生成，不要写成完整的字面量。
3. `npm test`：
   - "每条规则都有测试样例"会检查第 2 步有没有做；
   - ReDoS 测试会检查新正则的性能。
4. 在扩展管理页重新加载插件。

不想改仓库的话，也可以把同样格式的 JSON 数组粘贴到设置页的"自定义规则"里。保存时会逐条编译校验，写错的规则不影响其他规则。

---

## 8. 核心数据结构

**发现（finding）**，定义在 `core/findings.js`：

```js
{
  key: 'api\u0000/api/v1/user',      // 去重键
  category: 'api',                    // api url domain ip secret pii
  value: '/api/v1/user',
  label: '接口',                       // 规则名或分类器给的标签
  ruleId: 'aliyun-ak-id',             // 可选
  confidence: 'high',
  note: 'alg=HS256 exp=2030-01-01',   // 可选，校验器说明
  root: 'target.com',                 // 仅 domain
  count: 3,
  sources: [{ file: 'https://…/main.js', line: 1, snippet: '…axios.get("/api/v1/user")…', via: 'https://…/main.js.map' }],
}
```

**文件记录**，定义在 `background/tab-state.js`：

```js
{
  id, url,
  kind: 'inline' | 'loaded' | 'chunk' | 'sourcemap',
  status: 'queued' | 'running' | 'ok' | 'cached' | 'error' | 'skipped' | 'blocked',
  reason, bytes, findings,           // 失败/跳过原因、大小、发现数
  from, via, depth, frame, guessed,  // 谁引用了它、怎么发现的、递归深度、所在 frame、是否猜测的 map
  truncated,                         // 超时或超量，结果不完整
  sources, sourcesTotal, sourcesWithContent, analyzedSources,   // 仅 sourcemap
}
```

**标签页快照**：`storage.session` 中的 `tab:<id>`，是 `TabState.toJSON()` 的结果：

```js
{
  v: 1, tabId, token, pageUrl,
  scope: { enabled, active, reason, host },
  startedAt, updatedAt,
  findings: [...], files: [...],
  stats: { loaded, active, pending, droppedFiles, droppedFindings },
  chunkTemplates: [{ parts, baseUrl, key, from }], chunkIds: [...],
  seen: [...], inlineCount,
}
```

**设置**：`storage.local` 中的 `settings`。默认值和每个字段的含义见 `core/settings.js` 里的 `DEFAULT_SETTINGS`；所有读取都要经过 `normalizeSettings()`，它负责容错和取值范围限制。

---

## 9. 资源上限一览

| 项目 | 值 | 位置 |
|---|---|---|
| 单个内联脚本 | 2,000,000 字符 | `collector.js` |
| 单条消息 | 8,000,000 字符 | `collector.js` |
| 单个 JS 文件 | 10MB（可设置） | `settings.maxFileSizeMB` |
| 单个 sourcemap | 30MB（可设置） | `settings.maxSourcemapSizeMB` |
| 单个文件分析时间 | 15 秒 | `pipeline.js` |
| 单个 sourcemap 分析时间 | 30 秒 | `pipeline.js` |
| 每条规则每个文件的匹配次数 | 300 | `extractor.js` |
| 每个文件的发现数 | 3000 | `extractor.js` |
| 每个标签页的发现数 | 5000 | `tab-state.js` |
| 每个标签页的文件记录 | 2000 | `tab-state.js` |
| 每条发现保留的来源 | 3 | `tab-state.js` |
| 每页重新获取已加载脚本 | 300（可设置） | `settings.maxLoadedScripts` |
| 每页主动拉取 | 100（可设置） | `settings.maxActiveFetches` |
| 主动拉取间隔 | 300ms（可设置） | `settings.requestIntervalMs` |
| 分包递归深度 | 3（可设置） | `settings.chunkDepth` |
| 单次请求超时 | 20 秒 | `fetcher.js` |
| 分析缓存 | 200 条 | `pipeline.js` |

---

## 10. 安全模型

| 威胁 | 对策 |
|---|---|
| 恶意页面诱导插件请求任意 URL（CSRF、内网探测） | 拉取闸门（D11）：只允许 .js 或 .map 路径，必须同站点或在白名单中，公网页面不能指向内网 |
| 恶意页面让插件请求接口、违反边界 | 提取结果从不被请求；JSONP 不重拉；E2E 用服务器日志验证 |
| 恶意脚本让正则回溯爆炸，卡死后台 | 有上限的量词、ReDoS 测试、时间预算、匹配次数上限（D16） |
| 超大文件或超大 map 耗尽内存 | 流式下载加大小上限（`content-length` 不可信，边读边计数） |
| 页面数据注入扩展页面 | 不使用 `innerHTML`；只用文本节点（D17） |
| 自定义规则执行代码 | 规则是纯数据，校验器只能从注册表里选（D6） |
| 网页伪造扩展消息 | 没有 `externally_connectable`；后台检查 `sender.id` |
| 数据外泄 | 没有任何外部请求、遥测或统计；数据只在 `storage.local` 和 `storage.session` 中 |
| 测试数据被当成真实泄露 | 假密钥在运行时用拼接方式生成，仓库里没有完整的密钥字面量 |

---

## 11. 测试策略

| 层次 | 内容 | 命令 |
|---|---|---|
| 单元测试（198 个） | `core/` 的每个模块：扫描器（正则和除号、模板嵌套、性能）、分类器、校验器、域名、作用域、拉取闸门、导出、合并 | `npm test` |
| 规则样例 | 每条规则至少一个命中和一个不命中的样例，测试会检查是否有遗漏 | 同上 |
| ReDoS | 每条规则 × 19 种 100KB 病态输入，各 400ms 预算 | 同上 |
| 真实构建产物 | webpack 4、webpack 5（5 种配置）、Vite 5 的产物，验证分包还原完整；真实的 `.map` 用于验证 sourcemap 解析 | 同上 |
| 端到端（53 项） | 真实 Chromium 加载插件，访问本地测试站点 | `npm run test:e2e` |

**单元测试的约束**：
- 零依赖，只用 Node 内置的 `node:test`；
- 只依赖 `core/`，不需要浏览器。

**端到端测试的内容**：
- 测试站点（`test/site/`）把 15 个场景放在同一个页面里。站点会记录每一个请求和它的 `Sec-Fetch-*` 头。
- 测试检查：
  - 每个场景的发现都被提取出来；
  - 插件发出的请求（`Sec-Fetch-Dest: empty`）全部是 `.js` 或 `.map`；
  - 提取出的接口从未被任何一方请求过（测试页面自己的接口调用都写在从不执行的函数里）；
  - 越界引用被拦截、JSONP 不被重拉、同一文件没有被重复请求；
  - 非白名单站点上插件不发任何请求，角标为空；
  - 角标、弹窗（搜索、HTML 注入检查、两种导出的下载内容）、设置页（非法输入被拒、保存生效）、重新扫描都正常；
  - 截图保存到 `docs/screenshots/`。

**为什么 Playwright 不放进 package.json**：项目的目标是零依赖，克隆下来就能跑单元测试。E2E 是可选的，没装 Playwright 会自动跳过。

**测试中踩过的坑**：
- Playwright 默认的 headless shell 不支持扩展，需要 `channel: 'chromium'`；
- 清单里引用的 options 页面文件不存在时，Chromium 会**静默**拒绝加载扩展，不报任何错；
- 测试写设置时要等 `onInstalled` 写完默认值，否则会被覆盖。

---

## 12. 已知局限汇总

- **收集范围**：Worker 或 Service Worker 内部的脚本、`eval` 生成的代码、从存储中取出再执行的代码，都收集不到（D2）。
- **重新获取**：请求头带有扩展的特征，WAF 能识别；需要特殊鉴权的 JS 可能拿不到（D1）。
- **静态分析**：
  - 运行时拼接出的接口（`base + path` 跨函数）、字符串被拆分或编码的接口、混淆后的代码，都提取不到；
  - 拼接合并只支持简单的形式（D5）。
- **路径和路由的区分**：基于上下文的启发式，会有错判，所以前端路由标为 low 而不是丢弃（D7）。
- **域名**：精简后缀表导致冷门后缀的根域名可能不准，冷门后缀的裸域名字符串可能被漏掉（D8）。
- **分包**：自定义 chunkFilename、Module Federation、非 webpack 的加载器可能还原不出来；裸相对路径的候选地址可能 404（D12）。
- **Sourcemap**：要求地址以 `.map` 结尾；没有 `sourcesContent` 时只有路径列表（D11、D13）。
- **设置变更**：已经打开的页面要重新扫描才会按新设置工作（D10）。
- **结果规模**：每个标签页最多 5000 条发现；`storage.session` 是所有标签页共享的 10MB 配额（D9）。
- **service worker 回收**：进行中的任务可能中断，需要重新扫描（D14）。
- **iframe 消息**：子 frame 的消息没有 token 校验，页面切换的瞬间可能混入旧页面 iframe 的结果（D15）。

---

## 13. 后续可以做的事

- **按站点汇总的历史**：用 IndexedDB 按根域名持久化，跨标签页、跨会话合并，并标出"新出现"的接口。
- **offscreen + Web Worker 多线程分析**（D3）。
- **还原 baseURL**：识别 `axios.create({baseURL})` 和 `instance.get(path)` 的组合，给出拼接后的建议。
- **导出 HAR 或 Burp 站点地图格式**；可选的"把占位符替换为示例值"。
- **DevTools 面板**：在面板里查看结果，还可以借助 `getContent()` 直接拿到响应体，避免重新获取（D1）。
- **规则热更新**：从用户指定的本地文件导入规则包。

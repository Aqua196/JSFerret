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

- 在已授权页面审阅 JavaScript 隐私风险，为各类发现去重、分类和标记置信度。
- 在页面、后台与报告之间同步撤权、清空、暂停和到期状态。
- 用同一套统计口径生成匿名摘要，支持旧报告转换、批量打印、区间对比和离线处理。
- 只在已授权的范围内读取静态资源。可选择仅本地处理，报告在写入会话存储前脱敏。
- 扩展使用原生 JavaScript，核心逻辑在浏览器和命令行共用。

**非目标**

- 从页面提取的发现只用于本机审阅和统计。
- 不执行页面代码，也不做数据流分析（比如推算 `baseURL + path` 的最终值）。
- 不替代人工审计。结果是线索，需要人来判断。

---

## 2. 目录与模块

```
manifest.json                  MV3 清单：权限、content script、service worker、弹窗/设置页
rules/
  rules.json                   声明式检测规则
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
    sourcemap.js               sourceMappingURL 识别、data: 解码、带大小和结构限制的 map 解析
    json-limits.js             解析前检查 JSON 结构项和嵌套深度
    scope.js                   白名单 / 黑名单与作用域判断
    fetch-policy.js            ★ 拉取闸门：所有网络请求的唯一入口检查
    settings.js                设置默认值与规范化
    settings-backup.js         可移植偏好的导出和导入校验
    retention.js               会话到期时间
    privacy.js                 统一脱敏和快照字段筛选
    report.js                  文件计数、筛选与报告完整性
    export.js                  脱敏报告与统计摘要的导出
    anonymize.js               从当前和旧版完整 JSON 报告重新统计匿名摘要
    summary.js                 单份统计摘要和合集的校验、对比和序列化
    trends.js                  稳定排序、区间选择、逐次变化和汇总
  content/collector.js         content script：只收集脚本（普通脚本，不能用 import）
  background/
    service-worker.js          入口：消息路由、标签页生命周期、引擎加载
    pipeline.js                分析流水线：拉取 → 分析 → 合并 → 发现新的分包或 map
    fetcher.js                 请求队列（Lane）与带上限的下载
    tab-state.js               每个标签页的状态，及其在 storage.session 中的持久化
    badge.js                   角标
  shared/                      扩展页面共用：消息常量、storage 封装、DOM 工具、格式化、样式
  popup/                       弹窗（也可作为独立页面打开）
  options/                     设置、授权预览、偏好备份
  sessions/                    会话存储占用、多选清理、匿名取样、导出及工具间交接
  redact/                      在独立 Worker 中逐份转换完整报告、摘要和合集
  compare/                     对比两份摘要，支持从会话、双选文件、单份和合集选取
  trends/                      区间统计、指标概览、趋势图、导出、打印和撤销移除
test/
  unit/                        node:test 单元测试
  helpers/fake.js              运行时生成假密钥（仓库里不存在完整的密钥字面量）
  fixtures/webpack/            真实 webpack 4/5、Vite 构建产物
  site/                        本地测试站点
  e2e/                         Playwright 端到端测试，入口 run.mjs
tools/
  build-icons.mjs              从 SVG 生成图标
  anonymize.mjs                本地命令行转换 JSON 或 CSV
  build-reports.mjs            单文件 HTML 构建和内容安全策略
  reports/                     单文件离线版的导航和布局
```

**分层原则**　`core/` 只使用 Node 和浏览器共有的能力。后台和各个扩展页面依赖它。这样最容易出错的逻辑（正则、解析、分类、闸门、脱敏和文件校验）都可以在 Node 里快速测试。

---

## 3. 架构总览

```
┌─────────────────────── 网页（每个 frame 一份） ───────────────────────┐
│  content/collector.js        运行于 document_start，隔离环境（isolated world）│
│   · 内联 <script> 文本（DOMContentLoaded 后读取）                          │
│   · 外链脚本 URL 来自可信的 load 事件和成功的 Resource Timing 记录         │
│   · 仅本地处理时关闭外链收集                                               │
│   · MutationObserver：SPA 后续插入的脚本                                   │
│   · 不分析、不发请求；每 ~600ms 批量发一次消息                              │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ runtime.sendMessage  PAGE_INIT / SCRIPTS
┌──────────────▼───────────────────── service worker ─────────────────────┐
│ service-worker.js  校验来源文档、授权、会话 token 和清理期限                │
│ pipeline.js                                                               │
│   内联脚本 ───────────────────────────────┐                               │
│   已加载脚本 → 闸门 → loadedLane(并发4) → 下载 ─┼→ extractor → 合并到标签页  │
│                                            │       │                      │
│              ┌─────────────────────────────┘       ├→ webpack 运行时 / JS 引用│
│              │                                     │    → 闸门 → activeLane   │
│              │                                     │      (串行+间隔+预算)    │
│              │                                     └→ sourceMappingURL      │
│              │                                          → 闸门 → activeLane  │
│ tab-state.js  标签页状态 → privacy.js 脱敏 → chrome.storage.session          │
│ badge.js      角标                                                        │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ chrome.storage.session  tab:<id>      chrome.storage.local  settings
┌──────────────▼──────────────┐         ┌──────────────────────────────────┐
│ popup：读快照并向后台复核    │         │ options：读写设置                   │
│ 搜索/筛选/复制/导出          │         │ service worker 监听设置变化          │
└─────────────────────────────┘         └──────────────────────────────────┘
```

### 运行环境与职责

| 组件 | 运行在哪里 | 负责 | 不负责 |
|---|---|---|---|
| **content script**（`collector.js`） | 每个页面、每个 frame 的隔离环境 | 收集内联脚本文本和外链脚本 URL；跟踪 SPA 后续加载；页面换了时通知后台 | 分析（会占用页面主线程）；网络请求（受页面 CORS 限制，也不该由页面发出） |
| **service worker**（`background/`） | 扩展后台，全局一个 | 作用域判断、拉取闸门、请求队列与限速、提取分析、去重合并、分包与 sourcemap 发现、持久化、角标 | 渲染 UI |
| **弹窗、设置、会话和报告工具** | 扩展页面 | 展示和导出报告、编辑设置、管理会话、转换完整报告和比较计数 | 读取站点资源、分析页面脚本 |
| **单文件离线工具** | 本地 HTML 与独立 Worker | 脱敏、比较、趋势、CSV、打印和下载 | 访问扩展接口或浏览器会话 |

**为什么这样划分**：
- 页面里只做最轻的工作，不影响被测网站的性能和行为。
- 所有"会对外产生影响"的操作，也就是网络请求，集中在后台一个地方，由一个闸门统一把关，容易审计。
- 弹窗读取脱敏快照。会话管理页和摘要对比页通过消息索取占用和计数。摘要对比页可读取用户选择的本地文件，也可向后台索取所选报告的匿名统计摘要。
- 报告脱敏页逐份处理本地完整报告。独立 Worker 解码和校验文件，只返回匿名统计或固定的失败标识。

### 权限说明

| 权限 | 用途 |
|---|---|
| `host_permissions: http://*/*, https://*/*` | content script 注入；service worker 跨域读取 CDN 上的 JS / map（有 host 权限的扩展请求不受 CORS 限制） |
| `storage` | 设置（local）与结果（session） |
| `scripting` | 弹窗"重新扫描"时，给插件安装之前就打开的页面补注入 collector |
| `webNavigation` | 核对消息与队列任务的来源文档，导航时中止失效的下载 |
| `alarms` | 跟踪最近的会话期限和重试时间，用已保存报告的随机编号标记待清理记录 |

没有申请 `webRequest`、`debugger`、`downloads`、`tabs`。`tabs` 不需要，因为有 host 权限就能读到标签页的 URL。

---

## 4. 一次页面访问的完整流程

以"在白名单站点上打开一个页面"为例：

1. **document_start**　每个 frame 都注入 collector。预渲染文档等到 `prerenderingchange` 再初始化。
2. collector 发送 `PAGE_INIT`。后台通过 `sender` 和 `webNavigation.getFrame` 取得当前顶层与来源文档，核对 `documentId`、活动状态、作用域和保留期限。顶层文档变化时先作废旧任务（D15）。
3. 允许收集时，后台签发或复用本轮 `token`，回复 `{enabled, token, analyzeInline, analyzeExternal}`。其余情况回复 `{enabled: false}`。collector 收到有效标识后才开始相应的观察。
   - 外链脚本通过可信的 `load` 事件或成功的 Resource Timing 记录收集；
   - `DOMContentLoaded` 时扫描内联脚本文本；
   - `MutationObserver` 只处理 `DOMContentLoaded` 之后新插入的节点（原因见 D2）。
4. collector 在有待发数据时等待约 600ms，分批发送 `SCRIPTS`。后台对每批消息核对来源 frame、顶层文档、当前授权、会话 token 和期限。
5. 后台 `pipeline.handleScripts`：
   - **外链 URL**：在标签页的来源 origin 内去重，检查策略和预算后进入 `loadedLane`。真正发请求前再次验证文档和当前策略。
   - **内联脚本**按来源文档 ID 和文本哈希去重，直接交给引擎。
6. 下载完成（`fetcher.fetchText`：大小上限、HTML 识别）后进入 `analyzeText`：
   - `extractor.analyze()` 跑两层提取（第 6 节）；
   - 仅在相应设置启用时处理分包和 sourcemap。仅本地处理时只走内联数据分支。
7. `applyResult`：
   - 把发现合并进标签页（`mergeFindings`），更新文件记录和角标，合并写入脱敏快照（D14）。
   - 联网增强功能受来源授权、拉取闸门和预算约束（D10、D11）。内联 `data:` map 直接在本地解码。
8. `activeLane` 串行执行，两次请求之间间隔 `requestIntervalMs`，每页有次数预算。拉到的 chunk 回到第 6 步（递归深度 +1）；拉到的 map 由 `processSourcemap` 逐个源码文件分析。
9. 弹窗只读取目标 `tab:<id>` 快照，请后台复核当前文档、报告编号、授权和期限，按显示偏好呈现结果。专用通知触发重新读取。

### 消息协议

| 消息 | 方向 | 内容 | 回复 |
|---|---|---|---|
| `jsf:page-init` | collector → 后台 | — | `{enabled, token?, analyzeInline?, analyzeExternal?}` |
| `jsf:scripts` | collector → 后台 | `{token, inline:[{hash,text,type,truncated?}], external:[url], droppedFiles?}` | `{ok, reason?}`，确认接收这一批 |
| `jsf:resend` | 后台 → collector | — | `{ok}`，停止上轮观察并重新初始化 |
| `jsf:stop` | 后台 → collector | `{token}` | `{ok}`，停掉对应轮次的观察，丢弃待发送数据 |
| `jsf:rescan` | 弹窗 → 后台 | `{tabId, documentId}` | `{ok, error?}`，重新核对授权后开始新一轮 |
| `jsf:verify-report` | 弹窗 → 后台 | `{tabId, documentId, reportId, token?}` | `{ok}`，普通报告和匿名报告均需核验，后者另核对 token |
| `jsf:clear` | 弹窗、会话管理 → 后台 | `{tabId, documentId, reportId?}`，会话管理页必须提供 `reportId` | `{ok, cleared?, error?}`，清空当前文档的对应报告并暂停 |
| `jsf:sessions` | 会话管理、摘要对比 → 后台 | — | `{ok, sessions, totalBytes, quotaBytes}`，每条摘要带 `reportId` |
| `jsf:session-summary` | 会话管理、摘要对比 → 后台 | `{tabId, documentId, reportId}` | `{ok, summary?, error?}`，成功时 `summary` 为匿名统计摘要 JSON 字符串 |
| `jsf:clear-all` | 会话管理 → 后台 | `{expectedReports: [reportId, ...]}`，旧请求可省略 | `{ok, cleared?, reason?, error?}`，报告集合变化时返回 `reason: "stale"` |

后台先检查 `sender.id` 和消息类型。收集消息的 URL 和文档身份取自浏览器。管理命令还要核对发送者的扩展页面路径，单页操作会检查目标标签页和文档。消息常量在 `shared/messages.js`，collector 使用的子集在 `content/collector.js` 也有一份。

页面按需订阅同源的专用 `BroadcastChannel`。`jsf:session-changed`、`jsf:tab-invalidated`、`jsf:tab-navigated` 只传标签页编号，分别触发重新读取、移除旧内容和重新核对文档。`jsf:settings-changed` 和 `jsf:sessions-invalidated` 只传 `null`，通知会话页刷新或关闭失效的选择器。通知中省去设置、URL、脚本和报告内容。

内联脚本只发出前缀时带上 `truncated: true`。因长度、数量或总字符预算而丢弃的文件由 `droppedFiles` 报告，缺省为 0。一次发送拆成多批时，只有首批带上自上次发送以来的新增遗漏。两个数组都为空时也能单独上报计数。

每个 frame 的 collector 用有限长度的内容样本对遗漏去重，同一轮最多记录 2500 个遗漏。样本相同或达到上限时，实际遗漏可能更多。停止或重新初始化会清空本地计数和待发数据。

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
| 默认只处理内联脚本 | 会遗漏页面外链脚本里的内容，设置页提供独立的“仅本地处理”选项 |

**已知局限**：
- 每个外链 JS 会多出一次请求。地址和页面刚请求过的一样，不会产生新的 URL。
- 请求头和浏览器的原始请求不同：`Sec-Fetch-Site: none`、`Sec-Fetch-Mode: cors`、`Sec-Fetch-Dest: empty`（E2E 中实测），并且不带页面的 Referer。WAF 或日志可以识别出来。
- 下载使用 `cache: 'no-store'`，分析结果限定在当前标签页。
- 目标与顶层页面、来源 frame 都同源时使用 `credentials: 'include'`。跨源请求使用 `omit`。
- 选择“仅本地处理”后，扩展只处理内联数据。单独关闭外链 JS 分析时，其他已获授权的联网选项仍按各自开关执行。

### D2. 收集脚本 URL：DOM + Resource Timing + MutationObserver

**决策**：外链脚本按 URL 去重，加载依据来自可信的 `load` 事件，或状态码可见且为 2xx 的 Resource Timing 记录。DOM 扫描和 MutationObserver 用于收集内联脚本。

**为什么**：
- **只看 DOM 不够**。webpack 和 Vite 加载完 chunk 后会把 `<script>` 标签删掉，`import()` 加载的模块脚本也不出现在 DOM 里。
- **Resource Timing** 能补充发现动态模块。跨源资源可能隐藏响应状态，此时需要可信的脚本 `load` 事件作为依据。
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
- 网络请求本来就必须在后台做（D1），分析放在一起可以少传一次大文本。

**备选方案**：
- 在 content script 里分析：计算会占用页面主线程。
- offscreen document + Web Worker：可以多线程，service worker 本身不能创建 Worker。但需要额外的 `offscreen` 权限和一层消息转发，复杂度明显更高，留作以后的改进。

**已知局限**：service worker 是单线程。处理一个大文件时，其他标签页的分析要排队。缓解措施有：
- 单文件大小上限，默认 10MB；
- 每个文件有分析时间预算（15 秒），sourcemap 合计 30 秒；
- 每条规则有匹配次数上限；
- 内置规则通过 ReDoS 回归测试检查已知的慢输入（D16）。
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
- 前 3 处来源（文件和行号，sourcemap 来源还会记录来自哪个 `.map`）。扩展后台创建引擎时设置 `snippets: false`，从源头省去代码片段。

单个文件内部先去重一次，合并到标签页时再去重一次。

**为什么只保留 3 处来源**　同一条发现可能散落在很多文件里。所有标签页共享 `storage.session` 配额，限制来源数可以给其他报告留出空间。写入失败时还会尝试精简快照（D14）。

### D10. 作用域：默认白名单；主动拉取永远要求白名单

**决策**：
- 默认只在白名单站点运行。弹窗快捷授权只保存经 `parsePattern` 核对的当前精确主机。根域名用于分组和排序。通配范围由用户在设置页显式填写。
- “全部站点”模式允许对黑名单以外的站点做被动分析。分包和远程 sourcemap 仍要求白名单授权。黑名单优先。
- 模式按主机匹配，包含该主机的所有端口和路径。`*.example.com` 覆盖该域名及其子域名。旧式裸 `.example.com` 仍然兼容，粘贴 HTTP(S) 地址时会拒绝这种隐式通配。裸主机可用逗号隔开，路径、查询、片段和注释中的逗号均归原条目。
- “仅本地处理”默认关闭。开启后，后台向 collector 返回 `analyzeExternal: false`，跳过外链读取、分包和远程 map。内联 `data:` map 由 `parseSourcemap` 控制。联网选项保留原值，此时即使命中白名单，扩展也禁止读取远程资源。

**为什么**：
- 重新读取页面已加载的脚本会产生额外网络请求（D1）。仅本地处理适合要求扩展对站点零请求的场景。
- 主动拉取会产生页面从未发出过的请求，应该只发往使用者明确确认过授权的目标；
- 内联 `data:` sourcemap 不产生网络请求，所以只要开启了 sourcemap 解析就处理，不要求白名单。

**实现方式**　`evaluateScope` 判断顶层页面，`evaluateFrameScope` 对跨源 frame 再检查独立的白名单授权。设置页的授权预览用同一份名单解析逻辑和当前草稿计算顶层决策，全程在本地完成。

**备选方案**：用 `chrome.scripting.registerContentScripts` 按白名单动态注册，非白名单页面完全不注入。这样更省资源，但"全部站点排除黑名单"模式不好表达；修改白名单后还要重新注册，而已经打开的页面又需要单独处理。复杂度换来的收益有限。

后台在初始化、接收消息、执行任务和恢复快照时核对授权。`lostAccess` 还检查已合并结果的 frame 和资源来源。撤权或切换到仅本地处理时，中止受影响任务并清空对应报告。重新开放功能后可刷新或重新扫描。

### D11. 拉取闸门：把"边界"写进代码

**决策**　后台先按当前文档、会话期限、运行模式和功能开关决定能否联网。读取站点资源前统一调用 `core/fetch-policy.js` 的 `checkFetch()`。扩展包内的规则文件通过 `chrome.runtime.getURL` 定位。

| 请求类型 | 条件 |
|---|---|
| `loaded`（页面已加载的脚本） | 有浏览器载入证据，路径须为 `.js` 或 `.mjs`，兼容 combo 地址 |
| `chunk`（推断出的分包） | 路径必须是 `.js` 或 `.mjs`，跨源目标必须显式命中白名单 |
| `sourcemap` | 路径必须以 `.map` 结尾；站点条件同上 |
| 所有类型 | 仅 HTTP(S)，拒绝 URL 中的账号密码、黑名单及重定向。内网字面地址从公网页面访问时须命中白名单 |

**威胁模型**：页面是不可信的，而插件拥有跨域读取的权限，并且会带上 cookie。如果没有闸门，恶意页面可以借插件之手：
- 把 `//# sourceMappingURL=` 写成 `https://bank.example/transfer?to=attacker`，让插件带着用户的 cookie 去发这个请求，构成 CSRF；
- 写一段假的 webpack 运行时，把 publicPath 指向 `http://192.168.1.1/`，让插件去探测内网；
- 让插件去请求一个"接口"，从而违反我们的边界承诺。

后台在入队和发请求前检查闸门。

**另外两道保护**：
- 下载器会识别 HTML 响应（`content-type` 或正文开头），直接丢弃。SPA 服务器对不存在的路径常常返回 `index.html` 和 200，不识别的话会把首页当成 chunk 去分析，还会产生一堆"成功"的假象。
- 外链文件按来源 frame 的 origin 和资源 URL 去重（`tab.seen`），区分不同来源的授权上下文。

**已知局限**：
- 重新获取使用 `redirect: 'error'`。依赖重定向才能访问的脚本或 map 会跳过。
- 扩展按来源、白名单及 URL 字面地址判断范围，无法验证域名实际解析到的网络地址。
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

**输入限制**　内联和远程 map 共用同一字节上限。解码内联 Base64 前先估算字节数。解析 JSON 前按 UTF-8 字节复核大小，并检查嵌套深度及字符串以外的结构符号数量。错误提示只给出原因类别，避免解析器回显源码。

**分段与路径**　同一个 map 的所有分段共享来源条数和路径总长度预算。展开 `sourceRoot` 后超长的路径会连同对应内容跳过。分段残缺、内容类型异常或遍历超限时，保留可用记录并标记截断。`sourcesTotal` 和 `sourcesWithContent` 统计已遍历分段的原始条数与含非空源码的条数，`analyzedSources` 统计实际进入分析的条数。缺少 `sourcesContent` 时只能列出路径。

### D14. 状态存储与恢复

| 数据 | 存在哪里 | 原因 |
|---|---|---|
| 设置 | `chrome.storage.local` 的 `settings` | 需要跨浏览器会话保存，后台通过 `onChanged` 跟踪变更 |
| 分析中的标签页 | 后台内存中的 `TabState` | 在这里按原始值去重并检查来源授权 |
| 脱敏报告 | `chrome.storage.session` 的 `tab:<id>` | 扩展页面可直接读取，退出浏览器即清除 |
| 统计模式、最近的分类 | 扩展来源的 `localStorage` | 在弹窗和结果窗口间同步显示偏好 |
| 隐藏来源 | 扩展标签页的 `sessionStorage` | 在列表和对比选择器间复用同一遮蔽偏好 |
| 本地导入的匿名统计 | 当前工具的页面内存 | 清空或离开时释放，下载由用户明确触发 |

**并发保存**　`shared/storage.js` 通过同源 Web Locks 串行执行“读取、合并、写入”。设置页和弹窗快捷授权保存时都带上编辑基线 `expected`。其他窗口修改设置后，干净的表单自动同步，有未保存修改的表单保留草稿并提示重新载入，避免覆盖刚撤销的访问权。后台将本地设置的访问级别限制到受信任的扩展上下文。

**偏好备份**　`settings-backup.js` 定义 `jsferret-preferences` 版本 1。导出的 JSON 只取草稿中的最低置信度、会话清理期限、脚本数和请求次数上限、请求间隔、JS 与 map 大小上限、分包深度。站点名单、开关、规则和分析结果留在原处。导入时校验大小、版本、完整字段集合、类型与取值范围。确认差异后只修改草稿，点击保存才写入设置。

**快照写入**　`schedulePersist` 将短时间内的改动合并为一次写入，延迟 400ms。`withStorage` 按标签页串行读写和删除，配合 `generation` 丢弃失效操作，避免慢写在清空或关闭后恢复旧报告。

**统一脱敏**　`core/privacy.js` 的 `sanitizeSnapshot` 在快照序列化、弹窗显示和导出时按字段构造新对象。先从所有置信度下的 `secret` 和 `pii` 建立匹配索引，再清理其他类别、路径、来源、标签和失败原因，最后才应用显示阈值。这样即便低置信度敏感项被筛掉，也能遮住它在高置信度结果里的重复内容。

- 页面和 frame 只保留可公开的 HTTP(S) origin。文件和发现路径去掉查询参数和片段，内联文件用固定编号标识。含有凭据、异常编码或已识别敏感值的路径会显示为“已脱敏”。
- 快照用序号代替含原文的发现键和文件 ID，省去代码片段、校验器说明、分包模板、原始外链去重键。`frameOrigins`、`activeOrigins` 和文件授权信息供恢复时复核。
- 若规则层无法在时限内继续、敏感规则超过匹配预算，或合并时丢弃了敏感项，后台将本轮 `privacyLimited` 设为真。如果站点 origin 本身包含敏感值，序列化时也会启用此限制。缺少该标记且记录过丢弃发现的旧快照同样处理。
- 受限快照的所有发现值和文件路径均显示为“已脱敏”，隐藏页面、frame 和资源来源，移除标签、规则 ID、来源明细、原因和源码路径列表，并清空 `seen`。报告只展示统计、固定类别和状态。后台的 `originHidden` 会同时检查分析限制和内存中最新的敏感值，避免写入新快照前继续展示原站点。

**写入失败**　完整写入失败时，`slimSnapshot` 每条发现只留一处来源并省去 map 源码路径列表。再次失败则移除旧快照、清空并暂停，尝试保存 `storageError` 状态。会话管理页按浏览器实际配额和占用展示空间。

**清理失败**　若覆盖和删除旧快照均失败，后台作废报告、向页面发送失效通知并计划一分钟后重试。对已有有效标识的快照，后台还用最近一次成功写入的随机 `savedReportId` 建立 `jsferret.cleanup.<UUID>` 闹钟。标记独立于会话存储，省去站点和明细。后台重启先读取标记，遇到匹配的旧报告时优先清理。确认旧快照已删除或被替换后移除标记。浏览器持续拒绝存储和闹钟操作时，无法确保物理清除。没有有效旧标识的历史记录也无法按编号跨重启重试。

**后台重启**　`restoreTabs` 先核对已打开的标签页、当前顶层文档、授权和期限。关闭或换页留下的快照会被删除。旧版数据先经脱敏再写回 v3，未完成的文件标为中断，排队计数归零。

恢复时读取设置或单个标签页快照遇到短暂错误，后台会重试。持续无法核验设置时，清空并暂停相关页面。单页记录损坏或持续读取失败时，移除该页快照。枚举会话键失败时尝试从存储内容恢复键列表，仍无法枚举则逐一检查当前打开的标签页。

报告中若有敏感项，恢复后已失去用来识别重复原文的索引。仍能核实来源授权时，后台停止收集并保留只读报告（`frozen`）。触发 `privacyLimited` 后，来源只存在于运行中的后台内存。后台重启后无法再核实来源时，清空并暂停该页。刷新或重新扫描可重新分析。正在处理任务时，`pipeline.track` 定期调用 `chrome.runtime.getPlatformInfo()` 降低运行中断的机会，空闲后停止。

### D15. 页面生命周期：token、SPA、往返缓存、预渲染

浏览器的 `documentId` 标识一份文档，后台签发的 `token` 标识一轮收集。同一文档可以重新扫描，同一轮也可以包含多个已获授权的 frame。两者一起校验，才能识别旧页面的迟到消息和同页上一轮的迟到消息。

会话管理页使用独立的匿名 `reportId` 标识报告。`TabState.reset()` 用 `crypto.randomUUID()` 生成新标识。恢复时沿用有效的 UUID v4，旧版缺失或格式错误时生成新标识。同页重新扫描会更换标识。即使跨文档累积沿用同一份报告，清理前仍要核对 `documentId`。

| 情况 | 处理 |
|---|---|
| 顶层导航 | `webNavigation.onCommitted` 触发后中止旧请求。切换文档时递增 `generation`，使旧队列和迟到的分析结果失效 |
| SPA 内部路由 | 文档未变化，沿用本轮收集状态 |
| 往返缓存（bfcache） | `pagehide` 停止观察，`pageshow.persisted` 时重新请求初始化。collector 的 `revision` 会使上次初始化的迟到回复失效 |
| 预渲染 | 等 `prerenderingchange` 后再初始化，后台只认可活动文档 |
| iframe | 后台按浏览器给出的 `frameId` 查活动文档，复核来源和顶层 ID、授权及本轮 token。子文档导航会中止其旧请求 |
| 跨页面累积 | 仅在显式启用、新旧页面同源且均有权限、旧报告可写且仍有效时保留结果。中断的旧任务标为跳过 |
| 清空 | 取消队列和下载，发送 `STOP`，清除数据并保留暂停状态。同一文档中新建 frame 也无法恢复收集 |
| 重新扫描 | 校验当前文档和授权，清空旧报告并发送 `RESEND`。缺少接收者时尝试补注入 collector |

**自动清理**　`retentionMinutes` 默认为 0，按标签页和浏览器生命周期清理。可选 15 分钟、1 小时、4 小时或 24 小时。`expiresAt` 从 `startedAt` 计算，追加结果、后台唤醒和同源累积均沿用原起点。开启清理时缺失起点的旧报告按过期处理。隐藏来源的报告同样受保留期限约束。

后台用一个 `chrome.alarms` 一次性闹钟跟踪最近期限、恢复和清理重试时间。另有按报告编号区分的清理失败标记（D14）。`alarmQueue` 串行安排闹钟的创建和取消，每次执行时重新读取各会话的期限，避免较早的调度请求迟到并覆盖新设置。更新失败时重试一次。到期后清空、暂停、更新角标，再计算下一次唤醒时间。

恢复快照、接收消息、发起请求、处理分析结果和写入快照前也会核对期限。分析时取文件时间预算与会话期限中较早的一项。修改保留期限时同时核对新旧设置，缩短后已到期的报告立即清理，延长时已过期的报告仍须清理。弹窗和会话管理页同步移除到期内容，弹窗在复制、导出时再次检查。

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
| 重新获取已加载脚本 | 300 个 | 每个入队的脚本计入预算 |

**ReDoS 防护**：页面 JS 是不可信输入，恶意页面可以构造让某个正则回溯爆炸的字符串，把 service worker 卡死。对策有三条：
- 所有规则的量词都有上限（`{1,64}`，而不是 `+`），并避免可以重叠的相邻量词；
- `test/unit/redos.test.js` 使用约 100KB 的病态输入逐条测试内置规则，单次用时达到 400ms 就会失败。
- 每个文件有时间预算，每条规则有匹配次数上限（300）。预算在匹配之间检查，单次正则执行仍可能超过预算。

### D17. 界面、报告核验和会话管理

**决策**：
- 弹窗直接读取 `storage.session` 中的 `tab:<id>`。设置、当前顶层文档或快照发生变化时先核对身份和授权。原标签页关闭、替换或失去授权时同步清除旧内容。
- 弹窗通过 `VERIFY_REPORT` 请求后台复核正常和来源隐藏的报告。后台只接受来自弹窗的请求，核对标签页、当前顶层文档、报告编号、来源、授权和期限，拒绝暂停、清理失败和存储异常的记录。来源隐藏时还核验本轮 token，兼容仅携带 token 的早期匿名请求。复核通过后弹窗才展示结果。复核期间和清空后，界面继续隐藏受限文档的站点名和导出基址。
- 通过 `?tabId=` 参数，弹窗也可以作为独立页面打开（"新标签页"按钮）：Chrome 弹窗失去焦点就会关闭，最大只有 800×600，独立页面适合长时间查看；
- 所有 DOM 都通过 `shared/dom.js` 的 `h()` 构造，字符串子节点一律是文本节点。**整个项目不使用 `innerHTML`**。

**为什么严格禁止 innerHTML**：
- 扩展页面是特权上下文，可以调用 `chrome.*` 接口，而展示的数据全部来自不可信的网页；
- 一个值为 `<img src=x onerror=…>` 的"接口"如果被当成 HTML 渲染，CSP 虽然能挡住脚本执行，但仍然可以注入元素，用来伪造界面或者泄露信息；
- E2E 测试会检查结果列表里没有 `img`、`script`、`iframe` 元素。

**交互细节**：
- 同根域的域名和 URL 排在前面；
- 搜索可匹配值、标签和来源文件。文件列表还支持按状态和处理原因筛选。
- 复制遵循当前列表筛选。脱敏项禁用单项复制，含脱敏项的列表也会禁用整批复制。报告导出使用当前最低置信度，独立于搜索条件和文件状态筛选。
- 列表每次渲染 300 条，点"显示更多"再加载；
- 按 `/` 聚焦搜索框。

**仅显示统计**　开启后立即移除弹窗的站点、明细、搜索内容、导出前缀和明细操作，只保留类别和文件计数、状态、清空和匿名下载。扩展窗口通过 `storage` 事件响应开启操作，使用事件中的值处理快速开关。主动切回明细时重新核对文档和授权。设置页仍显示用户填写的授权名单。

**来源遮蔽**　会话页的“隐藏来源”开关也影响当前标签页中的对比选择器。开启统计模式或读取隐私偏好失败时自动遮蔽来源，移除搜索词、勾选和待确认操作，关闭已有明文来源的选择器。退出统计模式后保留当前标签页的遮蔽状态，手动取消勾选后才显示来源。

**报告状态**　`core/report.js` 统一判定处理进度和结果完整性。`ok` 与 `cached` 计入已处理，`queued` 与 `running` 计入待处理。截断单独计数，已处理的文件也可能只分析了一部分。存在待处理、跳过、拦截、错误、截断、丢弃、暂停、精简、隐私限制或存储失败时，报告标记为不完整。只读状态描述能否继续追加数据，单独展示。

**会话管理**　`sessions/` 向后台请求当前有报告或存储错误的页面摘要。`hasReport` 将只有遗漏计数的空列表也视为报告，可查看、导出和清空。后台读取存储占用后再核对会话和权限，返回可公开的来源、标签页、文档与报告标识、文件和发现计数、实际占用、更新与清理时间，以及处理中、不完整、只读、精简、保存失败和清理失败标记。来源受限时列表显示“来源已隐藏”。

会话列表支持按站点筛选、按最近更新或占用排序。可以逐项勾选，也可以全选当前筛选结果。更改搜索词会重置选择。排序和刷新仅保留仍可见且 `tabId`、`documentId`、`reportId` 均匹配的选项。若重新扫描、换页或到期导致勾选失效，页面取消正在显示的“清空所选”确认。

**多选取样**　选择 1 至 30 份可用报告后，会话页按勾选编号逐项请求 `SESSION_SUMMARY` 并验证返回的摘要。全选使用当时的列表顺序，之后排序和刷新保留编号。取样期间改选、撤权、到期或出错时整批取消。单选可下载一份匿名 JSON 或作为对比基准，多选可下载合集、对比或查看趋势。统计时间为后台生成各份摘要的时间。

单页清空和“清空所选”都使用 `CLEAR`，后台逐条核对原文档和报告标识。单页按钮忽略同一组鼠标连击中第二次及后续点击，避免列表上移后误清下一行。批量操作先显示所选数量，默认聚焦取消按钮，支持 Esc 返回。确认后每批最多发送 8 条请求，部分失败时分别显示成功和失败数量，随后刷新列表。

“清空全部”覆盖筛选外的站点。弹出确认时，页面记录所有报告的 `reportId` 并显示总数。刷新后如果出现新增、移除或替换的报告，页面取消原确认。排序或同一份报告的进度更新可保留确认。提交时将原标识集合放入 `CLEAR_ALL` 的 `expectedReports` 字段，后台在清理前再次核对，集合有变化时拒绝整批请求并提示重新确认。旧版省略该字段的请求仍受支持。

全清请求会撤销仍在核对中的初始化和重扫请求。核对通过后，后台暂停已授权的收集，清理内存中及尚未加载的存储记录。

清理失败时，后台保留可重试的失败状态，列表显示“清理失败”。无法枚举存储记录时，后台核对总占用与已加载记录的占用之和。存在无法确认的剩余记录时，返回清理失败提示。清理后若读取最新列表失败，页面移除旧站点和占用信息，同时保留本次操作结果并提示重试。

### D18. 导出格式

| 格式 | 设计考虑 |
|---|---|
| JSON | 脱敏后的各类发现、来源和文件记录，附页面 origin、时间、阈值、完整性、隐私限制、只读和精简状态 |
| TXT | 按类别分组，列出脱敏值、置信度、标签和报告处理状态 |
| 接口路径列表 | 仅保留可公开的 api 路径，排序去重 |
| 完整 URL 列表 | 使用指定的 HTTP(S) 前缀补全路径，保留同根域的可公开 URL。前缀含凭据、查询或片段时拒绝导出 |
| 统计摘要 JSON | `format: "summary"`、版本、时间、阈值、各类计数和报告状态。内容与文件名均省略站点、路径、规则和发现值 |

弹窗导出先经过 `sanitizeSnapshot`。下载使用 `Blob` 和 `<a download>`。

**离线报告脱敏**　用户可混合选择或拖入完整报告、匿名摘要和合集。页面先检查数量和每份大小，用 `File.slice()` 仅保留内容，清空文件控件。为兼容 WebKit 在本地文件中的 Worker，页面用 `FileReader` 逐份读取 `ArrayBuffer`，使用转移列表将缓冲区的所有权交给 Worker。页面和 Worker 都受 `connect-src 'none'` 限制。

Worker 严格解码 UTF-8。对于最多 32 KiB 的文件，先尝试校验并重新序列化匿名摘要或合集。其余输入交给 `core/anonymize.js` 检查 JSON 结构、完整报告格式、类别和计数，按固定类别、置信度和文件状态重新统计。Worker 仅返回校验过的匿名统计及转换状态，或固定的失败标识。页面通过 `parseSummaryFile` 复核，按合集展开后的摘要数累计，整批成功后才开放预览和下载。发生错误时只提示失败序号和固定原因。更换文件、清空和离页都会取消读取、终止 Worker 并断开待交付的传输。

当前完整报告生成版本 1 摘要。旧版完整报告生成版本 0 摘要，保留原导出时间和阈值，用 `incomplete: true` 和 `null` 记录缺失的状态和计数。`summaryCompleteness` 对版本 0 结合文件状态判断，有未成功处理的文件时显示“不完整”，否则显示“完整性未知”。无版本号的早期摘要保留已有完整性标记，允许只读、精简和截断信息缺失。导出单份和合集时均恢复原格式。页面与打印用“—”表示未知计数，CSV 留空。页面使用导出当时的本地 UTC 偏移，保留非零毫秒，便于区分夏令时回拨和同秒取样。

**摘要和合集**　`core/summary.js` 校验精确字段集合、版本、标准时间、阈值、状态和各组计数的一致性。`format: "collection"` 版本 1 按输入顺序容纳 2 至 30 份独立摘要，禁止嵌套。任一项无效就拒绝整份文件。序列化后再次验证，确保下载结果可重新导入。

**工具间传递**　扩展的会话管理和脱敏页通过 `window.open` 打开对比或趋势页，趋势页也能把当前区间送到对比页。接收方断开 `opener`，校验原窗口的来源和路径，再创建一次性的 `MessageChannel`。发送方核对目标窗口和来源后才开始取样，浏览器阻止跳转时可下载再导入。接收方确认收到匿名文本后沿用文件导入校验。10 秒超时、源页撤销、改选、接收页先操作或离开时关闭传输。地址、历史和存储均省去报告内容。

**摘要对比**　`compare/` 支持同时打开两份独立摘要，也可在 A、B 两侧分别导入单份或合集。双选及首次打开合集时取最早和最新的摘要，同一时间按输入顺序排列。可分别重选合集成员或交换 A 和 B。替换文件失败时恢复已校验的原摘要与筛选，会话取样核验失败时清除对应一侧。清空、再次双选和单侧替换会使旧双选请求失效。

按 B 减 A 计算发现、文件、置信度、截断及丢弃共 21 项指标。“仅看变化”只隐藏已知差值为零的项，表格和打印保留未知项，CSV 始终包含全部指标。阈值不同、结果不完整或完整性未知时提示。

扩展中的对比页和会话管理页还可请求 `SESSION_SUMMARY`。后台核对当前授权、标签页、文档、来源、报告编号和期限后，按设置中的最低置信度生成一次性统计。后续进度变化时需重新取样。对比页只在选择器打开期间订阅 `SESSIONS_INVALIDATED`，收到通知、切入后台或打印前即清空候选并关闭选择器。

**摘要趋势**　`trends/` 支持多选、追加和移除，对全部摘要按导出时间进行稳定排序。超过两份时，可通过时间线下标选择首尾区间。统计、图表、表格、合集、CSV、打印和“对比首尾”均使用选定区间。未知点保留空缺，相邻增减和首尾差值只在两个端点均已知时计算。指标概览按区间内已知的最小值和最大值判断波动，也列出有缺失值的指标。点击概览项即可定位该指标的图表和数据表。

添加或移除摘要重置区间，单步撤销移除可恢复原顺序、区间、面板状态和键盘焦点。成功导入、清空或离开时清除撤销记录。趋势图另行预绘宽 2100 像素的浅色打印版，避免窄屏或深色模式影响打印。

**打印与下载**　打印视图保留警告和统计，隐藏操作控件。合并打印仅在用户明确勾选后生成每份独立起页的匿名摘要，保持输入顺序。清空、替换或取消勾选时移除批量版面。CSV 仅使用固定文案、规范时间和整数，带 UTF-8 BOM，使用 CRLF 换行。命令行 `tools/anonymize.mjs` 和浏览器共享校验与格式化逻辑，支持单份标准输入、`--collection` 多份常规文件和 `--csv` 输出。输入按顺序限量读取，全部成功后才写入标准输出。

### D19. 原生扩展与单文件离线版

扩展直接使用 ES 模块。后台通过 `"type": "module"` 加载，扩展页面和独立 Worker 同样使用模块模式。静态 content script 是自包含的普通脚本，消息常量与 `shared/messages.js` 同步。后台通过 `fetch(chrome.runtime.getURL(...))` 读取随包提供的 JSON。浏览器和 Node 共用 `core/` 中的纯函数。

`npm run build:reports` 使用 esbuild 将三个报告工具的页面模板、样式、图标、模块和 Worker 代码内嵌到 `dist/JSFerret-Reports.html`。构建时为脚本和样式计算 CSP 哈希，禁用网络连接，通过临时文件和重命名生成输出。单文件版只载入报告工具，使用 Blob Worker 处理报告，导航历史只记录工具名。普通切换或浏览器前进、后退时先清空旧视图。脱敏页和趋势页的快捷链接通过页面内存传递统计，沿用正常导入校验，并将焦点移到目标页标题。

### D20. 测试策略

扩展、离线 HTML 和命令行共用格式验证。第 11 节列出各层的验证入口、样例与浏览器范围。

---

## 6. 提取引擎详解

入口是 `createEngine({rules, filters, customRules, disabledRules, snippets})`，它返回一个对象，核心方法是 `analyze(text, {file, via, deadline, ...})`，输出 `{findings, jsRefs, truncated, privacyLimited, stats}`。扩展后台传入 `snippets: false`。`stats.droppedFindings` 记录合并时因超过上限而丢弃的发现数，后台会把文件、源码和标签页各层的遗漏计入报告。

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
4. 扩展后台得到发现 `{category:'api', value:'/api/order/{orderId}/cancel', label:'接口', confidence:'high', sources:[{file, line}]}`。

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

**分析中的发现（finding）**　在 `core/findings.js` 中定义。下例展示后台内存中的字段。

```js
{
  key: 'api\u0000/api/v1/user',      // 去重键
  category: 'api',                    // api url domain ip secret pii
  value: '/api/v1/user',
  label: '接口',                       // 规则名或分类器给的标签
  ruleId,                             // 规则命中时可选
  confidence: 'high',
  note,                               // 可选，校验器说明仅供分析
  root,                               // 仅 domain
  count: 3,
  sources: [{ file: 'src/index.js', line: 1, via: 'https://example.test/main.js.map' }],
}
```

**文件记录**，定义在 `background/tab-state.js`：

```js
{
  id, url,
  kind: 'inline' | 'loaded' | 'chunk' | 'sourcemap',
  status: 'queued' | 'running' | 'ok' | 'cached' | 'error' | 'skipped' | 'blocked',
  reason, bytes, findings,           // 失败/跳过原因、大小、发现数
  from, via, depth, frame, guessed,   // 来源、引用方式、深度、frame 和猜测标记
  granted, inlineMap, includesModules, // 授权和分析选项复核
  truncated,                         // 超时或超量，结果不完整
  sources, sourcesTotal, sourcesWithContent, analyzedSources,   // 仅 sourcemap
}
```

**标签页快照**　`TabState.toJSON()` 写入 `storage.session` 的 `tab:<id>`。以下是 v3 的主要字段。

```js
{
  v: 3, tabId, documentId, reportId, token, pageUrl,  // pageUrl 仅保留可公开的 origin
  scope: { enabled, active, reason, host },
  startedAt, updatedAt,
  paused, expired, frozen, slim, storageError, privacyLimited,
  frameOrigins: [...], activeOrigins: [...],
  findings: [...], files: [...],             // 脱敏后的字段，序号形式的 key 和 id
  stats: { loaded, active, pending, droppedFiles, droppedFindings },
  seen: [...], inlineCount, inlineChars,     // 仅保存符合格式的内联去重键，受限时为空
}
```

`token` 用于后台核对本轮收集消息和来源隐藏时的弹窗授权请求。会话管理页和摘要对比页使用 `reportId` 核对所选报告。弹窗展示数据只保留 token 是否有效的布尔标记，导出格式省略内部标识。清空后的快照保留文档 ID 和暂停原因，更换报告标识，移除页面地址、收集标识和分析数据。

**设置**　`storage.local` 中的 `settings` 经 `normalizeSettings()` 规范化。字段、默认值与兼容处理见 `core/settings.js`。可备份字段由 `core/settings-backup.js` 单独列出。

---

## 9. 资源上限一览

| 项目 | 值 | 位置 |
|---|---|---|
| 单个内联脚本 | 2,000,000 字符，类型字段最多 128 字符 | `collector.js` |
| 每个 frame 每轮收集 | 内联最多 500 个，累计 16,000,000 字符。外链最多 2000 条，单条最多 4096 字符 | `collector.js` |
| 每个 frame 每轮记录的遗漏 | 最多 2500 个，超长内容取最多 384 个字符计算去重样本 | `collector.js` |
| 单条消息 | 内联文本最多 8,000,000 字符，外链最多 128 条 | `collector.js` |
| 单个 JS 文件 | 默认 10 MiB（可设置） | `settings.maxFileSizeMB` |
| 单个 sourcemap | 默认 30 MiB，可设置为 1 至 200 MiB | `settings.maxSourcemapSizeMB` |
| map 的 JSON 结构 | 嵌套深度 32，字符串之外的 `{`、`[` 和逗号合计最多 250,000 个 | `sourcemap.js` |
| map 的分段 | 最多 4096 个，最多向下 5 层 | `sourcemap.js` |
| map 的源码记录 | 最多 2000 条。路径每条最多 4096 字符，合计最多 524,288 字符 | `sourcemap.js` |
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
| 每标签页内联分析 | 500 个，累计 1600 万字符 | `pipeline.js` |
| 后台下载队列 | 每条队列最多 512 项（含运行中） | `fetcher.js` |
| 偏好备份 | 16 KiB | `settings-backup.js` |
| 单份完整报告导入 | 16 MiB，嵌套深度 32，结构项最多 500,000 个 | `anonymize.js`、`json-limits.js` |
| 批量转换 | 页面混合输入展开后共 1 至 30 份，命令行单份标准输入或 2 至 30 个文件 | `redact.js`、`anonymize.mjs` |
| 统计摘要或合集 | 每个文件 32 KiB，每个合集 2 至 30 份摘要 | `summary.js` |
| 趋势区间 | 整条时间线最多 30 份，选区至少 2 份 | `trends.js` |

---

## 10. 安全模型

| 威胁 | 对策 |
|---|---|
| 恶意页面诱导插件请求任意 URL（CSRF、内网探测） | 拉取闸门（D11）：限制路径，跨源主动拉取须显式授权，拒绝重定向 |
| 恶意页面让插件请求接口、违反边界 | 提取结果从不被请求；JSONP 不重拉；E2E 用服务器日志验证 |
| 恶意脚本让正则回溯爆炸，卡死后台 | 有上限的量词、ReDoS 测试、时间预算、匹配次数上限（D16） |
| 超大文件或超大 map 耗尽内存 | 流式下载并按实际字节计数，解析 map 前检查结构，遍历时限制分段、来源与展开后的路径 |
| 页面数据注入扩展页面 | 不使用 `innerHTML`；只用文本节点（D17） |
| 自定义规则执行代码 | 规则是纯数据，校验器只能从注册表里选（D6） |
| 网页伪造消息或旧页面重放 | 后台核对扩展 ID、消息来源、文档身份、授权、token 和有效期 |
| 敏感值重复出现在公开字段 | 在筛选置信度前统一脱敏。核对不充分时隐藏来源、路径和明细。后台恢复时清除无法核实来源的报告 |
| 设置或报告被意外导入 | 偏好备份、完整报告和统计摘要分别校验格式、大小、字段和值。偏好导入先预览差异。完整报告只用于离线生成匿名摘要 |
| 撤权、清空后旧任务回写 | 取消任务，按标签页串行写入，核对 generation 与文档 ID |
| 测试数据被当成真实泄露 | 假密钥在运行时用拼接方式生成，仓库里没有完整的密钥字面量 |

---

## 11. 测试策略

| 层次 | 内容 | 命令 |
|---|---|---|
| 单元测试 | 扫描器、分类器、校验器、域名、作用域、请求策略、消息来源、存储、脱敏、导出与文件导入 | `npm test` |
| 规则样例 | 每条规则至少一个命中和一个不命中的样例，测试会检查是否有遗漏 | 同上 |
| ReDoS | 逐条检查内置规则在病态输入上的执行时间 | 同上 |
| 真实构建产物 | 使用 webpack 4、webpack 5、Vite 5 的产物和真实 `.map` 文件验证解析行为 | 同上 |
| 扩展端到端测试 | Chromium 加载扩展副本，访问本地合成测试站点 | `npm run test:e2e` |
| 单文件离线工具 | 临时构建，验证可重复生成、断网打开与跨浏览器操作 | `npm run test:reports` |

**单元测试的约束**：
- 零依赖，只用 Node 内置的 `node:test`；
- 使用纯函数和网络模拟，不需要浏览器。

`collector.test.js` 在 Node 隔离上下文中运行收集器，验证超长脚本、跨批次计数、重复回调、停止与重新授权。`sourcemap.test.js` 覆盖 UTF-8 字节边界、解码失败、JSON 结构与多分段共享预算。`service-worker.test.js` 和 `tab-state.test.js` 通过模拟浏览器事件和存储故障检查授权撤回、到期清理、后台恢复与迟到写入。

`anonymize.test.js` 核对同一份报告在不同置信度下直接导出和离线转换得到的计数，覆盖旧版未知值、错误格式、冲突计数、UTF-8 字节和结构上限。`summary.test.js` 验证摘要、合集格式与差值计算。`trends.test.js` 和 `report-csv.test.js` 验证区间、稳定排序、未知值与 CSV 表格。`anonymize-cli.test.js` 通过实际子进程核对单份和多份导出、输入上限以及错误输出。

**端到端测试的内容**：
- 本地站点（`test/site/`）记录每个请求及其 `Sec-Fetch-*` 头，用于核对资源范围、去重和仅本地处理时扩展发出的请求数。
- `test/e2e/run.mjs` 检查弹窗、角标、文件状态、搜索、HTML 注入防护、实际下载文件、设置和精确授权、会话管理、重新扫描与撤权。
- `popup-privacy.mjs` 验证仅显示统计、跨窗口同步、切换时的核验和匿名下载。
- `preferences.mjs` 验证备份导入、草稿与保存的边界，以及仅本地处理时的内联脚本、内联 map 和站点请求记录。
- `lifecycle.mjs` 验证后台重启、只读恢复、到期清理、配额不足与释放空间后的恢复。
- `limits.mjs` 使用本地合成页面验证内联脚本截断、纯遗漏报告、隐私限制触发后的来源隐藏、后台复核、匿名导出和清理。
- `selection.mjs` 验证键盘选择、筛选和排序、批量确认、同页重扫、旧报告标识拒绝、部分失败反馈、筛选外报告保留、通信中断后的重试及暗色窄屏布局。还会验证会话来源遮蔽、统计模式联动、多选导出及报告集合变化时页面和后台对全清请求的处理。
- `redact.mjs` 验证完整报告离线转换、旧版未知值、错误与超限输入、匿名下载、深浅色窄屏、单份和多份打印页数、替换取消及向其他工具的一次性交接。
- `compare.mjs` 验证拒绝完整报告、按 B 减 A 计算差值、交换基准、提示阈值差异、清空和窄屏本地对比，并检查键盘打印、单份摘要保护及 A4 PDF 的生成。
- `live-compare.mjs` 验证主动选择会话、与摘要文件混合对比、会话变化后重新选择、清空或取消时丢弃迟到结果，以及打印时隐藏选择器。截图保存在 `test/e2e/output/`。
- `trends.mjs` 验证时间线、区间、导出、撤销、旧版未知值、打印和键盘操作。
- `offline.mjs` 在 Chromium、Firefox 和 WebKit 中验证本地 HTML 的导入、切页、快捷跳转、区间下载和合并打印。

使用 `npm ci` 安装锁定的开发依赖。扩展端到端测试需要 `npx playwright install chromium`，运行两套浏览器测试时使用 `npx playwright install chromium firefox webkit`。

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
- **设置变更**：已打开页面启用新功能时可能需要重新扫描（D10）。
- **结果规模**　每个标签页最多 5000 条发现。共享存储配额不足时会精简来源，再次写入失败会暂停并清除该页结果（D14）。
- **后台恢复**　未完成的任务会中断。含敏感项且能核实来源的报告会转为只读，无法核实来源的报告会被清空（D14）。原始查询参数已移除，恢复后无法完整重建外链去重记录。
- **保留期限**　浏览器可能延迟执行闹钟。弹窗、会话页和后台分别检查期限（D15）。
- **清理失败**　持续拒绝存储写入、删除和闹钟登记时无法保证物理删除。旧版快照缺少报告编号时，跨后台重启的失败标记无法关联（D14）。
- **统计解释**　两份摘要的计数相同，也可能来自不同的发现集合。旧版未知项、阈值差异与处理状态都会影响比较（D18）。
- **报告大小**　完整报告可能超过离线转换的大小或结构限制。仍有原会话时可直接导出匿名统计。

---

## 13. 后续可以做的事

- 在不同浏览器的实际扩展环境中复核后台休眠、唤醒和打印。
- 对照低内存设备的实际表现，评估大型报告的增量解析。

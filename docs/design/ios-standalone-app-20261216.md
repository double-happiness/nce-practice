# nce-practice iPhone 独立离线 App 技术设计

- 日期：2026-12-16
- 状态：方案，等用户对 §17 拍板后进入实现。本阶段不写实现代码。
- 代码基线：`main` @ `16a9a93`。盘点文档的基线是 `6069d39`，之后的 5 个提交只改了 pwa、ielts、dialogue 的离线细节。本文引用的行号都在 `16a9a93` 上核对过。
- 输入文档（下文用简称引用）：
  - [盘点] `docs/audit/ios-offline-audit-20261216.md`
  - [调研] `docs/research/ios-packaging-20261216.md`
  - [spike] `docs/research/ios-webview-spike-20261216.md`。spike 源码在 `/private/tmp/claude-501/s/804339247398/scratchpad/ios-spike/`，2026-12-16 核对时还在。这是临时目录，随时可能被清理，T0 开工时应先把它拷走。
- 记号：
  - 「待真机验证」：只有模拟器或文档依据，真机上没验证过。
  - 「官方 API」：Apple 公开的 API，本次没有抓取原文核对。

---

## 0. 结论与推荐（一页）

**一句话方案**：用 Swift 写一个壳（WKWebView 加 `app://` scheme handler），原样加载 `public/`。原生在页面脚本执行前注入一组 App 专用脚本（`ios/runtime/`），这些脚本做三件事：
1. 在页面里拦截 `fetch('/api/…')`。
2. 用一个极小的 CommonJS 加载器，把 `routes/*.js` 和 `lib/*.js` **不改一行**地跑在 WebView 里。
3. 把 Node 的 `fs` 换成「内存文件系统 + 原生落盘」。

原生只做 JS 做不了的事：把数据落到沙盒、做快照、导出文件、离线语音识别。

| 问题 | 推荐 | 理由 |
|---|---|---|
| 拦截放在哪一层 | 页面内替换 `window.fetch` | 前端所有 `/api` 请求都经过全局 `fetch`（`NCE.api`、`IE.request`、裸 fetch），XHR、sendBeacon、EventSource 都是 0 处。请求不经过网络栈，所以不受 spike 发现的「原生收不到 Blob 请求体」影响 [spike §3.7] |
| 服务端逻辑 | `lib/`、`routes/` 原样运行，只需一个极小的 Express 替身（mini-express）和 `fs`/`path`/`crypto` 的 shim | 路由只用到 `Router().get/post/delete`、`req.params/query/body`、`res.status/json/send/setHeader`（§4.6）。业务逻辑只有一份，不分叉 |
| 模块系统 | 运行时 CommonJS 加载器；源码装进一个 pack 文件，不做任何转换 | 不改 lib，不引入打包工具。pack 和现有 `npm run build:offline` 生成的离线包是同一类产物 |
| 存储 | 分层的内存文件系统（Overlay VFS）：包内内容只读，用户数据由原生持久化。同步接口不变；写请求要等原生确认落盘才返回响应 | `lib/store.js` 是唯一的读写出口（[盘点 §1.4]）。可靠性和现在的 Node 服务相当，而且不受 WebKit 清理存储的影响 |
| 内容与音频 | 原始分片原样装进 `content.pack`，启动时由原来的 lib 代码合并。552 MB 原声和 20 MB 真人发音用 folder reference 打进 App，App 约 600 MB | lib 不用改；打进 Bundle 的资源不会被系统清理 |
| 两端共用 public/ | 不分叉。App 专用代码全在 `ios/runtime/`，由原生注入。`public/` 只改 PWA 卡片的显示和几处文案 | 注入脚本把 `navigator.onLine` 固定为 true，并提供 `nce_pid`。这样 App 走的就是网页版「在线、服务可达」这条测试最充分的路径 |
| 语音识别 | 原生 `SFSpeechRecognizer`，设 `requiresOnDeviceRecognition`。页面里装一个和 `webkitSpeechRecognition` 同接口的 polyfill，并模拟 Chrome 的 `available()`/`install()` | `local-asr.js`、`feat-dialogue.js`、`ielts-speaking-ui.js` 不用改，就会走「本机识别」分支 |
| TTS、录音 | 用 WebView 自带的 `speechSynthesis` 和 `MediaRecorder`（spike 验证可用）；原生 AVSpeechSynthesizer 留作后备 | 先不写原生；真机不行再加 |
| 写作 AI 批改 | MVP 在 App 内关闭，只能看已有结果。以后可选：key 存 Keychain，由原生直连 API | key 不进 JS。现有前端在未开启时会自动隐藏按钮（`feat-ielts.js:881-884`） |
| Mac 与 iPhone 的数据 | 导出、导入备份文件（先把 `exams` 补进备份），导入前自动做快照。第二期做合并导入，不做自动同步 | 用现有通道，改动最小 |
| 工程 | 放在 `ios/` 目录，用 xcodegen 生成工程，纯 Swift、零第三方依赖；用 `scripts/ios-stage.js` 生成 pack | spike 已验证可以命令行复现 [spike §2] |
| 签名 | 开发和验证阶段用免费 Apple ID；日常依赖之前换成 $99/年的付费账号 | 免费账号 7 天过期，会让「出门断网也能用」落空 |

- **MVP 范围**：除了写作 AI 批改和每日提醒通知，App 里所有功能在飞行模式下都能用，包括对话「开口说」和口语实时转写。学习记录在强杀 App 后不丢，可以和 Mac 互相导数据。
- **工作量**：约 17 人日。按 §14 并行开发，关键路径是 T0 → T4/T5 → T8 → T9，约 7–8 个工作日（不含等真机的时间）。
- **需要用户拍板的决定**（详见 §17）：
  - D1 服务端两处小改
  - D2 Apple 账号类型
  - D3 iPhone 型号和 iOS 版本
  - D4 写作 AI 批改怎么处理
  - D5 数据迁移方式
  - D6 是否接受 xcodegen 和 stage 脚本
  - D7 原声全量打包
  - D8 是否先做真机探针
  - D9 lesson-texts 的归属
  - D10 备份补齐 exams

---

## 1. 背景与目标

### 1.1 要解决的问题

现在的离线能力（Service Worker、outbox 补传队列、两个离线包）只覆盖两类情况 [盘点 §4.4]：
- GET：只有访问或预取过的接口能读到缓存。
- POST：44 个里只有 7 个能暂存补传。

其余逻辑都依赖 Mac 上的 Node 服务，而 iPhone 上没有 Node。所以主要工作是把 115 个在用端点的逻辑搬到手机上，并且只保留一份逻辑。

### 1.2 目标用户与场景

- 用户：本人自用，备考期内使用，不上架。
- 主场景：通勤、外出或飞行模式下，在 iPhone 上完成每日计划：
  - 课文和原声
  - 刷题、句型转换
  - 情景对话「开口说」
  - 背单词、间隔复习
  - 雅思听说读写和模考
- 次场景：偶尔在 Mac 网页版上学，需要两端迁移数据。

### 1.3 成功指标与衡量方式

| 指标 | 目标 | 怎么衡量 |
|---|---|---|
| 飞行模式下功能清单通过率 | 100%（清单见附录 A；明确列出的联网功能除外） | 真机逐项走查，结果写进 `docs/changes/` |
| 端点等价 | 115 个在用端点在 Node 对拍中，归一化后 100% 一致 | `npm run test:app-runtime`（T5） |
| 冷启动到首页出数据 | ≤ 2 s；runtime 就绪 ≤ 1 s（目标值，待真机验证） | 自测报告里的 `performance.now()` 计时；App 信息页显示 |
| 本地接口耗时 | P95 ≤ 100 ms | local-api 给每次请求计时，在 App 信息页和自测报告里汇总 |
| 数据可靠性 | 写入后 0.5 s 内强杀，重复 20 次，零丢失 | 模拟器自动化 `kill -9`（T8），加真机手动 |
| 网页版不回退 | npm 测试全部通过；A、B 两种离线场景行为不变 | 现有测试加手动检查（§15.4） |
| 零外网 | App 网页层发出 0 个 http(s) 请求 | `WKContentRuleList` 拦截加 lsof 采样（做法同 [spike §3.9]） |

---

## 2. 范围

### 2.1 MVP 要做的

1. iOS 壳：
   - `app://` 提供 `public/`，MP3 支持 Range/206。
   - 消息桥。
   - 导出文件：下载后弹出分享面板。
   - 麦克风权限回调。
   - 网页内容进程崩溃后自动 reload。
   - 拦截网页层的所有 http(s) 请求。
2. App 专用运行时（`ios/runtime/`）：
   - 环境适配。
   - fetch 拦截。
   - CommonJS 加载器。
   - VFS 和 Node shim。
   - mini-express 和 local-api。
3. 原生存储：
   - 用户数据写进沙盒（Application Support）。
   - 启动时做每日快照，导入前做快照，可以从快照恢复。
4. 内容打包：`scripts/ios-stage.js` 负责数据校验、Git LFS 检查、隐私白名单检查、静态扫描 Node API 用法、生成 `content.pack`。
5. 离线语音识别：原生 SFSpeechRecognizer 加页面 polyfill。
6. TTS 和录音沿用 Web API（真机验证后决定要不要原生后备）。
7. 备份补上 `exams`，同时改网页版。
8. App 信息页：版本、存储、快照、语音识别状态、日志导出。
9. 模拟器一键自测（构建、安装、写入、重启、校验、强杀）。
10. 真机验收和使用文档。

### 2.2 明确不做的

- 上架、TestFlight 外部测试、iPad 适配、横屏优化。
- Mac 与 iPhone 自动同步（手动合并见 §10.2，L5）。
- 在 App 里调用写作 AI。口语 AI 和发音评分也不做。
- 每日提醒通知（App 里隐藏这张卡）。PWA 离线下载和安装提示同样隐藏，在 App 里没有意义。
- 把运行时挪到 Web Worker。
- 锁屏或后台继续播放原声、锁屏播放控制。（后来做了：L7 已实现 2026-12-17，见 §2.3）

### 2.3 后续迭代

| 编号 | 内容 | 触发条件 |
|---|---|---|
| L1 | 原生 TTS 后备：AVSpeechSynthesizer 桥接成 `speechSynthesis` 的 polyfill | 真机上 `getVoices()` 缺声音，或朗读不稳 |
| L2 | 语音识别方案 S2：页面采集 PCM 转给原生识别 | 真机上麦克风不能被两边同时使用（R1） |
| L3 | 原生本地通知（每日提醒）。- [x] 已实现 2026-12-16，见 §7.3.5 | 用户需要 |
| L4 | 写作 AI：key 存 Keychain，由原生直连 | 用户在 D4 选了 B |
| L5 | 合并导入（`lib/backup-merge.js`，网页版和 App 共用）。- [x] 已实现 2026-12-17，见 §10.2 | 两端交替使用 |
| L5.1 | 删除标记：取消收藏、取消打勾、重置进度也能同步过去（做法见 §10.2） | 用户反映取消过的内容反复回来 |
| L6 | 运行时挪到 Web Worker | 真机上出现超过 100 ms 的卡顿 |
| L7 | 锁屏或后台播放、播放时保持亮屏。- [x] 锁屏和后台播放已实现 2026-12-17（`ios/runtime/now-playing.js`、`AudioEventsBridge.swift`，事件见 §8.4），真机待验；保持亮屏没做 | 用户需要 |
| L8 | 文案适配；备份纳入 lesson-texts、草稿（档案名和图标已随 L5 加入） | 体验打磨 |
| L9 | 不含原声的 NCELite 构建目标 | 开发迭代时 600 MB 的拷贝太慢 |

---

## 3. 整体架构

### 3.1 分层与调用关系

```mermaid
flowchart TB
  subgraph Native["iOS 原生（Swift，ios/NCE）"]
    SH["AppSchemeHandler<br/>app://localhost/* → Bundle public/<br/>/__app/* → Bundle app/<br/>/__native/fs/pack → 存储层<br/>/api/* → 501 兜底"]
    BR["BridgeRouter<br/>WKScriptMessageHandlerWithReply 'nce'"]
    ST["StorageBridge + OverlayStore<br/>Application Support/NCE/overlay<br/>单一串行队列、原子写"]
    SN["SnapshotManager<br/>Documents/Snapshots"]
    SP["SpeechBridge<br/>SFSpeechRecognizer on-device"]
    DL["下载与分享<br/>WKDownload + UIActivityViewController"]
  end
  subgraph Web["WKWebView 页面（origin app://localhost）"]
    US["App 注入脚本 ios/runtime（document start）<br/>bridge-client · pack-format · cjs-loader · vfs · node-shims<br/>mini-express · local-api · boot · speech-polyfill · app-panel"]
    PUB["public/ 原样<br/>index.html · app.js · feat-*.js · ielts-*.js"]
    SRV["content.pack 里的服务端代码（原样）<br/>routes/*.js · lib/*.js · public/js/answer-match.js<br/>+ data/ 内容分片"]
  end
  PUB -- "fetch('/api/…')" --> US
  US -- "require()" --> SRV
  SRV -- "fs.readFileSync / writeFileSync / renameSync" --> US
  US -- "postMessage：fs.commit / speech.* / log" --> BR
  BR --> ST
  BR --> SP
  BR --> SN
  US -- "GET /__app/content.pack、/__native/fs/pack" --> SH
  PUB -- "audio 元素请求 /audio/nce/*.mp3（Range）" --> SH
  PUB -- "a download（blob）" --> DL
  SH --> ST
```

### 3.2 请求拦截放在哪一层

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A 页面内替换 fetch（推荐）** | 注入脚本替换 `window.fetch`，同源的 `/api/*` 在页面里分发给路由 | 请求体就是 JS 值，没有 Blob 问题；lib 原样复用；WKWebView 里的 JS 有 JIT；可以在 Node 里对拍测试 | 路由跑在主线程（重接口可能卡，见 L6） |
| B 原生 scheme handler 拦截，逻辑跑在 JavaScriptCore | handler 收到 `/api/*` 后交给原生侧的 JSContext 执行 lib | 和页面隔离 | spike 实测 Blob、File、带文件的 FormData 请求体在 handler 里是空的 [spike §3.7、§6-1]；需要两个 JS 环境和一套序列化；应用内 JavaScriptCore 没有 JIT（通用知识） |
| C 用 Swift 重写 API | handler 直接实现 | 性能好 | 13.5k 行逻辑要写两份 [盘点 §8]，判分等价引擎等很难保证一致 |
| D 在手机上跑 Node（nodejs-mobile 等） | 直接跑 server.js | 改动最少 | 没有调研过，属于原生依赖，违反项目原则 [调研 §0.3] |

**为什么选 A：**
1. 能覆盖所有请求出口。`NCE.api` 每次调用时才查找全局 `fetch`（`public/app.js:22-39`）；雅思的 `IE.request` 也是（`public/js/feat-ielts.js:118-141`）；其余是裸 fetch（`public/profile.js:7-13`、`feat-backup.js:82`、`feat-dialogue.js:157-174`、`feat-words.js:145` 等）。`public/` 里 `XMLHttpRequest`、`sendBeacon`、`EventSource`、`WebSocket` 都是 0 处。注入脚本在 document start 执行，早于所有页面脚本，所以只要替换 `window.fetch` 就够了。
2. spike 实测原生 handler 收不到 Blob 请求体。现有前端的 POST 都用 `JSON.stringify` 生成字符串（例如 `feat-backup.js:126-130`），A 方案不经过网络栈，以后也不会踩这个坑。
3. JS 是单线程，路由处理函数是同步的，所以每个请求天然原子执行，不会有并发写冲突（唯一的 async 处理函数是 AI 批改，`routes/ielts-ai.js:34-39`，MVP 里不可用）。
4. 原生 handler 只做兜底：万一有 `/api/*` 绕过拦截到了原生，返回 501 JSON 并记日志，让问题暴露出来。spike 证明原生侧也能实现个别接口（字符串请求体），留作后路 [spike §5-3]。

### 3.3 一份 public/ 同时服务 Mac 网页版和 iOS App

**怎么判定是 App**：原生通过 `WKUserScript`（atDocumentStart，只在主 frame）注入运行时，运行时定义 `window.__NCE_APP__`。Mac 网页版没有任何代码路径会加载 `ios/runtime/`：`index.html:177-217` 不变，`express.static` 只托管 `public/`（`server.js:24`）。所以「存在 `window.__NCE_APP__`」就等于「在 App 里」。不用 UA 判断，因为 UA 里的系统版本被冻结了 [spike §3.1]。

**环境适配原则**：注入脚本负责让页面看到它熟悉的网页版环境，前端不分叉。

| 页面依赖 | 网页版的来源 | App 里由谁提供 |
|---|---|---|
| `/api/*` 共 117 个端点 | Express | local-api（fetch 拦截后跑原样路由） |
| cookie `nce_pid`（`profile-store.js:24-32`、`offline-outbox.js:34-43` 同步读取） | `server.js:20-23` 的 Set-Cookie | `boot.js` 写 `document.cookie`；如果自定义 scheme 下 cookie 读不回，改为覆盖 `Document.prototype.cookie` 的 getter（T0 在模拟器上验证） |
| `navigator.onLine` | 浏览器 | 固定为 true，并吞掉 `offline`/`online` 事件（理由见下） |
| `SpeechRecognition` 和 `available()`/`install()` | Chrome | `speech-polyfill.js` 转给原生 |
| `speechSynthesis` | 浏览器 | WKWebView 自带实现（spike 里有 25 个本机英文声音，`localService` 全为 true [spike §3.3]） |
| `<a download>` 导出 | 浏览器下载 | WKDownload 加分享面板（spike 已验证下载 [spike §3.8]） |
| `<input type=file>` 导入 | 浏览器 | WKWebView 自带的文件选择（[盘点 §7] 把握高，待真机验证） |
| Service Worker、Cache API | 浏览器 | 不可用 [spike §3.6]。现有代码已经有特性检测：`pwa.js:17`、`pwa.js:306`、`feat-ielts.js:198`、`app.js:2367`，会自动绕开 |

**为什么把 `navigator.onLine` 固定为 true**：

`public/` 里有 41 处 `navigator.onLine` 判断，分布在 9 个文件里。它们的含义都是「能不能连到服务或云端」。而 App 的网页层没有任何功能需要外网：
- iOS 的声音都是本机声音。
- 云端识别被 polyfill 取代了。
- 预取和离线下载在 App 里本来就不可用。

不固定的话，飞行模式下会出现几种错误降级：
- 断网且没有缓存时，不自动打开上次学的课（`app.js:2006`）。
- 背单词的记录只进本地队列，等联网才补传（`feat-words.js:33,52`）。
- 对话页不走识别，改走录音（`feat-dialogue.js:434`）。

固定后，App 一律走「在线」路径，这正是网页版测试最充分的路径。代价是网页层看不到真实的网络状态；以后的联网功能（例如 L4 的 AI）要通过原生的 `net.status` 判断，不能看 `navigator.onLine`。

**public/ 里允许出现的 App 分支**（只限展示层，用 `window.__NCE_APP__` 判断，T2 负责）：
- `pwa.js`：不挂离线下载卡。
- `feat-plan.js`：不渲染网页版的提醒和安装卡；有 `__NCE_APP__.reminder`（原生支持 `notify`）时改渲染本地通知的提醒卡（L3）。
- `feat-ielts.js:900`：AI 未开启时的文案。
- `app.js:55-60`：安装声音的指引里加一行 iOS 的说明。

业务逻辑里不允许出现 App 分支。

### 3.4 仓库目录与 App Bundle 布局

```
ios/                                   新增，iOS 专用
  project.yml                          xcodegen 工程描述（.xcodeproj 不入库，按需生成）
  README.md                            构建、安装、签名说明
  NCE/
    App/       AppDelegate.swift  SceneDelegate.swift  WebViewController.swift
               AppSchemeHandler.swift  UserScriptLoader.swift  DownloadCoordinator.swift
    Bridge/    BridgeModule.swift  BridgeRouter.swift  StorageBridge.swift
               SpeechBridge.swift  SelftestBridge.swift
    Storage/   OverlayStore.swift  SnapshotManager.swift  PackWriter.swift
    Resources/ Assets.xcassets
  NCETests/    StorageTests.swift …（XCTest，在模拟器上跑）
  runtime/                             App 注入脚本。UMD 写法：浏览器里挂到 window.__NCE_APP_LIB__，Node 里可以直接 require 测试
    bridge-client.js  pack-format.js  cjs-loader.js  vfs.js  node-shims.js
    mini-express.js  local-api.js  boot.js  speech-polyfill.js  app-panel.js  selftest.js
  build/                               不入库：stage 输出 app/、DerivedData
scripts/
  ios-stage.js                         纯 Node、零依赖：校验 + 生成 content.pack + 拷贝 runtime
  ios-sim-test.js                      模拟器自动化（调用 xcodegen、xcodebuild、simctl）
  test-ios-pack.js  test-app-vfs.js  test-app-runtime.js  test-speech-polyfill.js  test-backup.js
```

App Bundle 里的布局：

```
NCE.app/
  public/            folder reference，指向仓库 public/（含 audio/nce 552 MB、audio/pronunc 20 MB）
  app/               folder reference，指向 ios/build/app（stage 输出）
    content.pack     服务端代码和内容分片（§8.2）
    pack-report.json
    userscripts.json 注入顺序
    runtime/*.js
```

URL 映射（`AppSchemeHandler`）：

| URL | 映射到 |
|---|---|
| `app://localhost/<path>` | `Bundle/public/<path>`（`/` 映射到 `index.html`） |
| `app://localhost/__app/<path>` | `Bundle/app/<path>` |
| `app://localhost/__native/fs/pack` | 存储层生成的 overlay pack（T6） |
| `app://localhost/api/*` | 501 `{"error":"App 本地接口未拦截：METHOD /api/…"}`，同时记日志 |

### 3.5 冷启动时序

```mermaid
sequenceDiagram
  participant N as 原生 App
  participant S as 存储层（串行队列）
  participant W as WKWebView
  participant R as ios/runtime 注入脚本
  participant P as public/ 页面脚本
  N->>S: 每日快照（今天还没有时）
  N->>W: 配置 scheme handler、消息桥、拦截规则，按 userscripts.json 注入脚本
  N->>W: load app://localhost/index.html
  W->>R: document start：建 __NCE_APP__，固定 onLine，写 nce_pid，替换 fetch，装 speech polyfill
  R->>W: 并行 fetch /__app/content.pack 和 /__native/fs/pack
  W->>P: 解析 HTML，执行 profile-store.js、app.js、feat-*.js
  P->>R: fetch('/api/meta') 等 17 个启动请求，进入排队
  W->>N: /__native/fs/pack
  N->>S: 读 overlay（排在所有未完成的写之后）
  S-->>R: overlay pack（带 fresh 标记）
  R->>R: 建 VFS → 加载器 → require lib/profile（首次启动才写 profiles.json）→ 挂载 routes
  R->>S: fs.commit（有首启写入时），等待 ok
  R->>P: ready：按顺序分发排队的请求，返回 Response
```

---

## 4. lib 和 routes 在浏览器里运行（不引入构建工具）

### 4.1 方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A 运行时 CommonJS 加载器 + pack 容器（推荐）** | stage 把 `lib/`、`routes/` 的源文件原字节装进 pack；运行时用 `new Function` 包装执行，`require` 按映射表解析 | lib 和 routes 一行不改；调试时用 `sourceURL` 显示原文件名和原行号；和 Node 共用测试 | 要写约 150 行加载器；改了 lib 要重新 stage（Xcode 构建时自动执行） |
| B 把 lib 逐个改成 UMD（像 `answer-match.js:8-15` 那样） | 每个文件包一层 | 不需要加载器 | 要改 40 多个文件，模块之间的依赖要手工注入；违背「不大幅重构」 |
| C Node 脚本拼成单个 bundle | 自己写一个迷你 browserify | 只发一个请求 | 本质上就是打包工具；产物会过期；行号对不上 |

### 4.2 推荐 A，以及为什么不算违反「零构建」

- **不转换代码**：pack 里每个模块都是源文件的原字节，加载器在运行时包装执行，等同于浏览器版的 Node `require`。
- **和现有做法同类**：`package.json:38-40` 已经用纯 Node 脚本生成 `public/data/word-bundle.json` 和 `dialogue-bundle.json`。`ios-stage.js` 一样是零依赖的 Node 脚本，只是装箱。
- **不影响网页版**：stage 只服务于 iOS 构建，Mac 上 `npm start` 的流程完全不变。
- **代价**：Xcode 构建前要多跑一步 stage（由 xcodegen 的 `preBuildScripts` 自动执行，§11.2）。这一点需要用户确认（D6）。

### 4.3 Node 内置模块的替换（`ios/runtime/node-shims.js`）

| 内置模块 | 用到的地方 | App 里的实现 |
|---|---|---|
| `fs` | `lib/store.js:12,21,31-32`；`lib/profile.js:33-38,53,74,99-102`；`lib/data.js:29`；`lib/ielts.js:88,118`；`lib/ielts-listening.js:659`；`lib/ielts-reading.js:93`；`lib/ielts-knowledge.js:82` | `createFs(vfs)`：`readFileSync(p,'utf8')`、`writeFileSync`、`renameSync`（文件或目录）、`copyFileSync`、`existsSync`、`mkdirSync`、`readdirSync`。其余方法一律抛 `E_APP_UNSUPPORTED` 并记日志。错误对象带 `code`（ENOENT、ENOTDIR、EEXIST），message 格式和 Node 一致（`lib/ielts.js:90` 靠 `e.code` 判断） |
| `path` | data、profile、ielts* 等 | POSIX 子集：join、resolve、dirname、basename、extname、relative、normalize、sep。resolve 的 cwd 是虚拟根 `/nce` |
| `crypto` | `routes/comprehension.js:6` 等 7 个路由（`randomUUID`） | `{ randomUUID: () => globalThis.crypto.randomUUID() }`。`app://` 被当作安全上下文，`randomUUID` 可用 [spike §3.1] |
| `express` | 所有 routes、`lib/vocabtest.js:5` | mini-express（§4.6） |
| `@anthropic-ai/sdk` | `lib/ielts-ai.js:230-232`（延迟 require） | MVP：导出 `mapError` 里 `instanceof` 要用的错误类，再加一个一调用就抛错的 default 类。L4 换成原生桥客户端 |
| 全局 `process` | `store.js:20,30`（pid）；`ielts.js:71`、`ielts-knowledge.js:75`、`ielts-ai.js:40`（env） | `{ env: { IELTS_AI_ENABLED: '0' }, pid: 1, platform: 'ios', cwd: () => '/nce', nextTick, versions: {} }`。env 是一个活对象，L4 可以在运行时打开 AI |
| `console` | 各处 | 原样使用；`error` 和 `warn` 另外转给原生日志 |

`Buffer`、`setImmediate`、`require.resolve`、`require.main` 在 lib 和 routes 里都是 0 处。`lib/word-detail.js:166-175` 里的 `global` 是局部变量（`:163`），不是 Node 的全局对象。

### 4.4 哪些模块进 pack

- **进 pack**：
  - `routes/*.js` 全部（T1 之后是 29 个，含 `core.js`）。
  - `lib/*.js` 除排除清单以外的全部。
  - `public/js/answer-match.js`（`lib/grade.js:7`、`lib/answer-equiv.js:6` 用相对路径 require 它）。
- **排除**：
  - `lib/word-pick.js`、`word-match.js`、`nce-official-util.js`、`pronunc-util.js`、`answer-variant.js`：只给 scripts 用 [盘点 §3-D]。
  - `lib/snapshot.js`：快照改由原生做。
  - `server.js`、`scripts/*`：不在 App 里运行。
- `lib/data.js:68-74` 的可选 require 都包在 try 里。`word-pick` 被排除后会抛 `MODULE_NOT_FOUND` 并被吞掉，这正是现有代码的设计意图。顺带还省掉了启动时多读一次 `lesson-texts.json`（[盘点 §3-D]）。
- stage 会检查 require 闭包：pack 里每个 `require()` 都必须能解析到 pack 里的文件、shim，或者在 try 包裹的可选清单里，否则构建失败。

### 4.5 加载器的语义（`ios/runtime/cjs-loader.js`）

- 模块 id 规范成虚拟绝对路径 `/nce/<仓库相对路径>`。`__dirname` 和 `__filename` 的语义和 Node 一致，所以 `path.join(__dirname,'..','data')` 正好落到 `/nce/data`。
- 解析顺序：
  1. 内置名单，交给 shim。
  2. 以 `./`、`../`、`/` 开头的，按相对路径依次尝试 `<p>`、`<p>.js`、`<p>.json`、`<p>/index.js`。
  3. 都找不到时抛 `Error("Cannot find module '<id>'")`，并带 `code = 'MODULE_NOT_FOUND'`。
- 包装方式：`new Function('exports','require','module','__filename','__dirname','process', src + '\n//# sourceURL=app://localhost/__src/' + rel)`。源文件首行的 `'use strict'` 仍然是函数体的指令序言，严格模式不变。index.html 没有 CSP（`public/index.html:3-12`），`new Function` 可以用。
- 缓存与循环依赖：先放进缓存再执行，和 Node 一样，循环 require 拿到的是部分导出。`dict.js:21`、`ielts-knowledge.js:352,360` 的延迟 require 不受影响。
- require 时的副作用：
  - `data.js:76` 一 require 就 reload 内容。
  - `profile.js:107` 一 require 就 `ensureInit`，首次启动会写 `profiles.json`。
  - 这两件事都在 `local-api.init()` 里、ready 之前发生；首启的写入会先落盘并等待确认。

### 4.6 mini-express 要复刻的 Express 语义

用到的 Express 面很小：
- 响应：`res.setHeader`/`res.send` 只出现在 `routes/backup.js:48-50`，其余全是 `res.status().json()` 和 `res.json()`。
- 请求：只用 `req.params`、`req.query`、`req.body`。
- 路由：没有 `router.use`、`next()` 或可选参数。

| 语义 | Express 4 的行为 | mini-express |
|---|---|---|
| 挂载 | `app.use('/api', router)` 按挂载顺序；router 内按注册顺序（`dialogue.js:54` 依赖这一点） | 相同。routes 文件按文件名排序挂载（T1 让 server.js 也排序，§4.7） |
| 方法 | GET、POST、DELETE；HEAD 自动走 GET 路由 | 相同。HEAD 只返回状态和头，没有 body（`feat-dialogue.js:208` 用 HEAD 探测服务） |
| 路径 | 不区分大小写，尾部斜杠可有可无，`:param` 匹配 `[^/]+`，参数做 decodeURIComponent | 相同，只支持 `:param`（全部路由只用这种） |
| query | qs 扩展解析，重复的键变成数组（`routes/ielts.js:67-79` 靠这一点拒收数组） | 用 URLSearchParams，重复的键变成数组；不支持 `a[b]` 嵌套（前端没用到，对拍会覆盖） |
| body | `express.json({limit:'10mb'})`，strict 模式（`server.js:17`）；所有请求的 `req.body` 默认是 `{}` | Content-Type 含 json 时 JSON.parse；解析失败或顶层不是对象、数组，返回 400「请求体不是合法的 JSON」；超过 10 MB 返回 413「请求体过大（上限 10MB）」；默认 `{}`（`server.js:199-206` 的文案） |
| 404 | `接口不存在：METHOD /api/path`（`server.js:198`） | 文案相同 |
| 500 | `服务器内部错误，详情见服务端日志`（`server.js:207-208`） | 文案相同，并把 stack 写进原生日志 |
| async | 只有 ielts-ai，它自己 catch（`routes/ielts-ai.js:34-39`） | 以 `res.*` 被调用作为完成信号；超时（AI 200 s，其余 30 s）返回 500 |
| ETag/304 | 有 | 没有（没有 HTTP 缓存层，用不上） |

### 4.7 服务端需要的两处小改（T1，需要 D1 同意）

1. **把核心端点抽到 `routes/core.js`**：把 `server.js:29-180` 的 8 个端点和 `shuffle`、`stripAnswer` 原样搬进一个 Router，路径去掉 `/api` 前缀。server.js 只保留 json 中间件、cookie、static、favicon、自动挂载、兜底和 listen。
   - 已核对：其它路由文件里没有 `/meta`、`/lessons`、`/lesson/`、`/questions`、`/grade`、`/progress`、`/wrong` 这些路径（grep 0 处），挂载顺序变了也不影响匹配。
   - 这样 App 只需要加载 routes，不需要加载带 `listen`、快照和校验的 server.js。
2. **`server.js:185` 的 `fs.readdirSync(routesDir)` 加上 `.sort()`**：Node 文档不保证 readdir 的顺序。排序后网页版和 App 的挂载顺序完全一致，也方便对拍。

**如果不同意改 server.js**：App 直接加载 server.js。mini-express 另外提供 `express()` app 对象：`use`/`get`/`post` 正常注册，`listen` 空实现，`json()`/`static()` 透传；加载器把 `./scripts/validate`、`./lib/snapshot` 映射成空桩。缺点是运行时要模拟中间件链和错误中间件，和 server.js 的启动细节耦合在一起。

---

## 5. 存储设计

### 5.1 方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **S-A 内存 VFS + 原生文件（推荐）** | 启动时把沙盒里的用户文件全部读进内存；`readJSON`/`writeJSONAtomic` 同步读写内存；写入按请求成批经桥落盘，落盘后才响应 | lib 零改动；数据不受 WebKit 清理存储的影响（`storage.persist()` 返回 false [spike §3.6]）；目录结构和 Mac 的 `data/profiles` 一致，方便排查 | 要写原生存储代码；启动时多一次读 |
| S-B IndexedDB 做持久层 | 同 S-A，只是落到 IndexedDB | 不用写原生存储 | 系统可能清理；整页刷新前没提交完的事务可能丢；文件看不见，没法排查 |
| S-C localStorage | — | 最简单 | 容量上限在 5 MB 量级（待验证），而 `ielts.json` 可能超过 10 MB [盘点 §5.1]；同步写会阻塞；系统可能清理 |
| S-D 全面改成 async | 改 74 处 `readJSON`/`writeJSONAtomic` 调用和 20 多个 load/save 包装 | 最正统 | 改动面最大，违背「不大幅重构」 |

### 5.2 Overlay VFS 的规则（`ios/runtime/vfs.js`）

- 虚拟根是 `/nce`。`/nce/data/**` 分两层：
  - base：`content.pack` 里的内容分片，只读。
  - overlay：原生持久化的用户数据。
- 读时 overlay 优先；写时只写 overlay（内存），并标记为 dirty。
- 只有 `/nce/data/` 下的路径会落盘。
  - `*.tmp.<pid>.<n>`（`store.js:30` 的临时文件）只存在于内存里；`renameSync` 改成正式文件名时，才记一次正式文件的写。
  - `*.corrupt.*`（`store.js:20-21`）照常落盘，方便排查。
- 目录：
  - `mkdirSync` 只记在内存里。`profile.js:53` 每次调用 `file()` 都会 mkdir，但不会产生落盘操作。
  - 目录改名（`profile.js:102` 移入 `.trash`）在内存里做前缀改名，同时记一条 rename 落盘操作。
  - `readdirSync` 返回排好序的子项；目录不存在时抛 ENOENT（`lib/ielts.js:84-92` 靠它忽略 `local/` 目录）。
- 启动时 overlay 来自 `GET /__native/fs/pack`，原生会排除 `.trash/`、`*.tmp.*`、`*.corrupt.*`。

### 5.3 写入链路与可靠性

```mermaid
sequenceDiagram
  participant P as 页面（feat-*.js）
  participant L as local-api
  participant H as routes + lib
  participant V as VFS
  participant B as 原生 StorageBridge
  P->>L: fetch POST /api/grade
  L->>H: 分发（先 setTimeout 0，让页面有机会刷新）
  H->>V: readJSON(progress)，然后 writeJSONAtomic(progress)
  V-->>V: tmp→rename 合并成一次正式写，标记 dirty
  H-->>L: res.json(result)
  L->>B: fs.commit {batchId, ops:[write data/profiles/default/progress.json]}
  B->>B: 串行队列：写同目录临时文件，再原子替换
  B-->>L: ok
  L-->>P: Response 200
```

1. **合批**：一次请求结束时，把这次产生的 dirty 合成一个 `fs.commit` 批次。同一文件多次写只保留最后的内容；rename 保持原来的顺序。
2. **原生写入**：所有 overlay 读写都在**同一个串行队列**上执行。每个写先写同目录的临时文件再原子替换（`Data.write(options: .atomic)` 或 `FileManager.replaceItemAt`，官方 API）；rename 用 `moveItem`。写入包在 `beginBackgroundTask` 里，退到后台时不会被挂起打断（官方 API）。
3. **先落盘再响应**：local-api 等到原生回复 ok，才把响应交给页面，最多等 2 s。失败或超时的处理：
   - 内存里保留新值。
   - 批次进入重试队列，按 1、2、4…最多 30 s 退避重试。
   - 页面顶部提示「学习记录暂时没存到手机存储，正在重试，请先别强制退出 App」。
   - App 信息页显示错误原因。
   - **一条写不成不影响其他文件**：原生跳过失败的操作和依赖它的后续操作，其余照常落盘，再把没执行的几条回报给 JS（§8.4「部分提交」）。JS 只把这几条放回队列重试，提示保持到它们写成为止。
4. **原子性**：单个文件是原子的，和 `store.js:27-33` 一致。一次请求写多个文件时（例如对话判分要写 dialogues、activity、client-ids），在同一批次里依次替换；如果恰好在批次中间崩溃，可能只落了一部分。这和 Node 服务现状一样（也是逐个文件写），不做多文件事务。
5. **强杀窗口**：响应返回前数据已经落盘，所以用户「已经看到结果」的操作不会丢。只有在原生正在写入时被杀，才可能丢最后一批，窗口是毫秒级。
6. **整页刷新的顺序保证**：切换档案（`public/profile.js:42-45`）和导入备份（`feat-backup.js:137`）之后会整页刷新。新页面读 overlay 也走同一个串行队列，排在之前所有写之后；再加上「先落盘再响应」，刷新前的写一定已经落盘。
7. **启动安全阀**：overlay 装载失败（读错误、pack 损坏）时，runtime 进入 fatal 状态，**不执行 `ensureInit`，也不接受任何 `/api` 请求**。否则 `profile.js:32-42` 会把「读不到」当成首次启动，写出默认的 `profiles.json`，之后的保存会覆盖真实数据。只有原生在 pack 头里明确标记 `fresh: true`（overlay 目录不存在，即首次启动），才允许首启初始化。
8. **损坏文件**：`store.js:17-24` 的处理在 App 里同样生效：先另存一份 `.corrupt`，再返回默认值。
9. **前后台切换**：进后台后系统随时可能挂起或回收 App，iOS 不保证触发 `pagehide`，退避定时器也会停。所以：
   - 页面收到原生的 `background` 事件，或 `visibilitychange` 变为 hidden 时，取消退避等待、立即提交；收到 `foreground` 时如果还有没落盘的，再立即试一次。走正常的提交流程、等原生的结果，失败照常放回重试（不用 `flushOnUnload`，它不等结果）。
   - 两个信号会先后到，同一批只提交一次：同方向的还在提交就共用那一次；刚失败过、之后没有新的提交，就交给退避定时器。
   - 原生在 `sceneDidEnterBackground` 时先用 `beginBackgroundTask` 占住时间再通知页面：留 3 s 等页面把改动交过来，再等存储队列里已有的操作全部做完，然后结束（`StorageBackgroundTask`）。每个 `fs.commit` 自己的后台任务仍然保留。

### 5.4 多档案、回收站与 lesson-texts

- **多档案保留**，`lib/profile.js` 原样使用。启动时把所有档案一起装进内存（个人使用，数据量小）。
- **档案 id 怎么交给前端**：
  - id 来源是 localStorage 的 `nce-app:pid`。local-api 在 `profile/switch`、`create`、`remove` 成功后同步写入（`routes/profile.js:15-42`）。
  - `boot.js` 用它生成 `nce_pid`，供 `profile-store.js`、`offline-outbox.js` 读取。
  - ready 之后拿它和 `profiles.json` 里的 `current` 比较；不一致就修正，并整页刷新一次。这样即使 localStorage 被清掉也能自愈。
- **回收站**：删除档案时，目录在原生侧移到 `overlay/data/profiles/.trash/`，启动时不装载。App 信息页显示它占用的空间（以后可以加清理）。
- **lesson-texts**：`routes/lessontext.js` 写 `data/lesson-texts.json` 时会自动进 overlay。从那以后，overlay 里的版本会遮住包内的版本（D9）。

### 5.5 快照与恢复

- **每日快照**：原生每次启动、加载 WebView 之前，检查 `Documents/Snapshots/daily/YYYY-MM-DD/`。没有就复制一份 `overlay/data`（排除 `.trash` 和临时文件），保留 7 份。这对应 `lib/snapshot.js` 的语义 [盘点 §1.4]。
- **导入前快照**：local-api 在分发 `POST /api/backup/import`（覆盖和合并都是）之前调用 `fs.snapshot {reason:'pre-import'}`，保留最近 5 份。合并预览走另一个路径，不做快照。网页版用 `lib/snapshot.js` 的 `snapshotPreImport`，同样保留 5 份，放在 `data/backups/pre-import-*/`；由 `server.js` 交给 `routes/backup.js`，确定有东西要写时才做。
- **恢复**：App 信息页列出所有快照。点「恢复到此快照」后，原生先做一份 pre-restore 快照，再用选中的快照替换 `overlay/data`，最后 reload WebView。
  - **替换是一步完成的**：快照副本先改名成 `overlay/.restore-old-<uuid>`，再用 `renamex_np(RENAME_SWAP)` 和 `data` 交换，没有「`data` 不存在」的瞬间。卷不支持交换时退回分两次改名，失败就回滚。
  - **找回**：装载 overlay、提交、做快照、恢复之前都先检查。`data` 不存在（或只剩空目录和临时文件），而 `.restore-old-*` 里有用户文件，就把最后挪走的那份改名回 `data`；挪不回来就报错（页面进入 fatal），不返回 `fresh: true`。处理的是旧版 App 分两次改名时被杀、以及回滚失败的残留。
  - **收尾**：恢复成功后和每次启动时处理 `.restore-old-*`。先把回收站搬回 `data`（合并，同名的换名字，不覆盖），再逐字节核对其余文件是否都在某一份快照里；都在才删，不在就先另存成一份 `pre-restore` 快照再删。任何一步失败都保留原目录，下次启动再试。
  - **超时**：`fs.snapshots.restore` 超过 300 s 没返回（`E_TIMEOUT`）时结果未知，原生随后仍可能恢复成功。页面提示用户退出 App 重新打开查看，不说「数据没有改动」，恢复按钮保持禁用。
  - **代价**：恢复到一份空快照，又恰好在收尾之前被杀，重启后看到的是恢复前的数据，需要再恢复一次。
- `Documents` 开启 `UIFileSharingEnabled` 和 `LSSupportsOpeningDocumentsInPlace`（官方 Info.plist 键），快照和导出的备份在「文件」App 里可以看到，也能 AirDrop 到 Mac。

### 5.6 容量与性能

- **用户数据**：每个档案正常是几 MB；极端情况下 `ielts.json` 超过 10 MB [盘点 §5.1]。全部放在内存里，JS 字符串按 UTF-16 存，约占文件大小的 2 倍。
- **整文件重写**：和 Node 一样，每次都重写整个文件（`store.js:31` 带缩进）。`ielts.json` 变大后，一次提交要传几 MB，经桥传输加原生写入预计几十 ms（待真机验证）。如果真成了瓶颈，可以让桥上传紧凑 JSON、由原生格式化，这不在 MVP 里。
- **无上限的数组**（`progress.attempts` 等 [盘点 §5.1]）：App 端不另加上限，和网页版保持一致。每年增长约 2–3 MB，可以接受。

### 5.7 Web 存储里的数据

localStorage 里的 UI 镜像、outbox、草稿和各种设置（[盘点 §5.2]）由前端照旧使用，只当缓存。

在杀进程、覆盖安装之后，WKWebView 的 localStorage 和 IndexedDB 都还在 [spike §3.6]，但系统不承诺不清理。写作草稿之类在极端情况下可能丢失，这点可以接受；L8 会把草稿纳入备份。

---

## 6. 内容数据与资源打包

### 6.1 分片在什么时候合并

| 方案 | 说明 | 结论 |
|---|---|---|
| **启动时由原 lib 合并（推荐）** | stage 只把约 315 个原始分片原样装进 pack；启动时 `data.js:40-65`、`ielts.js:84-176` 这些加载器照常 readdir 加读取 | lib 零改动；合并结果和网页版天然一致。总字节数不变，多一些小文件的解析开销，可以忽略 |
| 打包时预合并成几个大 JSON | 由 stage 合并 | 要改 lib 的读取路径，或者再加一层兼容；而且容易和网页版的合并逻辑分叉。不推荐 |

### 6.2 `content.pack` 的内容

**内容分片**（白名单，依据 [盘点 §4.1]）：
- `data/` 下的分片目录：`questions/`、`lessons/`、`articles/`、`transforms/`、`dialogues/`。
- `data/` 下的单个文件：`questions.json`、`lessons.json`、`meta.json`、`official/passages.json`、`global-vocab.json`、`global-vocab-eg.json`、`word-enrich.json`、`word-lexicon*.json`、`reference/cambridge-grammar.json`、`lesson-texts.json`。
- 雅思目录 `data/ielts/` 下：`vocab/`、`writing/`、`speaking/`、`listening/`、`reading/`、`knowledge/` 六个分片目录，以及 `plan.json`、`rubrics.json`。

合计约 10.5 MB。

**代码**：`lib/`、`routes/`、`answer-match.js`，约 0.6 MB。

**永远不打包**：
- `data/profiles/`、`data/backups/`、`.env`
- `data/lesson-texts-cn/`、`data/word-enrich-manual*.json`、`data/reference/nce-vocab-b*.json`

**默认不打包**：`data/ielts/local/`（私有资料，版权原因；需要时加 `--include-ielts-local`，D11）。

### 6.3 `scripts/ios-stage.js` 的职责（T3）

1. **数据校验**：调用 `scripts/validate.js` 的 `validate()`（`server.js:11` 已经这样引用）。有 errors 就以退出码 1 结束，让 Xcode 构建失败；warnings 只打印。
2. **LFS 检查**：读 `public/audio/nce/*.mp3` 每个文件的前 64 字节。如果是 `version https://git-lfs` 开头的指针文件就失败，并提示先 `git lfs pull`（和 `app.js:2195` 的判断依据相同）。
3. **隐私检查**：把 `data/` 的顶层条目按白名单、黑名单分类。出现没归类的条目就失败，并提示去归类。报告里要断言没有任何 `profiles/`、`backups/` 下的路径。
4. **模块收集与静态扫描**：
   - require 闭包检查（§4.4）。
   - 扫描 `fs.<方法>`、`process.<属性>`，只要不在 shim 支持的范围内就失败。这样以后改 lib 时，App 不会悄悄坏掉。
5. **生成产物**：写出 `ios/build/app/content.pack`（§8.2）和 `pack-report.json`（文件数、字节数、sha1、buildId）。
6. **拷贝运行时**：把 `ios/runtime/*.js` 拷到 `ios/build/app/runtime/`，并生成 `userscripts.json`。
7. **导出接口**：`buildPack(options)` 和 `stage(options)` 给测试复用（§8.3）。

### 6.4 原声、发音与前端代码

- `public/` 整个目录作为 folder reference 打进 App，目录结构不变，所以 URL 路径和 Bundle 里的路径一一对应 [spike §2.1]。这和项目约定「禁止改动 mp3」不冲突，Xcode 只是读取 [调研 §4]。
- MP3 由 scheme handler 处理 Range：
  - 支持 `bytes=a-b`、`bytes=a-`、`bytes=-n`，返回 206；越界返回 416。
  - 用 FileHandle 按 256 KB 分块读，内存占用不随文件大小增长。
  - spike 实测 17 个媒体请求全部是 206，拖动和播到末尾都正常 [spike §3.2、§5-1]。
- `public/sw.js`、`manifest.json`、离线包会一起打进去。它们在 App 里用不上，但也不影响，体积可以忽略。

### 6.5 体积与安装

- App 约 600 MB：原声 552 MB、发音 20 MB、前端 1.4 MB、离线包 2.6 MB [盘点 §4.3]，加上 pack 11 MB 和可执行文件。Xcode 直装没有找到官方上限；App Store Connect 的上限是未压缩 4 GB [调研 §4]，不构成限制。
- 通过 Xcode 用 USB 安装。第一次安装要传整个包；之后是否增量传输待真机验证。iPhone 至少要留 2 GB 空间（App 加快照加余量）。

### 6.6 内容怎么更新

内容更新跟着重新构建和安装走：改了 `data/` 或 lib 之后，重新 stage、Run 一次即可。用户数据在 overlay 里，和代码版本无关；lib 兼容旧数据格式的方式和 Node 服务一样。

---

## 7. 逐模块的离线方案

### 7.1 盘点里的 10 个模块（[盘点 §8]）

| # | 模块 | 端点 | 迁移方式 | 复用什么 | 要改或新增的文件 | 难点 |
|---|---|---|---|---|---|---|
| ① | 本地 API 层 | 115 个（2 个死端点照样能跑） | routes 原样跑在 mini-express 上，靠 fetch 拦截分发 | `routes/*.js`、`lib/vocabtest.js` | 新增 `ios/runtime/mini-express.js`、`local-api.js`、`boot.js`；server.js 改为 `routes/core.js`（T1） | Express 语义：重复的 query 变数组、HEAD、挂载顺序、错误兜底（§4.6），靠对拍保证 |
| ② | 存储层 | 约 85 个端点读写用户数据 | `store.js`、`profile.js` 原样使用，`fs` shim → VFS → 原生 | store、profile | 新增 `vfs.js`、`node-shims.js`、`StorageBridge.swift`、`OverlayStore.swift` | 同步接口配异步落盘的可靠性（§5.3） |
| ③ | 内容数据加载 | 所有读内容的端点 | 原始分片装进 pack，启动时由 lib 合并 | data.js 和全部加载器 | 新增 `scripts/ios-stage.js`、`pack-format.js` | 启动耗时（§12.2） |
| ④ | 纯逻辑 lib | — | 原样 require | A 类、B 类全部 | 无 | require 时的副作用和顺序（§4.5） |
| ⑤ | 判分、复习、词典、雅思 | #5、34、36-40、43、52、58-64、86-117 | 随 ④ 一起原样运行 | grade、answer-match、transform-util、各种 srs、wordlookup、ielts 系列 | 无 | 防作弊在本地会失效：答案随内容进了 App，个人自用可以接受（[盘点 §9-12]）。打乱选项的逻辑仍然执行（`data.js:80-91`） |
| ⑥ | 用户数据迁移 | #10-12 | 原样使用，补上 exams，导入前自动快照 | backup.js | `routes/backup.js`、`feat-backup.js`（T2） | 导入是覆盖式；两端分别更新时会分叉（§10） |
| ⑦ | 原生壳 | — | Swift + WKWebView + `app://` | spike 的 AppSchemeHandler 和 WebViewController | `ios/NCE/App/*` | Range、权限、下载、内容进程崩溃恢复（都已在 spike 里实现 [spike §2.4、§6]） |
| ⑧ | 前端适配 | — | 注入脚本提供环境（onLine、cookie、识别），public/ 只收起 PWA 卡片 | 现有的降级逻辑 | `pwa.js`、`feat-plan.js`、`feat-ielts.js`、`app.js`、`sw.js`（T2） | 41 处 onLine 判断统一当作在线（§3.3） |
| ⑨ | 写作 AI | #98、99 | MVP 关闭：env 为空，`config()` 返回 `enabled:false`（`lib/ielts-ai.js:39-50`），前端自动隐藏 | `routes/ielts-ai.js`、`lib/ielts-ai.js` 原样 | MVP 无；L4 新增 AIBridge | key 的安全（§7.3.4） |
| ⑩ | 运维类能力 | — | 快照改由原生做；校验挪到 stage 阶段 | snapshot.js 的语义 | `SnapshotManager.swift`、`ios-stage.js` | 恢复入口（§5.5） |

### 7.2 需要特别处理的端点

除下表外，其余端点都是「原样运行、行为一致」。

| 端点 | 现状依据 | App 里怎么处理 |
|---|---|---|
| GET `/api/backup/export` | 用 `res.setHeader` 和 `res.send` 返回附件（`backup.js:41-51`） | mini-express 支持。前端把结果转成 Blob 后用 `<a download>` 保存（`feat-backup.js:82-93`），原生用 WKDownload 写到 `Documents/Exports/`，再弹出分享面板。如果立即 revokeObjectURL 导致下载失败，boot 里把 revoke 延迟 60 s 执行（T0 验证，R16） |
| POST `/api/backup/import` | 整键覆盖（`backup.js:54-71`） | 分发前先做导入前快照；先落盘再响应，然后 `feat-backup.js:137` 刷新页面 |
| POST `/api/profile/create`、`switch`、`remove`、`rename` | mkdir、rename 到 .trash，然后整页刷新（`lib/profile.js:57-105`；`public/profile.js:42-86`） | VFS 支持目录改名；local-api 的后置钩子同步 pid（§5.4） |
| POST `/api/lesson-text/:b/:l` | 写共享的 `data/lesson-texts.json`（[盘点 §5.1]） | 写进 overlay，从此遮住包内版本（D9） |
| GET/POST `/api/comprehension/*`、`/api/ielts/vocab-check` | 答案存在进程内存的 Map 里（`routes/comprehension.js:13-15`、`routes/ielts.js:248`） | 一样存在 JS 内存里。页面刷新或内容进程重建就丢失，和 Node 服务重启一样；前端已经能处理「诊断过期」（`feat-ielts.js:134-136`） |
| GET `/api/ielts/ai/status`、POST `/api/ielts/writing/:id/ai-review` | 看环境变量（`routes/ielts-ai.js:20-30,43`） | MVP：status 返回 `enabled:false`，前端隐藏批改按钮，或只显示已有结果（`feat-ielts.js:881-900`） |
| 生成 uuid 的端点（理解训练、写作和口语提交、听力和阅读交卷、模考、外部成绩） | `crypto.randomUUID()` [盘点 §1.4] | shim 转给 `globalThis.crypto.randomUUID()` |
| HEAD `/api/dialogue/stats` | 对话页用它探测服务（`feat-dialogue.js:207-208`） | HEAD 自动走 GET 路由，不返回 body |
| 带 clientId 去重的端点（activity、对话、口语） | `lib/client-dedupe.js` | 原样运行。App 里请求不会失败，outbox 实际上不会排队 |
| 启动任务：快照、校验 | `server.js:211-222` | 快照由原生在启动时做；校验在 stage 时做，有错误就构建失败 |

### 7.3 需要原生能力或联网的功能

#### 7.3.1 必须联网的功能，在 App 里怎么表现

| 功能 | App 里的表现 |
|---|---|
| 写作 AI 批改 | MVP 关闭，见 7.3.4 |
| 浏览器的云端语音识别 | 用原生本机识别取代，见 7.3.2 |
| Chrome 本机识别语言包下载（`local-asr.js:133-161`） | 不需要：polyfill 的 `install()` 在本机可识别时直接返回 true |
| 云端 TTS 声音 | iOS 上没有这种情况：spike 里的声音 `localService` 全为 true [spike §3.3]，待真机验证 |

#### 7.3.2 离线语音识别

**为什么必须走原生**：
- WKWebView 里的 `webkitSpeechRecognition` 有一个已知问题（WebKit bug 239816）：构造器存在，但不能用 [调研 §3.4]。
- 模拟器上返回的 "Test" 是 mock 识别器的结果 [spike §3.4]。
- 即使真机上能用，它是否联网也不确定。

所以 App 里一律用原生的 `SFSpeechRecognizer`，并设 `requiresOnDeviceRecognition = true`（只有 `supportsOnDeviceRecognition` 为 true 时才有效 [调研 §5.1]）。不允许退回到苹果的服务端识别，和口语页「录音不上传」的设计一致（`ielts-speaking-ui.js:370-371`）。

**和现有代码的兼容方式（这些文件都不用改）**：

| 现有调用方 | 它依赖什么 | polyfill 怎么满足 |
|---|---|---|
| `local-asr.js:31,37` | `SR.available` 和 `SR.install` 存在时，`supported` 为 true | 提供 `available({langs, processLocally, quality})`：本机可识别时返回 `'available'`，否则返回 `'unavailable'`；提供 `install()`：可识别时直接返回 true，不可识别时报错并给出设置指引（具体菜单路径待真机验证） |
| `local-asr.js:93-102` 的 `applyTo` | 写入 `rec.processLocally = true` 后能读回 true | 普通的可读写属性 |
| `feat-dialogue.js:397-399,430-506` | `localAsrReady()` 为 true 时走本机识别；非连续模式下 `onresult` 取 `ev.results[0][0].transcript` | 非连续模式：静音约 1.2 s 或调用 `stop()` 后发出最终结果，然后发 `end` |
| `feat-dialogue.js:413-425` 的 `applyPhrases` | `'phrases' in rec`，并且存在 `window.SpeechRecognitionPhrase` | 提供 `SpeechRecognitionPhrase` 类和 `phrases` 属性，映射到 `SFSpeechRecognitionRequest.contextualStrings`（官方 API），boost 忽略 |
| `ielts-speaking-ui.js:498-631` | `continuous` 和 `interimResults`；每次结果事件里重建整个 `results` 列表（`:567-579`）；同一个实例 `end` 之后会再次 `start()`（`:630`）；能设置 `quality`；`aborted`、`no-speech` 事件之后要有 `end` | 一段识别在内部保持为一条结果（先是中间结果，最后变成最终结果）。连续模式下，一段识别结束后在内部接着开新的一段，并在列表末尾追加新结果；只有 stop、abort 或出错时才发 `end`；允许重复 `start()` |
| 错误码文案（`feat-dialogue.js:381-389`、`ielts-speaking-ui.js:411-422`） | Web Speech 标准错误码 | 原生错误统一映射成 `not-allowed`、`no-speech`、`audio-capture`、`aborted`、`language-not-supported`；具体的原生错误码对照待真机验证 |

识别实例的状态机：

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> starting: start()
  starting --> listening: 原生已开始（发 start、audiostart）
  starting --> ended: 权限被拒或不支持（先发 error 再发 end）
  listening --> listening: 中间结果（result，isFinal=false）
  listening --> listening: 连续模式下一段结束，内部接着开新的一段
  listening --> finalizing: stop()，或非连续模式下静音超时
  finalizing --> ended: 发最终结果，然后 end
  listening --> ended: abort()（error:aborted，然后 end）
  listening --> ended: 出错（error:code，然后 end）
  ended --> starting: 同一个实例再次 start()
```

**麦克风采集有两个方案（P0 决定用哪个）**：

| 方案 | 做法 | 优点 | 风险 |
|---|---|---|---|
| **S1 原生采集（MVP 默认）** | 原生用 `AVAudioEngine` 在输入节点上取音频，喂给 `SFSpeechAudioBufferRecognitionRequest`；识别时把音频会话切到 `.playAndRecord`，结束后切回 `.playback` | 标准做法，延迟低 | 口语页会**同时**用页面的 getUserMedia 录音（`ielts-speaking-ui.js:264,284`）和识别（`:504-505`），两边同时占用麦克风可能冲突（待真机验证，R1）；切换音频会话可能影响 `<audio>` 和 TTS |
| S2 页面采集（后备，L2） | polyfill 自己调用 getUserMedia，用 AudioWorklet 把音频转成 16 kHz PCM，分块 base64 后发给原生，原生把数据追加到同一个识别请求里 | 麦克风只有页面一个使用者，可以和 MediaRecorder 共用；前端不用改 | JS 代码多一些；每秒约 10 条消息；WebKit 采集后的采样率转换 |

#### 7.3.3 TTS 与录音

- **TTS**：
  - MVP 用 WebView 自带的 `speechSynthesis`。spike 里有 25 个本机英文声音，`speak` 能触发 start 和 end 事件 [spike §3.3]。
  - `app.js:72-116` 的选声逻辑原样可用。注意：所有声音的 `default` 都是 true，现有逻辑不依赖这个字段，没问题。
  - 雅思听力完全靠 TTS（`ielts-listening-ui.js:2`），真机上要重点验证三件事：飞行模式下的声音列表、静音开关打开时能不能出声、用户下载的增强声音是否可见。
  - 如果真机不满足，做 L1：`tts-polyfill.js` 替换 `speechSynthesis`，提供 `speak`、`cancel`、`pause`、`resume`、`getVoices`、`voiceschanged`，以及 utterance 的 start、end、error、boundary 事件；原生用 `AVSpeechSynthesizer`，声音列表取自 `AVSpeechSynthesisVoice.speechVoices()`（官方 API）；语速映射公式实现时再调。页面代码不用改。
- **录音**：
  - 用 `MediaRecorder`。spike 在 mock 设备上录出了 `audio/mp4; codecs=mp4a.40.2`，数据不为空 [spike §3.5]。
  - 现有代码会读 `recorder.mimeType` 做兜底（`ielts-speaking-ui.js:303`、`feat-dialogue.js:546`），录音只存在内存里，和网页版一致。
  - 权限：`WKUIDelegate` 的媒体权限回调直接返回 grant（spike 已实现）；Info.plist 写上麦克风和语音识别两项用途说明，缺了 App 会直接崩溃 [spike §6-11]。

#### 7.3.4 写作 AI 批改（需要 D4）

| 方案 | 做法 | 安全上的取舍 | 推荐 |
|---|---|---|---|
| **A MVP 关闭** | env 为空，status 返回 `enabled:false`；从 Mac 导进来的历史批改结果照常显示 | 没有风险 | **MVP 推荐** |
| B 用户自己填 key，存 Keychain，由原生直连 | App 信息页里填 key；`@anthropic-ai/sdk` 的 shim 把 `beta.messages.create(params)` 转成桥调用 `ai.messages`；原生用 URLSession 请求 `https://api.anthropic.com/v1/messages`，加上 key、版本和 beta 头（`params.betas` 转成请求头，`lib/ielts-ai.js:142-152`）；联网状态由原生判断 | key 只在 Keychain 里（ThisDeviceOnly），永远不进 JS 或 WebView；只允许访问这一个 host；保留每日上限（lib 原有逻辑）。风险：设备被越狱或丢失时 key 可能泄露，建议给这个 App 单独开一个设定了消费上限的 key。SDK 的 beta 参数怎么映射成 HTTP 头，实现前要核实 | L4 |
| C 经 Mac 或自建服务中转 | 手机请求中转服务，key 留在服务端 | 手机上没有 key | 不推荐：要求 Mac 在线，复杂度高 |
| D key 放在 JS 或 localStorage，浏览器直连 | SDK 浏览器模式 | key 暴露给 WebView 和备份；官方 SDK 默认禁止浏览器直连 [盘点 §8-⑨] | 不推荐 |

App 里 AI 未开启时的文案由 T2 改成「App 内未开启 AI 批改，只能查看以前的结果」（`feat-ielts.js:900`）。

#### 7.3.5 通知、导出导入、剪贴板

- **每日提醒**：WKWebView 里没有 `Notification` [spike §3.8]。MVP 在 App 里隐藏提醒卡（T2）；L3（已实现）改用原生的 `UNUserNotificationCenter`：
  - **排期**：本地通知触发时不运行页面代码，所以从今天起每天排一条一次性通知，共 60 天（系统上限 64 条）。今天已达标或已过点时不排今天那条。最后一条的正文说明提醒到此暂停、打开 App 会继续。
  - **重排时机**：App 启动、回到前台、跨天或改时间、学习数据写入成功、改提醒设置，由 `ios/runtime/reminder.js` 触发；原生只增删有变化的几条。切换档案、导入备份之后页面会整页刷新，等同启动。
  - **达标口径**：`pwa.js` 的 `isTodayMet`，与网页版提醒共用；读不到进度时照常提醒。
  - **多档案**：只按当前档案的设置和进度走；当前档案没开提醒，就撤掉之前档案排的。
  - **时区**：触发条件只有月、日、时、分，不带时区，按所在地时间触发。
  - **正文**：固定写在原生，不接受页面传入，不含档案名和成绩。
- **导出**：WKDownload 写到 `Documents/Exports/`，再弹 `UIActivityViewController`，可以 AirDrop 或存到「文件」（T0）。
- **导入**：`<input type=file accept="application/json,.json">` 会调起「文件」选择器（待真机验证），然后用 FileReader 读成文本，不受 Blob 问题影响 [spike §6-1]。
- **剪贴板**：`navigator.clipboard` 可用 [spike §3.8]。

---

## 8. 数据模型与接口契约

### 8.1 原生存储的目录布局

```
Application Support/NCE/
  overlay/                       VFS 的持久层，相对路径和仓库里的 data/ 一致
    data/profiles/profiles.json
    data/profiles/<id>/{progress,srs,plan,exams,vocab,words,ui,ielts,transforms,activity,
                        listen-vocab,read-vocab,global-vocab,dialogues,client-ids}.json
    data/profiles/.trash/<id>-<ts>/
    data/lesson-texts.json       只有用户在 App 里编辑过才会有
    .restore-old-<uuid>/         恢复快照换下来的旧 data，平时没有；可能是唯一一份真实数据，核对后才删（§5.5）
    .restore-staging-<uuid>/     恢复用的快照副本、核对过可删的旧目录，平时没有；随时可以清理
Documents/                       「文件」App 可见
  Snapshots/daily/YYYY-MM-DD/data/…          保留 7 份
  Snapshots/pre-import-YYYYMMDD-HHMMSS/…     保留 5 份
  Snapshots/pre-restore-YYYYMMDD-HHMMSS/…    保留 3 份
  Exports/nce-backup-YYYYMMDD[-n].json
  Logs/app-YYYYMMDD.log                       保留 7 天
  selftest/<phase>.json                       只在 -selftest 时生成
```

和现有模型的关系：每个档案下的 15 个文件和 Mac 的 `data/profiles/<id>/` 一一对应 [盘点 §5.1]，字段结构完全由原样运行的 lib 决定，App 不引入任何新的数据结构。

### 8.2 pack 格式（`ios/runtime/pack-format.js`；原生的 `PackWriter.swift` 必须字节兼容）

```
偏移 0        8 字节   ASCII "NCEPACK1"
偏移 8        4 字节   uint32 大端：manifest 的字节数 M
偏移 12       M 字节   manifest（UTF-8 JSON）
偏移 12+M     ……      payload：各条目的 UTF-8 原文首尾相接
```

```json
{
  "format": "nce-pack/1",
  "kind": "app",
  "buildId": "16a9a93+dirty.20261216T103000",
  "fresh": null,
  "root": "/nce",
  "entries": [
    { "path": "lib/data.js", "kind": "module", "offset": 0, "length": 3567, "sha1": "…" },
    { "path": "data/questions/xxx.json", "kind": "content", "offset": 3567, "length": 20480, "sha1": "…" }
  ],
  "excluded": ["lib/word-pick.js"],
  "stats": { "modules": 66, "contentFiles": 315, "bytes": 11200000 }
}
```

- app 包：`kind` 为 `"app"`，`path` 是仓库相对路径。
- overlay 包：`kind` 为 `"overlay"`，`path` 相对 overlay 根（形如 `data/profiles/default/progress.json`）；`fresh` 为布尔值，true 表示首次启动；`sha1`、`excluded` 可以省略。
- `offset` 从 payload 起点算，单位是字节。

`userscripts.json`：

```json
{
  "always": ["runtime/bridge-client.js", "runtime/pack-format.js", "runtime/cjs-loader.js", "runtime/vfs.js",
             "runtime/node-shims.js", "runtime/mini-express.js", "runtime/local-api.js", "runtime/boot.js",
             "runtime/speech-polyfill.js", "runtime/app-panel.js", "runtime/reminder.js"],
  "selftest": ["runtime/selftest.js"]
}
```

### 8.3 JS 接口契约（并行开发时以此为准）

每个文件都是 UMD：浏览器里挂到 `window.__NCE_APP_LIB__.<名字>`，Node 里通过 `module.exports` 导出。下面只给签名，不是实现。

```js
// pack-format.js（T3）
encode(entries /* [{path, kind, text}] */, meta /* {kind, buildId, fresh, root, excluded} */) → Uint8Array
decode(buffer /* ArrayBuffer 或 Uint8Array */) → { manifest, files /* Map<path, text> */, kinds /* Map<path, kind> */ }

// scripts/ios-stage.js（T3，Node 导出）
buildPack({ repoRoot, includeIeltsLocal = false, validate = true }) → { manifest, buffer, files, report }
stage({ out, ...buildPackOptions }) → report

// vfs.js（T4）
createVfs({ root = '/nce', persistPrefix = 'data/' }) → vfs
vfs.mountBase(files /* Map<relPath, text> */)
vfs.mountOverlay(files, { fresh })
vfs.readFile(absPath) → string                 // 不存在时抛 ENOENT
vfs.writeFile(absPath, text)
vfs.rename(fromAbs, toAbs)                     // 文件或目录
vfs.copyFile(fromAbs, toAbs)
vfs.exists(absPath) → boolean                  // 文件或目录
vfs.mkdir(absPath, { recursive })
vfs.readdir(absPath) → string[]                // 已排序；ENOENT 或 ENOTDIR
vfs.takeBatch() → null | { batchId, ops: [{op:'write', path, text} | {op:'rename', from, to}] }
vfs.restoreBatch(batch)                        // 失败的批次回到 dirty
vfs.stats() → { files, bytes, dirtyCount }

// node-shims.js（T4）
createNodeShims({ vfs, env, log }) → { fs, path, crypto, process, anthropicSdk }

// cjs-loader.js（T4）
createLoader({ root, sources /* Map<relPath, text> */, builtins /* {name: exports} */, globals /* {process} */ })
  → { require(id, fromDir = root), has(relPath), cache }

// mini-express.js（T5）
express() / express.Router() / express.json() / express.static()   // 后两个返回透传中间件
createDispatcher({ prefix: '/api', routers, bodyLimit: 10 * 1024 * 1024, timeoutMs })
  .handle({ method, url, headers, bodyText }) → Promise<{ status, headers, bodyText }>

// local-api.js（T5）
createLocalApi({ loader, vfs, bridge, hooks: { beforeDispatch(req), afterDispatch(req, res) } })
  → { init(): Promise<void>, dispatch(req): Promise<res>, routes(): [{ method, path, file }] }

// bridge-client.js（T5）
createBridge(window) → { available, call(op, args, { timeoutMs }) → Promise, post(op, args),
                         on(channel, handler), _emit(channel, payload) }
```

`window.__NCE_APP__` 的形状（boot.js 创建，T8 的 app-panel 和 selftest 只读）：

```js
{
  platform: 'ios',
  profileId: 'default',
  state: 'booting',                 // 'booting' | 'ready' | 'degraded'（落盘失败重试中）| 'fatal'
  ready: Promise,                   // fatal 时 reject
  error: null,                      // { message, stack }
  version: { app: '1.0 (1)', pack: '<buildId>', ios: '26.x' },
  bridge: { call, post, on, _emit },
  makingSound(),                     // 页面此刻有没有在出声（<audio>、new Audio()、TTS）；now-playing.js 提供，原生停用音频会话前来问
  metrics: {
    bootStart, packLoaded, overlayLoaded, ready,          // performance.now()
    requests: [/* 最近 200 条 { method, path, status, ms } */],
    pendingCommits, lastCommitError
  },
  reminder: { getState, sync, requestPermission, openSettings, onChange }   // L3：ios/runtime/reminder.js 挂上，提醒卡用
}
```

### 8.4 原生桥协议

**JS 调原生**：`window.webkit.messageHandlers.nce.postMessage({ op, args })`，返回 Promise（`WKScriptMessageHandlerWithReply`，spike 验证过双向可用 [spike §5-3]）。
- 成功时原生调用 `reply(result, nil)`。
- 失败时调用 `reply(nil, "<CODE>: <中文说明>")`，bridge-client 把它转成带 `code` 的 Error。
- 原生只接受来自主 frame、来源为 `app://localhost` 的消息。

| op | 参数 | 成功返回 | 错误码 | 负责 |
|---|---|---|---|---|
| `env.info` | — | `{ appVersion, build, iosVersion, model, launchCount, selftest }` | — | T0 |
| `log` | `{ level, msg, ctx? }` | 不等回复 | — | T0 |
| `logs.export` | — | `{ shared }`（弹分享面板） | `E_IO` | T0 |
| `selftest.report` | `{ phase, result }` | `{ path }` | `E_IO` | T0 |
| `fs.commit` | `{ batchId, ops, partial? }` | `{ batchId, bytes, failed?: [{ index, code, message }] }`（`failed` 只在 `partial: true` 且有操作没执行时出现，见下面「部分提交」） | `E_BAD_ARGS`、`E_PATH`、`E_IO`、`E_NO_SPACE` | T6 |
| `fs.snapshot` | `{ reason: 'pre-import' 或 'manual' }` | `{ id, path }` | `E_IO` | T6 |
| `fs.snapshots.list` | — | `{ items: [{ id, kind, createdAt, bytes }] }` | — | T6 |
| `fs.snapshots.restore` | `{ id }` | `{ restored: true }`，随后原生 reload WebView | `E_NOT_FOUND`、`E_IO` | T6 |
| `fs.stats` | — | `{ overlayBytes, files, trashBytes, snapshotBytes }` | — | T6 |
| `speech.availability` | `{ lang }` | `{ status: 'available' 或 'unavailable', authorized, reason? }` | — | T7 |
| `speech.start` | `{ sessionId, lang, continuous, interimResults, contextualStrings? }` | `{ started: true }`；等权限期间被取消时 `{ started: false }` | `E_BUSY`：暂时不能开始，可重试（上一个 start 还在等权限、App 在后台、音频会话被占用、识别器暂时不可用）；`E_DENIED`：没有权限；`E_UNSUPPORTED`：这台设备不能离线识别这种语言；`E_IO`：麦克风启动失败 | T7 |
| `speech.stop`、`speech.abort` | `{ sessionId }` | `{}` | — | T7 |
| `notify.status` | — | `{ permission: 'granted'、'denied' 或 'default', banner }`；`banner` 为 false 表示系统设置里关了横幅。只读，不弹窗 | — | L3 |
| `notify.request` | — | 同 `notify.status`；没问过时弹系统权限框，用户选完才回复（原生不设超时，JS 传 `timeoutMs: 0`） | — | L3 |
| `notify.schedule` | `{ time: 'HH:MM', metDate?: 'YYYY-MM-DD' }`，`metDate` 是已达标、不用提醒的那一天 | `{ count, nextDate }`：系统里实际待发的条数和最近一条的日期；整体替换之前的排期 | `E_BAD_ARGS`、`E_DENIED`（没有通知权限）、`E_BUSY`（被更新的一次调用取代）、`E_IO` | L3 |
| `notify.cancel` | — | `{}`，撤掉全部提醒 | — | L3 |
| `notify.settings` | — | `{ opened }`，打开系统设置里本 App 的通知页 | `E_IO` | L3 |
| `notify.tapped` | — | `{ tapped }`：App 是不是被点提醒打开的，读一次就清掉 | — | L3 |
| （路由层，任意 op） | — | — | `E_UNKNOWN_OP`：op 不在白名单里，消息不会交给模块处理 | T0 |
| （路由层，任意 op） | — | — | `E_FORBIDDEN`：消息不是来自主 frame 的 `app://localhost` | T0 |
| （接口桩的 op） | — | — | `E_TODO`：接口桩，对应任务还没实现，消息形如 `E_TODO: TODO(T6)：fs.commit 尚未实现`；只给接口桩用 | T0 |
| （路由层，任意 op） | — | — | `E_TIMEOUT`：op 超过看门狗时长还没回复，路由代为回复，之后迟到的回复被忽略。默认 30 s；模块用 `replyTimeout(for:)` 按 op 覆盖：`fs.*` 120 s、`fs.snapshots.restore` 300 s，`log`、`logs.export`、`speech.start`、`speech.availability`、`notify.request` 不设超时。另外，模块没调 `reply` 就被释放时，路由回 `E_IO: 内部错误，操作未返回` | T0 |
| `fs.commit` | — | — | `E_RESTORED`：快照刚恢复、页面重新加载之前，原生拒绝旧页面的写入；local-api 收到后停止提交，不重试、不进 degraded（旧版原生回 `E_IO` + 消息前缀「快照刚恢复」，local-api 仍兼容） | T6 |

**部分提交（`fs.commit` 的 `partial: true`）**：
- 某条操作执行失败时，原生跳过它，继续执行其余操作。涉及路径和没执行的操作相同、或互为上下级目录的后续操作也不执行，保证同一路径的写入和改名不乱序。
- 没执行的操作按批次里的下标列在 `failed` 里，`code` 是失败原因（依赖项取它所依赖那条的 `code`）。local-api 把它们按原顺序放回队列，和新改动合并后重试。
- 仍然整批报错的情况：有路径不合法（`E_PATH`，整批未执行）、快照刚恢复（`E_RESTORED`）、一条都没执行成（`code` 取第一条的，单条批次遇到 `E_NO_SPACE` 就是这种）。
- 新旧混用：请求不带 `partial`（旧页面）时，原生停在失败的那条、整批报错，和原来一样；旧版原生忽略 `partial`，遇错同样整批报错，local-api 整批放回。`failed` 格式看不懂时，local-api 按整批没落盘处理。
- 为什么不由 JS 拆开逐条重发：整批报错时 JS 不知道哪些已经执行，只能从头重放。已执行的目录改名如果源目录后来又有了新写入，重放会用新目录替换掉已搬走的旧目录。

**原生调 JS（事件）**：`webView.callAsyncJavaScript("window.__NCE_APP__.bridge._emit(channel, payload)", arguments:…, in: .page)`（官方 API，iOS 14+）。参数走 arguments 传递，不拼接字符串。

| channel | payload |
|---|---|
| `speech` | `{ sessionId, type: 'start'、'audiostart'、'speechstart'、'result'、'speechend'、'audioend'、'error' 或 'end', results?: [{ transcript, confidence, isFinal }], error?, message? }` |
| `app` | `{ type: 'foreground'、'background' 或 'memoryWarning' }` |
| `notify` | `{ type: 'active'（回到前台）、'timechange'（跨天、改时间、换时区）、'fired'（App 在前台时到点弹出）或 'tapped'（点了提醒，随后用 notify.tapped 取走） }` |
| `audio` | `{ type: 'interruption-began' }`、`{ type: 'interruption-ended', shouldResume }` 或 `{ type: 'output-lost' }`（耳机、蓝牙等外接输出断开）。由 `AudioEventsBridge` 推送，没有对应的 op；`now-playing.js` 据此恢复或暂停课文原声（L7） |

**路径校验（原生侧）**：
- 只允许 `data/` 开头的相对路径。
- 禁止 `..`、绝对路径、反斜杠和控制字符。
- 长度不超过 256。

**原生 scheme 路由**：`GET /__native/fs/pack` 返回 `NCEPACK1` 格式的 overlay 包，响应头 `X-NCE-Overlay` 的值是 `fresh` 或 `existing`（T6）。

### 8.5 本地 API 和 Node 服务的行为差异

| 方面 | 网页版（Node） | App |
|---|---|---|
| 端点和响应 | 117 个 | 相同（同一份 routes），对拍保证一致 |
| `nce_pid` | 每个响应都带 Set-Cookie | boot 在 document start 提供 |
| 写入语义 | 同步写盘之后响应 | 原生确认落盘之后响应；超过 2 s 先响应，并在后台重试 |
| 进程内状态（理解训练题、词汇诊断、AI 并发标记） | 服务重启就丢 | 页面刷新或内容进程重建就丢 |
| 每日快照 | `snapshot.js`，每 6 小时检查一次 | 原生每次启动检查 |
| 启动校验 | 每次启动都跑（`server.js:217`） | 构建时跑，有错误就构建失败 |
| AI 批改 | 看环境变量 | MVP 关闭 |
| 导入 | 覆盖 | 覆盖，外加导入前快照 |
| ETag/304 | 有 | 没有 |

---

## 9. 关键流程

### 9.1 运行时状态机

```mermaid
stateDiagram-v2
  [*] --> booting: document start
  booting --> ready: pack 与 overlay 装载完成，init 成功
  booting --> fatal: 装载或 init 失败（不做任何写入，显示错误遮罩和「重试」）
  ready --> degraded: fs.commit 失败或超时
  degraded --> ready: 重试成功
  fatal --> booting: 用户点「重试」（location.reload）
```

fatal 状态下，排队的和之后的 `/api` 请求一律以 `TypeError('Failed to fetch')` 结束，页面走现有的失败分支。遮罩显示错误信息和 buildId，并提示「数据仍在手机里，可以去 App 信息页导出日志」。

### 9.2 切换档案

1. 页面发 `POST /api/profile/switch {id}`。
2. `lib/profile.switchTo` 写 `profiles.json`。
3. `fs.commit` 收到 ok 之后，后置钩子写 `localStorage['nce-app:pid'] = id`。
4. 返回响应，`public/profile.js:44` 刷新页面。
5. 新页面 boot 时 `pid = id`，读到的 overlay pack 里已经是新的 `profiles.json`，进入 ready。

### 9.3 导入备份

1. `feat-backup.js` 读文件，发 `POST /api/backup/merge-preview`，显示每个模块会新增、更新多少条。预览不写文件、不做快照。
2. 用户点「合并」（发 `POST /api/backup/import`，带 `mode: 'merge'`），或者点「用备份覆盖」并再次确认（不带 `mode`）。
3. 前置钩子调用 `fs.snapshot pre-import`。
4. `backup.js` 写入：覆盖时写备份里的数据；合并时写合并后的数据，没有变化的键不写。
5. `fs.commit` 收到 ok。
6. 返回响应，1.5 s 后刷新页面。
7. 如果导错了：App 信息页 → 快照 → 恢复到 pre-import。

### 9.4 导出备份

1. `feat-backup.js:82` 发 `GET /api/backup/export`。
2. 页面把结果转成 Blob，通过 `<a download>` 触发下载。
3. 原生 `decidePolicyFor` 返回 `.download`，WKDownload 写到 `Documents/Exports/`。
4. 原生弹出分享面板。

---

## 10. 数据迁移

### 10.1 MVP：导出和导入备份文件

**前置：先把备份补齐（T2，需要 D10）**：

`routes/backup.js:13` 的 KEYS 加上 `exams`。`backup/info` 和 `feat-backup.js` 的数据概览里增加「测验次数」。备份格式的 version 仍然是 1：
- 旧备份里没有 exams，导入时不会动 `exams.json`。
- 新备份导入到旧代码时，多出来的键会被跳过（`backup.js:61-62` 只遍历 KEYS）。

`client-ids` 故意不放进备份：它只是去重缓存，不是学习数据。App 里的 outbox 不会排队，也不需要它。

**从 Mac 迁到 iPhone**：
1. Mac 上把 T2 合入后重启服务。打开网页版「数据备份」，导出 `nce-backup-YYYYMMDD.json`。
2. 用 AirDrop 传到 iPhone（存到「文件」），或者用 iCloud 云盘。
3. iPhone 上在 App 里打开「数据备份」→「导入备份」，选中文件，确认覆盖。App 会自动做导入前快照，然后刷新页面。
4. 有多个档案时，一次迁一个：Mac 上切到某个档案导出 → App 里新建同名档案、切过去 → 导入。档案要手动建；备份里带了档案名和图标（L5 起），只用来在合并前提醒是不是选错了档案。

**从 iPhone 迁回 Mac**：App 里导出，在分享面板里 AirDrop 到 Mac，再在网页版导入。

**使用约定**：两台设备都学过时用合并（§10.2）。覆盖只用于「把这台设备恢复成备份里的样子」。导错了可以用快照回退。

### 10.2 第二期：合并导入（L5）

- [x] 已实现 2026-12-17

实现：纯函数模块 `lib/backup-merge.js`（网页版和 App 共用）；写入时的统计规则抽到 `lib/study-rules.js`，路由和合并调用同一个函数。测试是 `scripts/test-backup-merge.js`（随机场景、随机坏数据、定点用例，`--perf` 测耗时）和 `scripts/test-backup.js`（走真实接口）。

**接口**

| 接口 | 行为 |
|---|---|
| `POST /api/backup/import`，不带 `mode` | 覆盖，和以前完全一样 |
| `POST /api/backup/import`，`mode: 'merge'` | 先和当前数据合并，再逐键写入；没有变化的键不写，全都没有变化时也不做快照（网页版）。响应比覆盖多 `mode` 和 `modules`（每个模块的新增、更新、挤掉条数） |
| `POST /api/backup/merge-preview` | 只返回 `modules`、备份和当前档案的名字，不写文件 |

- `mode` 写错返回 400，不会当成覆盖。
- 预览用单独的路径：页面已经更新、服务还没重启时，旧服务会忽略不认识的参数、直接覆盖；换成新路径只会得到 404，页面提示重启服务。App 对导入接口的每次请求都会先做快照，预览也不该占用那 5 份。
- 当前档案里结构已经坏掉的模块不参与合并，文件不动。
- 导出的备份带 `profile: { name, emoji }`（可选，`version` 仍是 1，旧代码会忽略）。合并时名字和当前档案不同就提示并要求确认；旧备份没有这个字段，提示用户自己确认。

**所有学习记录的规则都满足**：两边的记录都在（条数上限除外）；同一份备份合并几次结果都一样；A 合并 B 和 B 合并 A 结果一样。平局按内容比较决定，不看谁是当前设备。

**各模块的规则**（逐个文件核对过读写代码；「改」表示和原来的草稿不同）

| 键 | 规则 | 和草稿比 |
|---|---|---|
| progress | `attempts` 取并集，按时间排序；同一条按整条内容认，内容相同的多条按份数取较大。`perQuestion`、`wrong` 由合并后的明细重放 | 改：草稿按 (id, ts, response) 去重。没有条数上限 |
| transforms | 同上，`perStep` 重算 | 细化 |
| dialogues | `attempts` 取并集；`completed` 的 `count`、`best` 取较大，`last`、`ts` 取较新 | 一致 |
| srs | 整条取**最近一次复习**的那边；`reps`、`lapses` 取较大，`addedAt` 取较早。没复习过的排在复习过的后面 | **改**：草稿取 `reps` 大的，会把另一台刚答错的丢掉 |
| words | `states` 的 `level` 取 `ts` 较新的；默写对错次数取较大；`extras` 跟着同一个词较新的那边 | 改：草稿整条取新的，默写次数会倒退 |
| vocab | `stars` 按小写去空格的单词取并集；各自的先后都保留，冲突时按字母序 | 细化（两个方向顺序也一致） |
| activity | `log` 取并集，相同内容按份数取较大，留最近 3000 条 | **改**：草稿按 (ts, source, correct) 去重，理解训练一次写下的 5 条相同记录会变成 1 条 |
| exams、三类词汇量测试 | 按整条内容取并集；词汇量测试各留最近 50 次，测验不设上限 | 改：草稿只按 ts 去重 |
| ielts 各记录数组 | 按 id 取并集，先过滤不合法的记录再合并，上限不变。作文两边不同时取有 AI 批改、批改较新的；模考取出了分的，其次做完部分多的，再次更新晚的；合并后进行中的最多留一套 | 细化：作文和模考提交后还会变 |
| ielts `vocabChecks` | 没有 id，按整条内容取并集 | 改 |
| ielts `manualDone`、`aiUsage` | 每天的打勾取并集；AI 次数每天取较大 | 一致 |
| ielts `knowledge` | `readAt` 取较早，最好成绩取正确率高的，次数取较大 | **改**：草稿取 ts 较新的，实际没有 ts 字段 |
| ielts `profile`（备考设置） | 保留当前设备的；当前设备从没开启过备考时用备份里的 | **改**：草稿以导入方为准，会覆盖这台设备的考试日期 |
| plan | 保留当前设备的，缺的项用备份补 | **改**：同上 |
| ui | 逐个键判断，见下 | **改**：草稿整个以导入方为准 |

`ui` 的键：
- **跟着人走**：已学课程、已掌握课程取并集；打卡日期取并集，同一课取较早的；听写最好成绩取较大；最近一次听写按时间取新的。
- **属于设备**（当前设备有就不动，没有才用备份的）：最近学习课、听写断点（按课补齐）、对话书签、单词子页、查词典的册别和搜索历史、新手引导。

**容易出错的地方**

1. **最近一次复习的时间**：条目里没有这个字段，但可以精确反推。答对时 `dueAt = 复习时间 + STEPS[step] 天`，答错时 `step = 0`、`dueAt = 复习时间 + 10 分钟`，反过来减掉就是复习时间（`lib/study-rules.js` 的 `lastReviewAt`）。改表的约束见第 9 条。
2. **统计比明细多**：刷题和句型转换的明细现在没有上限，正常数据里统计和明细相等。万一不等（以后加了上限，或来自更早的版本），差额取两边较大的加回去，统计不会倒退；另一台还留着、比自己最早一条还早的明细先从差额里扣掉，不会算两遍。
3. **只有总数、没有明细的累计值**（对话完成次数、默写对错次数、复习次数、知识库小测次数）：取较大值。两边分开做的次数分不清是不是同一批，相加会让重复合并翻倍。代价是可能少算。
4. **日期和时区**：练习记录存的是毫秒时间戳，哪一天由看的那台设备按自己的时区算，连续天数、每日达标都是现算的，不存，合并不用处理。两台设备时区不同时，半夜前后的记录可能算在不同的一天，两边显示的连续天数会差一天。打卡日期、外部任务打勾这类存成文本的日期原样保留。
5. **写到一半失败**：和覆盖一样逐键写、停在失败处。重复合并不会变，所以排除问题后再合并一次就能补齐。网页版失败那次的快照目录改名加 `-unfinished`、不参与清理，重试几次都不会挤掉合并前的数据，导入成功后恢复原名。App 的快照由原生按 5 份清理，没有这个保护；页面在没有变化时不给「合并」按钮，不会白占份数。
6. **活动日志的 3000 条上限**：两台设备各有一份，合并后仍只留最近 3000 条，能往回看的天数变短；背单词很多、又很少刷题时，历史最长连续天数可能变小。合并预览会写明挤掉多少条。需要的话把 `lib/activity.js` 的 `MAX` 调大。
7. **两台各有一套没做完的模考**：接口和页面都按「进行中的最多一套」设计，所以合并后只留一套：做完部分多的，一样多时留最近还在做的。其余用 `abandonMock` 放弃，只改状态，做完的部分和作答都在。放弃时间用那套自己的最后更新时间，不取当前时间，结果才能和方向无关、重复合并不变。预览里会说明。三台以上设备时，先合并哪两台可能影响留下哪一套。
8. **同一套模考在两台上都往下做了**：整套取一份（规则见上表），不按部分拼，因为各部分按顺序做，拼出来的状态和总分对不上。没取的那份里做完的部分，成绩和作文仍在听力、阅读、写作、口语各自的记录里；只有阅读的逐题作答不单独存，会丢。
9. **复习间隔表不能直接改**：第 1 条的反推依赖 `STEPS`、`LAPSE_DELAY`，改表会让已有条目全部推错。`lib/study-rules.js` 里写了改法，`test-backup-merge` 有一条用例盯着。

**删除和重置不会同步**：取消收藏、取消「已掌握」、取消打勾、删除剑雅成绩、重置刷题进度，数据里都不留痕迹，合并时分不清「这台删了」和「那台新加的」，所以一律加回来，宁可多、不可丢。预览里写明了这一点。

删除标记（L5.1，没做）的评估：
- 要在 5 处删除操作里各记一条「什么、什么时候删的」，并给收藏和「已掌握」补上加入时间，合并时比较先后；旧数据没有时间，第一次合并仍会加回来。
- 重置进度只要记一个时间，合并时丢掉它之前的记录。但误点一次重置就会把另一台的历史也清掉，要先想清楚怎么确认。
- 改动涉及 4 个路由和前端，数据格式也要加字段。先看用户会不会真的遇到再做。

**耗时**：每台 2.2 万条刷题、7200 条句型转换、7200 条对话、3800 个单词、180 篇作文（半年的量，备份 4.2 MB），Node 里合并约 0.14 秒。手机上没有实测，预计在 1 秒以内。导入接口的请求体上限是 10 MB，备份超过时要先调大。

### 10.3 自动同步：不做

现有的 outbox 加 clientId 机制，模型是「多个客户端写同一个服务端」[盘点 §9-7]。要做自动同步，就得让 App 在局域网里把 Mac 服务当作主节点推送、拉取并合并，复杂度高、收益有限。L5 已经有了合并能力，需要时再评估。

---

## 11. 工程、构建与签名

### 11.1 工程生成：xcodegen 的取舍（需要 D6）

| 方案 | 优点 | 缺点 |
|---|---|---|
| **xcodegen（推荐）** | 工程由一份可读、可 diff 的 `project.yml` 描述，生成的 `.xcodeproj` 不入库；spike 第一次生成和构建就成功了 [spike §2.1] | 多一个 Homebrew 外部工具（`brew install xcodegen`）。它不是 npm 依赖，也不进 App 和网页版 |
| 把 `.xcodeproj` 直接入库 | 不需要外部工具 | pbxproj 噪声大、难合并，几个 agent 并行改时极易冲突 |
| Tuist、Swift Package | — | Tuist 更重；Swift Package 不能产出 iOS App [spike §2.1] |

### 11.2 `project.yml` 要点（T0）

- 单个目标 `NCE`（iOS app），部署目标 iOS 17.0（根据 D3 调整），只支持 iPhone、只支持竖屏，Swift 5 语言模式。
- 资源：
  - `../public` 作为 folder reference，进 Bundle 的 `public/`。
  - `build/app` 作为 folder reference，设 `optional: true`，进 Bundle 的 `app/`。
- `preBuildScripts` 运行 `node ../scripts/ios-stage.js --out build/app`：
  - 脚本里要补 PATH，加上 `/opt/homebrew/bin`、`/usr/local/bin`。
  - 目标设置 `ENABLE_USER_SCRIPT_SANDBOXING = NO`，否则 Xcode 会限制脚本访问仓库文件。
- Info.plist：
  - `NSMicrophoneUsageDescription`、`NSSpeechRecognitionUsageDescription`
  - `UIBackgroundModes: [audio]`
  - `UIFileSharingEnabled`、`LSSupportsOpeningDocumentsInPlace`
  - `UILaunchScreen`、Scene 配置（同 spike 的 `project.yml`）
- Debug 构建打开 `isInspectable`（iOS 16.4+），可以用 Mac 的 Safari 调试 [spike §2.4]。
- 测试目标 `NCETests`（单元测试），T6 往里加测试。
- Bundle ID 和显示名按 D11。签名默认是自动签名，在 Xcode 里选 Team；模拟器构建用 `CODE_SIGNING_ALLOWED=NO`。

### 11.3 构建命令

```bash
brew install xcodegen                 # 一次性：安装工程生成工具
git lfs install && git lfs pull       # 一次性：拉原声 MP3（约 550 MB）
npm run ios:stage                     # 校验数据，生成 ios/build/app/（content.pack 等）
npm run ios:gen                       # 由 ios/project.yml 生成 ios/NCE.xcodeproj（会覆盖已生成的工程）
npm run ios:build:sim                 # 模拟器构建、安装、启动（不签名）
npm run ios:test:sim                  # 模拟器一键自测（T8）
# 真机：用 Xcode 打开 ios/NCE.xcodeproj → 选 Team → 选 iPhone → Run
```

### 11.4 签名：免费账号和付费账号（需要 D2）

| 项 | 免费 Apple ID（Personal Team） | 付费 Developer Program |
|---|---|---|
| 费用 | 0 | US$99/年 [调研 §2.1] |
| 描述文件有效期 | 7 天，到期后 App 打不开，要用 Mac 重新 Run | 约 1 年（论坛说法） |
| 数量限制 | 最多 3 台设备、3 个 App；每 7 天最多 10 个 App ID | 官方页面没写 |
| TestFlight | 没有 | 有（构建 90 天有效，未核对） |
| 本项目用到的能力（麦克风、语音识别、文件） | 只需要 Info.plist 说明，理论上可以（[调研 §2.1]，待真机验证） | 可以 |

**安装步骤（两种账号相同，只是选的 Team 不同）**：
1. Xcode → Settings → Accounts，登录 Apple ID。
2. `npm run ios:gen`，打开工程。在 Signing & Capabilities 里选 Team，把 Bundle Identifier 改成唯一的值，勾选 Automatically manage signing。
3. iPhone 第一次用 USB 连接 Mac，点「信任这台电脑」。在「设置 → 隐私与安全性 → 开发者模式」里打开开发者模式并重启（[调研 §2.2]，官方原文没读到）。
4. 选中这台 iPhone，点 Run。免费账号第一次需要在「设置 → 通用 → VPN 与设备管理」里信任开发者（[调研 §2.3]，未核对）。
5. 免费账号每 7 天要重新 Run 一次。过期后用同一个 Bundle ID 重装，沙盒里的数据通常会保留（待真机验证）。

**推荐**：P0 和开发阶段用免费账号。备考期间开始日常依赖之前，换成付费账号。理由：如果在外地、手边没有 Mac 时过期，App 就打不开了，这和「断网也能用」的目标直接冲突。

---

## 12. 安全与性能

### 12.1 安全

- **网络**：`WKContentRuleList` 永久拦截网页层的所有 `^https?://` 请求（spike 用过这条规则 [spike §2.4]）。MVP 里 App 自己也不发起任何网络请求，ATS 不放开。
- **原生桥**：
  - 只在 page world 注册一个名为 `nce` 的 handler。
  - 校验 `frameInfo.isMainFrame` 和 `securityOrigin`（scheme 必须是 app，host 必须是 localhost）。
  - op 走白名单，参数校验类型，路径按 §8.4 校验。
- **scheme handler**：只能读 Bundle 里的 `public/` 和 `app/` 两个根目录，有 `..` 逃逸检查（spike 已实现）。
- **输入校验**：路由层原有的校验全部保留（例如 `routes/ielts.js:67-79`、`routes/ielts-ai.js:44-50`）；请求体的上限和 strict 解析和 `server.js:17` 一致。
- **数据保护**：沙盒文件默认受 Data Protection 保护；Application Support 和 Documents 会进入 iCloud 或 Finder 的设备备份（通用知识）。
- **隐私**：stage 用白名单，保证 `data/profiles`、`data/backups`、`.env` 不会进包。私有雅思资料默认也不打包。
- **防作弊**：答案会随内容进 App，个人自用可以接受；选项照样会打乱（`data.js:80-91`）。
- **并发与幂等**：
  - JS 单线程，同步处理函数天然串行；原生写入只有一个串行队列。
  - outbox 的 clientId 去重照常生效。
  - `fs.commit` 每次覆盖整个文件，重放多少次结果都一样。
- **AI key（L4）**：见 §7.3.4。

### 12.2 性能（下面都是估算，待真机验证）

| 启动阶段 | 估计 | 依据 |
|---|---|---|
| 从 Bundle 读 11 MB 的 content.pack 并解码 | 30–80 ms | spike 里 123 KB 的 fetch 耗时 2 ms [spike §3.7] |
| 加载并执行约 13.5k 行模块代码 | 30–80 ms | — |
| `data.js` 的 reload（解析 JSON、建索引） | 150–400 ms | Mac 上实测约 120 ms [盘点 §4.2]。雅思内容和 word-enrich 是首次用到时才加载（`ielts.js:175-184`、`word-detail.js:17`） |
| runtime 就绪 | 约 0.3–0.6 s | 目标 ≤ 1 s |

- **主线程**：接口在主线程上同步执行。词典检索、到期复习、计划视图在 Mac 上是毫秒到几十毫秒级（没有逐个测过）。真机如果超过 100 ms，做 L6：把 runtime 挪进 Worker，由主线程转发落盘请求（Worker 里拿不到 `webkit.messageHandlers`）。
- **内存**：内容在堆里约 14 MB [盘点 §4.2]，加上 VFS 里的字符串（约 2 ×（10.5 MB + 用户数据）），合计约 40–60 MB。
- **音频**：按 Range 分块读，不会把整个文件读进内存。
- **对话页的超时**：对话页对接口的超时是 1.5 s（`feat-dialogue.js:140`）。如果启动特别慢，第一个请求会超时，退回离线包（功能照样能用）。自测会监控启动耗时（R4）。

---

## 13. 方案对比与取舍汇总

| 决策点 | 选了什么 | 放弃了什么，为什么 | 详见 |
|---|---|---|---|
| 拦截层 | 页面内替换 fetch | 原生 handler 收不到 Blob 请求体；Swift 重写要维护两份；nodejs-mobile 没调研且属于原生依赖 | §3.2 |
| 服务端逻辑 | 原样运行 lib 和 routes | 改成 UMD 要改 40 多个文件；拼接打包等于引入打包工具 | §4.1 |
| 存储 | 内存 VFS + 原生文件 | IndexedDB 和 localStorage 可能被系统清理，容量也不稳；全面 async 改动最大 | §5.1 |
| 合并时机 | 启动时由 lib 合并 | 预合并要改 lib，还会和网页版分叉 | §6.1 |
| 音频 | 全量打进 Bundle | 按课下载要联网，Cache API 在 App 里不可用；On-Demand Resources 依赖 App Store 或 TestFlight 托管 | §6.4 |
| 前端分叉 | 环境适配加 ≤ 5 处展示分支 | 两套前端维护成本翻倍 | §3.3 |
| 语音识别 | 原生 on-device 加同接口 polyfill | WebView 自带的识别不可用；采集方式等 P0 结论 | §7.3.2 |
| TTS | WebView 自带，原生留作后备 | 一开始就写原生不划算 | §7.3.3 |
| AI | MVP 关闭 | key 放 JS 不安全；中转太复杂 | §7.3.4 |
| 数据迁移 | 备份覆盖加快照 | 自动同步复杂度高 | §10 |
| 工程 | xcodegen | 手维护 pbxproj 冲突多 | §11.1 |
| 签名 | 先免费、再付费 | 7 天过期不适合长期依赖 | §11.4 |

---

## 14. 任务拆分（多个 agent 并行）

### 14.1 依赖关系

```mermaid
flowchart LR
  D["用户拍板 D1-D11"] --> P0["P0 真机探针（可选）"]
  D --> T0["T0 工程骨架与接口桩"]
  D --> T1["T1 抽出 routes/core.js"]
  D --> T2["T2 网页侧：备份补齐与 App 展示收敛"]
  T0 --> T3["T3 stage 脚本与 pack"]
  T0 --> T4["T4 VFS、shim、加载器"]
  T0 --> T5["T5 mini-express、local-api、boot"]
  T0 --> T6["T6 原生存储与快照"]
  T0 --> T7["T7 语音识别桥与 polyfill"]
  P0 -. 结论 .-> T7
  T3 -. 集成验收 .-> T5
  T4 -. 集成验收 .-> T5
  T1 -. 对拍 .-> T5
  T3 --> T8["T8 自测、App 信息页、模拟器自动化"]
  T5 --> T8
  T6 --> T8
  T2 --> T9["T9 集成、真机验收、文档"]
  T7 --> T9
  T8 --> T9
```

- 第 0 波（马上就能开始）：T0、T1、T2 并行。
- 第 1 波（T0 合入之后）：T3、T4、T5、T6、T7 并行。T5 开发期按 §8.3 的契约用假实现，集成验收要等 T3、T4 合入。
- 第 2 波：T8。第 3 波：T9。P0 只要 D2、D3 定了就可以做，结论要在 T7 定稿之前出来。

### 14.2 文件归属（互不重叠）

| 任务 | 独占的文件 |
|---|---|
| T0 | `ios/project.yml`、`ios/README.md`（T9 会再补充）、`ios/NCE/App/*.swift`、`ios/NCE/Bridge/{BridgeModule,BridgeRouter,SelftestBridge}.swift`、`ios/NCE/Resources/`、`ios/NCETests/`（空目标）、`package.json`（只加 scripts）、`.gitignore`。另外创建**桩文件**，之后由各任务接手：`ios/NCE/Bridge/{StorageBridge,SpeechBridge}.swift`、`ios/NCE/Storage/*.swift`、`ios/runtime/*.js`、`scripts/{ios-stage,ios-sim-test,test-ios-pack,test-app-vfs,test-app-runtime,test-speech-polyfill,test-backup}.js` |
| T1 | `server.js`、`routes/core.js` |
| T2 | `routes/backup.js`、`public/js/feat-backup.js`、`public/js/pwa.js`、`public/js/feat-plan.js`、`public/js/feat-ielts.js`、`public/app.js`、`public/sw.js`、`scripts/test-backup.js` |
| T3 | `scripts/ios-stage.js`、`ios/runtime/pack-format.js`、`scripts/test-ios-pack.js` |
| T4 | `ios/runtime/vfs.js`、`ios/runtime/node-shims.js`、`ios/runtime/cjs-loader.js`、`scripts/test-app-vfs.js` |
| T5 | `ios/runtime/mini-express.js`、`ios/runtime/local-api.js`、`ios/runtime/boot.js`、`ios/runtime/bridge-client.js`、`scripts/test-app-runtime.js` |
| T6 | `ios/NCE/Bridge/StorageBridge.swift`、`ios/NCE/Storage/{OverlayStore,SnapshotManager,PackWriter}.swift`、`ios/NCETests/StorageTests.swift` |
| T7 | `ios/NCE/Bridge/SpeechBridge.swift`、`ios/runtime/speech-polyfill.js`、`scripts/test-speech-polyfill.js` |
| T8 | `ios/runtime/selftest.js`、`ios/runtime/app-panel.js`、`scripts/ios-sim-test.js`（接手 T0 的 build-only 版） |
| T9 | `docs/ios-app-guide.md`、`docs/changes/2026-12-xx-iPhone离线App.md`、`ios/README.md`（补充）；验收中发现的问题，以独立的 fix 提交改到对应文件，在 T9 记录里列清楚 |

**提交约定**：每个任务拆成多个小提交，遵循 Conventional Commits，说明用中文，正文写清验证情况。例如：
- `refactor(server): 核心接口抽到 routes/core.js`
- `feat(ios): 本地 API 分发与 fetch 拦截`
- `test(ios): 本地 API 与 Express 对拍`

### 14.3 任务卡

#### P0 真机探针（可选，需要 D8）

- **目标**：在用户自己的 iPhone 上验证 8 个设备相关的未知项，决定三件事：T7 用 S1 还是 S2；L1 要不要进 MVP；cookie 用哪种方案。
- **文件**：在仓库外的 spike 工程上加探测项（目录见文首）。结果写进 `docs/research/ios-webview-spike-20261216.md`，新增一节「§9 真机结果」。
- **依赖**：D2（至少有免费 Apple ID）、D3；需要用户在场，连接 iPhone 并打开开发者模式。
- **验证项**：
  1. `webkitSpeechRecognition` 的真实表现。
  2. `SFSpeechRecognizer(en-US).supportsOnDeviceRecognition`，以及飞行模式下能否识别。
  3. getUserMedia 加 MediaRecorder 和 AVAudioEngine 同时用麦克风。
  4. 飞行模式下 `getVoices()` 的列表、静音开关、增强声音。
  5. 大 MP3 的拖动和锁屏后的表现。
  6. `app://` 下 `document.cookie` 能否读写。
  7. 立即 revokeObjectURL 时 `<a download>` 是否还能下载。
  8. 用同一个 Bundle ID 重装后数据是否保留。
- **验收**：8 项都有结论（✅ 或 ❌，附现象、截图或日志），并写明对 T7 和 L1 的影响。
- **预估**：0.5–1 d。

#### T0 工程骨架与接口桩

- **目标**：能命令行复现构建出可在模拟器里运行的壳，App 能加载 `public/`（这时 `/api` 返回 501 JSON）；后续任务要用的文件、接口桩和 npm 命令全部就位。
- **依赖**：D2、D6、D11。
- **实现要点**：
  - 从 spike 移植 AppSchemeHandler（Range、206、416、分块读、取消安全、路径逃逸检查）和 WebViewController（权限回调、WKDownload、内容进程终止后 reload、isInspectable）。
  - 新增：
    - `UserScriptLoader`：读 `app/userscripts.json`，按顺序注入；带 `-selftest` 启动时额外注入 selftest 那组。
    - 永久启用 `WKContentRuleList`。
    - 下载完成后弹分享面板。
    - 导航策略：不是 `app://` 的导航一律取消并记日志。
    - `allowsBackForwardNavigationGestures`（hash 路由可以左滑返回）、安全区域适配、`allowsLinkPreview=false`。
    - Info.plist 各键。
    - BridgeRouter：按 op 前缀分发给 `BridgeModule`，回复格式和错误码按 §8.4。
    - `/__native/*` 路由注册接口。
    - `env.info`、`log`、`logs.export`、`selftest.report` 四个 op。
  - package.json 增加 9 条命令：`ios:stage`、`ios:gen`、`ios:build:sim`、`ios:test:sim`、`test:ios-pack`、`test:app-vfs`、`test:app-runtime`、`test:speech-polyfill`、`test:backup`。
  - `.gitignore` 增加 `ios/build/`、`ios/*.xcodeproj/`。
  - 各个桩文件只写导出签名，调用时抛「TODO(Tn)」；测试脚本的桩打印「未实现（Tn）」，以退出码 0 结束。
- **验收**：
  1. `npm run ios:gen && npm run ios:build:sim` 成功。
  2. 模拟器里首页能渲染，静态资源全部返回 200，`/api/*` 返回 501 JSON，没有 JS 错误。和 [spike §3.10] 的冒烟结果一致。
  3. 课文页的原声能播放、能拖动（206）。
  4. 在模拟器上用 Safari Web Inspector 验证并记到 `ios/README.md`：
     - `app://` 下 `document.cookie` 能否读写。
     - `feat-backup` 的导出（会立即 revoke）能否写到 `Documents/Exports` 并弹出分享面板。
  5. `npm run validate` 和现有的全部 `test:*` 照常通过。
- **预估**：1.5 d。

#### T1 服务端：抽出 routes/core.js

- **目标**：按 §4.7 抽出核心端点、挂载按文件名排序；网页版行为不变。
- **依赖**：D1。
- **验收**：
  1. `npm run validate` 和全部 `test:*` 通过。
  2. 启动服务后，对 8 个核心端点逐一和改动前比较响应（随机顺序的字段除外）。要覆盖：
     - `/api/questions` 的 `countOnly=1`、`random=1`、`limit`。
     - `/api/grade` 的 answers 不是数组时返回 400。
     - `/api/lesson/9/9` 返回 404 及其文案。
     - `/api/progress/reset`。
  3. 启动日志里「挂载功能路由」按文件名顺序输出。
- **预估**：0.5 d。

#### T2 网页侧：备份补齐与 App 展示收敛

- **目标**：按 §10.1 让备份包含 exams；按 §3.3 加上 App 模式的展示分支。
- **依赖**：D10。两个主题分开提交。
- **实现要点**：
  - `backup.js:13` 加上 exams，info 里加计数，`feat-backup.js` 的数据概览里加一项。
  - App 模式（`window.__NCE_APP__` 存在时）：
    - `pwa.js:1162-1167` 不自动挂离线下载卡。
    - `feat-plan.js:225-258` 不渲染提醒和安装卡。
    - `feat-ielts.js:900` 改文案。
    - `app.js:55-60` 加一行 iOS 声音设置的路径（菜单路径待真机核对）。
  - 按 `sw.js:12-16` 的规则把 `SW_VERSION` 加 1（这些文件都在预缓存列表里）。
- **验收**：
  1. 新增的 `npm run test:backup`：在临时档案下导出包含 exams；导入能写回 exams；导入旧格式备份时不会清空 exams；结束后清理临时档案，做法同 `scripts/test-ielts-api.js`。
  2. 全部 `test:*` 通过。
  3. 浏览器手动检查：备份页显示测验次数；网页版学习计划页的提醒卡、离线下载卡照常显示；A、B 两种离线场景行为不变（§15.4）。
- **预估**：0.5 d。

#### T3 stage 脚本与 pack 格式

- **目标**：按 §6.2–6.3 实现；pack 格式按 §8.2；导出 `buildPack()`。
- **依赖**：T0。
- **验收**：
  1. `npm run ios:stage` 生成 `ios/build/app/{content.pack, pack-report.json, userscripts.json, runtime/}`。报告里内容文件约 315 个，路径中没有 `profiles/`、`backups/`。
  2. `npm run test:ios-pack`：
     - 编码再解码结果一致（包括中文、emoji、空文件）。
     - 把一个 LFS 指针文件放进临时 public 副本，stage 应失败。
     - 在临时 lib 副本里加一处 `fs.statSync`，静态扫描应失败。
     - 在临时 data 副本里加一个没归类的顶层目录，应失败。
     - 生成一组字节向量文件，给 T6 的原生测试用。
- **预估**：1 d。

#### T4 VFS、Node shim 与 CommonJS 加载器

- **目标**：按 §4.3–4.5、§5.2 和 §8.3 的契约实现。
- **依赖**：T0。
- **验收**（`npm run test:app-vfs`，纯 Node 运行）：
  1. 用磁盘上的内容建 VFS，通过加载器 `require('lib/data.js')`：`getQuestions().length`、`getLessons().length` 和 Node 直接 require 的结果一致（当前是 1473 和 276）。
  2. 在空的 overlay（fresh）上 require `lib/profile.js`：批次里出现 `profiles.json` 的写。
  3. `store.writeJSONAtomic` 只产生正式文件的写，批次里没有 `.tmp`。
  4. `profile.create` 加 `remove`：批次里出现目录的 rename。
  5. 对不存在的目录调用 `readdirSync` 抛 ENOENT；`lib/ielts.js` 能正常忽略 `local/`。
  6. require 被排除的模块抛 `MODULE_NOT_FOUND`，`data.js` 照常 reload。
  7. 调用不支持的 `fs` 方法抛 `E_APP_UNSUPPORTED`。
  8. 循环 require 的行为和 Node 一致。
- **预估**：1.5 d。

#### T5 mini-express、local-api、fetch 拦截与启动编排

- **目标**：实现 §3.3 的环境适配、§4.6 的语义、§5.3 的「先落盘再响应」和启动安全阀、App 专属钩子（导入前快照、档案 pid）、请求排队和 AbortSignal、fatal 遮罩、错误转发到原生日志。
- **依赖**：T0。集成验收要等 T3、T4；核心端点的对拍要等 T1。
- **验收**：
  1. `npm run test:app-runtime`：
     - 把仓库内容复制到临时目录（不带 profiles），用子进程启动真实的 Express，数据目录是隔离的。
     - 同一进程里用 runtime（`buildPack` 加假桥）跑同一份请求语料。语料要覆盖 115 个在用端点，包括：400、404、413 错误；HEAD；重复的 query 参数；写后读；档案的增删切换；导出、导入。
     - 归一化后逐条比较，必须全部相同。归一化方式：去掉 id、ts、createdAt、exportedAt；选项数组和随机出题的结果按 id 排序。
  2. 同一个测试里还要验证：
     - 假桥的 commit 延迟 300 ms 时，写请求的响应晚于 commit 完成。
     - commit 失败时，响应仍然成功，重试队列不为空，`state === 'degraded'`。
     - overlay 装载失败时，所有 `/api` 请求都 reject，并且没有发生任何 commit。
  3. 模拟器上（用 T0 的命令）：首页 17 个启动接口都返回 200，顶栏统计显示真实数字；新建档案、切换后页面刷新，`nce_pid` 正确。
- **预估**：2.5 d。

#### T6 原生存储与快照

- **目标**：实现 §5、§8.1、§8.4 的存储部分，以及 `/__native/fs/pack`。
- **依赖**：T0；pack 的字节向量来自 T3（拿不到时先用 §8.2 自己构造）。
- **验收**：在模拟器上用 `xcodebuild test` 跑 `StorageTests`，覆盖：
  1. commit 之后文件内容一致；同一批次里的 rename 顺序正确。
  2. 拒绝非法路径（`..`、绝对路径、不是 `data/` 开头）。
  3. 目录不存在时 overlay pack 带 `fresh=true`，并能和 T3 的向量互相解码。
  4. 并发的写和读严格按 FIFO 执行。
  5. 每日快照保留 7 份；恢复前会自动做 pre-restore 快照；恢复后目录一致。
- **预估**：1.5 d。

#### T7 离线语音识别桥与 polyfill

- **目标**：按 §7.3.2 实现，采集方式按 P0 的结论选 S1 或 S2（没做 P0 时先用 S1）。
- **依赖**：T0；P0。
- **验收**：
  1. `npm run test:speech-polyfill`（Node 加假桥）：
     - `local-asr.js` 在 polyfill 下 `supported=true`，状态是 `'available'`。
     - 按 `feat-dialogue` 的用法（非连续模式）：收到一次最终结果后发 `end`。
     - 按 `ielts-speaking` 的用法（continuous 加 interim）：结果列表会累积；stop 后发 `end`；abort 时先发 `error:aborted` 再发 `end`。
     - 同一个实例可以重复 `start()`。
     - `phrases` 会映射到 `contextualStrings`。
  2. 真机验证放在 T9：飞行模式下对话「开口说」和口语实时转写都能用。
- **预估**：2.5 d。

#### T8 自测、App 信息页与模拟器自动化

- **目标**：按 §15.2 实现。App 信息页注册成「我的」组下的一个功能标签，显示：版本和 buildId、启动耗时和接口 P95、存储统计、待落盘和最近的错误、快照列表和恢复、语音识别状态、声音列表、导出日志。注册时机要在实现时核对 `NCE.registerFeature` 在 DOMContentLoaded 之后调用是否生效。
- **依赖**：T3、T5、T6。
- **验收**：
  1. 一条 `npm run ios:test:sim` 跑完整个流程：构建 → 安装 → write 阶段 → terminate → verify 阶段 → 写入后 0.5 s 内 `kill -9` 再 verify → 截图（首页、课文、对话、雅思）。最后输出 PASS/FAIL 汇总。
  2. 报告里包含启动耗时和接口 P95。
  3. 在模拟器的 App 信息页里能完成一次「恢复到快照」。
- **预估**：1.5 d。

#### T9 集成、真机验收与文档

- **目标**：在真机上装上带完整原声的包，按附录 A 在飞行模式下逐项验收；写使用指南和变更记录。
- **依赖**：全部。
- **验收**：
  1. 附录 A 全部通过（明确列出的联网功能除外）。
  2. 连续使用 3 天，数据没有异常。
  3. 网页版回归通过（§15.4）。
  4. `docs/ios-app-guide.md` 写清楚安装、更新、迁移、快照恢复和常见问题。
- 另外建议在用户确认后，更新根目录 `CLAUDE.md` 的「目录结构」和「常用命令」两节（加上 `ios/`）。
- **预估**：2 d。

#### 后续任务（不在 MVP 里，按需另开）

见 §2.3 的 L1–L9。每个都要另写任务卡，不要混进 MVP 的提交。

---

## 15. 测试与验收计划

### 15.1 Node 层（每次提交都能跑，不需要 Xcode）

| 命令 | 覆盖内容 | 负责 |
|---|---|---|
| `npm run test:ios-pack` | pack 编码和解码、stage 的各项检查 | T3 |
| `npm run test:app-vfs` | VFS 语义、shim、加载器、lib 原样加载 | T4 |
| `npm run test:app-runtime` | 115 个端点和 Express 对拍、落盘语义、启动安全阀 | T5 |
| `npm run test:speech-polyfill` | polyfill 和 local-asr、对话、口语三种用法的兼容 | T7 |
| `npm run test:backup` | 备份补齐 exams | T2 |
| 现有测试 | `validate`、`test:equiv`、`test:wordlookup`、`test:dialogue-offline`、`test:dialogue-sync`、`test:client-ts`、`test:answer-normalize`、`test:ielts`、`test:ielts-api`、`test:ielts-ai`、`test:ielts-reading`、`test:ielts-listening`、`test:ielts-knowledge`、`test:ielts-mock`、`test:ielts-external`、`test:ielts-weakness`（`package.json:10-26`），以及没注册成 npm 命令的 `node scripts/test-ielts-srs.js` | 每个任务合入前都要跑 |

### 15.2 模拟器自动化（`npm run ios:test:sim`，T8）

做法参考 [spike §2.3]：
1. 依次执行 `ios:stage`、`ios:gen`，然后 `xcodebuild` 构建（`CODE_SIGNING_ALLOWED=NO`）。
2. 用 `simctl` 选一台可用的 iPhone 模拟器，boot 后 install，再用 `simctl privacy grant microphone` 预授权麦克风。
3. 用 `-selftest -selftestPhase write` 启动。`selftest.js` 等 `__NCE_APP__.ready` 后依次执行：
   - 首页 17 个启动接口。
   - 每个模块走一遍主路径：刷题判分后查进度、测验、句型转换、理解训练、对话判分和完成、复习的加入/到期/判分、单词的评级和默写、生词本收藏、三类词汇量测试、雅思档案/写作/口语/听力/阅读/模考/知识库/外部成绩/弱项、备份导出和概览、档案新建/切换/删除、课文原文保存。
   - 原声播放并拖到 20 s，真人发音连播。
   - 统计 `getVoices()` 的数量并朗读一句。
   - 通过 `/api/ui-state` 写一个标记，供下一阶段校验持久化。
   - 统计 `console.error` 的条数。
   - 最后调用 `selftest.report`。
4. 脚本用 `simctl get_app_container` 读取报告并断言，然后 terminate，再用 `-selftestPhase verify` 启动，校验标记和各模块写入的数据都还在。
5. write 阶段写入后 0.5 s 内执行 `kill -9`，再跑一次 verify。
6. 截图；用 lsof 采样 WebContent 等进程，断言 socket 数为 0（[spike §3.9] 的做法）。
7. 语音识别不在自动化里测：模拟器上是 mock，而且 simctl 不能预授权语音识别。polyfill 的逻辑由 Node 测试覆盖。

### 15.3 真机验收

真机上在飞行模式下逐项走一遍附录 A。每项记录通过与否和现象，写进 T9 的变更记录。可靠性那几项（强杀、重启手机、覆盖安装、免费账号重签）必须做。

### 15.4 网页版回归

- 15.1 里现有的全部测试通过。
- 手动检查两种离线场景，确认行为和改动前一致：
  - 场景 A：服务在运行，断开外网，确认页面、对话、口语可用。
  - 场景 B：访问过之后停掉服务，确认靠 Service Worker 缓存能打开课程、雅思默认子页（参考最近的提交 `16a9a93`、`8b4e149`）。
- 只有 T1、T2 会改网页版的文件。T2 的 App 分支都用 `window.__NCE_APP__` 判断，网页版上这个值不存在，回归风险低。

---

## 16. 风险

| # | 风险 | 可能性 / 影响 | 缓解办法 | 负责 |
|---|---|---|---|---|
| R1 | 真机上 WebKit 的 getUserMedia 和原生 AVAudioEngine 同时用麦克风会冲突（口语页同时录音和转写） | 中 / 中 | P0 先验证；冲突就让 T7 改用 S2，前端不用改 | P0、T7 |
| R2 | 设备不支持 en-US 离线识别，或者离线模型没下载 | 低到中 / 中 | `available()` 返回不可用，界面退回打字或只录音；App 信息页给设置指引 | T7 |
| R3 | 真机上缺增强声音，或锁屏、后台时 TTS 停止 | 中 / 低 | 做 L1 原生 TTS | P0、L1 |
| R4 | 启动超过 1.5 s，对话页第一个请求超时、退回离线包 | 低 / 低 | 自测监控启动耗时；超出预算时做懒加载优化 | T5、T8 |
| R5 | Express 语义有差异，个别接口行为不同 | 中 / 中 | 按 §4.6 的语义清单实现，加 115 个端点对拍 | T5 |
| R6 | 写入失败，或强杀导致丢最后一批 | 低 / 高 | 先落盘再响应、串行队列、后台任务、快照和恢复入口 | T5、T6 |
| R7 | overlay 装载异常时误初始化，覆盖真实数据 | 低 / 高 | 启动安全阀和 fresh 标记（§5.3-7） | T5、T6 |
| R8 | 免费账号 7 天过期，外出时 App 打不开 | 高 / 高 | D2 换付费账号 | 用户 |
| R9 | 以后改 lib 引入 shim 不支持的 Node API，App 悄悄坏掉 | 中 / 中 | stage 静态扫描到就让构建失败；`test:app-runtime` 纳入日常测试 | T3、T5 |
| R10 | 覆盖 `navigator.onLine` 和 cookie 带来副作用 | 低 / 低 | 41 处已在 §3.3 逐类评估；以后的联网功能改用原生的 `net.status` | T5 |
| R11 | Git LFS 没拉取，把指针文件打进了包 | 中 / 中 | stage 检查到就失败 | T3 |
| R12 | 用户数据被误打进 App 包 | 低 / 高 | 白名单，加报告里的断言 | T3 |
| R13 | overlay 里的 lesson-texts 遮住包内的新版本 | 低 / 低 | App 信息页提示存在 overlay 版本；L8 把它纳入备份 | D9 |
| R14 | 两端交替使用，覆盖导入丢掉另一端的新记录 | 中 / 中 | 导入前快照可以回退；约定单一主设备；L5 合并导入 | 用户、L5 |
| R15 | iOS 升级改变自定义 scheme 或 WKWebView 的行为（论坛有 file:// 回归的报告 [调研 §1.2]） | 低 / 中 | 每次 iOS 大版本升级后跑一遍 `ios:test:sim`，再做真机冒烟 | T8 |
| R16 | 立即 revokeObjectURL 导致 blob 下载失败 | 中 / 低 | T0 验证；失败就在 boot 里延迟 revoke | T0、T5 |
| R17 | 网页内容进程被系统回收，导致白屏 | 低 / 低 | 原生自动 reload（spike 已实现）；内存里的题目状态会丢，和服务重启一样 | T0 |
| R18 | 每次构建都要拷贝 600 MB，开发迭代慢 | 中 / 低 | 先测量；需要时做 L9 NCELite | T8 |
| R19 | 主线程上的重接口导致卡顿 | 低 / 中 | 计时监控；需要时做 L6 Worker | T8、L6 |
| R20 | Xcode 的 Run Script 被沙盒限制，或找不到 node | 中 / 低 | 关掉 `ENABLE_USER_SCRIPT_SANDBOXING`，脚本里补 PATH | T0 |

盘点 §9 列出的 22 项问题，在本文中的对应位置：

| 盘点编号 | 本文位置 |
|---|---|
| 1 拦截位置 | §3.2 |
| 2 同步还是异步存储 | §5.1 |
| 3 用户数据存在哪 | §5.2 |
| 4 零构建原则 | §4.2、D6 |
| 5 内容怎么打包和更新 | §6、§6.6 |
| 6 原声怎么分发 | §6.4、D7 |
| 7 Mac 与手机的数据关系 | §10、D5 |
| 8 备份覆盖不全 | T2、D10 |
| 9 多档案 | §5.4 |
| 10 写作 AI | §7.3.4、D4 |
| 11 语音识别 | §7.3.2 |
| 12 防作弊 | §12.1，接受 |
| 13 无上限的数组 | §5.6，不处理 |
| 14 快照 | §5.5 |
| 15 启动校验 | 挪到 stage |
| 16 lesson-texts | D9 |
| 17 私有资料 | D11 |
| 18 Service Worker 的去留 | App 里自动绕开，网页版继续维护（§3.3） |
| 19 原生能力的范围 | §7.3 |
| 20 两套离线队列 | App 里不会触发，原样保留 |
| 21 时区 | 手机按本地时区运行；L5 合并时按记录的 ts |
| 22 性能 | §12.2 |

---

## 17. 待用户拍板的决定

| # | 决定 | 选项 | 推荐 | 理由和影响 |
|---|---|---|---|---|
| D1 | 是否接受服务端逻辑前后端共用，以及 server.js 的两处小改 | A：lib 和 routes 原样在 App 里运行，抽出 `routes/core.js`，readdir 加排序。B：不改 server.js，App 加载 server.js 本体（§4.7 的替代方案） | **A** | 改动约 150 行，都是原样搬移，网页版行为不变；B 会让运行时和 server.js 的启动细节耦合在一起 |
| D2 | Apple 账号类型 | 免费 Personal Team / 付费 $99/年 | **先免费、再付费** | 免费账号足够做 P0 和开发验证；7 天过期不适合长期依赖（R8） |
| D3 | iPhone 型号、iOS 版本、可用存储 | 需要用户提供 | 部署目标 iOS 17.0；至少 2 GB 空闲 | 决定部署目标和能否离线识别；SFSpeechRecognizer 的离线支持和机型有关 |
| D4 | 写作 AI 批改 | A：App 里关闭，只看已有结果。B：key 存 Keychain，由原生直连（L4）。C：中转。D：key 放 JS | **MVP 选 A，以后可以选 B** | A 没有风险；B 的 key 不进 JS，但设备上会存一个有消费能力的 key（§7.3.4） |
| D5 | Mac 和 iPhone 之间的数据 | A：导出导入，覆盖加快照。B：再加合并导入（L5）。C：自动同步 | **MVP 选 A；交替使用变频繁时再做 B；C 不做** | A 用现有通道，改动最小 |
| D6 | 是否接受 xcodegen（Homebrew 外部工具，只用来生成 `ios/` 下的工程）和 `scripts/ios-stage.js`（纯 Node，只装箱、不转换代码） | 接受 / 不接受 | **接受** | 两者都不进网页版和运行时依赖；不接受的话，要么把 pbxproj 入库，要么改 lib（§4.1、§11.1） |
| D7 | 原声是否全量打进 App（App 约 600 MB） | 全量 / 按课下载 | **全量** | 按课下载要联网，App 里也用不了 Cache API；Bundle 里的资源不会被系统清理 |
| D8 | 是否先做真机探针 P0（需要先装一个测试包） | 做 / 不做（直接按 S1 开发，T9 再验证） | **做** | 0.5–1 天就能确定语音采集方案和 TTS 后备要不要做，避免返工 |
| D9 | `lesson-texts.json` 在 App 里的归属 | A：当用户数据，可以编辑、存进 overlay、遮住包内版本。B：只读，跟包走 | **A**，第二期纳入备份 | 和网页版「可编辑」的行为一致 |
| D10 | 备份补上 exams（改现有功能，网页版也会变） | 接受 / 不接受 | **接受** | 迁移时不丢测验历史；格式向后兼容 |
| D11 | 其他小项：Bundle ID 和 App 显示名；是否打包 `data/ielts/local/` | 由用户定一个唯一的反向域名 ID，显示名建议用「英语学习库」；私有资料默认不打包 | **按推荐** | 免费账号要求 Bundle ID 唯一；私有资料有版权顾虑，而且本仓库里也没有这个目录 |

---

## 附录 A：真机飞行模式验收清单

前置条件：从 Mac 导入一份真实备份。打开飞行模式，Wi-Fi 和蓝牙也关掉。从后台上划强杀 App 后冷启动。

| 模块 | 步骤 | 期望 |
|---|---|---|
| 启动 | 冷启动 | 2 s 内首页出现今日学习和顶栏统计，没有任何「服务」「网络」相关的报错提示 |
| 教材 | 打开第 1 册第 1 课 → 播放原声、拖动、分段跟读 → 点单词听真人发音 → 切到下一课 → 在「我的原文」里保存一段 | 播放和拖动都正常；保存后重启还在 |
| 刷题 | 出题 → 整卷提交 → 错题本 → 错题重练 → 重置进度 | 判分正确；进度和顶栏统计同步更新 |
| 测验 | 生成 → 提交 → 历史 | 历史里有记录（导入的旧记录也在） |
| 句型转换 | 筛选 → 逐步作答 → 统计 | 判分和中文提示正常 |
| 理解训练 | 出题 → 判分 | 正常 |
| 情景对话 | 列表 → 进入一篇 → 朗读 → 「开口说」（离线识别）→ 打字作答 → 完成 → 错句进复习 | 识别能出结果；完成记录和统计正确 |
| 词汇 | 查词典（检索、详情）→ 生词本收藏和取消 → 背单词（三档评级、默写）→ 听力、阅读、总词汇量三种测试走完 → 趋势 | 全部正常；做完词汇量测试后首页卡片更新 |
| 复习 | 加入 → 到期列表 → 判分 | 正常 |
| 计划、统计 | 学习计划、徽章、语法统计、水平页 | 数据和操作一致；没有提醒卡和离线下载卡 |
| 雅思 | 档案 → 26 周计划打勾 → 词汇浏览和诊断 → 写作提交（AI 区只显示「未开启」或旧结果）→ 口语（录音回放，开启实时转写）→ 听力（TTS 朗读、交卷判分）→ 阅读交卷 → 整套模考 → 知识库进度 → 外部成绩增删 → 弱项分析 → 记录页 | 全部正常；口语能出转写；听力能出声 |
| 数据 | 导出备份（分享面板存到「文件」）→ 导入备份（文件选择器）→ 新建、切换、改名、删除档案 → App 信息页恢复导入前快照 | 导入前自动有快照；恢复后数据回到导入前 |
| 可靠性 | 提交后立即上划强杀，重复 20 次；重启 iPhone；用新构建覆盖安装；免费账号到 7 天后重签 | 已经显示结果的记录全部还在 |
| 声音环境 | 打开静音开关后播放原声和 TTS；插拔耳机；锁屏 | 静音开关打开也能出声（记录现象）；锁屏的表现只记录，不作为 MVP 的判据 |

---

## 附录 B：依据

- 现有代码（`main` @ `16a9a93`）：
  - `server.js`
  - `lib/store.js`、`lib/profile.js`、`lib/data.js`、`lib/ielts.js`、`lib/ielts-ai.js`
  - `routes/backup.js`、`routes/profile.js`、`routes/ielts-ai.js`、`routes/ielts.js`
  - `public/index.html`、`public/app.js`、`public/profile.js`
  - `public/js/{offline-outbox,local-asr,answer-match,dialogue-offline,feat-backup,feat-dialogue,ielts-speaking-ui,feat-ielts,pwa,feat-plan,feat-words,profile-store}.js`
  - `public/sw.js`、`package.json`、`.gitignore`
  - 另外对 `lib/`、`routes/`、`public/` 做了 grep：require、`fs.*`、`process.*`、`res.*`、`req.*`、`navigator.onLine`、XHR、cookie 等用法。
- [盘点] `docs/audit/ios-offline-audit-20261216.md`：端点清单、lib 分类、数据体量、用户数据、22 项风险。
- [调研] `docs/research/ios-packaging-20261216.md`：路线对比、签名、WKWebView 能力、SFSpeechRecognizer。其中引用的 Apple 文档：
  - https://developer.apple.com/support/compare-memberships/
  - https://developer.apple.com/programs/
  - https://developer.apple.com/help/app-store-connect/reference/app-uploads/maximum-build-file-sizes
  - https://developer.apple.com/documentation/speech/sfspeechrecognitionrequest/requiresondevicerecognition
  - WebKit bug 206741（Service Worker）、239816（Web Speech）
- [spike] `docs/research/ios-webview-spike-20261216.md`：模拟器 iOS 26.4 实测，包括 Range/206、安全上下文、25 个本机声音、存储持久化、Blob 请求体丢失、Cache API 不可用、下载、真实前端冒烟。
- 本文新提到、但本次没有抓取原文的 Apple API（标为「官方 API」）：
  - `WKScriptMessageHandlerWithReply`（spike 用过）
  - `callAsyncJavaScript`
  - `SFSpeechRecognitionRequest.contextualStrings`
  - `AVSpeechSynthesizer`、`AVSpeechSynthesisVoice`
  - `UNUserNotificationCenter`
  - `Data.write(options: .atomic)`、`FileManager.replaceItemAt`
  - `beginBackgroundTask`
  - Info.plist 的 `UIFileSharingEnabled`、`LSSupportsOpeningDocumentsInPlace`
  - xcodegen 的 `preBuildScripts` 和 `optional` 源

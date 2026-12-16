# nce-practice 打包为 iPhone 自用离线 App 技术调研

调研日期：2026-12-16。只调研，未写代码。

## 摘要

- 推荐路线：A（纯 Swift + WKWebView 自建壳，自定义 scheme 提供本地文件）。理由是零 npm 依赖、零构建，符合项目原则，且 MP3、语音识别、录音都要原生桥接，Capacitor 帮不上多少。
- 不要依赖 Service Worker。WKWebView 的 SW 只在 App-Bound Domains 且 http(s) 下才露出，自定义 scheme 下不可用，WebKit bug 206741 至 2026-08 仍是 NEW。离线靠「资源打进 App 包」，不靠 SW 缓存。
- 路线 C（Safari 主屏 PWA）不能满足需求：550MB 原声靠 Cache Storage 存不稳，需要 HTTPS 源，Web Speech 识别仍联网。仅可作为「先看效果」的过渡。
- 签名：免费 Apple ID 可用，但 7 天过期需重装、最多 3 个 App、10 个 App ID/7 天。长期自用建议 $99/年付费账号（profile 1 年，可 TestFlight）。
- 体积：Xcode 直装未查到上限；App Store Connect 的上传上限是 4GB 未压缩，570MB 不是问题。建议 MP3 作为 App 内资源（Bundle）打包，不放 WKWebView 存储。
- 离线 TTS：`speechSynthesis` 在 iOS 上可用，但 `getVoices()` 不一定列出用户下载的增强声音。MVP 用 JS 先试，不稳再做 AVSpeechSynthesizer 桥接。
- 离线语音识别：WKWebView 里 `webkitSpeechRecognition` 已知不可用（WebKit bug 239816），必须走原生 `SFSpeechRecognizer`（`requiresOnDeviceRecognition = true`）并通过 WKScriptMessageHandler 桥接。iOS 26 另有 SpeechAnalyzer/SpeechTranscriber。
- 录音：`getUserMedia`/`MediaRecorder` 在 WKWebView 可用，但要 Info.plist 麦克风说明，且会反复弹权限框，需实现 `WKUIDelegate` 的媒体权限回调。
- 最大工作量不在壳，而在「把 server.js 的 /api 逻辑搬到手机端」。建议 MVP 用「前端 JS 层 fetch 拦截 + 原生文件持久化」。
- 本报告多处结论来自论坛和 bug 单（非官方文档），已逐条标注；关键项（SW、getVoices、MediaRecorder、Range）必须真机验证。

---

## 0. 结论与推荐路线

### 0.1 推荐

路线 A：Swift 自建壳。

| 层 | 做法 |
|---|---|
| 壳 | Xcode 工程放在新目录（建议 `ios/`），Swift，无第三方依赖 |
| 页面加载 | `WKURLSchemeHandler` 注册自定义 scheme（如 `nce://app/`），把 `public/` 作为 Bundle 资源映射 |
| 大文件 | MP3 放 Bundle，scheme handler 自己实现 `Range` 与 206 |
| 服务端逻辑 | 见 0.3 |
| 离线 TTS | 先试 `speechSynthesis`，不够用再做 AVSpeechSynthesizer 桥接 |
| 语音识别 | `SFSpeechRecognizer` on-device，桥接到 JS，并在页面里 polyfill 成 `webkitSpeechRecognition` 的同形接口 |
| 录音 | 先试 `MediaRecorder`，不稳则用 AVAudioRecorder 桥接 |
| 数据持久化 | 学习记录写原生文件（Application Support），不依赖 localStorage/IndexedDB |

### 0.2 为什么不选其它路线

- B Capacitor：能省一些桥接样板，但需要 npm + CLI + CocoaPods/SPM，违反零构建（可隔离到单独目录）。它的 `capacitor://` scheme 同样不支持 SW，对本项目的核心难点（MP3 Range、离线识别）没有现成答案。
- C Safari 主屏 PWA：550MB 音频无法保证留存，且需要 HTTPS 源，见 1.3。
- D Tauri/RN：收益不明显，见 1.4。

### 0.3 服务端逻辑搬到手机端：三种做法（需要决策）

| 做法 | 说明 | 优点 | 缺点 |
|---|---|---|---|
| 1. 前端 fetch 拦截（推荐 MVP） | 页面里放一个 `api-shim.js`，拦截 `/api/*`，用 JS 重实现判分/复习，读写交给原生文件桥 | 不引入新语言；`lib/grade`、`lib/srs` 本身是 CommonJS 纯逻辑，可能改造后在浏览器复用（推断，需核对是否依赖 `fs`） | 需要梳理 routes/ 下每个接口 |
| 2. Swift 在 scheme handler 里重写 API | 与现有 JS 逻辑双份维护 | 性能好 | 判分等价引擎等要用 Swift 重写，维护成本最高 |
| 3. 手机上跑 Node（如 nodejs-mobile） | 复用 server.js | 改动最小 | **未查到**官方资料，本次未调研，风险未知，且违反「不引入原生依赖」 |

注：项目近期提交已有「离线词库/对话包」「SW」「离线也能打开雅思页」，说明前端已有一定离线化基础（依据：git log 与 CLAUDE.md 中 `build:offline`）。这部分可直接复用，但具体 /api 覆盖率未盘点，建议下一步用 feature-auditor 盘点哪些接口仍依赖服务端。

### 0.4 MVP 建议（分阶段）

1. M0（半天到 1 天）：新建 Xcode 工程，scheme handler 提供 `public/`，Bundle 里放少量 MP3，真机装上，验证：页面能打开、`<audio>` 拖动进度（Range 206）、`speechSynthesis` 能出声。免费账号即可。
2. M1：fetch shim + 原生文件持久化，跑通看课文、刷题、听写、复习；全量 MP3 打包。
3. M2：`SFSpeechRecognizer` 桥接 + 雅思口语录音；真机飞行模式验收。
4. M3（可选）：AVSpeechSynthesizer 桥接、付费账号/TestFlight、导出/导入学习记录备份。

验收口径建议：飞行模式下逐项走一遍用户列出的功能，并统计数据在 App 重启、被系统清理后的保留情况。

---

## 1. 打包路线对比

### 1.1 总表

| 维度 | A. Swift + WKWebView | B. Capacitor | C. Safari 主屏 PWA | D. Tauri mobile / RN WebView |
|---|---|---|---|---|
| npm 依赖 / 构建 | 无 | 需要 npm、Capacitor CLI、原生依赖管理（SPM/CocoaPods），可隔离到 `ios/` 或单独目录 | 无 | Tauri 需 Rust 工具链；RN 需 Node + Metro + CocoaPods，均重 |
| 离线能力 | 取决于自己：资源在 Bundle，离线天然可用；SW 不可用 | 同 A（`capacitor://localhost` 下 SW 不可用） | 依赖 SW + Cache Storage，受配额与清理影响，550MB 不现实 | 同 WKWebView 限制 |
| 对现有代码改动 | 小（只加 shim 与桥接 JS） | 小到中 | 最小，但需 HTTPS 主机持续在线或首次缓存 | 中到大 |
| 原生能力（离线识别、TTS） | 完全自控 | 需写自定义插件（Swift）或找社区插件 | 无，只能用 Web API | 需写原生模块 |
| 维护成本 | 低（代码量少，无依赖升级）；需自己跟 iOS 变化 | 中（跟 Capacitor 大版本与 Xcode 升级） | 最低 | 高 |
| 主要风险 | 自写 Range、权限、桥接 | 多一层抽象 | iOS 清理、配额、HTTPS | 工具链重 |

### 1.2 A. Swift + WKWebView

- 两种加载方式：
  - `WKURLSchemeHandler`：Apple 文档为 WKWebView 自定义 scheme 提供内容的协议，页面可用同源相对路径，`fetch` 可被 handler 接管。https://developer.apple.com/documentation/webkit/wkurlschemehandler
  - `loadFileURL(_:allowingReadAccessTo:)`：`file://` 源。论坛有多条 iOS 18.2 beta、iOS 26.4 beta 下读权限/子资源加载回归的报告（https://developer.apple.com/forums/thread/767526 、https://developer.apple.com/forums/thread/817245 、https://developer.apple.com/forums/thread/822885），均为论坛帖，未验证是否已修复。`file://` 还会让 `fetch`、MediaRecorder 行为异常（见 3.5）。结论：优先自定义 scheme。
- Apple 文档页抓取只得到标题，「不能注册 http/https」等限制来自 Capacitor 文档的间接描述（见 1.3），官方原文：未查到。
- 对 `/api` 路径：handler 里按 path 分发，静态文件走 Bundle，API 走桥接。
- 优点：零依赖、完全控制、最贴合「零构建」。缺点：Range/206、权限弹窗、桥接都要自己写；没有现成插件生态。

### 1.3 B. Capacitor

- 配置：`server.iosScheme` 默认 `capacitor`，不能设为 WKWebView 已处理的 http/https；`server.hostname` 默认 `localhost`，官方建议保留，因为它让需要安全上下文的 API（如 `getUserMedia`）可用；`server.url` 仅供 live reload，不用于生产。来源：https://capacitorjs.com/docs/v8/config （2026-12-16 读取）。
- Capacitor 因使用自定义 scheme，同样落入 WebKit bug 206741 的限制（SW 不可用）。来源：https://bugs.webkit.org/show_bug.cgi?id=206741
- 离线：Capacitor 的做法是把 `webDir` 打进 App，本质与 A 一致。官方离线专页：未查到。
- 对本项目：项目是原生零构建前端，`webDir` 可直接指向 `public/`，改动量小；但 npm 依赖与 Xcode 工程由 CLI 生成，需隔离在单独目录。收益主要是插件生态（如文件系统），而识别/TTS 仍要自己写原生。

### 1.4 C. Safari「添加到主屏幕」PWA

- 需要 HTTPS 源才能注册 SW（`localhost` 例外只适用于本机开发），所以要有一台常驻的 HTTPS 服务（家用服务器+证书，或静态托管）。此条为通用 Web 规范，本次未单独检索。
- 存储配额（WebKit 官方博客，2023-08-10，Safari 17 / iOS 17）：浏览器类 App origin 配额最高约磁盘 60%，总配额 80%；其它 App origin 15%，总配额 20%；主屏幕 Web App 与浏览器同配额。可能在系统存储压力、超配额、站点长期不用时被驱逐，按 origin 以 LRU 回收；`navigator.storage.persist()` 是否授予由启发式决定（如是否作为主屏 Web App 打开）。来源：https://webkit.org/blog/14403/updates-to-storage-policy/
- 7 天清理（ITP）：该博客未提 7 天上限。7 天上限（Safari 13.1，2020）适用于浏览器内的站点；主屏 Web App 有独立的使用计时。搜索结果中有开发者称主屏 App 的 cookie 在 7 天后被删（WebKit Bugzilla 237350），也有人反映 localStorage 未被删，行为不统一，建议实测。来源：https://bugs.webkit.org/show_bug.cgi?id=237350 、https://developer.apple.com/forums/thread/710157
- SW：主屏 PWA 里 SW 可用（Safari 11.1 起）。具体到 iOS 18–26 的细节：本次未单独查到官方发布说明。
- 结论：550MB 需通过 Cache Storage 存储，配额理论上够，但可靠性与首次下载体验差；原声必须 Range，SW 要自己处理 Range（Workbox 有 range-requests 模块，通用知识，未核对）。语音识别在 PWA 里仍走 Safari 的 Web Speech，依赖 Siri/听写开启，且是否联网：官方未明确（见 3.4）。可作为临时方案，不作为最终方案。

### 1.5 D. 其它

- Tauri 2 mobile：iOS 使用 WKWebView，一份第三方文档（2026-04，非官方）称 Tauri 不会自动启用 App-Bound Domains，SW 不可靠。需要 Rust 工具链，违反零构建。来源：https://takazudo-zudo-tauri.pages.dev/pj/zudo-tauri/docs/mobile/wkwebview-gotchas
- React Native WebView：本质仍是 WKWebView，还引入 Node/Metro/CocoaPods，收益为零。论坛有 iOS 26 下「加载本地文件后远程页面失去响应」的未证实报告（https://developer.apple.com/forums/thread/803672）。
- 另有 Cordova：与 Capacitor 同类，未调研。
- 不推荐。

---

## 2. 个人设备安装与签名

### 2.1 对比

| 项 | 免费 Apple ID（Personal Team） | 付费 Apple Developer Program |
|---|---|---|
| 价格 | 0 | US$99/年（美国站，2026-12-16 读取） |
| Profile 有效期 | 7 天，到期后需重新 build/install | 约 1 年（论坛回复；官方对比页未明文） |
| App 数量 | 每台设备最多 3 个 | 官方页未提 |
| 设备数 | 最多 3 台 | 未查到（本次未读到 membership 详情页） |
| App ID | 最多 10 个，7 天过期（社区另称「每 7 天 10 个」） | 未查到 |
| TestFlight | 无 | 有，最多 10,000 外部测试者；构建有效期 90 天（通用知识，本次未核对） |
| Ad Hoc | 无 | 有，需注册设备 UDID（上限未查到） |
| 能力/Entitlements | 受限（如 Push、iCloud、Associated Domains 等需付费，通用知识，本次未逐项核对） | 全部 |

来源：
- https://developer.apple.com/support/compare-memberships/ （免费账号 3 设备/3 App/10 App ID/7 天）
- https://developer.apple.com/programs/ （$99/年、TestFlight）
- https://developer.apple.com/forums/thread/62300 （profile 过期）
- https://mybyways.com/blog/new-limitations-imposed-on-free-apple-developer-account （社区文章，非官方）

本项目用到的能力：麦克风、语音识别、本地文件，这些都是 Info.plist 的权限说明，不需要特殊 entitlement，因此免费账号理论上可行。需真机确认（本次无法验证）。

### 2.2 开发者模式

- iOS 16+ 需要在 设置 > 隐私与安全性 > 开发者模式 打开并重启。设备要先用 Xcode 连接过一次，选项才会出现；需要设了锁屏密码。上述步骤来自抓取失败后的模型转述，官方页面 https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device 原文本次未读到，操作前请对照官方页面。

### 2.3 操作步骤概要

免费账号：
1. Xcode 设置里登录 Apple ID。
2. Signing & Capabilities 选 Personal Team，Bundle ID 改成独有值，勾选 Automatically manage signing。
3. iPhone USB（或同网络）连接，信任电脑，开启开发者模式。
4. 选设备 Run。首次需在 设置 > 通用 > VPN 与设备管理 中信任开发者（通用知识，本次未核对）。
5. 每 7 天重新 Run 一次（需 Mac 在身边）。

付费账号：同上，选付费 Team，profile 约一年。TestFlight 需要在 App Store Connect 创建 App 记录、上传构建、内部测试（无需审核），详情未调研。

对「自用+离线」场景的提醒：免费账号 7 天过期后 App 打不开，直到用 Mac 重装；用同一个 Bundle ID 重装通常保留 App 数据（通用经验，未找到官方说明，需实测）。若学习数据只存在 App 沙盒里，重装前请先导出备份。长期使用建议付费。

---

## 3. WKWebView / iOS WebKit 能力现状

### 3.1 总表

| 能力 | WKWebView 现状 | 对本项目的影响 | 可信度 |
|---|---|---|---|
| Service Worker | 仅在 App-Bound Domains（Info.plist `WKAppBoundDomains` 最多 10 个域名）下露出，且只能从 http/https 加载；自定义 scheme（`setURLSchemeHandler`）不支持 | 不依赖 SW，资源进 Bundle | bug 单 + 论坛，官方文档未查到 |
| IndexedDB / localStorage / Cache | 可用；配额按「其它 App」origin 15%、总 20% 磁盘；可能因存储压力被驱逐 | 学习记录不要只放这里 | 官方博客（对 WKWebView 未明说） |
| `navigator.storage.persist()` | WebKit 支持该 API，是否授予由启发式决定；对 WKWebView 的授予行为：未查到 | 不可依赖 | 官方博客 |
| Web Locks | 未查到 WKWebView 专项资料 | 如页面用到需实测 | 未查到 |
| speechSynthesis | 可用；`getVoices()` 列表有版本回归、可能不含用户下载的声音 | 见 3.3 | 论坛 + bug 单 |
| SpeechRecognition | WKWebView 中不可用 | 必须原生桥接 | WebKit bug 239816 |
| getUserMedia / MediaRecorder | 可用，需麦克风说明与权限回调 | 雅思口语录音 | 论坛 + bug 单 |
| `<audio>` + 自定义 scheme | 需 handler 正确返回 206 | 自己实现 | 论坛 + bug 单 |

### 3.2 Service Worker 与存储

- bug 206741（WKWebView support for Service Workers）：页面更新日期显示 2026-08-04，状态仍为 NEW、无修复。2023-06 有评论称设置 App-Bound Domains 后 `navigator.serviceWorker` 可见，但只能从 http/https 加载，不能从 `setURLSchemeHandler` 的自定义 scheme 加载；多位 Capacitor/Cordova 用户 2023–2025 反复请求，无官方回复。来源：https://bugs.webkit.org/show_bug.cgi?id=206741
- 另有论坛称启用 App-Bound Domains 后 WKWebView 只能导航到列表内的域名，且最多 10 个：https://developer.apple.com/forums/thread/770366 、https://developer.apple.com/forums/thread/781744 （第二个帖子本次抓取被 429，仅看到搜索摘要）。
- 推论（我的判断）：理论上可以用「App 内嵌 localhost HTTP 服务器 + `WKAppBoundDomains` 含 localhost」换取 SW，Capacitor 文档提到 localhost 可加入该列表，但这属于绕路，无任何一手资料确认可行，也没有必要：资源本来就在包里。
- 存储配额：WebKit 官方博客只说「其它 App」origin 最多 15% 磁盘、总计 20%，且没有提 WKWebView 的特殊规定；是否对 WKWebView 的 App 内数据执行 7 天 ITP 清理：未查到明确资料（Capacitor 相关第三方文档称 localStorage/IndexedDB 可被系统驱逐，见 https://app.unpkg.com/@capgo/capgo-skills@1.2.1/files/skills/debugging-capacitor/references/webview-inspection.md ，非官方）。设计上按「会被清」处理：学习记录以原生文件为准，localStorage/IndexedDB 仅作缓存。来源：https://webkit.org/blog/14403/updates-to-storage-policy/

### 3.3 speechSynthesis

- iOS Safari/WKWebView 提供 `speechSynthesis`，由系统 AVSpeechSynthesizer 实现（通用知识）；`getVoices()` 行为：
  - 多处报告列表不含用户在系统设置里新下载的声音，且有 iOS 版本回归（如 iOS 16.0.2 日语 Kyoko 丢失、iOS 18 起部分声音缺失）。来源：https://developer.apple.com/forums/thread/723503 、https://developer.apple.com/forums/thread/764438 、https://bugs.webkit.org/show_bug.cgi?id=250665
  - 应监听 `voiceschanged`。
- Daniel（en-GB）等离线英文声音是否在 WKWebView 中出现：**未查到**公开确认，必须真机测。
- 建议：先在 M0 真机检查 `speechSynthesis.getVoices()` 的结果（离线、飞行模式下）。如缺少想要的声音，做 AVSpeechSynthesizer 桥接：`AVSpeechSynthesisVoice(identifier:)` 可指定声音，并可通过 `AVSpeechSynthesisVoice.speechVoices()` 枚举（原生 API，通用知识，本次未抓取官方页面）。JS 侧 polyfill `speechSynthesis.speak` 即可，页面代码不用改。
- 英文原声 MP3 与 18MB 单词发音是真人音频，不受影响。

### 3.4 SpeechRecognition（Web API）

- WebKit bug 239816「[iOS] Web Speech API doesn't work in WKWebView」：`webkitSpeechRecognition` 存在于 `window`，但权限提示不出现、不能用，特征检测会误判；Safari 里可用，其它 WKWebView 嵌入方未启用。来源：https://bugs.webkit.org/show_bug.cgi?id=239816 （2022 年的 bug，当前状态本次未核实）。
- Safari 里该 API 依赖系统听写/Siri 开启（论坛：https://developer.apple.com/forums/thread/699881 等）。是否联网：未查到官方说明。
- 结论：当作不可用。页面里的识别代码要改为「如果存在 `window.NCEBridge.speech` 则用桥接，否则回退 Web API」。不要用 `'webkitSpeechRecognition' in window` 判断。

### 3.5 录音

- `getUserMedia` 需要安全上下文，Capacitor 文档因此建议用 `localhost` 作主机名（https://capacitorjs.com/docs/v8/config ）；自定义 scheme 是否被 WebKit 视为 secure context：未查到官方说明。自建 scheme 时需实测，必要时自定义 scheme 命名与 host 对齐 Capacitor 的做法。
- WKWebView 的 `getUserMedia` 常见问题：每次调用都弹权限框、App 回到前台又弹；用 `WKUIDelegate` 的 `webView(_:decideMediaCapturePermissionFor:initiatedByFrame:type:decisionHandler:)` 直接返回 `.grant`（在原生已获授权时）可抑制，论坛未给出完全确认的答案。来源：https://developer.apple.com/forums/thread/762124 、https://bugs.webkit.org/show_bug.cgi?id=233315 、https://bugs.webkit.org/show_bug.cgi?id=220416
- 另有 iOS 15 论坛报告：从本地（file）加载时 MediaRecorder 数据块为空，https 加载则正常（https://developer.apple.com/forums/thread/692421 ）。自定义 scheme 下是否同样：未查到，需 M0 实测。
- 必需：Info.plist 中 `NSMicrophoneUsageDescription`。来源：https://developer.apple.com/documentation/speech/sfspeechrecognizer （原生语音识别需同时写 `NSSpeechRecognitionUsageDescription`；抓取内容为模型转述，请核对官方页面）。
- MediaRecorder 输出格式：iOS Safari 通常是 `audio/mp4`，不是 webm（通用知识，本次未核对）；若后端/AI 批改依赖 webm 需注意。
- 退路：原生 AVAudioRecorder 桥接，录成 m4a/wav 文件交给页面。

### 3.6 `<audio>` 与 Range

- 自定义 scheme 下 WKWebView 不会替你处理 Range，handler 必须自己：
  - 解析 `Range: bytes=a-b`（含 `bytes=N-` 开放区间）；
  - 返回 `206`，带 `Content-Range`、`Content-Length`、`Accept-Ranges: bytes`、`Content-Type: audio/mpeg`；
  - 对 `bytes=0-1` 探测请求要返回正确的 206，返回 200 会导致播放失败。
- 来源：论坛 https://developer.apple.com/forums/thread/745034 、https://developer.apple.com/forums/thread/744322 （标为已解决的回答称返回 206 并处理 Range 即可）；WebKit bug 203302（handler 请求没有 Range 头，iOS 上由 AVAssetResourceLoader 发起）https://webkit.org/b/203302 ；bug 232076、236401（开放区间 Range 的响应头不正确的问题）。以上均非官方文档规范。
- 替代方案（降低风险）：MP3 不走 scheme handler，而是由原生返回 `file://` URL 给页面（页面里 `<audio src>` 指向 Bundle 内 file URL 需要 `allowingReadAccessTo` 覆盖；跨源/权限问题未查到）。或者用原生 AVAudioPlayer 桥接播放（但页面的进度条、倍速、AB 循环等要重写）。推荐先做 handler + 206，M0 验证。
- 内存：handler 不要整文件读入内存，用 `FileHandle` 按 Range 读取分块 `didReceive(_:)`。

---

## 4. App 体积

| 项 | 结论 | 来源 |
|---|---|---|
| Xcode 直装（免费/付费） | 未查到官方上限。App 实际受 Bundle 限制与设备剩余空间约束；570MB 在 4GB 以内 | — |
| App Store Connect 构建上限 | 未压缩 App 最大 4GB（iOS 9+）；可执行文件 `__TEXT` 总计 500MB | https://developer.apple.com/help/app-store-connect/reference/app-uploads/maximum-build-file-sizes |
| 更大资源 | 可用 Background Assets | 同上 |
| TestFlight | 构建需符合上述上传限制，另无单独上限的资料（未查到） | 未查到 |
| 蜂窝下载限制 | 该页未提；iOS 对蜂窝下载 App 的提示阈值（历史上 200MB，之后改为可设置）本次未查到官方资料 | 未查到 |
| On-Demand Resources 限额 | 官方另有页面，本次未读取 | 未查到 |

建议：
- 把 MP3 与单词发音作为 App Bundle 内资源（Xcode 里以文件夹引用 Folder Reference 加入，保持目录结构），不放 WKWebView 的 Cache/IndexedDB，原因是后者可能被驱逐，而 Bundle 资源不会。
- 用户自用，每次 Run 都会整包传输；550MB 首次安装较慢，后续增量安装较快（经验，未找到官方资料）。
- Git LFS：Xcode 工程需引用 `public/audio/nce/*.mp3`，构建前要先 `git lfs pull`；用 Folder Reference 指向 `public/` 可避免复制一份（拷贝构建阶段会复制进 .app，体积翻倍只在构建目录，不影响手机）。
- 项目约定「禁止改动 `public/audio/nce/*.mp3`」不冲突，Xcode 只读取。
- 若日后要走 TestFlight，注意 90 天过期（通用知识，本次未核对）。

---

## 5. 离线语音识别方案

### 5.1 原生 SFSpeechRecognizer

- 官方：`SFSpeechRecognizer.supportsOnDeviceRecognition` 判断某个 locale 是否可离线；`SFSpeechRecognitionRequest.requiresOnDeviceRecognition = true` 强制离线，仅当 `supportsOnDeviceRecognition` 为 true 时有效。来源：https://developer.apple.com/documentation/speech/sfspeechrecognitionrequest/requiresondevicerecognition 、https://developer.apple.com/documentation/speech/sfspeechrecognizer
- 时长：官方类文档称框架会停止超过 1 分钟的识别任务（针对服务端识别）；WWDC 2019 Session 256 称 on-device 不受请求次数与音频时长限制。来源：https://developer.apple.com/videos/play/wwdc2019/256 。论坛反馈 on-device 长会话有内存相关提示，非官方（https://developer.apple.com/forums/thread/131940 ）。跟读/开口说都是短句，限制可忽略，但 App 里仍应做静音/超时终止。
- 语言：on-device 支持的语言少于服务端（WWDC 2019）。`en-US` 具体离线支持：搜索未得到明确官方列表，需用 `supportsOnDeviceRecognition` 在真机运行时检测。离线语言模型通常需用户在 设置 > 通用 > 键盘 > 听写 中启用，或系统自动下载（社区说法，非官方，需实测）。
- 权限：`NSSpeechRecognitionUsageDescription` + `NSMicrophoneUsageDescription`；首次需调用 `SFSpeechRecognizer.requestAuthorization`。
- 并发：论坛有「不能同时跑两个离线任务」讨论（https://developer.apple.com/forums/thread/688484 ），不影响本场景。

### 5.2 iOS 26 的 SpeechAnalyzer / SpeechTranscriber

- WWDC25 Session 277 引入，完全在设备上运行，模型由系统下载并管理，首次使用需联网下载（开发者文章，需处理离线首次启动）。来源：https://developer.apple.com/videos/play/wwdc2025/277/ 、https://dev.to/arshtechpro/wwdc-2025-the-next-evolution-of-speech-to-text-using-speechanalyzer-6lo
- `DictationTranscriber` 与 iOS 10 起的 on-device SFSpeechRecognizer 语言和设备一致，不支持仅服务端支持的语言。来源：https://developer.apple.com/documentation/speech/dictationtranscriber
- 论坛报告部分设备/模拟器不支持 SpeechTranscriber（https://developer.apple.com/forums/thread/806765 ），具体设备门槛：未查到。
- 建议：MVP 用 SFSpeechRecognizer（兼容性好）；设备在 iOS 26 且支持时再试 SpeechAnalyzer。用户设备型号与系统版本：未提供，需确认。

### 5.3 桥接设计（概要，供 tech-designer 使用）

- JS → 原生：`window.webkit.messageHandlers.nce.postMessage({type:'speech.start', locale:'en-US'})`（`WKScriptMessageHandler`；Apple 官方 API，通用知识）。
- 原生 → JS：`evaluateJavaScript("NCEBridge.onSpeechResult(...)")`，推送 partial/final 结果，支持 `interimResults`。
- 页面侧写一个 `webkitSpeechRecognition` 兼容 polyfill（`start/stop/onresult/onerror/onend`），业务代码少改。
- 音频采集：原生 `AVAudioEngine` tap → `SFSpeechAudioBufferRecognitionRequest`（需配置 `AVAudioSession`，注意与页面 `<audio>` 播放/TTS 的会话冲突，播放时再录音要切换 category `playAndRecord`，通用知识）。
- 口语录音：同一路麦克风既要识别又要保存录音时，建议统一由原生采集，写 m4a，识别与保存各取一份，避免 WebView `getUserMedia` 与原生同时占用麦克风（推断；论坛有「WKWebView getUserMedia 麦克风在后台被静音」类问题 https://developer.apple.com/forums/thread/689182 ）。
- 评分类需求（发音评分）：SFSpeechRecognizer 返回置信度与逐词时间戳，未调研其质量。

---

## 6. 风险与待真机验证清单

| # | 项目 | 验证方法 |
|---|---|---|
| 1 | 自定义 scheme 下 `<audio>` Range/206、拖动进度 | M0 放一条 MP3 |
| 2 | 自定义 scheme 是否被视作 secure context（getUserMedia、crypto、SW 等） | 控制台检查 `window.isSecureContext` |
| 3 | 飞行模式下 `speechSynthesis.getVoices()` 内容；是否含 Daniel/Samantha 及增强声音 | M0 |
| 4 | `SFSpeechRecognizer(locale: en-US).supportsOnDeviceRecognition` | M2 |
| 5 | MediaRecorder 在自定义 scheme 下是否出空数据；录出的 MIME 类型 | M2 |
| 6 | 数据保留：杀进程、重装、低存储后 localStorage/IndexedDB 是否在；原生文件备份 | M1 |
| 7 | 免费账号 7 天过期后用同 Bundle ID 重装，数据是否保留 | 7 天周期 |
| 8 | 57x MB 包安装耗时与 Xcode 是否有警告 | M1 |
| 9 | 用户 iPhone 型号与 iOS 版本，是否有付费账号 | 向用户确认 |

## 7. 对现有代码的启发（初判）

- 依据：CLAUDE.md 写明前端用 `NCE.registerFeature`、后端 routes 自动挂载，API 以 `/api/*` 为边界，这是做 fetch shim 的天然切面。
- 不建议照搬：Capacitor 的 `server.url` 模式（把手机指向家里 Node 服务）不满足断网；Safari PWA 路线不满足 550MB 稳定离线。
- 建议新增的目录：`ios/`（Xcode 工程，隔离），不改 `public/`、`data/`、`lib/` 现有内容；需要的 JS 改动集中在新文件 `public/js/native-bridge.js` 之类，按 CLAUDE.md 约定。

## 8. 信息来源

官方 / 一手：
- https://developer.apple.com/support/compare-memberships/ （免费账号限制，2026-12-16 读取）
- https://developer.apple.com/programs/ （$99/年，TestFlight）
- https://developer.apple.com/help/app-store-connect/reference/app-uploads/maximum-build-file-sizes （4GB / 500MB）
- https://webkit.org/blog/14403/updates-to-storage-policy/ （2023-08-10）
- https://bugs.webkit.org/show_bug.cgi?id=206741 （SW in WKWebView，页面更新 2026-08-04）
- https://bugs.webkit.org/show_bug.cgi?id=239816 （Web Speech in WKWebView）
- https://webkit.org/b/203302 、https://bugs.webkit.org/show_bug.cgi?id=232076 、https://bugs.webkit.org/show_bug.cgi?id=236401 （scheme handler Range）
- https://capacitorjs.com/docs/v8/config
- https://developer.apple.com/documentation/webkit/wkurlschemehandler （仅得到标题，内容未读到）
- https://developer.apple.com/documentation/speech/sfspeechrecognizer 、https://developer.apple.com/documentation/speech/sfspeechrecognitionrequest/requiresondevicerecognition （内容为转述，未读到原文）
- https://developer.apple.com/videos/play/wwdc2019/256 、https://developer.apple.com/videos/play/wwdc2025/277/
- https://developer.apple.com/documentation/speech/dictationtranscriber
- https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device （原文未读到）

论坛 / 社区（非官方，仅供参考）：
- https://developer.apple.com/forums/thread/62300 、https://developer.apple.com/forums/thread/49304 、https://mybyways.com/blog/new-limitations-imposed-on-free-apple-developer-account
- https://developer.apple.com/forums/thread/770366 、https://developer.apple.com/forums/thread/781744 、https://developer.apple.com/forums/thread/773539
- https://developer.apple.com/forums/thread/710157 、https://bugs.webkit.org/show_bug.cgi?id=237350
- https://developer.apple.com/forums/thread/723503 、https://developer.apple.com/forums/thread/764438 、https://bugs.webkit.org/show_bug.cgi?id=250665
- https://developer.apple.com/forums/thread/699881
- https://developer.apple.com/forums/thread/762124 、https://bugs.webkit.org/show_bug.cgi?id=233315 、https://bugs.webkit.org/show_bug.cgi?id=220416 、https://developer.apple.com/forums/thread/692421 、https://developer.apple.com/forums/thread/689182
- https://developer.apple.com/forums/thread/745034 、https://developer.apple.com/forums/thread/744322
- https://developer.apple.com/forums/thread/767526 、https://developer.apple.com/forums/thread/817245 、https://developer.apple.com/forums/thread/822885 、https://developer.apple.com/forums/thread/803672
- https://developer.apple.com/forums/thread/131940 、https://developer.apple.com/forums/thread/688484 、https://developer.apple.com/forums/thread/806765
- https://dev.to/arshtechpro/wwdc-2025-the-next-evolution-of-speech-to-text-using-speechanalyzer-6lo
- https://takazudo-zudo-tauri.pages.dev/pj/zudo-tauri/docs/mobile/wkwebview-gotchas
- https://app.unpkg.com/@capgo/capgo-skills@1.2.1/files/skills/debugging-capacitor/references/webview-inspection.md

## 9. 说明

- 抓取工具对 Apple 文档页多数只返回标题或被限流，凡标注「转述」「通用知识」的内容不是官方原文，落地前请对照官方页面。
- 「未查到」的项：付费账号设备数上限、Ad Hoc 细节、Xcode 直装体积上限、蜂窝下载阈值、Web Locks 在 WKWebView 的支持、`storage.persist()` 在 WKWebView 的授予行为、Daniel 声音在 WKWebView 的可见性、en-US 离线识别的官方支持清单。

下一步建议：用 feature-auditor 对照 docs/research/ios-packaging-20261216.md 盘点项目（重点：哪些 /api 仍依赖服务端、哪些 lib/ 模块依赖 Node 的 fs）。

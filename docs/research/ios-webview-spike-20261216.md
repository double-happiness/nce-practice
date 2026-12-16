# iOS 技术可行性验证（spike）：Swift + WKWebView + `app://` 本地资源

- 日期：2026-12-16
- 范围：只在临时目录建最小 iOS App，用 iOS Simulator 实测 WKWebView 能力。**没有改项目仓库的任何代码文件**，也没有 `npm install`、没有启动 Node 服务、没有签名或装真机。
- 前置调研：`docs/research/ios-packaging-20261216.md`（下文简称「调研稿」）。第 7 节逐条对照它的待验证项。

---

## 0. 结论

**可行，可以进入 M0/M1。** 在模拟器上：前端只靠 `app://` scheme handler 就能完整跑起来（静态资源、JSON 题库、MP3 播放与拖动），网页层发出的 http(s) 请求全部拦截后仍全部通过，Web 存储在杀进程（含 `kill -9`）和覆盖安装后都还在。项目真实前端 `public/` 原样放进壳里能启动并渲染首页，没有 JS 报错。

| 关键问题 | 结果 |
|---|---|
| 工程能否纯 Swift、零依赖、命令行可复现地构建运行 | ✅ xcodegen 生成工程 → `xcodebuild` → `simctl install/launch`，首次即构建通过 |
| `<audio>` 走自定义 scheme：播放、拖到 20 秒、Range | ✅ 17 个媒体请求全部带 Range，全部返回 206；拖动后 currentTime 照常前进 |
| speechSynthesis | ✅ 25 个英文声音（全部 `localService=true`），Samantha 朗读一句，触发了 start 和 end 事件 |
| 存储持久化（杀掉重启） | ✅ localStorage 和 IndexedDB（含 1MB 值）在 `simctl terminate`、写入约 0.5 秒后 `kill -9`、覆盖安装三种情况下都还在 |
| SpeechRecognition | ⚠️ 只有 `webkitSpeechRecognition`，`start()` 的事件链完整；但**模拟器用的是 WebKit 内置的 mock 识别器**（固定返回 "Test"），真实识别能力必须上真机验证 |
| `/api/*` 能否被 scheme handler 拦截 | ✅ GET/POST/PUT 都能拦截；JSON、字符串、ArrayBuffer、URLSearchParams、纯文本 FormData 的请求体都能收到；**Blob、File、带文件的 FormData 请求体收不到**（body 为空） |
| Service Worker | ❌（符合预期）`'serviceWorker' in navigator === false`；Cache API 对象存在，但 `put` 报 `Request url is not HTTP/HTTPS` |

**建议**：本地 API 层放在 JS 里（拦截 `fetch('/api/...')`，在页面内直接处理），比放在原生 scheme handler 里更好，理由见第 5 节。

---

## 1. 环境

| 项 | 版本 |
|---|---|
| macOS | 26.4.1（25E253） |
| Xcode | 26.4.1（17E202）；Swift 6.3.1 编译器，工程语言模式 Swift 5 |
| xcodegen | 2.45.4（Homebrew，`/opt/homebrew/bin/xcodegen`，本机已装） |
| Simulator 运行时 | iOS 26.4（26.4.1 - 23E254a） |
| 设备 | iPhone 17 模拟器（UDID `7A866706-81B4-4691-84A6-210F1B402A2B`），`UIDevice.systemVersion` = 26.4.1 |
| App | Bundle ID `local.spike.ncespike`，部署目标 iOS 17.0，不签名（`CODE_SIGNING_ALLOWED=NO`） |

---

## 2. 工程怎么生成与构建

### 2.1 选型

用 **xcodegen**：工程由一份 `project.yml` 描述，生成的 `.xcodeproj` 可以随时删掉重建，适合放进版本库做长期方案。手写 pbxproj 容易出错；Swift Package 不能产出 iOS App。本机已装 xcodegen，没有花额外时间。第一次生成、第一次构建都成功，没有卡住。

- 纯 Swift、UIKit + Scene 生命周期（iOS 26 起 Apple 要求迁到 UIScene），只有一个全屏 `WKWebView`，没有任何第三方依赖。
- `www/` 作为 **folder reference** 整体拷进 bundle，保留目录结构（`www/audio/nce/...`），URL 路径和 bundle 内路径一一对应。

### 2.2 目录（spike 源码保留在临时目录）

`/private/tmp/claude-501/s/804339247398/scratchpad/ios-spike/`

```
project.yml                     xcodegen 描述（Info.plist 的键也在这里生成）
Spike/AppDelegate.swift         启动计数、AVAudioSession(.playback)、SceneDelegate
Spike/WebViewController.swift   WKWebView 配置、消息桥、麦克风权限回调、下载代理、http(s) 拦截规则
Spike/AppSchemeHandler.swift    app:// → bundle/www，Range/206，/api/* 拦截回显
Spike/SpikeLog.swift            结果写 os_log + 沙盒 Documents/
www/index.html, www/spike.js    自写测试页（逐项探测并上报）
www/audio/nce/b1-l001.mp3       原声 1 个（661KB，41 秒）
www/audio/pronunc/{abroad,accept,accident}.mp3
www/data/lessons.json, global-vocab.json   从 data/ 复制，用于测试 fetch
www-real/                       public/ 的拷贝（不含大批 MP3，5.7MB），冒烟测试真实前端用
scripts/net-sampler.sh          采样 App 及其 WebKit 进程的网络 socket
out/                            截图、日志、从模拟器沙盒拷出的结果 JSON（证据）
```

> 注意：该目录在临时区，重启或系统清理后可能丢失；正式做 `ios/` 工程时可以把这些文件作为起点拷走。

### 2.3 可复现命令

```bash
cd /private/tmp/claude-501/s/804339247398/scratchpad/ios-spike
xcodegen generate --spec project.yml                     # 生成 NCESpike.xcodeproj
xcodebuild -project NCESpike.xcodeproj -scheme NCESpike -configuration Debug \
  -destination 'platform=iOS Simulator,name=iPhone 17' \
  -derivedDataPath build/DerivedData build               # 构建（不签名）

UDID=7A866706-81B4-4691-84A6-210F1B402A2B                # xcrun simctl list devices available 里选
xcrun simctl boot $UDID; xcrun simctl bootstatus $UDID -b
xcrun simctl install $UDID build/DerivedData/Build/Products/Debug-iphonesimulator/NCESpike.app
xcrun simctl privacy $UDID grant microphone local.spike.ncespike   # 预授权麦克风，免系统弹窗
xcrun simctl launch $UDID local.spike.ncespike           # 跑测试页（默认拦截网页层 http(s)）
# xcrun simctl launch $UDID local.spike.ncespike -real   # 改为加载项目真实前端（/api/* 回 501）
# xcrun simctl launch $UDID local.spike.ncespike -noBlock # 不装 http(s) 拦截规则

# 读结果
C=$(xcrun simctl get_app_container $UDID local.spike.ncespike data)
cat "$C/Documents/spike-log.txt"            # 每项 RESULT 一行
cat "$C/Documents/results-latest.json"      # 整轮结果
cat "$C/Documents/handler-log.jsonl"        # scheme handler 收到的每个请求（含 Range 头与状态码）
xcrun simctl spawn $UDID log stream --predicate 'subsystem == "local.spike.ncespike"'   # 实时日志
xcrun simctl io $UDID screenshot out/shot.png
```

杀进程重启验证：`xcrun simctl terminate $UDID local.spike.ncespike` 后再 `launch`；或者用 `kill -9 $(pgrep -f NCESpike.app/NCESpike)`（模拟器里的 App 就是一个 Mac 进程）。

### 2.4 实现要点

- `WKWebViewConfiguration.setURLSchemeHandler(_, forURLScheme: "app")`，加载 `app://localhost/index.html`。页面里的 `/api/...`、`/audio/...` 这类绝对路径会自动解析成 `app://localhost/...`，**前端不用改路径**。
- Range：支持单段 `bytes=a-b`、`bytes=a-`、`bytes=-n`。返回 206 并带上 `Content-Range: bytes a-b/total`、`Content-Length`、`Accept-Ranges: bytes`、`Content-Type`；越界返回 416，带 `Content-Range: bytes */total`。没有 Range 头时返回 200（也带 `Accept-Ranges`）。多段 Range 按无 Range 处理，RFC 允许这样做。
- 用 `FileHandle` 按 256KB 分块读，不把整个文件读进内存；对 `urlSchemeTask` 的所有回调都切回主线程，并先检查该任务有没有被 `webView(_:stop:)` 取消（任务取消后再回调会抛 ObjC 异常导致崩溃）。
- Content-Type 用显式映射表（html/js/css/json/mp3/svg/webmanifest…），找不到再回退 `UTType`。
- 路径做了 `..` 逃逸检查，只能读 `www/` 下的文件。
- 页面结果有三条去向：表格显示在页面上；通过 `webkit.messageHandlers.spike` 发给原生；原生写进 `Documents/` 和 os_log。页面通过 `WKScriptMessageHandlerWithReply` 向原生查询 handler 请求日志，以此判断 Range 是否真的到达了原生侧。
- 「网页层断网」模拟：用 `WKContentRuleList` 拦截网页发起的所有 `^https?://` 请求（规则见 `WebViewController.swift`）。所有测试都是在拦截开启的状态下跑的。

---

## 3. 每项能力实测结果

证据取自完整跑完的第 1、2、4、6 轮（第 3、5 轮是故意在中途 `kill -9` 的持久化测试）。以第 6 轮为准，四轮的结论一致。原始文件见 `out/container/results-run*.json`、`out/container/spike-log.txt`。

### 3.1 页面环境

| 项 | 结果 | 证据 |
|---|---|---|
| origin | ✅ | `app://localhost/index.html`，`origin=app://localhost` |
| `isSecureContext` | ✅ | `true`：自定义 scheme 被当作安全上下文，所以 `getUserMedia`、`crypto.subtle` 等要求安全上下文的 API 都可用 |
| `crypto.subtle` / `randomUUID` | ✅ | 都存在 |
| User-Agent | ⚠️ | `... iPhone OS 18_7 like Mac OS X ...`：系统实际是 26.4.1，但 UA 里的版本号被冻结了，**不能靠 UA 判断 iOS 版本** |
| `navigator.onLine` | ℹ️ | `true`（跟随 Mac 网络；拦截规则不影响这个值） |

### 3.2 `<audio>` 原声（`app://localhost/audio/nce/b1-l001.mp3`）

| 项 | 结果 | 证据 |
|---|---|---|
| 加载元数据 | ✅ | `duration=41.06s` |
| 播放 | ✅ | 1.5 秒后 `currentTime=1.46`，`paused=false`（配置了 `mediaTypesRequiringUserActionForPlayback = []`，无需手势） |
| 拖到 20 秒 | ✅ | `afterSeek=20.01`，再过 1.5 秒为 `21.45`（播放继续前进） |
| 拖到末尾 | ✅ | 触发了 `ended` 事件 |
| Range 请求到达 handler | ✅ | 媒体栈共发 17 个请求，**全部带 Range、全部返回 206**：`bytes=0-1→206/2B; bytes=0-7; bytes=0-65535; bytes=0-9; bytes=10-19; …; bytes=65536-131071; …; bytes=323599-389134 (拖动后); …; bytes=644593-661437→206/16845B (拖到末尾)`；`stop`（取消）0 次 |
| JS 主动带 Range 头的 fetch | ✅ | `status=206 content-range=bytes 100-199/661438 accept-ranges=bytes bytes=100` |
| 单词发音连播（同一个 Audio 元素切换 src） | ✅ | `abroad:ended(1.19s) accept:ended(2.09s) accident:ended(0.91s)` |

### 3.3 speechSynthesis

| 项 | 结果 | 证据 |
|---|---|---|
| `getVoices()` | ✅ | 共 68 个声音，其中英文 25 个，`localService=false` 的为 0 个 |
| 英文声音 | ℹ️ | Daniel(en-GB)、Karen(en-AU)、Moira(en-IE)、Rishi(en-IN)、Samantha(en-US)、Tessa(en-ZA)，均为 `com.apple.voice.super-compact.*`；另有 Albert/Fred/Kathy/Ralph/Junior 和一批趣味声音（Bad News、Bells、Zarvox…）。**所有声音的 `default` 都是 true**，这个字段不能用来挑默认声音 |
| `speak()` | ✅ | `voice=Samantha`，`start@44ms`，`end@3669ms`（无用户手势也能读） |

### 3.4 SpeechRecognition

| 项 | 结果 | 证据 |
|---|---|---|
| 构造器是否存在 | ⚠️ | `SpeechRecognition=undefined`、`webkitSpeechRecognition=function`；**`SpeechRecognition.available()` 不存在**，`SpeechRecognitionPhrase` 也不存在 |
| `start()` | ⚠️ | 事件依次为 `start@4ms, audiostart@4ms, speechstart@92ms, result:"Test"@92ms, end@92ms`；同时原生收到一次 `requestMediaCapturePermission(origin=app://localhost, type=microphone)` |
| 是否为真实识别 | ⚠️ | **不是**。没人说话却在 92ms 内返回 "Test"。模拟器运行时的 WebCore 里能找到 `WebSpeechRecognizerTaskMock` 和 `Mock audio device 1..4` 两组字符串（`strings` 检查）。说明模拟器上 WebKit 用的是 mock 采集加 mock 识别器。这只能证明 WKWebView 里这条 API 的调用链和权限回调是通的；调研稿引用的 WebKit bug 239816（真机 WKWebView 不可用）模拟器**既证实不了也否定不了**，必须真机测 |

### 3.5 麦克风 / 录音

| 项 | 结果 | 证据 |
|---|---|---|
| `getUserMedia` / `MediaRecorder` 是否存在 | ✅ | 都存在；`isTypeSupported`：`audio/mp4=true`、`audio/webm=true`、`audio/webm;codecs=opus=true`、`audio/aac=false` |
| `getUserMedia({audio:true})` | ✅（mock） | `track=Mock audio device 1 readyState=live`。WKUIDelegate `requestMediaCapturePermissionFor` 返回 `.grant` 后，同一页面会话内不会再次请求。Info.plist 写了 `NSMicrophoneUsageDescription` 和 `NSSpeechRecognitionUsageDescription`；麦克风已用 `simctl privacy grant` 预授权 |
| MediaRecorder 录 2 秒 | ✅（mock） | `mimeType=audio/mp4; codecs=mp4a.40.2`，`bytes≈8KB`，录音 blob 回放可以读到 `duration=2.04`。自定义 scheme 下**数据不为空**（调研稿担心的 file:// 空数据问题，在模拟器上没有出现） |

### 3.6 存储与持久化

| 项 | 结果 | 证据 |
|---|---|---|
| localStorage 读写 | ✅ | 每轮写 `lastRun`、计数器，回读一致 |
| IndexedDB 读写 | ✅ | 每轮写一条记录（含 1MB 字符串），回读一致 |
| `simctl terminate` 后重启 | ✅ | run2：`prevLastRun=1`（localStorage 与 IndexedDB 都是） |
| 覆盖安装（模拟 App 更新）后启动 | ✅ | 重新 `simctl install` 后的 run3：`prevLastRun=2` |
| 写入约 2 秒后 `kill -9` | ✅ | run3 写入后被 kill，run4 读到 `prevLastRun=3` |
| 写入约 0.5 秒内 `kill -9` | ✅ | 日志里刚出现 run5 的存储结果就 kill，run6 读到 `prevLastRun=5` |
| `navigator.storage.persist()` | ⚠️ | 返回 `persist()=false`、`persisted()=false`；`quota≈9830MB` |
| `navigator.locks` | ✅ | `locks.request` 回调返回 42（`offline-outbox.js` 依赖它） |
| Cache API | ⚠️ | `caches` 对象存在，但 `cache.put('/x', …)` 抛出 `TypeError: Request url is not HTTP/HTTPS` |
| Service Worker | ❌（预期） | `'serviceWorker' in navigator === false` |

### 3.7 fetch 本地数据与 `/api/*` 拦截

| 项 | 结果 | 证据 |
|---|---|---|
| `fetch('/data/lessons.json')`（相对路径） | ✅ | `200`，`application/json; charset=utf-8`，123501B，28 课，2ms |
| `fetch('app://localhost/data/global-vocab.json')`（绝对路径） | ✅ | `200`，509571 字符，2ms |
| 文件不存在 | ✅ | `404` + `{"error":"not found",...}` |
| XMLHttpRequest | ✅ | `200` |
| `GET /api/progress?profile=default` | ✅ | 被 handler 拦截：`{"method":"GET","path":"/api/progress","query":{"profile":"default"}}` |
| POST JSON 字符串（24B / 200KB） | ✅ | `bodySource=httpBody`，长度一致、内容一致 |
| PUT 纯文本 | ✅ | 收到 `plain text body` |
| POST ArrayBuffer / Uint8Array / URLSearchParams / 纯文本 FormData | ✅ | 都通过 `httpBody` 收到（FormData 为 multipart，133B） |
| POST **Blob / File / 带文件的 FormData** | ⚠️ | `bodySource=none bodyLength=0`：**请求体收不到**（`httpBody` 和 `httpBodyStream` 都为空），Content-Type 头还在 |

### 3.8 其它

| 项 | 结果 | 证据 |
|---|---|---|
| `<a download>` 下载 blob（对应「导出备份」） | ✅（需原生代码） | `navigationAction.shouldPerformDownload=true` → 返回 `.download`，再由 `WKDownloadDelegate` 写到 `Documents/downloads/spike-backup.json`，内容正确。不写这段原生代码时点击没有任何反应 |
| `Notification` | ❌ | `'Notification' in window === false`（`pwa.js` 的学习提醒已经用 `'Notification' in window` 做了判断，不会报错，但提醒功能在 App 里不可用，以后要改成原生本地通知） |
| clipboard / share / AudioContext / BroadcastChannel / wakeLock | ✅ | 都存在 |

### 3.9 断网（网页层）

| 项 | 结果 | 证据 |
|---|---|---|
| 拦截全部 http(s) 后各项能力 | ✅ | 所有轮次都在 `WKContentRuleList` 拦截 `^https?://` 的状态下运行，以上结果都是在这种状态下得到的 |
| App 及其 WebKit 进程有没有网络连接 | ✅ | run2 全程（40 秒，每 0.5 秒一次，共 67 次采样）用 `lsof -i` 检查 NCESpike、它的 WebContent/Networking/GPU 扩展进程和 `sirittsd`（TTS 守护进程），**socket 数始终为 0**（`out/net-run2.txt`）。整个过程包括音频播放、TTS 朗读、ASR、录音 |
| Resource Timing 检查 | ℹ️ | `performance.getEntriesByType('resource')` 对 `app://` 资源**不记录条目**（0 条），所以不能用它判断有没有外网请求，改用上面的 lsof 采样 |
| 局限 | ⚠️ | 按要求没有断开 Mac 网络。模拟器的 TTS 和 ASR 都是 mock 或简化实现。真机在飞行模式下的 TTS 声音列表、系统语音识别是否需要联网，**仍需真机验证** |

### 3.10 冒烟：项目真实前端放进壳里

`www-real/` 是 `public/` 的原样拷贝，用启动参数 `-real` 加载，`/api/*` 一律返回 501。另外注入了一段脚本，把 `window.onerror`、`unhandledrejection`、`console.error/warn` 转发到原生日志。

- ✅ 首页正常渲染（截图 `out/real-home.png`）：导航、今日学习、欢迎卡片、主题色切换都在；46 个静态资源全部 200。
- ✅ **没有 JS 错误、没有未处理的 rejection**；只有 3 条 `console.warn`（NCEStore 读服务器状态失败用本地镜像、统计刷新失败、各课正确率不可用），说明现有的离线降级逻辑在壳里同样生效。
- 启动时调用了 17 个不同的 GET 接口，这是本地 API 层第一批要实现的：`/api/progress`(×3)、`/api/ui-state`、`/api/profile/list`、`/api/meta`、`/api/transform/meta`、`/api/questions`、`/api/lessons`、`/api/stats/lesson`、`/api/plan/overview`、`/api/srs/stats`、`/api/stats/grammar`、`/api/words/stats`、`/api/vocab-test/overview`、`/api/vocab/stars`、`/api/stats/training`、`/api/stats/recommend`、`/api/ielts/profile`。
- 后端接口总量参考：`server.js` 有 8 个、`routes/*.js`（28 个文件）有 94 个路由。

---

## 4. 证据文件

都在 `/private/tmp/claude-501/s/804339247398/scratchpad/ios-spike/out/` 下：

- `container/spike-log.txt`：全部 7 轮的逐项 RESULT、权限回调、下载事件
- `container/results-run{1,2,4,6}.json`：完整跑完的各轮结果
- `container/handler-log-run*.json`、`container/handler-log.jsonl`：scheme handler 收到的每个请求（method/path/range/status/bytes）
- `container/downloads/spike-backup.json`：`<a download>` 实际落盘的文件
- `net-run2.txt`：网络 socket 采样
- `run1.png`：测试页截图；`real-home.png`：真实前端首页截图
- `logstream-run1.txt`：`log stream` 抓到的 os_log

---

## 5. 对「WKWebView + 本地 API 层」方案的结论

1. **资源层：可行，且已有可用实现。** `AppSchemeHandler.swift`（约 350 行）已经覆盖静态文件、Content-Type、Range/206/416、分块读、任务取消安全。550MB MP3 留在 bundle 里，按 Range 读取，内存占用不随文件大小增长。
2. **前端基本不用改就能启动。** 绝对路径 `/api/...`、`/audio/...` 在 `app://localhost` 下自然解析；离线降级逻辑在壳里照常生效。
3. **本地 API 层建议放在 JS 侧**（在页面里包一层 `fetch`，把 `/api/*` 交给 JS 实现），不建议放在原生 scheme handler 里：
   - 原生侧收不到 Blob、File 请求体（实测），原生实现 API 会碰到这个坑；JS 侧不经过网络栈，不受影响。
   - `lib/` 的判分、SRS 等逻辑本来就是 JS，搬到浏览器端比用 Swift 重写省事，也能和 Node 端共用测试（`npm run test:equiv` 等）。
   - 代价：需要做 Node 依赖（`fs`、`path` 等）的适配层；`lib/` 里 43 个文件中有 14 个直接 `require` 了 `fs/path/child_process/crypto/@anthropic-ai/sdk` 之一，这些要先拆出纯逻辑部分。
   - 原生只负责 JS 做不了的事：把学习数据落盘到 App 沙盒文件（见坑 5）、导出和导入文件、本地通知，以后可能再加原生语音识别。通过 `WKScriptMessageHandlerWithReply` 桥接，模拟器上已验证双向通信可用。
   - 如果以后确实要在原生侧实现个别接口，scheme handler 拦截 `/api/*` 是可行的（实测 GET/POST/PUT、JSON 请求体都没问题），但前端发请求时只能用字符串或 ArrayBuffer 作为请求体。
4. **语音**：TTS 可以直接用 Web API（需真机确认离线声音）；语音识别仍按调研稿的计划准备原生 `SFSpeechRecognizer` 桥接作为后备。是否需要桥接，取决于真机上 `webkitSpeechRecognition` 能不能用。

---

## 6. 发现的坑与注意事项

1. **自定义 scheme 下不能用 Blob/File 作为 fetch 请求体**：scheme handler 收到的 `httpBody`、`httpBodyStream` 都是空的。`feat-backup.js` 导入备份时用 `FileReader.readAsText` 先读成文本，这条路不受影响；以后所有走原生的上传都要先序列化成字符串或 ArrayBuffer。
2. **Cache API 看起来能用，实际不能用**：`'caches' in window` 为 true，但对 `app://` 的请求 `put` 会抛 TypeError。`pwa.js` 第 306 行同时判断了 `caches` 和 `serviceWorker`，在壳里会走「不可用」分支（实测启动没有报错）。以后新代码不要只判断 `caches`。另外，`pwa.js` 里离线下载原声、清理已下载音频（`clearDownloadedAudio`）这类 PWA 缓存功能在 App 里没有意义，因为资源已经在包里，界面上应该隐藏。
3. **`webkitSpeechRecognition` 的存在不代表可用**：模拟器上它甚至能返回结果，但那是 mock。`local-asr.js` 依赖的 `SpeechRecognition.available({processLocally})`（Chrome 的端侧识别接口）在 iOS 不存在，会走不可用分支；`feat-dialogue.js` 用到的 `SpeechRecognitionPhrase` 也不存在。
4. **`<a download>` 默认没有任何反应**：必须实现 `decidePolicyFor` 返回 `.download` 并配合 `WKDownloadDelegate`（spike 里已经写好），之后最好再弹出系统分享面板（`UIActivityViewController`），让用户把文件存到「文件」App 或 iCloud。
5. **`storage.persist()` 返回 false**：系统不承诺不清理 Web 存储。虽然杀进程、覆盖安装都没丢数据，学习记录仍应以原生沙盒文件为准，localStorage 和 IndexedDB 只当缓存（和调研稿结论一致）。存储空间不足时会不会被清理，这次没测。
6. **`Notification` 不存在**：学习提醒要改用原生 `UNUserNotificationCenter` 桥接。
7. **UA 版本号被冻结**（iOS 26.4.1 报 `18_7`）：项目目前没有按 UA 判断。不过 `pwa.js` 的 `isStandalone()` 用的是 `display-mode: standalone` 和 `navigator.standalone`，在 WKWebView 里预计都是 false（本次没有单独探测），所以依赖它的界面（比如安装引导）会把 App 误判成普通浏览器。建议由原生注入一个明确的环境标记（例如 `window.__NATIVE__`，spike 已用这种方式注入启动信息），前端按这个标记判断。
8. **scheme handler 线程安全**：`urlSchemeTask` 被 `stop` 之后再调用它的任何方法都会崩溃。实现里必须维护活跃任务集合，并在主线程上先检查再回调（spike 已实现）。音频拖动时媒体栈会频繁发起并取消请求，这次 4 轮完整测试里 `stop` 次数为 0，但真机上弱机型和大文件更容易遇到取消。
9. **自动播放与音频会话**：spike 用 `mediaTypesRequiringUserActionForPlayback = []` 加 `AVAudioSession(.playback, .spokenAudio)`，这样静音模式下也能出声、无需手势就能播放。`Info.plist` 里加了 `UIBackgroundModes: audio`，但锁屏或后台继续播放的效果这次没有测。
10. **WebContent 进程被系统回收会白屏**：已实现 `webViewWebContentProcessDidTerminate` 自动 reload；正式版要配合恢复路由状态。
11. **Info.plist 必须写齐用途说明**：页面一旦用到麦克风或语音识别，缺少 `NSMicrophoneUsageDescription` 或 `NSSpeechRecognitionUsageDescription` 时 App 会直接崩溃。spike 两项都写了。

---

## 7. 与调研稿「风险与待真机验证清单」的对照

| 调研稿 # | 项目 | 本次结果 |
|---|---|---|
| 1 | 自定义 scheme 下 `<audio>` Range/206、拖动进度 | ✅ 模拟器已验证（17 个请求全是 206，拖到 20 秒和末尾都正常）。调研稿引用的 bug 203302（handler 收不到 Range 头）在 iOS 26.4 模拟器上**没有出现** |
| 2 | 自定义 scheme 是否算安全上下文 | ✅ `isSecureContext=true`，`crypto.subtle` 可用 |
| 3 | 飞行模式下 `getVoices()`，是否有 Daniel/Samantha | 部分验证：模拟器上有 Daniel(en-GB)、Samantha(en-US) 且都是本地声音；真机飞行模式和增强语音（Enhanced/Premium）未验证 |
| 5 | MediaRecorder 在自定义 scheme 下是否出空数据、MIME 类型 | 部分验证：mock 设备上数据不为空，类型为 `audio/mp4; codecs=mp4a.40.2`，`audio/webm` 也支持；真机麦克风未验证 |
| 6 | 杀进程、重装、低存储后数据是否还在 | 部分验证：杀进程（含 kill -9）、覆盖安装后都还在；删除 App 再装、低存储未测 |
| 3.4 节 | WKWebView 中 SpeechRecognition 不可用（bug 239816） | 未能判定：模拟器上是 mock，调用链能走通；真机必测 |
| 3.2 节 | SW 在自定义 scheme 下不可用 | ✅ 确认 |

---

## 8. 未验证 / 必须真机做的事

1. 真机 `webkitSpeechRecognition`：是否弹出权限、能否识别、飞行模式下能否识别（决定要不要做原生桥接）。
2. 真机飞行模式下 `getVoices()` 的内容，以及用户下载的增强语音是否出现在列表中。
3. 真机麦克风的 `getUserMedia` 和 MediaRecorder，以及 App 回到前台后是否会重复弹权限框。
4. 550MB 全量资源装包后的安装耗时、首屏时间，以及大 MP3 拖动在真机上的表现。
5. 锁屏或后台继续播放原声。
6. 删除 App 重装、存储空间不足时 Web 存储的表现（预期会丢，所以学习数据要以原生文件为准）。
7. 部署目标 iOS 17.0 能否在更老的模拟器或设备上运行：本次只在 iOS 26.4 模拟器上跑过。

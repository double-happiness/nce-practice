# iOS 离线 App（英语学习库）

iPhone 上的离线独立 App：Swift 写的壳（WKWebView + `app://` scheme handler）原样加载 `public/`，App 专用脚本（`ios/runtime/`）在页面里拦截 `/api`，用原样的 `lib/`、`routes/` 处理请求。设计见 [`docs/design/ios-standalone-app-20261216.md`](../docs/design/ios-standalone-app-20261216.md)。

**当前进度：T0 工程骨架。** 壳能在模拟器上加载 `public/`，`/api/*` 一律返回 501 JSON；运行时脚本、存储、语音识别都是接口桩，由 T3–T8 接手。

## 前置条件

- Xcode 26（本机验证用 26.4.1），iOS 模拟器运行时
- xcodegen：`brew install xcodegen`（只用来生成 `ios/NCE.xcodeproj`，不进 App、不是 npm 依赖）
- 原声 MP3：`git lfs install && git lfs pull`（约 550 MB；没拉的话 Bundle 里是 130 B 的指针文件，原声放不出来）
- Node.js 20（Xcode 构建前会跑 `scripts/ios-stage.js`）

## 常用命令

```bash
npm run ios:stage       # 校验后生成 ios/build/app/：content.pack（约 11.6 MB，67 个模块、327 个内容文件）、pack-report.json、userscripts.json、runtime/；构建出的 App 约 591 MB
npm run ios:gen         # 由 ios/project.yml 生成 ios/NCE.xcodeproj（会覆盖已生成的工程）
npm run ios:build:sim   # 模拟器构建（不签名）→ 启动模拟器 → 安装 → 启动 App
npm run ios:test:sim    # 一键自测（T8）；T0 版只做到构建、安装、启动
```

`ios:build:sim` 的选项（跟在 `--` 后面）：

```bash
npm run ios:build:sim -- --device "iPhone 17"     # 指定模拟器（名称或 UDID，也可用环境变量 NCE_SIM_DEVICE）
npm run ios:build:sim -- --headless --no-launch   # 不开 Simulator 窗口、只装不启动
npm run ios:build:sim -- -- -smokeProbe           # 第二个 -- 之后的参数原样传给 App
```

- 构建产物在 `ios/build/DerivedData/`，App 约 580 MB（`public/` 577 MB）。增量构建约 5 秒，`public/` 和 `app/` 每次都会重新拷贝，改了前端文件直接重新构建即可。
- 在 Xcode 里打开：`npm run ios:gen` 后打开 `ios/NCE.xcodeproj`，scheme 选 `NCE`。
- 单元测试：`xcodebuild -project ios/NCE.xcodeproj -scheme NCE -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath ios/build/DerivedData CODE_SIGNING_ALLOWED=NO test`

## 改 Bundle ID 和显示名（D11）

都集中在 `ios/project.yml` 顶部的 `settings.base`：

```yaml
NCE_BUNDLE_ID: io.github.double-happiness.nce   # 占位值
NCE_DISPLAY_NAME: 英语学习库
```

改完重新 `npm run ios:gen`。免费 Apple ID 要求 Bundle ID 全局唯一，装真机前把占位值换成自己的反向域名（例如 `io.github.<你的 GitHub 用户名>.nce`）。不要只在 Xcode 的 Signing 页里改：重新生成工程会被覆盖。测试目标的 Bundle ID 自动跟着变（`$(NCE_BUNDLE_ID).tests`）。

## 真机安装（概要，T9 补全）

1. Xcode → Settings → Accounts 登录 Apple ID。
2. `npm run ios:gen`，打开工程，在 `NCE` 目标的 Signing & Capabilities 里选 Team（想固定下来就把 Team ID 填进 `project.yml` 的 `DEVELOPMENT_TEAM`）。
3. iPhone 用 USB 连 Mac、信任电脑、打开开发者模式，选中 iPhone 点 Run。
4. 免费账号的描述文件 7 天过期，到期要重新 Run（设计 §11.4）。

## 目录与 Bundle 布局

```
ios/
  project.yml            xcodegen 工程描述（Info.plist 的键也在这里，生成的 Info.plist 不入库）
  NCE/App/               AppDelegate、SceneDelegate、WebViewController、AppSchemeHandler、
                         UserScriptLoader、DownloadCoordinator（含 ShareSheet）、AppLog、AppPaths、AppConfig
  NCE/Bridge/            BridgeModule（协议、错误码）、BridgeRouter（含内置 CoreBridge）、SelftestBridge；
                         StorageBridge（T6 桩）、SpeechBridge（T7 桩）
  NCE/Storage/           OverlayStore、SnapshotManager、PackWriter（T6 桩）
  NCE/Resources/         Assets.xcassets（图标取自 public/icon.svg）、smoke-probe.js（T0 冒烟探针）
  NCETests/              XCTest（Range 解析、路径逃逸、注入路径、文件名清洗）
  runtime/*.js           App 注入脚本（UMD，T3–T8 的接口桩）
  build/                 不入库：stage 输出 app/、DerivedData
```

| URL | 映射到 |
|---|---|
| `app://localhost/<path>` | `Bundle/public/<path>`（`/` → `index.html`；只支持 GET/HEAD，其余 405） |
| `app://localhost/__app/<path>` | `Bundle/app/<path>`（stage 输出） |
| `app://localhost/__native/<path>` | 原生模块注册的路由（`BridgeModule.nativeRoutes()`）；未注册的 404 |
| `app://localhost/api/*` | 501 `{"error":"App 本地接口未拦截：METHOD /api/…"}`，记 error 日志 |

静态文件支持单段 Range（206 / 416），按 256 KB 分块读；路径做 `..` 逃逸检查，只能读 `public/` 和 `app/`。

## 启动参数

| 参数 | 作用 |
|---|---|
| `-selftest` | 额外注入 `userscripts.json` 的 selftest 组（T8） |
| `-selftestPhase <write\|verify>` | 自测阶段，`env.info.selftest.phase` 原样返回 |
| `-smokeProbe` | 注入 T0 冒烟探针，结果写 `Documents/selftest/smoke-probe.json`，最后弹一个 confirm（要手动点掉或 terminate） |
| `-smokeProbe logs` | 只验证 `logs.export`（弹出日志的分享面板） |

## 原生桥

JS 调原生：`window.webkit.messageHandlers.nce.postMessage({ op, args })` 返回 Promise。成功 `resolve(result)`；失败 `reject` 的消息是 `"<CODE>: <中文说明>"`。只接受主 frame、`app://localhost` 的消息；op 按第一个点之前的命名空间分给模块，再按模块的白名单校验。

| op | 状态 | 说明 |
|---|---|---|
| `env.info` | ✅ T0 | `{ appVersion, build, iosVersion, model, launchCount, selftest }`；`selftest` 非自测启动时为 `null`，否则 `{ phase }`；`model` 形如 `iPhone15,2`，模拟器上是 `iPhone18,3 (Simulator)` |
| `log` | ✅ T0 | `{ level, msg, ctx? }`，写进 App 日志（分类 `web`）；页面不用等回复 |
| `logs.export` | ✅ T0 | 把 `Documents/Logs/*.log` 交给分享面板，**用户关闭面板后**才回复 `{ shared }`，调用方超时要放宽 |
| `selftest.report` | ✅ T0 | `{ phase, result }` → 写 `Documents/selftest/<phase>.json`，回复 `{ path }`；phase 只允许 `[A-Za-z0-9_-]{1,40}`，result 必须是 JSON 对象或数组 |
| `fs.*` | 桩（T6） | 回复 `E_TODO`；`/__native/fs/pack` 返回 501 |
| `speech.*` | 桩（T7） | 回复 `E_TODO` |

错误码：§8.4 的 `E_BAD_ARGS`、`E_PATH`、`E_IO`、`E_NO_SPACE`、`E_NOT_FOUND`、`E_BUSY`、`E_DENIED`、`E_UNSUPPORTED`，加上路由层的 `E_UNKNOWN_OP`（op 不在白名单）、`E_FORBIDDEN`（来源不合法），以及接口桩专用的 `E_TODO`。

原生调 JS：`BridgeHost.emit(channel:payload:)` → `window.__NCE_APP__.bridge._emit(channel, payload)`（`callAsyncJavaScript`，参数不拼字符串）；页面还没有 `__NCE_APP__` 时静默忽略。已接好 channel `app` 的 `foreground` / `background` / `memoryWarning`。

## 沙盒目录与日志

- `Documents/Logs/app-YYYYMMDD.log`：App 日志，保留 7 天。Debug 构建会把每个资源请求（debug 级）也写进去，Release 只写 info 以上。
- `Documents/Exports/`：页面 `<a download>` 的下载（备份导出），同名时加 `-1`、`-2`。
- `Documents/selftest/`：`selftest.report` 写的报告。
- `Application Support/NCE/overlay/`、`Documents/Snapshots/`：T6。

在模拟器上读：

```bash
UDID=<xcrun simctl list devices available 里的 UDID>
C=$(xcrun simctl get_app_container $UDID io.github.double-happiness.nce data)
cat "$C"/Documents/Logs/app-*.log
xcrun simctl spawn $UDID log stream --predicate 'subsystem == "io.github.double-happiness.nce"'   # 实时 os_log
```

## T0 验证结论（2026-12-16，iPhone 17 模拟器，iOS 26.4.1，Xcode 26.4.1）

做法：`-smokeProbe` 启动，探针在页面里逐项探测，结果经 `selftest.report` 写回沙盒；原生侧的请求状态、下载和分享面板记在 App 日志里。Safari Web Inspector 没有用到。

| 验收项 | 结果 | 依据 |
|---|---|---|
| 构建 | ✅ | `npm run ios:gen && npm run ios:build:sim` 成功，Debug 和 Release 编译零警告；XCTest 4 个用例通过 |
| 首页渲染、无 JS 错误 | ✅ | 首页（导航、今日学习、欢迎卡片）正常显示在安全区域内；`jsErrors` 和 `console.error` 都是 0 条，只有 14 条 `console.warn`（现有的离线降级提示，和 spike §3.10 一致） |
| 静态资源 | ✅ | 页面加载 46 个资源全部 200；探针另外 HEAD 了 48 个路径也全部 200。不存在的文件 404，POST 静态文件 405 |
| `/api/*` 501 JSON | ✅ | 页面启动发出的 20 次请求（17 个端点）全部 `501 application/json`，带 `{ error }` |
| 原声播放与拖动（206） | ✅ | `b1-l001.mp3` 时长 41.06 s；播放 1.5 s 后到 1.46 s；拖到 20 s 后继续前进到 21.45 s。媒体栈的 17 个 Range 请求全部 206；`bytes=-500` → 206/500 B；越界 → 416 `bytes */661438` |
| `document.cookie` | ❌ 不可用 | 写入 `nce_probe=…; path=/` 后读回空字符串，`app://` 下 cookie 不能读写。**备选方案已验证可行**：`Document.prototype.cookie` 是可配置的，在 `document` 上 `defineProperty` 覆盖 getter/setter 后，`profile-store.js` 用的正则能读到 `nce_pid`，删掉覆盖后恢复原生访问器。**T5 的 `boot.js` 应直接走覆盖方案**（设计 §3.3 的后备分支） |
| `feat-backup` 导出（立即 revoke） | ✅ | 页面里点「导出备份」（探针把 `/api/backup/export` 换成假数据），`feat-backup.js` 在 `click()` 之后立刻 `revokeObjectURL`，下载照样成功：写到 `Documents/Exports/nce-backup-20261216.json`（再导出依次是 `-1`、`-2`），随后弹出分享面板，有「保存到“文件”」。**R16 在模拟器上不成立，boot 不需要延迟 revoke**（真机待 T9 复核） |
| 网络拦截与导航策略 | ✅ | `fetch('https://…')` 被 `WKContentRuleList` 拦截（Load failed）；点击 https 外链被导航策略取消并记日志，页面留在 `app://` |
| JS 对话框 | ✅ | `confirm()` 能正常弹出（叠在分享面板之上也行）；见下面的「踩到的坑」 |
| 注入顺序与 selftest 组 | ✅ | 普通启动注入 10/10 个运行时脚本，`-selftest` 时 11/11；`env.info.selftest` 为 `{ phase: "write" }`；`window.__NCE_APP__` 未定义（桩不会误触发 T2 的 App 分支） |
| 桥 | ✅ | `env.info` 返回正确；未知 op → `E_UNKNOWN_OP`；`fs.stats` → `E_TODO: TODO(T6)…`；`logs.export` 弹出日志分享面板；前后台切换不报错 |

踩到的坑（已修）：

1. **设计里没写 `alert` / `confirm` / `prompt`**：WKWebView 不实现 `WKUIDelegate` 的这三个回调时，`confirm` 直接返回 false、`prompt` 返回 null，导入备份的确认、新建和改名档案都会失效。T0 已在 `WebViewController` 里补上。
2. **分享面板是延迟弹出的**：调用 `present` 后的几百毫秒里，`presentedViewController` 和 `transitionCoordinator` 都是 nil，这时再 `present` 会被 UIKit 静默丢弃。如果丢的是 JS 对话框，WebKit 发现 completionHandler 没被调用会直接抛异常终止 App；如果对分享面板再 `present` 一次，又会因为重复 present 崩溃。现在统一走 `ShareSheet.presentSafely`：记录尚未完成的 present、排队重试，并确认弹出成功。

没有验证（留给 T9 真机）：课文页自己的 `<audio>`（T0 里课文数据来自 `/api`，页面进不去，探针用的是同一个 URL、同一条 scheme handler 路径）；真机上的 cookie 和 revoke 行为；分享面板关闭后 `logs.export` 的回复（自动化没法点按钮）。

## 给后续任务

- **T3**：`scripts/ios-stage.js` 的命令行现在只做 `stageRuntime()`，实现 `stage()` 后让 `main()` 改调它。注入顺序常量 `USERSCRIPTS` 在同一个文件里。preBuildScripts 在 `ios/` 目录下以 `--out build/app` 调用，失败（退出码非 0）会让 Xcode 构建失败。
- **T5**：cookie 走覆盖 getter 的方案；revoke 不用延迟。桥失败消息格式是 `"<CODE>: <说明>"`。`logs.export` 要等用户关闭面板才回复，别用短超时。
- **T6**：`StorageBridge` 已注册到路由，`/__native/fs/pack` 已注册到 scheme handler，`AppDelegate` 已在加载 WebView 之前调用 `SnapshotManager.shared.ensureDailySnapshot()`。恢复快照后用 `host.reloadWebView()`。只改自己的文件就能接上。
- **T7**：`SpeechBridge` 已注册；事件用 `host.emit(channel: "speech", payload:)`。音频会话在 `AppDelegate` 里设成 `.playback/.spokenAudio`。
- **T8**：`scripts/ios-sim-test.js` 的构建、选设备、安装、预授权麦克风、启动都已就绪，补上自测阶段即可；`selftest.report` 已可用。冒烟探针 `smoke-probe.js` 可以作为参考，也可以在 T8 之后删掉。

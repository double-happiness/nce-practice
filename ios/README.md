# iOS 离线 App（英语学习库）

iPhone 上的离线独立 App：Swift 写的壳（WKWebView + `app://` scheme handler）原样加载 `public/`，App 专用脚本（`ios/runtime/`）在页面里拦截 `/api`，用原样的 `lib/`、`routes/` 处理请求。设计见 [`docs/design/ios-standalone-app-20261216.md`](../docs/design/ios-standalone-app-20261216.md)。

**当前进度：** T0–T7 和出包脚本（`scripts/ios-package.js`）已合入；T8（自测、App 信息页、模拟器自动化）进行中；真机验收（T9）待做。

## 前置条件

- Xcode 26（本机验证用 26.4.1），iOS 模拟器运行时
- xcodegen：`brew install xcodegen`（只用来生成 `ios/NCE.xcodeproj`，不进 App、不是 npm 依赖）
- 原声 MP3：`git lfs install && git lfs pull`（约 550 MB；没拉的话 Bundle 里是 130 B 的指针文件，原声放不出来）
- Node.js 20（Xcode 构建前会跑 `scripts/ios-stage.js`）

## 常用命令

```bash
npm run ios:stage       # 校验后生成 ios/build/app/：content.pack（约 11.6 MB，67 个模块、327 个内容文件）、pack-report.json、userscripts.json、runtime/；构建出的 .app 约 588 MB
npm run ios:gen         # 由 ios/project.yml 生成 ios/NCE.xcodeproj（会覆盖已生成的工程）
npm run ios:build:sim   # 模拟器构建（不签名）→ 启动模拟器 → 安装 → 启动 App
npm run ios:test:sim    # 一键自测（T8）；T0 版只做到构建、安装、启动
npm run ios:package     # 开发签名出包：预检 → stage → xcodegen → 归档 → 导出 IPA → 校验，IPA 在 ios/build/ipa/（约 574.7 MB）
npm run ios:device      # 装到数据线连着的 iPhone：预检 → stage → xcodegen → 以这台 iPhone 为目标构建 → 校验 .app → 安装 → 启动（即 --install，不产出 IPA）
```

`ios:package` / `ios:device` 的选项（跟在 `--` 后面；完整说明见 `node scripts/ios-package.js --help`）：

```bash
npm run ios:device -- --team ABCDE12345              # 签名团队（也可用环境变量 NCE_TEAM_ID；默认从 Apple 签发的开发证书读出，有多个团队时必须指定）
npm run ios:device -- --fix-wwdr                      # 签名身份因缺 Apple WWDR G3 中间证书而无效时，下载、核验后导入 login 钥匙串（不加只提示）
npm run ios:device -- --device "<iPhone 名称或 UDID>"  # 连着多台设备时指定一台
npm run ios:package -- --bundle-id io.github.xxx.nce  # 覆盖 Bundle ID（默认取 project.yml 的 NCE_BUNDLE_ID；换 ID 等于装成另一个 App，数据不互通）
npm run ios:package -- --unsigned                     # 不签名，只出结构校验用的 IPA（不能装到手机）
npm run ios:package -- --verify                       # 不构建，只校验已有 IPA（默认 ios/build/ipa/ 下最新的一个，--ipa <文件> 指定）
```

`--method ad-hoc|app-store-connect` 和 `--upload`（上传 TestFlight，未验证）需要付费账号，见 `--help`。

`ios:build:sim` 的选项（跟在 `--` 后面）：

```bash
npm run ios:build:sim -- --device "iPhone 17"     # 指定模拟器（名称或 UDID，也可用环境变量 NCE_SIM_DEVICE）
npm run ios:build:sim -- --headless --no-launch   # 不开 Simulator 窗口、只装不启动
npm run ios:build:sim -- -- -smokeProbe           # 第二个 -- 之后的参数原样传给 App
```

- 构建产物在 `ios/build/DerivedData/`，.app 约 588 MB（`public/` 577 MB），出成 IPA 约 574.7 MB。增量构建约 5 秒，`public/` 和 `app/` 每次都会重新拷贝，改了前端文件直接重新构建即可。
- 在 Xcode 里打开：`npm run ios:gen` 后打开 `ios/NCE.xcodeproj`，scheme 选 `NCE`。
- 单元测试：`xcodebuild -project ios/NCE.xcodeproj -scheme NCE -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath ios/build/DerivedData CODE_SIGNING_ALLOWED=NO test`

## 改 Bundle ID 和显示名（D11）

都集中在 `ios/project.yml` 顶部的 `settings.base`：

```yaml
NCE_BUNDLE_ID: io.github.double-happiness.nce   # 占位值
NCE_DISPLAY_NAME: 英语学习库
```

改完重新 `npm run ios:gen`。免费 Apple ID 要求 Bundle ID 全局唯一，装真机前把占位值换成自己的反向域名（例如 `io.github.<你的 GitHub 用户名>.nce`）。不要只在 Xcode 的 Signing 页里改：重新生成工程会被覆盖。测试目标的 Bundle ID 自动跟着变（`$(NCE_BUNDLE_ID).tests`）。

## 真机安装

> 状态：2026-12-16 用免费账号在 iPhone 14（iOS 26.5）上首次装机成功，走的是手工执行的 `xcodebuild … build` 加 `devicectl device install app`（就是现在 `ios:device` 的做法）；脚本自己的安装和启动这两步还没在真机上跑过，其余由 T9 验收后修订。面向使用者的完整步骤（手机上的设置、7 天重签、数据迁移、快照恢复、常见问题）见 [`docs/ios-app-guide.md`](../docs/ios-app-guide.md)，这里只列开发者要用的命令和要点。

### 一次性准备

1. Xcode → Settings… → Accounts 登录 Apple ID。免费账号会出现「<名字> (Personal Team)」。
2. Bundle ID：`io.github.double-happiness.nce` 本身就是按仓库所属的 GitHub 账号起的，可以先直接用；Xcode 报 Bundle ID 不可用时，再按上一节改 `project.yml`。**装上之后不要再改**：Bundle ID 变了就是另一个 App，沙盒里的学习数据不会带过去。
3. 固定 Team（只有走路径 A 才需要，`ios:device` 会从开发证书读出）：把 Team ID 填进 `project.yml` 的 `DEVELOPMENT_TEAM`，否则每次 `npm run ios:gen` 后都要在 Xcode 里重新选。Team ID 的查法：在 Xcode 里选过一次 Team 后，到 Build Settings 搜 `DEVELOPMENT_TEAM`。
4. iPhone（iPhone 14，iOS 26.5）用数据线连 Mac，点「信任此电脑」；在「设置 → 隐私与安全性 → 开发者模式」里打开开发者模式并重启（需要已设锁屏密码；iPhone 连过 Xcode 后这个开关才会出现）。
5. `git lfs pull`。stage 发现原声是 LFS 指针文件时会让构建失败。
6. **装机前断开全流量 VPN**（例如公司的 Cisco AnyConnect）。VPN 接管默认路由后，Mac 连不上 iPhone 的 USB 网络通道，`devicectl` 显示 `unavailable`，系统日志里 remoted 报 `No route to host`；断开后立即恢复，装完再连。
7. 开发证书要能链接到 Apple Root CA：`security find-identity -v -p codesigning` 应该列出 1 个有效身份。不带 `-v` 能看到、带 `-v` 是 0 个，通常是钥匙串缺「Apple Worldwide Developer Relations Certification Authority G3」中间证书，用 `npm run ios:device -- --fix-wwdr` 修。

### 路径 A：Xcode

```bash
npm run ios:gen
open ios/NCE.xcodeproj
```

1. `NCE` 目标 → Signing & Capabilities：勾选 Automatically manage signing，选 Team。
2. 工具栏运行目标选这台 iPhone，点 Run（`⌘R`）。preBuildScripts 会先跑 `ios-stage.js`，失败时 Xcode 构建失败，在 Report navigator 里看 stage 的输出。
3. 免费账号第一次装好后，启动会失败（不受信任的开发者）：在 iPhone 的「设置 → 通用 → VPN与设备管理」里信任这个 Apple ID，再 Run 一次。iOS 26 的菜单名待 T9 核对。

### 路径 B：命令行（推荐）

```bash
npm run ios:device
```

签名用的仍是 Xcode → Accounts 里登录的账户。脚本依次做：

1. **预检**：原声、Node、Xcode、xcodegen、签名身份、iPhone 一次查完，有问题一起列出来，不开始构建。签名身份会区分没有证书、证书过期、缺 WWDR G3 中间证书、有多个团队；iPhone 连不上而 VPN 开着时，会提示先断开 VPN。
2. **构建**：以这台 iPhone 为目标执行 `xcodebuild … build`，带 `-allowProvisioningUpdates -allowProvisioningDeviceRegistration`。iPhone 没注册过时自动注册进 Team，再生成描述文件。
3. **校验 .app**：版本、`content.pack` 的 sha1、原声数量、不含用户数据和密钥、签名有效、描述文件包含这台 iPhone。没通过就不安装。
4. **安装、启动**：`devicectl device install app`，再 `devicectl device process launch`。最后醒目打印到期时间。

为什么不用 `archive`：归档不管 `-destination` 写哪台设备，都按「Any iOS Device」签名，不会注册设备。Team 里还没有设备时会报 `Your team has no devices from which to generate a provisioning profile`。`ios:package`（出 IPA）走的是归档，所以要先成功跑过一次 `ios:device`。

想手动分步做，或者要装 Debug 版：

```bash
npm run ios:gen
xcrun devicectl list devices                    # 找到 iPhone 的名称（Name）或标识（Identifier）

xcodebuild -project ios/NCE.xcodeproj -scheme NCE -configuration Debug \
  -destination 'id=<UDID>' \
  -derivedDataPath ios/build/DerivedData-device \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM=<Team ID> CODE_SIGN_STYLE=Automatic build

xcrun devicectl device install app --device <UDID> \
  ios/build/DerivedData-device/Build/Products/Debug-iphoneos/NCE.app
xcrun devicectl device process launch --device <UDID> io.github.double-happiness.nce
```

- UDID 在 Xcode → Window → Devices and Simulators 里看，或者用 `xcodebuild -project ios/NCE.xcodeproj -scheme NCE -showdestinations` 列出来。
- `ios:device` 装的是 Release。Debug 的区别：打开了 `isInspectable`（Mac 的 Safari →「开发」菜单里能调试这台 iPhone 上的页面），日志也多记 debug 级的每个资源请求。

### 重签与更新

- 免费账号的描述文件 7 天过期，过期后 App 打不开。用同一个 Team、同一个 Bundle ID 再跑一次 `npm run ios:device`（或路径 A），就是覆盖安装（设计 §11.4）。付费账号约一年一次。
- **重装不一定续满 7 天**：本机的描述文件没过期时，Xcode 会沿用它，到期时间不变（当天重复构建已确认；快到期时会不会提前换新，待 T9 验证）。以 `ios:device` 最后打印的到期时间为准。
- 改了代码或 `data/` 之后，同样重新构建、覆盖安装。用户数据在沙盒的 overlay 里，按设计覆盖安装会保留；真机上是否保留由 T9 验证（附录 A「可靠性」）。
- **不要删除 App 再装**：会删掉沙盒里的学习数据、快照和导出的备份。换 Team（比如从免费换到付费）时，系统可能拒绝覆盖安装、必须先删旧 App，所以换之前先导出备份（是否会被拒绝由 T9 验证）。

### 读真机上的日志和沙盒

- iPhone 上：「文件」App →「我的 iPhone」→「英语学习库」，能看到 `Logs/`、`Exports/`、`Snapshots/`（`UIFileSharingEnabled`）。
- 命令行（未在真机上跑过）：

```bash
xcrun devicectl device copy from --device '<iPhone 名称>' \
  --domain-type appDataContainer --domain-identifier io.github.double-happiness.nce \
  --source Documents/Logs --destination ./ios/build/device-logs
```

## 目录与 Bundle 布局

```
ios/
  project.yml            xcodegen 工程描述（Info.plist 的键也在这里，生成的 Info.plist 不入库）
  NCE/App/               AppDelegate、SceneDelegate、WebViewController、AppSchemeHandler、
                         UserScriptLoader、DownloadCoordinator（含 ShareSheet）、AppLog、AppPaths、AppConfig
  NCE/Bridge/            BridgeModule（协议、错误码）、BridgeRouter（含内置 CoreBridge）、SelftestBridge；
                         StorageBridge（学习数据）、SpeechBridge（语音识别）、NotifyBridge（每日提醒的本地通知，L3）、
                         AudioEventsBridge（音频打断、耳机断开，L7）、SyncBridge（局域网同步的网络通道）
  NCE/Storage/           OverlayStore、SnapshotManager、PackWriter、StorageBackgroundTask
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
| `notify.*` | ✅ L3 | 每日提醒的本地通知：`status`、`request`、`schedule`、`cancel`、`settings`、`tapped`，参数和返回见设计 §8.4。排期由 `ios/runtime/reminder.js` 触发，通知正文固定写在 `NotifyBridge.swift` |
| `sync.request` | ✅ | 局域网同步的网络通道：`{ url, method: "GET"\|"POST", headers?, body?, timeoutMs? }` → `{ status, body }`，非 2xx 照常返回。只允许 `http://`，主机只能是 `localhost`、`*.local` 和内网 IPv4；`timeoutMs` 是总时限，默认 15000、上限 60000；请求体上限 10 MB、响应 20 MB；不缓存、不带 cookie。连不上 `E_OFFLINE`，超时 `E_TIMEOUT`，没有本地网络权限 `E_DENIED`，重定向到局域网之外 `E_BAD_ARGS`，响应超限 `E_IO`。`bridge.call` 自己的默认超时是 10 秒，调用时要另传更长的 `timeoutMs` |
| `sync.info` | ✅ | `{ deviceName, defaultHost }`。`deviceName` 在 iOS 16 以后通常只是「iPhone」；`defaultHost` 来自 build setting `NCE_SYNC_HOST`，`ios:package` / `ios:device` 会填本机的局域网 IP（没连网时填 `<LocalHostName>.local`；可用同名环境变量覆盖），其他构建为空 |

除了用户登录后的局域网同步（`sync.request`，登录本身也走它），App 不发网络请求；网页层的 http(s)、ws(s) 仍全部被拦截。

错误码：§8.4 的 `E_BAD_ARGS`、`E_PATH`、`E_IO`、`E_NO_SPACE`、`E_NOT_FOUND`、`E_BUSY`、`E_DENIED`、`E_UNSUPPORTED`，加上路由层的 `E_UNKNOWN_OP`（op 不在白名单）、`E_FORBIDDEN`（来源不合法），`sync.request` 的 `E_OFFLINE`，以及接口桩专用的 `E_TODO`。

原生调 JS：`BridgeHost.emit(channel:payload:)` → `window.__NCE_APP__.bridge._emit(channel, payload)`（`callAsyncJavaScript`，参数不拼字符串）；页面还没有 `__NCE_APP__` 时静默忽略。已接好 channel `app` 的 `foreground` / `background` / `memoryWarning`，channel `notify` 的 `active` / `timechange` / `fired` / `tapped`，channel `audio` 的 `interruption-began` / `interruption-ended`（带 `shouldResume`）/ `output-lost`。

原生查页面：`BridgeRouter.queryPagePlayback` 问 `window.__NCE_APP__.makingSound()`，页面此刻有没有在出声；停用音频会话之前必须先问。不要改回 `WKWebView.requestMediaPlaybackState`，它不看有没有元素在放，原因和实测写在该方法的注释里。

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

## 调试每日提醒

- App 日志里搜 `[notify]`：每次排期有变化时记一行 `提醒已重排`，带 `count`（系统里实际待发条数）、`next`（最近一条的日期）、`added`、`removed`。
- 看系统算出的触发时间（模拟器）：

```bash
xcrun simctl spawn <UDID> log show --last 5m --style compact \
  --predicate 'process == "SpringBoard" AND category == "LocalNotifications"' | grep "trigger date"
```

- 通知权限不能用 `simctl privacy` 预授权，要手动点弹窗，或用 XCUITest 点。
- 模拟器的「设置」里没有「通知」这一页，「打开系统设置」按钮会停在设置首页；可以走「App → 英语学习库 → 通知」。
- 重置通知权限：卸载 App 再装（会清掉模拟器里的学习数据）。

## 调试锁屏播放

- 锁屏控件在 `runtime/now-playing.js`，用 `navigator.mediaSession`。不要再加 `MPNowPlayingInfoCenter`：WebKit 播放时一定会替本 App 登记一份播放信息，两份会抢同一个控件。
- 页面侧只依赖 `NCE.lessonPlayback()`、`#officialAudio` 上的 `nce:sync-ui` 事件，以及 `#officialPlayBtn`、`#prevLessonBtn`、`#nextLessonBtn`。改这些名字时 `npm run test:app-now-playing` 会失败。
- 模拟器的锁屏卡片不画按钮，有时整张卡片都不出现；App 之间也不会互相打断音频。控件外观、来电、拔耳机只能在真机上看。
- 看系统实际收到的标题、时长、进度（模拟器，播放一次之后）：

```bash
xcrun simctl spawn <UDID> log show --last 2m --info --debug --style compact \
  --predicate 'subsystem == "com.apple.amp.mediaremote" AND eventMessage CONTAINS "Setting nowPlayingInfo"'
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

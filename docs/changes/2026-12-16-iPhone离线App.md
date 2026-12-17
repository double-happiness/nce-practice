# Change：iPhone 离线 App

日期：2026-12-16
状态：T0–T8 及后续修复、每日提醒（L3）、锁屏播放（L7）均已合入 `main`；2026-12-16 17:22 首次装机成功（`bb11346`）。真机验收（T9）待做，结果填在下面的表里
范围：新增 iPhone 独立离线 App（`ios/`、`scripts/ios-*.js`、`scripts/test-ios-pack.js`、`scripts/test-app-*.js`）。网页版有两处配套改动：核心接口抽到 `routes/core.js`；备份补上测验记录 exams，并在 App 模式下收起不适用的展示
设计：[iPhone 离线独立 App 技术设计](../design/ios-standalone-app-20261216.md)
依据：[服务端依赖盘点](../audit/ios-offline-audit-20261216.md)、[打包与分发调研](../research/ios-packaging-20261216.md)、[WebView 技术验证](../research/ios-webview-spike-20261216.md)
决定：2026-12-16 用户确认设计 §17 的 D1–D11 全部按推荐
使用说明：[iPhone App 使用指南](../ios-app-guide.md)

## 背景

网页版的离线能力（Service Worker、outbox 补传、离线词库和对话包）只覆盖访问过的 GET 和少数几个 POST，其余逻辑都依赖 Mac 上的 Node 服务，而 iPhone 上没有 Node。目标是在通勤、外出、飞行模式下，用 iPhone 完成每日计划：课文和原声、刷题、句型转换、情景对话「开口说」、背单词和复习、雅思听说读写和模考。

## 方案要点

- **壳**：Swift 写的 WKWebView 壳，用 `app://localhost` 原样加载 `public/`；MP3 由 scheme handler 处理 Range / 206。
- **服务端逻辑原样运行**：原生在页面脚本之前注入 `ios/runtime/`。注入脚本在页面里拦截 `fetch('/api/…')`，用极小的 CommonJS 加载器把 `routes/`、`lib/` 不改一行地跑在 WebView 里。
- **存储**：Overlay VFS 替换 `fs`，包内内容只读，用户数据由原生落盘（写请求等落盘确认后才响应）；每日快照、导入前快照、从快照恢复由原生做。
- **内容**：`scripts/ios-stage.js` 把代码和内容分片原样装进 `content.pack`，原声和真人发音打进 App。
- **语音**：原生 `SFSpeechRecognizer` 本机识别，加上和 `webkitSpeechRecognition` 同接口的 polyfill；TTS 和录音用 WebView 自带的能力。
- **不做**：写作 AI 批改、自动同步、上架。每日提醒（L3）和锁屏播放（L7）原定不做，2026-12-16 用户要求加上，已实现。
- **数据迁移**：导出 / 导入备份文件，导入前自动快照。

## 决定（D1–D11，全部按推荐）

| # | 决定 |
|---|---|
| D1 | lib 和 routes 原样在 App 里运行；server.js 的核心端点抽到 `routes/core.js`，路由挂载按文件名排序 |
| D2 | 先用免费 Apple ID 开发验证，日常依赖之前换付费账号 |
| D3 | iPhone 14，iOS 26.5；部署目标 iOS 17.0，至少 2 GB 空闲 |
| D4 | 写作 AI 批改在 App 内关闭，只能看以前的结果；以后可做 Keychain + 原生直连（L4） |
| D5 | 数据迁移用导出 / 导入（覆盖 + 快照）；合并导入以后再做，不做自动同步 |
| D6 | 接受 xcodegen（Homebrew 工具，只生成 `ios/` 下的工程）和 `scripts/ios-stage.js`（纯 Node，只装箱不转换） |
| D7 | 原声全量打进 App |
| D8 | 先做真机探针 P0 |
| D9 | `lesson-texts.json` 在 App 里当用户数据，可编辑，编辑后的版本存进 overlay |
| D10 | 备份补上 exams（网页版同时生效，格式向后兼容） |
| D11 | Bundle ID 暂用 `io.github.double-happiness.nce`，显示名「英语学习库」；`data/ielts/local/` 默认不打包 |

## 改动清单

### 调研与设计

| 提交 | 改动 |
|------|------|
| `4c0cbfe` docs(audit) | iOS 离线独立 App 的服务端依赖盘点 |
| `e878e45` docs(research) | iOS 打包与分发路线调研 |
| `3591ca5` docs(research) | iOS WebView 技术验证报告与原型源码 |
| `9aa9e26` docs(design) | iPhone 离线独立 App 技术设计 |

### 已合入

**T0 工程骨架与接口桩**

| 提交 | 改动 |
|------|------|
| `63f7963` chore(ios) | `.gitignore` 忽略 xcodegen 生成物、`ios/build/` 和生成的 Info.plist |
| `e6d00f5` feat(ios) | `ios/runtime/` 11 个 UMD 运行时脚本的接口桩 |
| `d00158d` feat(ios) | `scripts/ios-stage.js` T0 版：拷贝运行时、生成注入清单 `userscripts.json` |
| `97d49ed` feat(ios) | App 壳工程：`ios/project.yml`、`AppSchemeHandler`（Range 206/416、路径逃逸检查）、`WebViewController`（拦截 http(s)、导航策略、WKDownload 加分享面板、JS 对话框）、原生桥、App 日志、XCTest |
| `2b6c6e8` feat(ios) | 原生存储与语音识别接口桩（T6、T7 接手），每日快照入口先接好 |
| `f732bd9` feat(ios) | `scripts/ios-sim-test.js` build-only 版：模拟器构建、安装、启动 |
| `f7dfeeb` test(ios) | iOS 相关测试脚本桩 |
| `178e189` chore(ios) | package.json 新增 9 条命令：`ios:stage`、`ios:gen`、`ios:build:sim`、`ios:test:sim`、`test:ios-pack`、`test:app-vfs`、`test:app-runtime`、`test:speech-polyfill`、`test:backup` |
| `09c8c9a` test(ios) | T0 冒烟探针 `smoke-probe.js`（`-smokeProbe` 启动） |
| `2afb5a7` docs(ios) | `ios/README.md` 与 T0 验证结论 |

**T1 服务端：抽出 routes/core.js**

| 提交 | 改动 |
|------|------|
| `77950a2` test(server) | `scripts/test-core-routes.js`：改动前后两个服务逐条对拍 |
| `43754c4` refactor(server) | 功能路由按文件名排序挂载 |
| `014efa3` refactor(server) | 8 个核心端点原样搬到 `routes/core.js` |
| `26557d4` fix(server) | `routes/core.js` 加载失败时直接启动失败 |
| `15738f0` docs(server) | 更正注释里核心接口的出处 |

**T2 网页侧：备份补齐与 App 展示收敛**

| 提交 | 改动 |
|------|------|
| `ffea45e` feat(backup) | 备份补上 exams，备份页数据概览加「测验次数」；格式 version 仍为 1 |
| `30c2cf5` test(backup) | `scripts/test-backup.js` 备份导出导入集成测试 |
| `2ad5b25` feat(ios) | App 模式（`window.__NCE_APP__`）下：不挂离线下载卡、不渲染学习提醒卡、AI 未开启文案改为 App 版、声音指引加 iPhone 路径 |
| `9841033` fix(ios) | App 模式下选不到英文声音时也给出安装语音的说明（App 把 `navigator.onLine` 固定为 true，原来的提示永远不会出现） |

**T3 stage 脚本与 pack 格式**

| 提交 | 改动 |
|------|------|
| `c4b48c0` feat(ios) | `ios/runtime/pack-format.js`：NCEPACK1 编解码、索引查找、sha1 校验 |
| `91bf1fe` feat(ios) | `scripts/ios-stage.js` 实现 `buildPack()` / `stage()`：数据校验、LFS 检查、data/ 白名单与隐私断言、require 闭包与 Node API 静态扫描，生成 `content.pack` 和 `pack-report.json` |
| `c73c07d` test(ios) | `scripts/test-ios-pack.js` 36 项，附给 T6 原生测试用的字节向量 |

**T4 VFS、Node shim 与 CommonJS 加载器**

| 提交 | 改动 |
|------|------|
| `f80d460` feat(ios) | `ios/runtime/vfs.js`：Overlay VFS、落盘批次、启动安全阀 |
| `44a553f` feat(ios) | `ios/runtime/node-shims.js`：fs / path / crypto / process / `@anthropic-ai/sdk` 的最小实现，不支持的调用抛 `E_APP_UNSUPPORTED` |
| `2c72367` feat(ios) | `ios/runtime/cjs-loader.js`：运行时 CommonJS 加载器 |
| `0c94c9d` test(ios) | `scripts/test-app-vfs.js` 32 项，含与 Node 原生 require 对拍 |

**T5 本地 API 与启动**

| 提交 | 改动 |
|------|------|
| `634522c` feat(ios) | mini-express 路由与请求响应（T5） |
| `979f3d4` feat(ios) | 原生桥客户端（T5） |
| `642fe94` feat(ios) | 页面内拦截 /api 的本地 API 层（T5） |
| `946fb7d` feat(ios) | App 运行时启动流程（T5） |
| `5f3e3b5` test(ios) | 本地 API 与 Express 对拍（T5） |
| `de76747` feat(ios) | 快照恢复后停止提交，不进 degraded（对齐 T6） |
| `2b1db49` fix(ios) | 无原生桥时 __NCE_APP__.bridge.call 的错误也带 code（对齐 T7） |
| `899a748` test(ios) | 快照恢复后停止提交与 T7 桥接口的测试，对拍跟上判分修复 |
| `1f06712` test(ios) | 对拍语料补上完整台本接口 GET /api/dialogue/:id/script |

**T6 原生存储与快照**

| 提交 | 改动 |
|------|------|
| `fa43fe6` feat(ios) | 存储公共工具与 NCEPACK1 编码（T6） |
| `49ce9c6` feat(ios) | 原生 overlay 存储：批量提交、路径校验与 overlay pack（T6） |
| `5db1acf` feat(ios) | 每日快照、导入前快照与恢复（T6） |
| `ff42e2d` feat(ios) | 存储桥 fs.* 与 /__native/fs/pack（T6） |
| `9aec93a` test(ios) | 存储测试用 pack 字节向量与生成脚本（T6） |
| `1e02186` test(ios) | 存储与快照 XCTest，覆盖 T6 验收 1–5 |

**T7 离线语音识别**

| 提交 | 改动 |
|------|------|
| `66b39d1` feat(ios) | 页面语音识别 polyfill，转给原生离线识别（T7） |
| `8334a43` feat(ios) | 原生离线语音识别桥 SpeechBridge（T7） |
| `c4e39f1` test(ios) | 语音识别 polyfill 与 local-asr、对话、口语用法的兼容测试（T7） |

**T8 自测与 App 信息页**

| 提交 | 改动 |
|------|------|
| `80c7cdf` feat(ios) | 模拟器自测流程 selftest（T8） |
| `b6fd5fc` feat(ios) | App 信息页（T8） |
| `f29bfa2` feat(ios) | ios:test:sim 完整自动化（T8） |
| `9815af6` test(ios) | 自测与信息页的 Node 测试（T8） |
| `442d0d1` feat(ios) | fatal 遮罩加「查看快照并恢复」「导出日志」入口（T8） |

**出包与装机**

| 提交 | 改动 |
|------|------|
| `3a962f1` feat(ios) | 出包脚本 ios-package.js（归档、导出、校验、安装） |
| `313cbc4` chore(ios) | package.json 新增 ios:package 与 ios:device |
| `38fbbb9` fix(ios) | ios:device 改为构建后直接安装，首装自动注册设备 |
| `a48905e` fix(ios) | 出包读 Team ID 只认 Apple 签发的开发证书 |
| `7626f71` feat(ios) | 出包预检识别缺 WWDR G3 中间证书，--fix-wwdr 一键导入 |
| `ca94226` feat(ios) | 装机预检识别 VPN 挡住真机连接 |
| `d37f2ca` docs(ios) | 补充真机安装、更新、到期重签步骤与 VPN 说明 |

**代码审查后的修复**

T0–T2、T4 在 12-16 下午审查，T5–T7 在装机当天晚上补做审查；学习数据那 4 处修复另外做了独立复查。

| 提交 | 改动 |
|------|------|
| `4dc718d` fix(backup) | 导入前逐键校验结构，拦住会让接口 500 的备份 |
| `66f8f64` fix(backup) | 导入改为先全部校验再写入 |
| `5587b03` fix(ios) | shim 的 process.pid 每次启动随机，避免损坏备份同名覆盖 |
| `5af02f7` fix(pwa) | App 模式下不注册 Service Worker |
| `3a8585d` fix(server) | 判分接口跳过非对象的答案项 |
| `d22edd1` fix(ios) | VFS 的 EISDIR 报错文案与 Node 一致 |
| `0493593` fix(ios) | 桥回复加兜底与按 op 的看门狗 |
| `744c027` fix(ios) | logs.export 弹不出分享面板时回 E_IO |
| `76f3ffa` fix(ios) | 下载只放行 app 与 blob |
| `4dceadb` fix(ios) | 内容进程终止后的恢复与重载上限 |
| `fbf0e9f` fix(ios) | 拦截规则编译失败时重试并停止加载，补 ws(s) 规则 |
| `696b7a6` fix(ios) | 运行时脚本不可用时 Release 停止加载 |
| `b0fa1da` fix(ios) | 日志整行限幅与单日上限 |
| `3580546` fix(ios) | 启动时不激活音频会话，记录打断 |
| `24afbde` fix(ios) | Range 头语法非法时返回全量 |
| `09db4de` fix(ios) | selftest 桥只在自测启动时注册并限制报告大小 |
| `a8351d6` fix(ios) | 原生路由加超时兜底 |
| `f3408ab` fix(ios) | 存储与语音桥按 op 声明看门狗时长 |
| `c0f76fc` fix(ios) | 快照恢复后的提交拒绝改用专用错误码 E_RESTORED |
| `1ff3ebb` test(ios) | 音频会话从启动状态切换录音并恢复（对齐 T7） |
| `90fe704` docs(ios) | 设计 §8.4 补充桥错误码 E_TIMEOUT 与漏回复兜底 |
| `cc85731` fix(backup) | 导入后显示跳过的部分与原因，写入中途失败时列出明细 |
| `9f5ab70` fix(ios) | ios:stage 的数据校验不再建默认档案 |
| `7370ec4` fix(profile) | App 里删除档案的确认文案改为在 App 信息页恢复快照 |
| `1370fd7` fix(ios) | 识别器暂时不可用时回可重试的 E_BUSY |
| `06c584d` fix(ios) | 网页内容进程被系统回收时中止原生识别 |
| `e391e67` fix(ios) | 页面还在录音时推迟恢复音频类别 |
| `4b80170` fix(ios) | 识别结束后释放音频会话，后台音乐能恢复 |
| `17484ab` fix(app) | App 里语音识别不再提云端，也不走「改用云端」 |
| `e8215e7` fix(app) | App 里的麦克风权限提示改为去「设置」里打开 |
| `760e7a4` docs(help) | 帮助页说明 iPhone App 里的语音识别始终在本机 |
| `727bc80` fix(ios) | 恢复快照中途被杀后能找回原来的数据，不再当成首次启动 |
| `2b86571` fix(ios) | 一条写不成的操作不再堵死之后所有学习记录的落盘 |
| `a404837` fix(ios) | 进后台时立即补交没落盘的学习记录，不再等退避 |
| `a90f6e4` fix(ios) | 恢复快照超时时如实提示结果未知，不再说「数据没有改动」 |

**界面走查**

| 提交 | 改动 |
|------|------|
| `82e59ae` fix(ios) | 状态栏区域加背景，滚动时内容不再透出 |
| `3b9a1ef` fix(ios) | 底部浮层让出 Home 指示条，滚到底时不再上移 |
| `0324319` fix(ios) | 状态栏那一条的颜色和顶栏真正一致 |
| `f26ef23` fix(ios) | 打开浮层时状态栏跟着变暗 |
| `36eb0b7` fix(ios) | 点输入框时页面不再自动放大 |
| `c1e1861` fix(ios) | 查词浮层打字时输入框不再掉到键盘后面 |
| `1d43d8e` fix(ios) | 长按按钮和标签不再选中文字 |
| `945270b` fix(ios) | 扩大喇叭、收藏星、主题圆点等小图标的点击范围 |
| `b6e9679` fix(ios) | 打卡热力图不再撑出卡片 |
| `d25e4b2` fix(ui) | 词表页手机宽度下释义不再挤成一字一行 |
| `86b2231` fix(ui) | 下拉框文字不再压住右侧箭头 |
| `4f2086b` fix(ui) | 打开课文后顶部不再被吸顶的顶栏挡住 |
| `caa61a6` fix(ui) | 课文页头部在手机宽度下不再竖排、拆列 |
| `88d3597` fix(ielts) | 模考状态条和测验计时条不再被顶栏盖住 |
| `314847d` fix(ui) | 英文作答框和搜索框关掉自动纠错、首字母大写 |
| `ce81c23` fix(ios) | 页脚和使用说明在 App 里不再提本地服务器和 npm 命令 |
| `e2f0515` fix(theme) | 深色玻璃主题下课文页和各练习页的文字看得清 |

**每日学习提醒（L3）**

| 提交 | 改动 |
|------|------|
| `b3d945c` feat(ios) | 原生桥新增 notify.*，用本地通知做每日提醒 (L3) |
| `2d58f6e` refactor(pwa) | 把「今日是否达标」抽成 isTodayMet，供 App 提醒共用 (L3) |
| `0ba7903` feat(ios) | 新增 reminder.js，按当前档案和进度重排每日提醒 (L3) |
| `cfe66c4` feat(plan) | App 的学习计划页显示本地通知提醒卡 (L3) |
| `944ab52` docs(design) | 补上 notify.* 协议和每日提醒的排期规则 (L3) |
| `6dd04dd` chore | 补上 test:app-reminder 命令 (L3) |
| `3831206` docs(ios) | 补充每日学习提醒的用法、规则和调试方法 (L3) |

**锁屏播放（L7）**

| 提交 | 改动 |
|------|------|
| `18949d5` feat(ios) | 把音频打断和耳机断开推给页面 (L7) |
| `f8b73d9` feat(ios) | 锁屏和控制中心显示课文原声的播放控件 (L7) |
| `9c43fa7` fix(ios) | 课文放完的同时来电，通话结束后不再从头重播 (L7) |
| `18b05a1` fix(ios) | 识别结束后按页面真实的出声状态决定是否释放音频会话 (L7) |
| `6859e3f` chore | 补上 test:app-now-playing 命令 (L7) |
| `f9c8dd6` docs(ios) | 补充锁屏听课文原声的用法和调试方法 (L7) |
| `5f33c7c` chore(pwa) | SW_VERSION 升到 v66，让锁屏播放的前端改动生效 (L7) |

**网页版回归时发现的旧缺陷**

| 提交 | 改动 |
|------|------|
| `592aeba` test(web) | 新增网页版整体回归脚本（在线 / 场景 A / 场景 B / SW 升级 / App 模式模拟） |
| `552ddc3` fix(practice) | 出题请求失败时不再抛未处理的异常 |
| `846cc04` fix(exam) | 测验和刷题抽到同一道选择题时不再互相清掉答案 |
| `4017db5` fix(profile) | 新建档案的图标不再被截成乱码 |

## 实现中对设计的调整

| 项 | 设计原文 | 实际 | 出处 |
|---|---|---|---|
| `nce_pid` cookie | 先写 `document.cookie`，读不回再覆盖 getter | `app://` 下 cookie 不能读写，T5 直接用覆盖 `Document.prototype.cookie` 的方案 | T0 结论（`ios/README.md`） |
| 导出时立即 revoke（R16） | 失败就延迟 60 s 再 revoke | 模拟器上立即 revoke 照样能下载，不加延迟；真机待 T9 复核 | T0 结论 |
| 恢复快照 | 旧数据改名挪开、新数据改名挪入 | 两步之间被杀会以空数据启动，改为一步交换（`RENAME_SWAP`），启动时自动找回残留 | `727bc80` |
| 批次落盘 | 遇错即停，整批重试 | 跳过失败的操作继续落盘，只重试失败的几条（`partial`） | `2b86571` |
| 识别后的音频会话 | 切回 playback 并保持激活 | 确认页面没有出声、没有录音后停用，让后台音乐恢复 | `4b80170` |
| 首次装机 | `xcodebuild archive` | 归档不会注册设备，改为以 iPhone 为目标 `build` 再安装 | `38fbbb9` |
| JS 对话框 | 没写 | WKWebView 不实现 `alert` / `confirm` / `prompt` 的回调时，导入确认、新建和改名档案会失效，T0 补上 | `97d49ed` |
| 分享面板 | 没写 | 延迟弹出期间再次 present 会让 App 崩溃，统一走 `ShareSheet.presentSafely` | `97d49ed` |
| 加载器包装 | `new Function` | 改用间接 eval，CSP 要求相同，错误栈行号和原文件一致 | `2c72367` |
| 桥错误码 | §8.4 只有各 op 的错误码 | 路由层另有 `E_UNKNOWN_OP`、`E_FORBIDDEN`，接口桩用 `E_TODO`，已补进设计 | T9 文档草稿 |
| stage 黑名单 | §6.2 | 新增 `data/reference/rd-english-cn/`（只给导入脚本用） | `91bf1fe` |
| App 内选不到英文声音 | 声音指引只在离线时出现 | App 把 `onLine` 固定为 true，改为 App 模式下同样提示 | `9841033` |

## 验证（2026-12-17，全部改动合入后的代码）

| 项 | 结果 |
|------|------|
| `npm run validate` 与全部 25 个 `test:*` | 通过 |
| `node scripts/test-app-selftest.js` | 27/27 |
| XCTest（iPhone 17 模拟器） | 172 个通过，编译零警告 |
| `npm run ios:test:sim` | 18 项 PASS、0 FAIL：含写入后 0.5 s 内 kill -9 再核对数据、正常退出后核对、App 信息页恢复快照、全程网络连接为 0 |
| 网页版回归 `scripts/test-web-regress.js` | 367/367：在线、断外网、停服务三种网络情况，Service Worker 升级，模拟 App 模式 |
| 学习数据修复的独立复查 | 随机写入失败 4000 轮、恢复快照中途随机 SIGKILL 300 次，数据都完整；`bb11346` 版留下的几种残留能正常找回 |
| 真机签名构建 | `ios:device` 对 iPhone 14 的签名构建 18/18 通过；脚本自己的安装和启动还没在真机上跑过 |
| **还没验证** | 下面的真机验收表，特别是「重点项」 |

## 真机验收（设计附录 A，T9 填写）

- 设备：iPhone 14，iOS 26.5
- 构建：buildId（T9 填）
- 账号：免费 Apple ID（Personal Team）
- 日期：（T9 填）

前置条件：从 Mac 导入一份真实备份。打开飞行模式，Wi-Fi 和蓝牙也关掉。从后台上划强杀 App 后冷启动。

| 模块 | 步骤 | 期望 | 结果 | 现象 / 备注 |
|---|---|---|---|---|
| 启动 | 冷启动 | 2 s 内首页出现今日学习和顶栏统计，没有任何「服务」「网络」相关的报错提示 |  |  |
| 教材 | 打开第 1 册第 1 课 → 播放原声、拖动、分段跟读 → 点单词听真人发音 → 切到下一课 → 在「我的原文」里保存一段 | 播放和拖动都正常；保存后重启还在 |  |  |
| 刷题 | 出题 → 整卷提交 → 错题本 → 错题重练 → 重置进度 | 判分正确；进度和顶栏统计同步更新 |  |  |
| 测验 | 生成 → 提交 → 历史 | 历史里有记录（导入的旧记录也在） |  |  |
| 句型转换 | 筛选 → 逐步作答 → 统计 | 判分和中文提示正常 |  |  |
| 理解训练 | 出题 → 判分 | 正常 |  |  |
| 情景对话 | 列表 → 进入一篇 → 朗读 → 「开口说」（离线识别）→ 打字作答 → 完成 → 错句进复习 | 识别能出结果；完成记录和统计正确 |  |  |
| 词汇 | 查词典（检索、详情）→ 生词本收藏和取消 → 背单词（三档评级、默写）→ 听力、阅读、总词汇量三种测试走完 → 趋势 | 全部正常；做完词汇量测试后首页卡片更新 |  |  |
| 复习 | 加入 → 到期列表 → 判分 | 正常 |  |  |
| 计划、统计 | 学习计划、徽章、语法统计、水平页 | 数据和操作一致；没有离线下载卡 |  |  |
| 雅思 | 档案 → 26 周计划打勾 → 词汇浏览和诊断 → 写作提交（AI 区只显示「未开启」或旧结果）→ 口语（录音回放，开启实时转写）→ 听力（TTS 朗读、交卷判分）→ 阅读交卷 → 整套模考 → 知识库进度 → 外部成绩增删 → 弱项分析 → 记录页 | 全部正常；口语能出转写；听力能出声 |  |  |
| 数据 | 导出备份（分享面板存到「文件」）→ 导入备份（文件选择器）→ 新建、切换、改名、删除档案 → App 信息页恢复导入前快照 | 导入前自动有快照；恢复后数据回到导入前 |  |  |
| 可靠性 | 提交后立即上划强杀，重复 20 次；重启 iPhone；用新构建覆盖安装；免费账号到 7 天后重签 | 已经显示结果的记录全部还在 |  |  |
| 声音环境 | 打开静音开关后播放原声和 TTS；插拔耳机 | 静音开关打开也能出声（记录现象）；见下面「重点项」第 1 条 |  |  |

### 重点项（约 15 分钟，这些只有真机能确认）

| # | 步骤 | 期望 | 结果 |
|---|---|---|---|
| 1 | 打开一课，点「播放原声」，锁屏 1 分钟；在锁屏上暂停、继续、快进、拖进度 | 声音不断；锁屏显示课文名、册和课号、进度；按钮都有反应 |  |
| 2 | 播放原声时拔掉耳机（或断开蓝牙耳机） | 自动暂停，不外放 |  |
| 3 | 播放原声时让别人打来电话，挂断 | 挂断后接着播放 |  |
| 4 | 情景对话点「开口说」，允许两个权限，说一句英文 | 能识别出来；状态栏的橙色麦克风点很快消失 |  |
| 5 | 打开飞行模式，再做一次第 4 项 | 仍能识别 |  |
| 6 | 雅思口语打开「实时转写」，答 30 秒，中间停 10 秒，再回听录音 | 转写能继续；录音有声音 |  |
| 7 | 用音乐 App 放歌，回到本 App 做一次「开口说」 | 识别结束约 3 秒后，音乐接着放 |  |
| 8 | 学习计划 → 学习提醒，打开并允许通知，时间设到 2 分钟后，锁屏 | 到点亮屏并有声音；点通知进入学习计划页 |  |
| 9 | 打开静音开关，播放原声 | 仍有声音 |  |
| 10 | 做几道题，马上从后台划掉 App，再打开 | 刚才的记录还在 |  |

可靠性那一行的四项（强杀、重启手机、覆盖安装、免费账号重签）必须做（设计 §15.3）。T9 另外两项验收：

| 项 | 结果 | 备注 |
|---|---|---|
| 连续使用 3 天，数据没有异常 |  |  |
| 网页版回归（设计 §15.4：现有全部测试；离线场景 A、B 行为不变） |  |  |

## 已知限制

- 不做：写作 AI 批改（L4）、合并导入（L5）、iPad 和横屏、上架。
- 锁屏后继续播放只限课文原声；情景对话「朗读整段」和雅思听力是语音合成，锁屏后会暂停（L1 未做）。
- 每日提醒的设置只存在手机本地，不进备份；连续 60 天没打开 App，提醒自动停，打开一次恢复。
- 免费账号 7 天过期，过期后要用 Mac 重签（R8），日常依赖前换付费账号。
- 导入备份是覆盖式的，两端交替使用会丢掉被覆盖一端的新记录（R14）；导入前快照可以回退。
- 在 App 里编辑过的「我的原文」会一直遮住新构建里的版本（R13）。
- 删除档案后只能从 App 信息页恢复删除前的快照，恢复会让所有档案一起回到那个时间点。

## 遗留（T9 收尾时处理）

- 填真机验收表；补冷启动耗时、接口 P95、存储占用等实测数字。
- 补完 `docs/ios-app-guide.md` 里的【待 T9 实测】和【待核对】。
- 设计 §11.4 第 2 步写的是在 Xcode 的 Signing 页里改 Bundle Identifier，但工程由 `ios/project.yml` 生成，改了会被 `npm run ios:gen` 覆盖。应以 `ios/README.md` 为准，改 `project.yml` 的 `NCE_BUNDLE_ID`。

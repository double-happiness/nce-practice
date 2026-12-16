# Change：iPhone 离线 App（草稿）

日期：2026-12-16
状态：**草稿**。T0–T4 已合入 `main`；P0、T5–T8 进行中；T9 的真机验收要等全部合入后再做，届时补全本文的验收结果、验证和遗留
范围：新增 iPhone 独立离线 App（`ios/`、`scripts/ios-*.js`、`scripts/test-ios-pack.js`、`scripts/test-app-*.js`）。网页版有两处配套改动：核心接口抽到 `routes/core.js`；备份补上测验记录 exams，并在 App 模式下收起不适用的展示
设计：[iPhone 离线独立 App 技术设计](../design/ios-standalone-app-20261216.md)
依据：[服务端依赖盘点](../audit/ios-offline-audit-20261216.md)、[打包与分发调研](../research/ios-packaging-20261216.md)、[WebView 技术验证](../research/ios-webview-spike-20261216.md)
决定：2026-12-16 用户确认设计 §17 的 D1–D11 全部按推荐
使用说明：[iPhone App 使用指南](../ios-app-guide.md)（草稿）

## 背景

网页版的离线能力（Service Worker、outbox 补传、离线词库和对话包）只覆盖访问过的 GET 和少数几个 POST，其余逻辑都依赖 Mac 上的 Node 服务，而 iPhone 上没有 Node。目标是在通勤、外出、飞行模式下，用 iPhone 完成每日计划：课文和原声、刷题、句型转换、情景对话「开口说」、背单词和复习、雅思听说读写和模考。

## 方案要点

- **壳**：Swift 写的 WKWebView 壳，用 `app://localhost` 原样加载 `public/`；MP3 由 scheme handler 处理 Range / 206。
- **服务端逻辑原样运行**：原生在页面脚本之前注入 `ios/runtime/`。注入脚本在页面里拦截 `fetch('/api/…')`，用极小的 CommonJS 加载器把 `routes/`、`lib/` 不改一行地跑在 WebView 里。
- **存储**：Overlay VFS 替换 `fs`，包内内容只读，用户数据由原生落盘（写请求等落盘确认后才响应）；每日快照、导入前快照、从快照恢复由原生做。
- **内容**：`scripts/ios-stage.js` 把代码和内容分片原样装进 `content.pack`，原声和真人发音打进 App。
- **语音**：原生 `SFSpeechRecognizer` 本机识别，加上和 `webkitSpeechRecognition` 同接口的 polyfill；TTS 和录音用 WebView 自带的能力。
- **MVP 不做**：写作 AI 批改、每日提醒通知、自动同步、锁屏或后台播放、上架。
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

### 进行中

| 任务 | 内容 | 状态 |
|------|------|------|
| P0 | 真机探针：WebView 自带识别、`en-US` 本机识别、录音与识别同时用麦克风、飞行模式下的声音列表、大 MP3 拖动与锁屏、cookie、立即 revoke 的下载、重装后数据保留 | 进行中 |
| T5 | mini-express、local-api、fetch 拦截与启动编排；115 个端点和 Express 对拍（`test:app-runtime`） | 进行中 |
| T6 | 原生存储与快照：`StorageBridge`、`OverlayStore`、`SnapshotManager`、`PackWriter`，`/__native/fs/pack` | 进行中 |
| T7 | 离线语音识别桥与 polyfill（`test:speech-polyfill`） | 进行中 |
| T8 | 模拟器一键自测（`ios:test:sim`）、App 信息页 | 进行中 |
| T9 | 集成、真机验收、文档 | 文档草稿已写（见下），真机验收等 T5–T8 合入 |

T9 文档草稿（本批提交，合入后补提交号）：

- 新增 `docs/ios-app-guide.md` 使用指南（草稿）和本文。
- `ios/README.md`：补全「真机安装」，更新 `ios:stage` 的命令说明。
- 根目录 `CLAUDE.md`：「目录结构」「常用命令」补上 `ios/` 和 iOS 相关命令。
- 设计 §8.4 补上桥的 3 个错误码：`E_UNKNOWN_OP`、`E_FORBIDDEN`、`E_TODO`。

## 实现中对设计的调整

| 项 | 设计原文 | 实际 | 出处 |
|---|---|---|---|
| `nce_pid` cookie | 先写 `document.cookie`，读不回再覆盖 getter | `app://` 下 cookie 不能读写，T5 直接用覆盖 `Document.prototype.cookie` 的方案 | T0 结论（`ios/README.md`） |
| 导出时立即 revoke（R16） | 失败就延迟 60 s 再 revoke | 模拟器上立即 revoke 照样能下载，不加延迟；真机待 T9 复核 | T0 结论 |
| JS 对话框 | 没写 | WKWebView 不实现 `alert` / `confirm` / `prompt` 的回调时，导入确认、新建和改名档案会失效，T0 补上 | `97d49ed` |
| 分享面板 | 没写 | 延迟弹出期间再次 present 会让 App 崩溃，统一走 `ShareSheet.presentSafely` | `97d49ed` |
| 加载器包装 | `new Function` | 改用间接 eval，CSP 要求相同，错误栈行号和原文件一致 | `2c72367` |
| 桥错误码 | §8.4 只有各 op 的错误码 | 路由层另有 `E_UNKNOWN_OP`、`E_FORBIDDEN`，接口桩用 `E_TODO`，已补进设计 | T9 文档草稿 |
| stage 黑名单 | §6.2 | 新增 `data/reference/rd-english-cn/`（只给导入脚本用） | `91bf1fe` |
| App 内选不到英文声音 | 声音指引只在离线时出现 | App 把 `onLine` 固定为 true，改为 App 模式下同样提示 | `9841033` |

## 验证（截至 T0–T4 合入）

| 项 | 结果 |
|------|------|
| 模拟器冒烟（iPhone 17，iOS 26.4.1，Xcode 26.4.1，`-smokeProbe`） | 首页渲染、无 JS 错误；静态资源全部 200；`/api/*` 返回 501 JSON；原声 206 与拖动；http(s) 被拦截；导出写到 `Documents/Exports` 并弹出分享面板；JS 对话框正常 |
| Xcode 构建 | Debug、Release 零警告；XCTest 4 个用例通过 |
| `npm run ios:stage` | 394 个条目（模块 67、内容 327），`content.pack` 11.6 MB；隐私断言通过；构建出的 App 约 591 MB |
| `npm run test:ios-pack` | 36 项通过 |
| `npm run test:app-vfs` | 32 项通过，真实 lib 的加载结果和 Node 原生 require 一致（1473 题 / 276 课） |
| `npm run test:backup` | 7/7 |
| `node scripts/test-core-routes.js` | 改动前后 57 条请求全部一致 |
| T2 浏览器检查（Playwright + Chrome） | 39 项：网页版行为不变，模拟 App 模式时卡片和文案按预期收起；离线场景 A、B 正常 |
| `npm run validate` 与现有全部 `test:*` | 各任务合入前均通过 |
| **还没验证** | 真机（T9）；`test:app-runtime`、`test:speech-polyfill` 还是桩（T5、T7）；`ios:test:sim` 的自测阶段（T8） |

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
| 计划、统计 | 学习计划、徽章、语法统计、水平页 | 数据和操作一致；没有提醒卡和离线下载卡 |  |  |
| 雅思 | 档案 → 26 周计划打勾 → 词汇浏览和诊断 → 写作提交（AI 区只显示「未开启」或旧结果）→ 口语（录音回放，开启实时转写）→ 听力（TTS 朗读、交卷判分）→ 阅读交卷 → 整套模考 → 知识库进度 → 外部成绩增删 → 弱项分析 → 记录页 | 全部正常；口语能出转写；听力能出声 |  |  |
| 数据 | 导出备份（分享面板存到「文件」）→ 导入备份（文件选择器）→ 新建、切换、改名、删除档案 → App 信息页恢复导入前快照 | 导入前自动有快照；恢复后数据回到导入前 |  |  |
| 可靠性 | 提交后立即上划强杀，重复 20 次；重启 iPhone；用新构建覆盖安装；免费账号到 7 天后重签 | 已经显示结果的记录全部还在 |  |  |
| 声音环境 | 打开静音开关后播放原声和 TTS；插拔耳机；锁屏 | 静音开关打开也能出声（记录现象）；锁屏的表现只记录，不作为 MVP 的判据 |  |  |

可靠性那一行的四项（强杀、重启手机、覆盖安装、免费账号重签）必须做（设计 §15.3）。T9 另外两项验收：

| 项 | 结果 | 备注 |
|---|---|---|
| 连续使用 3 天，数据没有异常 |  |  |
| 网页版回归（设计 §15.4：现有全部测试；离线场景 A、B 行为不变） |  |  |

## 已知限制

- MVP 不做：写作 AI 批改（L4）、每日提醒通知（L3）、合并导入（L5）、锁屏或后台播放（L7）、iPad 和横屏、上架。
- 免费账号 7 天过期，过期后要用 Mac 重签（R8），日常依赖前换付费账号。
- 导入备份是覆盖式的，两端交替使用会丢掉被覆盖一端的新记录（R14）；导入前快照可以回退。
- 在 App 里编辑过的「我的原文」会一直遮住新构建里的版本（R13）。
- 删除档案的确认框写着「可手工找回」，这对 App 不成立（回收目录在 App 内部，「文件」里看不到），留给 L8 文案适配。

## 遗留（T9 收尾时处理）

- 填真机验收表；补冷启动耗时、接口 P95、存储占用等实测数字。
- 补完 `docs/ios-app-guide.md` 里的【待 T9 实测】和【待核对】。
- `ios/README.md` 的「当前进度：T0 工程骨架」和「App 约 580 MB」两处已过时（stage 实测 App 约 591 MB），这次只能改「真机安装」和 `ios:stage` 两处，没有动。
- 设计 §11.4 第 2 步写的是在 Xcode 的 Signing 页里改 Bundle Identifier，但工程由 `ios/project.yml` 生成，改了会被 `npm run ios:gen` 覆盖。应以 `ios/README.md` 为准，改 `project.yml` 的 `NCE_BUNDLE_ID`。
- 本批文档提交合入后，在上面「T9 文档草稿」里补提交号。

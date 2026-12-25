# nce-practice · 英语学习库

## 技术栈
- Node.js 20（CommonJS，`'use strict'`）+ Express 4，包管理器 npm；另有 `@anthropic-ai/sdk`（纯 JS，只给写作 AI 批改用，未配 `ANTHROPIC_API_KEY` 时不调用）
- 存储：JSON 文件（`lib/store.js` 原子写），无数据库
- 前端：原生 HTML/CSS/JS，零构建；PWA（`public/sw.js`、`manifest.json`）
- 原声 MP3：`public/audio/nce/*.mp3` 由 Git LFS 托管（约 550MB）

## 目录结构
```
server.js        核心 API + 静态托管 + 自动挂载 routes/*.js 到 /api
lib/             业务逻辑（data 加载、grade 判分、store 读写、profile 档案、srs 等）
routes/          功能路由，一功能一文件，导出 Express Router，启动时自动挂载
public/          前端；public/js/feat-*.js 通过 NCE.registerFeature 自注册标签页
data/            题库/课程/对话/句型转换等内容分片（questions/、lessons/、dialogues/、transforms/ 下 *.json 自动合并）；data/path/ 为闯关内容（一单元一组文件，index.json、catalog.json 由脚本生成）
scripts/         数据校验、导入、词库构建、测试脚本
docs/            用户指南、原声说明；docs/changes/ 为按日期的变更记录
ios/             iPhone 离线 App：Swift 壳（ios/project.yml 由 xcodegen 生成工程）、注入运行时 ios/runtime/*.js；构建说明见 ios/README.md，使用指南见 docs/ios-app-guide.md
```

## 常用命令
```bash
npm install                 # 安装依赖（express、@anthropic-ai/sdk）
git lfs install && git lfs pull   # 首次 clone 后拉原声 MP3
npm start                   # 启动，默认 http://localhost:3737；PORT=8080 npm start 换端口
npm run start:env           # 读取 .env（ANTHROPIC_API_KEY 等，模板见 .env.example）后启动
npm run validate            # 数据校验（启动时也会自动跑）
npm run build:path          # 闯关：重算干扰项排除和 catalog.json（改过 data/path/ 后必跑）；加 --drafts <目录> 导入草稿
npm run audit:path          # 闯关：查重、录音哈希和体积
npm run test:path           # 闯关：接口、进度、内容转换与校验测试
npm run test:match-sentence # 闯关整句判分测试
npm run test:equiv          # 判分等价引擎测试
npm run test:wordlookup     # 查词检索测试
npm run test:dialogue-script   # 情景对话「朗读整段」完整台本接口与离线取台本测试
npm run test:grade-answers  # POST /api/grade 答案项容错接口测试
npm run test:search         # 全局搜索：场景词表检查、按场景和名称搜索（改 data/search-scenes.json 后要跑）
npm run build:pronunc-gain  # 重算单词发音的响度增益（需 ffmpeg；fetch:pronunc 拉了新发音后要跑）
npm run test:pronunc-gain   # 检查每条单词发音都有响度增益
npm run build:offline       # 重建离线词库/对话包并审计
npm run test:backup         # 备份导出导入集成测试（含 exams、合并导入、导入前快照）
npm run test:sync           # 两台设备同步：三方合并、登录码、丢包重试、随机操作后两边一致
npm run test:backup-merge   # 两台设备学习记录合并的随机测试；加 -- --perf 只测耗时
npm run test:ios-pack       # iOS：pack 编解码与 stage 各项检查
npm run test:app-vfs        # iOS：VFS、Node shim、CommonJS 加载器（与 Node 原生 require 对拍）
npm run test:app-runtime    # iOS：本地 API 与 Express 对拍
npm run test:speech-polyfill   # iOS：语音识别 polyfill 与现有调用方的兼容
npm run test:app-reminder      # iOS：每日提醒卡、通知权限和重排时机
npm run test:app-sync          # iOS：和电脑同步的登录、同步流程与自动触发时机
npm run test:app-now-playing   # iOS：锁屏播放控件、打断与拔耳机、页面是否在出声
npm run ios:stage           # iOS：校验并生成 ios/build/app/（content.pack 等）
npm run ios:gen             # iOS：由 ios/project.yml 生成 ios/NCE.xcodeproj（需 brew install xcodegen）
npm run ios:build:sim       # iOS：模拟器构建、安装、启动
npm run ios:test:sim        # iOS：模拟器一键自测
```

## 编码约定
- 新后端功能：`routes/xxx.js` 导出 Router，无需改 server.js
- 新前端功能：`public/js/feat-xxx.js` 调 `window.NCE.registerFeature`，并在 `index.html` 加 `<script>`
- 扩充内容：向 `data/*/` 追加 JSON 分片，改完跑 `npm run validate`
- 读写 JSON 一律走 `lib/store.js` 的 `readJSON` / `writeJSONAtomic`
- API 错误返回 JSON `{ error }`，不要返回 HTML
- 注释、提交说明用中文；commit 遵循 Conventional Commits

## 禁止改动
- `data/profiles/`、`data/backups/`：用户运行时学习数据（已 gitignore）
- `public/audio/nce/*.mp3`：LFS 原声，只能通过 `npm run import:official` 更新
- `public/audio/path/`：第三方授权录音，一个字节都不能改（不裁剪、不转码），音量只在播放时调；授权依据在 `docs/licenses/`，NC / NC-ND 录音不可商用
- `data/path/` 里已上线的单元、关卡、语法、故事 id 不能改名、复用或删除，学习记录靠它们对应
- 不要引入构建工具或原生依赖（项目原则：零构建）

## 当前阶段
- 第 1–4 册教材、题库、精读、句型转换已全书收官；近期重点为词汇体系与句型转换剑桥语法对照

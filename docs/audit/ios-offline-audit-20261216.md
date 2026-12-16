# iOS 离线 App 功能盘点（2026-12-16）

> 目的：为「打包成 iPhone App、断网时 App 内功能都能用、不依赖 Mac 上的 Node 服务」的技术设计提供盘点依据。本文只陈述现状与可选项，**不做设计决定**。
>
> - 基线：`main` @ `6069d39`
> - 方法：只读阅读 `server.js`、`routes/*.js`、`lib/*.js`、`public/**`；用 `node -e` 只读地 `require('./lib/data')` 等内容模块测条数/内存/耗时（未调用任何写 `data/profiles` 的函数）；未启动服务、未跑测试、未安装依赖。
> - 用户数据只看了文件名与大小，没有读取内容；用户数据结构是从代码推断的。
> - 第 7 节「WKWebView 支持情况」来自已有知识，**没有做真机验证**，每条都标了把握程度。

---

## 0. 结论速览

| 项 | 结论 | 依据 |
|---|---|---|
| API 端点总数 | **117 个**（GET 72 / POST 44 / DELETE 1）：`server.js` 8 个，`routes/*.js` 94 个，`lib/vocabtest.js` 工厂为听力/阅读/总词汇量 3 个路由各生成 5 个 | 第 1 节 |
| 死端点 | 2 个：`GET /api/official/meta`、`GET /api/vocab/words` | 第 2.2 节 |
| 服务端代码量 | `lib/` 9257 行，`routes/` 4001 行，`server.js` 222 行；另有 `public/js/answer-match.js`（310 行，浏览器和 Node 共用的 UMD 模块） | `wc -l` |
| lib 可移植性 | 纯逻辑约 3139 行（34%）；依赖 fs、但逻辑能剥离的约 5017 行（54%）；强依赖 Node 的 507 行（5%）；运行时用不到、只给脚本用的 594 行（6%） | 第 3 节 |
| 存储 I/O 入口 | 用户数据的读写全部经过 `lib/store.js` 的同步 `readJSON`/`writeJSONAtomic`（57 处读、17 处写）加 `lib/profile.js` 的 `file()`（43 处）；内容数据另有 6 处 `fs.readdirSync` 分片加载 | 第 1.4、3 节 |
| 运行时内容数据 | 约 **10.5 MB** 原始 JSON（gzip 后约 2.7 MB），加载进内存后堆增量约 **14 MB**，本机加载耗时约 120 ms | 第 4 节 |
| 静态资源 | 原声 MP3 **552 MB**（276 个文件）+ 真人发音 20 MB（1015 个）+ 前端代码 1.4 MB + 已有离线包 2.6 MB | 第 4.3 节 |
| 必须联网的功能 | 写作 AI 批改（Claude API）；浏览器云端语音识别、云端 TTS 声音（取决于平台）；本机识别语言包下载（仅 Chrome） | 第 6 节 |
| 用户数据文件 | 每个档案 15 个 JSON，其中 `exams.json`、`client-ids.json` **不在备份里**；另有 `data/lesson-texts.json`（用户可写，但放在共享内容目录、并且入库）和十几项 localStorage 状态，也都不在备份里 | 第 5 节 |
| 关键阻碍 | ① 同步存储接口；② 零构建原则和在浏览器里跑 CommonJS 冲突；③ WKWebView 下 Service Worker、语音识别、通知、下载这几项能力要么受限、要么待验证；④ 552 MB 音频的打包方式 | 第 9 节 |

---

## 1. API 端点全量清单

### 1.1 按文件汇总

| 定义文件 | 端点数 | 方法分布 | 说明 |
|---|---|---|---|
| `server.js` | 8 | 6 GET / 2 POST | 核心：元数据、课程、出题、判分、进度（`server.js:42-180`） |
| `routes/ielts.js` | 16 | 11 GET / 5 POST | 雅思档案、计划、词汇、写作、口语、记录 |
| `lib/vocabtest.js` 工厂 | 15 | 9 GET / 6 POST | `routes/listenvocab.js`、`readvocab.js`、`globalvocab.js` 各 5 个 |
| `routes/words.js` | 7 | 4 GET / 3 POST | 背单词、词典检索与详情 |
| `routes/dialogue.js` | 6 | 4 GET / 2 POST | 情景对话 |
| `routes/srs.js`、`stats.js`、`profile.js`、`ielts-mock.js` | 各 5 | — | — |
| `routes/transform.js`、`vocab.js` | 各 4 | — | — |
| `backup`、`comprehension`、`exam`、`plan`、`ielts-external`、`ielts-knowledge`、`ielts-listening`、`ielts-reading` | 各 3 | — | `ielts-external` 含唯一一个 DELETE |
| `uistate`、`lessontext`、`official`、`vocaboverview`、`ielts-ai` | 各 2 | — | — |
| `activity`、`badges`、`ielts-weakness` | 各 1 | — | — |
| **合计** | **117** | GET 72 / POST 44 / DELETE 1 | 路由由 `server.js:183-194` 自动挂载；另有 `/favicon.ico`（204）和 `/api` 兜底 404（`server.js:198`），都不计入 |

### 1.2 表格图例

**内容数据（只读，来自 `data/`）**：`Q` 题库 questions/ · `L` 课程 lessons/（含 articles/ 合并进来的精读）· `M` meta.json · `T` 句型转换 transforms/ · `D` 情景对话 dialogues/ · `O` 原声课文 official/passages.json · `GV` global-vocab.json · `IE` 雅思 vocab/writing/speaking + rubrics.json + plan.json · `IL` 雅思听力 · `IR` 雅思阅读 · `IK` 雅思基础知识 · `WE` word-enrich.json · `WL` word-lexicon*.json · `CG` reference/cambridge-grammar.json · `LT` lesson-texts.json

**用户数据（`data/profiles/<id>/*.json`）**：R 读 / W 写。文件名省略 `.json`。

**Node 专有能力**：凡是读写用户数据的端点都经过 `lib/store.js` 的 `fs.readFileSync`/`writeFileSync`/`renameSync`（同步），表里不再逐条标 fs，只标额外的：`uuid` = `crypto.randomUUID()`；`env` = `process.env`；`net` = 外网请求；`mem` = 进程内存里的状态（重启就丢）；`async` = 异步处理函数。

### 1.3 端点明细

#### 核心（server.js）

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 1 | GET `/api/meta` | server.js:42 | 题库统计、册/单元、各册语法标签、各册课数 | Q M L | — | data | — | app.js:806；feat-dictation.js:229；feat-dictionary.js:382,1333；feat-exam.js:141；feat-level.js:265；feat-transform.js:568；feat-vocab.js:289；pwa.js:188,565 |
| 2 | GET `/api/lessons?book` | server.js:66 | 课程目录 | L | — | data | — | feat-dictation.js:197 |
| 3 | GET `/api/lesson/:book/:lesson` | server.js:83 | 单课完整对象（words、article 等） | L | — | data | — | app.js:1995,2291,2602；feat-dictation.js:248 |
| 4 | GET `/api/questions` | server.js:92 | 按册、课、语法、题型筛题；去答案并打乱选项；支持 countOnly、random、limit | Q | — | data | — | app.js:2863,2892,3036,3144 |
| 5 | POST `/api/grade` | server.js:111 | 判分，记 attempts、wrong、perQuestion | Q | progress RW | data, grade(answer-match), progress | — | app.js:3238,3315 |
| 6 | GET `/api/progress` | server.js:157 | 累计作答、正确率、错题数 | — | progress R | progress | — | app.js:1419,3044；feat-level.js:261,499 |
| 7 | GET `/api/wrong` | server.js:170 | 错题本（去答案） | Q | progress R | data, progress | — | app.js:3138 |
| 8 | POST `/api/progress/reset` | server.js:177 | 清空刷题进度 | — | progress W | progress | — | app.js:3368 |

#### 学习活动、备份、档案、UI 状态、计划、徽章

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 9 | POST `/api/activity/log` | routes/activity.js:13 | 客户端上报活动（听写、打卡等）；按 clientId 去重、按 clientTs 落账 | — | activity RW；client-ids RW | activity, client-dedupe, client-ts | — | app.js:1860,1865（outbox）；feat-dictation.js:347,357（outbox） |
| 10 | GET `/api/backup/export` | routes/backup.js:41 | 导出当前档案 13 个文件为 JSON 附件 | — | 13 个文件 R | store, profile | Content-Disposition | feat-backup.js:82 |
| 11 | POST `/api/backup/import` | routes/backup.js:54 | 校验后**整键覆盖**写回 | — | 13 个文件 W | store, profile | — | feat-backup.js:126 |
| 12 | GET `/api/backup/info` | routes/backup.js:74 | 各文件条目数概览 | — | 12 个文件 R | store, profile | — | feat-backup.js:51 |
| 13 | GET `/api/profile/list` | routes/profile.js:10 | 档案列表与当前档案 | — | profiles.json R | profile | — | profile.js:104 |
| 14 | POST `/api/profile/switch` | routes/profile.js:15 | 切换档案 | — | profiles.json W | profile | — | profile.js:42 |
| 15 | POST `/api/profile/create` | routes/profile.js:22 | 新建并切换 | — | profiles.json W；mkdir | profile | fs.mkdirSync | profile.js:83 |
| 16 | POST `/api/profile/rename` | routes/profile.js:30 | 改名 | — | profiles.json W | profile | — | profile.js:55 |
| 17 | POST `/api/profile/remove` | routes/profile.js:38 | 删除，档案目录移入 `.trash/` | — | profiles.json W；目录 rename | profile | fs.renameSync | profile.js:68 |
| 18 | GET `/api/ui-state` | routes/uistate.js:30 | 当前档案的 UI 状态 | — | ui R | store, profile | — | profile-store.js:111 |
| 19 | POST `/api/ui-state` | routes/uistate.js:35 | 浅合并，键限 12 个白名单 | — | ui RW | store, profile | — | profile-store.js:162 |
| 20 | GET `/api/plan/overview` | routes/plan.js:165 | 今日五技能、连续天数、30 天日历 | — | progress, transforms, activity, plan R | progress, activity | — | app.js:1420；feat-level.js:260；feat-plan.js:133；pwa.js:130 |
| 21 | POST `/api/plan/goal` | routes/plan.js:210 | 每日目标 | — | plan RW | — | — | feat-plan.js:300 |
| 22 | POST `/api/plan/level` | routes/plan.js:222 | 水平预设 | — | plan RW | — | — | feat-ielts.js:717；feat-level.js:444；feat-plan.js:276 |
| 23 | GET `/api/badges` | routes/badges.js:63 | 成就徽章（只读计算） | — | progress, transforms, activity, ui, words, dialogues R | profile, store | — | feat-plan.js:331 |

#### 教材原文、原声、统计

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 24 | GET `/api/lesson-text/:b/:l` | routes/lessontext.js:19 | 用户录入的课文原文 | LT | — | store | — | app.js:2292（离线下载 URL 清单）,2608 |
| 25 | POST `/api/lesson-text/:b/:l` | routes/lessontext.js:25 | 保存或清空原文，**写进共享的 `data/lesson-texts.json`** | — | LT W（不是档案文件） | store | — | app.js:2504 |
| 26 | GET `/api/official/meta` | routes/official.js:10 | 已导入原声课数 | O | — | data | — | **无（死端点）** |
| 27 | GET `/api/official/:b/:l` | routes/official.js:19 | 原声课文：LRC 时间轴 + MP3 路径 | O | — | data | — | app.js:2293,2609；pwa.js:441 |
| 28 | GET `/api/stats/grammar` | routes/stats.js:24 | 刷题和句型转换合并的语法正确率 | Q T | progress, transforms R | weak-recommend | — | app.js:1422；feat-stats.js:75 |
| 29 | GET `/api/stats/recommend` | routes/stats.js:29 | 薄弱语法推荐 | Q T | progress, transforms R | weak-recommend | — | app.js:1427；feat-stats.js:79 |
| 30 | GET `/api/stats/overview` | routes/stats.js:44 | 总览 | Q T | progress, transforms R | weak-recommend | — | feat-level.js:262；feat-stats.js:74 |
| 31 | GET `/api/stats/lesson` | routes/stats.js:62 | 按课聚合正确率 | Q | progress R | data | — | app.js:1932,2286；feat-stats.js:76 |
| 32 | GET `/api/stats/training` | routes/stats.js:101 | 转换、对话、测验的薄弱项 | D | transforms, dialogues, exams R | transform-util | — | app.js:1426；feat-level.js:263；feat-stats.js:78 |

#### 刷题延伸：测验、间隔复习、句型转换、理解训练

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 33 | GET `/api/exam/generate` | routes/exam.js:36 | 随机组卷 | Q | — | data | — | feat-exam.js:266 |
| 34 | POST `/api/exam/submit` | routes/exam.js:49 | 判分，计入 progress，追加历史 | Q | progress RW；exams RW | grade | — | feat-exam.js:410 |
| 35 | GET `/api/exam/history` | routes/exam.js:125 | 历次成绩 | — | exams R | — | — | feat-exam.js:242 |
| 36 | POST `/api/srs/add` | routes/srs.js:129 | 加入复习队列（id 可以是题、转换步骤、单词、对话行、雅思题） | Q T D IL IR + 查词合并词表 | srs RW（解析单词 id 时读 words 的 extras） | data, transform-util, word-srs, dialogue-srs, ielts-srs | — | app.js:3303；feat-dialogue.js:253,263（outbox）；feat-exam.js:419；feat-transform.js:755 |
| 37 | POST `/api/srs/add-words` | routes/srs.js:136 | 按词加入 | 词表 | srs RW | word-srs | — | vocabtest-ui.js:333 |
| 38 | GET `/api/srs/due` | routes/srs.js:152 | 到期题（解析 5 类来源；顺带清理已删除的雅思题） | 同 #36 | srs RW | 同 #36 | — | feat-review.js:316 |
| 39 | POST `/api/srs/grade` | routes/srs.js:167 | 判分并按 STEPS 调度 | 同 #36 | srs RW | 同 #36 + grade | — | feat-review.js:462 |
| 40 | GET `/api/srs/stats` | routes/srs.js:207 | 到期数、总数、7 天内到期数 | 同 #36 | srs R | 同 #36 | — | app.js:1421；feat-review.js:315 |
| 41 | GET `/api/transform/meta` | routes/transform.js:84 | 各册数量、语法标签、剑桥语法单元覆盖、课次目录 | T L CG | — | cambridge-grammar | — | app.js:817；feat-transform.js:567 |
| 42 | GET `/api/transform/exercises` | routes/transform.js:130 | 筛选练习（去答案） | T CG | — | cambridge-grammar | — | feat-transform.js:291,627,631 |
| 43 | POST `/api/transform/grade` | routes/transform.js:151 | 判单步并记录 | T CG | transforms RW | transform-util, transform-cn, cambridge-grammar | — | feat-transform.js:720 |
| 44 | GET `/api/transform/stats` | routes/transform.js:184 | 按步骤类型统计 | — | transforms R | transform-util | — | feat-level.js:264；feat-transform.js:149 |
| 45 | GET `/api/comprehension/meta` | routes/comprehension.js:127 | 各册精读文章数 | L | — | data | — | feat-comprehension.js:278 |
| 46 | GET `/api/comprehension/quiz` | routes/comprehension.js:140 | 从精读文章生成听、读理解题；**答案留在服务端内存** | L | — | data | uuid；mem（Map，30 分钟过期，`comprehension.js:13-15`） | feat-comprehension.js:138 |
| 47 | POST `/api/comprehension/grade` | routes/comprehension.js:233 | 统一判分并记活动 | — | activity W | activity | mem | feat-comprehension.js:218 |

#### 情景对话

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 48 | GET `/api/dialogue/meta` | routes/dialogue.js:41 | 场景分类树、数量 | D | — | dialogue-meta, dialogue-public | — | feat-dialogue.js:845,1126 |
| 49 | GET `/api/dialogue/list` | routes/dialogue.js:46 | 目录（不含答案） | D | — | dialogue-public | — | feat-dialogue.js:1123 |
| 50 | GET `/api/dialogue/stats` | routes/dialogue.js:55 | 累计统计、完成表（必须注册在 `:id` 之前，`dialogue.js:54`） | — | dialogues R | — | — | feat-dialogue.js:208,878,892,1127 |
| 51 | GET `/api/dialogue/:id` | routes/dialogue.js:71 | 单条对话（隐藏学习者台词的英文） | D | — | dialogue-public | — | feat-dialogue.js:1252 |
| 52 | POST `/api/dialogue/grade` | routes/dialogue.js:80 | 判单轮，记 attempts 和活动；clientId 去重 | D | dialogues W；activity W；client-ids RW | dialogue-grade(answer-match), dialogue-srs, client-dedupe, client-ts | — | feat-dialogue.js:289,304（outbox） |
| 53 | POST `/api/dialogue/complete` | routes/dialogue.js:138 | 完成记录（次数、最佳、最近一次） | D | dialogues RW；client-ids RW | client-dedupe, client-ts | — | feat-dialogue.js:1685,1699（outbox） |

#### 词汇：生词本、背单词、词典、三类词汇量测试

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 54 | GET `/api/vocab/words` | routes/vocab.js:69 | 全部课内单词（展平） | L | — | data | — | **无（死端点）** |
| 55 | GET `/api/vocab/stars` | routes/vocab.js:75 | 生词本 | — | vocab R | dict | — | app.js:1425,2286,2604；feat-dictionary.js:417；feat-vocab.js:269 |
| 56 | POST `/api/vocab/star` | routes/vocab.js:82 | 收藏 | — | vocab RW | dict | — | app.js:2734；feat-dictionary.js:455；feat-vocab.js:256；vocabtest-ui.js:289 |
| 57 | POST `/api/vocab/unstar` | routes/vocab.js:96 | 取消收藏 | — | vocab RW | dict | — | app.js:2734；feat-dictionary.js:447；feat-vocab.js:253 |
| 58 | GET `/api/words/list` | routes/words.js:82 | 检索（教材 + extras + 雅思 + 全局词库），附掌握度 | L GV IE | words R | wordlookup | — | feat-dictionary.js:1102,1196,1290；feat-vocab.js:268 |
| 59 | GET `/api/words/detail` | routes/words.js:94 | 词条详情：搭配、课内句型、例句 | L GV WE WL IE | words R（extras） | word-detail, word-lexicon, word-forms, word-index | — | feat-dictionary.js:644 |
| 60 | GET `/api/words/stats` | routes/words.js:102 | 新学、在学、掌握计数 | L GV IE | words R | wordlookup | — | app.js:1423；feat-dictionary.js:893；feat-words.js:434 |
| 61 | POST `/api/words/rate` | routes/words.js:118 | 认识、模糊、不认识 | — | words RW；activity W | dict | — | feat-vocab.js:240；feat-words.js:293（另有本地离线队列 feat-words.js:39）；ielts-vocab-ui.js:459,939 |
| 62 | POST `/api/words/mark-missed` | routes/words.js:140 | 词汇量测试的错词批量标记 | — | words RW | dict | — | vocabtest-ui.js:308 |
| 63 | POST `/api/words/spell` | routes/words.js:178 | 默写判分 | — | words RW；activity W | dict | — | feat-words.js:39,399；ielts-vocab-ui.js:546 |
| 64 | GET `/api/words/study` | routes/words.js:208 | 抽取新词或复习词 | L GV IE | words R | wordlookup | — | feat-words.js:228,342,345 |
| 65 | GET `/api/vocab-test/trend` | routes/vocaboverview.js:63 | 听、读、总词汇量趋势 | L（dict） | listen-vocab, read-vocab, global-vocab R | vocabtest | — | feat-level.js:259；feat-vocabtrend.js:188 |
| 66 | GET `/api/vocab-test/overview` | routes/vocaboverview.js:75 | 首页卡片、听读差距 | L | 同上 | vocabtest | — | app.js:1424；feat-level.js:258；feat-stats.js:77；vocabtest-ui.js:54 |
| 67–71 | GET `/api/listen-vocab/books`、GET `/sample`、POST `/grade`、POST `/finish`、GET `/history` | lib/vocabtest.js:150,164,196,215,244（routes/listenvocab.js:6） | 听力词汇量：分层抽样、判分（记活动）、估算并存历史（最多 50 条） | L（dict） | listen-vocab RW；activity W | vocabtest, dict, activity | — | books、history：vocabtest-ui.js:39,62（由 feat-listenvocab.js:98,119,125、feat-vocabtrend.js:198、feat-words.js:167 调用）；sample、grade、finish：feat-listenvocab.js:136,191,244 |
| 72–76 | `/api/read-vocab/*` 同上 5 个 | 同上（routes/readvocab.js:6） | 阅读词汇量 | L | read-vocab RW；activity W | 同上 | — | books、history：vocabtest-ui.js:39,62（feat-readvocab.js:96,117,123）；sample、grade、finish：feat-readvocab.js:133,186,236 |
| 77–81 | GET `/api/global-vocab/info`、GET `/sample`、POST `/grade`、POST `/finish`、GET `/history` | lib/vocabtest.js:154,164,196,215,244（routes/globalvocab.js:7） | 总词汇量（按 band 分层） | GV | global-vocab RW；activity W | vocabtest, globalvocab | — | feat-globalvocab.js:103,184,238,287,111 |

#### 雅思（routes/ielts*.js）

| # | 方法 路径 | 定义 | 功能 | 内容 | 用户数据 | 依赖 lib | Node 专有 | 前端调用方 |
|---|---|---|---|---|---|---|---|---|
| 82 | GET `/api/ielts/profile` | routes/ielts.js:145 | 雅思档案和派生时间线 | IE(plan) | ielts R | ielts, ielts-plan | — | app.js:1734；feat-ielts.js:600,611,638（预取）；ielts-plan-ui.js:412 |
| 83 | POST `/api/ielts/profile` | routes/ielts.js:151 | 修改档案（逐字段校验） | IE(plan) | ielts RW | ielts | — | feat-ielts.js:702 |
| 84 | GET `/api/ielts/plan` | routes/ielts.js:164 | 26 周计划视图（按每日活动自动统计完成情况） | IE(plan) | ielts R + progress、transforms、activity、plan R（`lib/ielts-plan.js:120-134,406`） | ielts-plan | — | app.js:1743；ielts-plan-ui.js:478 |
| 85 | POST `/api/ielts/plan/check` | routes/ielts.js:181 | 外部资料任务手动打勾 | IE(plan) | ielts RW（manualDone） | ielts-plan | — | ielts-plan-ui.js:449 |
| 86 | GET `/api/ielts/vocab` | routes/ielts.js:217 | 雅思词汇浏览（topic、cefr、q、分页），附掌握度 | IE(vocab) | words R | ielts | — | ielts-vocab-ui.js:170（listUrl → 309,371,837） |
| 87 | GET `/api/ielts/vocab-check` | routes/ielts.js:286 | 词汇诊断出题，答案存内存 | IE(vocab) + 查词合并词表 | words R（extras） | wordlookup | uuid；mem（`ielts.js:248`） | ielts-vocab-ui.js:1101 |
| 88 | POST `/api/ielts/vocab-check` | routes/ielts.js:316 | 判分，存 vocabChecks，记活动 | — | ielts RW；activity W | ielts | mem | ielts-vocab-ui.js:1148 |
| 89 | GET `/api/ielts/writing` | routes/ielts.js:387 | 写作题目列表和个人统计 | IE(writing) | ielts R | ielts | — | ielts-writing-ui.js:328；ielts-history-ui.js:174 |
| 90 | GET `/api/ielts/writing/:id` | routes/ielts.js:415 | 写作题完整条目 | IE | — | ielts | — | ielts-writing-ui.js:350；ielts-history-ui.js:289；ielts-mock-ui.js:839 |
| 91 | POST `/api/ielts/writing/submit` | routes/ielts.js:423 | 保存作文和四维自评 | IE | ielts RW；activity W | ielts, ielts-plan | uuid | ielts-writing-ui.js:540 |
| 92 | GET `/api/ielts/speaking` | routes/ielts.js:482 | 口语题列表 | IE(speaking) | — | ielts | — | ielts-speaking-ui.js:1005（listUrl → 972,1021）；ielts-history-ui.js:175 |
| 93 | GET `/api/ielts/speaking/:id` | routes/ielts.js:494 | 口语完整条目（含参考答案） | IE | — | ielts | — | ielts-speaking-ui.js:1011（预取）,1054；ielts-history-ui.js:289；ielts-mock-ui.js:839 |
| 94 | POST `/api/ielts/speaking/submit` | routes/ielts.js:514 | 保存口语自评、转写、流利度指标；clientId 去重 | IE | ielts RW；activity W；client-ids RW | ielts, ielts-plan, client-dedupe, client-ts | uuid | ielts-speaking-ui.js:1374（outbox queueOffline） |
| 95 | GET `/api/ielts/rubrics` | routes/ielts.js:568 | 评分标准 | IE(rubrics) | — | ielts | — | feat-ielts.js:369；ielts-speaking-ui.js:1017 |
| 96 | GET `/api/ielts/history` | routes/ielts.js:736 | 四项记录详情 | IE IL IR | ielts R | ielts-listening, ielts-reading | — | ielts-history-ui.js:445 |
| 97 | GET `/api/ielts/summary` | routes/ielts.js:790 | 总览和四项估分 | IE IL IR | ielts R | ielts-plan, ielts-estimate | — | feat-level.js:266；ielts-history-ui.js:744；ielts-plan-ui.js:479；ielts-vocab-ui.js:1085 |
| 98 | GET `/api/ielts/ai/status` | routes/ielts-ai.js:20 | AI 批改开关、模型、当日用量 | — | ielts R | ielts-ai | **env** | feat-ielts.js:795 |
| 99 | POST `/api/ielts/writing/:id/ai-review` | routes/ielts-ai.js:34 | 调 Claude API 批改并写回记录 | IE(writing, rubrics) | ielts RW（writings[].ai、aiUsage） | ielts-ai, `@anthropic-ai/sdk` | **net、env、async**；mem（inFlight，`ielts-ai.js:13`） | feat-ielts.js:882 |
| 100 | GET `/api/ielts/external-tests` | routes/ielts-external.js:56 | 外部真题成绩列表 | — | ielts R | ielts-external | — | ielts-history-ui.js:716 |
| 101 | POST `/api/ielts/external-tests` | routes/ielts-external.js:63 | 录入成绩，可顺带勾选计划 | IE(plan) | ielts RW（externalTests、manualDone） | ielts-external, ielts-plan | uuid | ielts-history-ui.js:627 |
| 102 | DELETE `/api/ielts/external-tests/:id` | routes/ielts-external.js:76 | 删除成绩 | — | ielts RW | ielts-external | — | ielts-history-ui.js:675（IE.del） |
| 103 | GET `/api/ielts/knowledge` | routes/ielts-knowledge.js:86 | 文章列表和学习进度 | IK | ielts R | ielts-knowledge | — | ielts-knowledge-ui.js:431,456（预取） |
| 104 | GET `/api/ielts/knowledge/:id` | routes/ielts-knowledge.js:102 | 文章全文 | IK | ielts R | ielts-knowledge | — | ielts-knowledge-ui.js:449,469 |
| 105 | POST `/api/ielts/knowledge/:id/progress` | routes/ielts-knowledge.js:110 | 已读、测验成绩 | IK | ielts RW；activity W | ielts-knowledge | — | ielts-knowledge-ui.js:629 |
| 106 | GET `/api/ielts/listening` | routes/ielts-listening.js:62 | 听力列表和成绩统计 | IL | ielts R | ielts-listening | — | ielts-listening-ui.js:726 |
| 107 | GET `/api/ielts/listening/:id` | routes/ielts-listening.js:83 | 听力题（去答案） | IL | — | ielts-listening | — | ielts-listening-ui.js:745（预取）,830；ielts-mock-ui.js:839 |
| 108 | POST `/api/ielts/listening/:id/submit` | routes/ielts-listening.js:90 | 判分、存记录、错题进间隔复习、记活动 | IL | ielts RW；srs RW；activity W | ielts-listening, ielts-srs | uuid | ielts-listening-ui.js:1540 |
| 109 | GET `/api/ielts/reading` | routes/ielts-reading.js:122 | 阅读列表和统计 | IR | ielts R | ielts-reading | — | ielts-reading-ui.js:659 |
| 110 | GET `/api/ielts/reading/:id` | routes/ielts-reading.js:138 | 阅读题（去答案） | IR | — | ielts-reading | — | ielts-reading-ui.js:683；ielts-mock-ui.js:839 |
| 111 | POST `/api/ielts/reading/:id/submit` | routes/ielts-reading.js:145 | 判分、估分、存记录、错题进间隔复习、记活动 | IR | ielts RW；srs RW；activity W | ielts-reading, ielts-srs | uuid | ielts-reading-ui.js:893 |
| 112 | POST `/api/ielts/mock/start` | routes/ielts-mock.js:82 | 组卷创建模考（避开用过的题） | IE IL IR | ielts RW（mocks） | ielts-mock | uuid | ielts-mock-ui.js:433 |
| 113 | GET `/api/ielts/mocks` | routes/ielts-mock.js:108 | 模考列表 | — | ielts R | ielts-mock | — | ielts-mock-ui.js:431 |
| 114 | GET `/api/ielts/mock/:id` | routes/ielts-mock.js:118 | 单套模考 | — | ielts R | ielts-mock | — | ielts-mock-ui.js:432 |
| 115 | POST `/api/ielts/mock/:id/section` | routes/ielts-mock.js:126 | 开始、放弃、提交某一部分；提交时判分并同时写入四项模块记录 | IE IL IR | ielts RW（mocks、listenings、readings、writings、speakings） | ielts-mock, ielts-listening, ielts-reading | uuid | ielts-mock-ui.js:434 |
| 116 | POST `/api/ielts/mock/:id/finish` | routes/ielts-mock.js:166 | 出分或放弃整套，记活动 | — | ielts RW；activity W | ielts-mock | — | ielts-mock-ui.js:435 |
| 117 | GET `/api/ielts/weakness?days` | routes/ielts-weakness.js:20 | 弱项分析 | IL IR IK IE | ielts R | ielts-weakness | — | ielts-weakness-ui.js:271 |

### 1.4 Node 专有能力汇总

| 能力 | 出现位置 | 说明 / 移植影响 |
|---|---|---|
| 同步文件读写 | `lib/store.js:12,21,31-32`（readFileSync、copyFileSync、writeFileSync、renameSync）；调用点：`readJSON` 57 处、`writeJSONAtomic` 17 处 | 全部用户数据 I/O 的唯一出口。所有 load/save 包装函数（`lib/progress.js:9-14`、`lib/activity.js:9-18`、`routes/srs.js:21-28`、`routes/words.js:14-24` 等 20 多个）**都是同步**调用 |
| 档案目录 | `lib/profile.js:33-38`（首次启动把旧数据迁到 default）、`:53`（每次 `file()` 都 mkdirSync）、`:74`、`:99-102`（rename 到 .trash） | 43 处 `profile.file()` 调用；档案 id 来自 profiles.json 的 `current` |
| 内容分片目录扫描 | `lib/data.js:29`、`lib/ielts.js:88,118`、`lib/ielts-listening.js:659`、`lib/ielts-reading.js:93`、`lib/ielts-knowledge.js:82`、`lib/word-pick.js:93,108` | 启动或首次访问时 `readdirSync` 合并 `*.json` 分片；手机端可以在构建期预先合并 |
| `crypto.randomUUID()` | routes/comprehension.js:172、ielts.js:294,442,548、ielts-listening.js:109、ielts-reading.js:156、ielts-mock.js:101,148、ielts-external.js:68 | 浏览器也有，但**只在安全上下文里可用** |
| `process.env` | `lib/ielts-ai.js:40`（ANTHROPIC_API_KEY、IELTS_AI_*）、`lib/ielts.js:71`（IELTS_DATA_DIR）、`lib/ielts-knowledge.js:75`（IELTS_KNOWLEDGE_DIR）、`server.js:14`（PORT） | 后两项只给测试夹具用 |
| 外网请求 | `lib/ielts-ai.js:221-236`（`@anthropic-ai/sdk`，超时 180 s，重试 2 次）；`routes/ielts-ai.js:73` | 唯一的服务端外网调用 |
| 进程内存状态 | 理解训练题 Map（`routes/comprehension.js:13-15`）、雅思词汇诊断 Map（`routes/ielts.js:248`）、AI 批改 inFlight Set（`routes/ielts-ai.js:13`）、各类派生缓存（`lib/data.js:67-75`） | 「出题时答案不下发，交卷时在服务端判分」的防作弊设计依赖它 |
| HTTP 层约定 | `express.json({limit:'10mb'})`（`server.js:17`）；每个响应都 `Set-Cookie: nce_pid`（`server.js:20-23`）；JSON 404 和 500 兜底（`server.js:198-209`）；`req.query` 重复参数会解析成数组，`routes/ielts.js:67-80` 的 `intParam`、`strParam` 依赖这个行为来拒收数组 | 本地 API 层要复刻这些语义，前端才能不改 |
| 启动任务 | `server.js:211-222`：`data.reload()`、`snapshotDaily()`（`lib/snapshot.js`，用 fs.cpSync 把 profiles 复制到 backups，保留 7 份，每 6 小时检查一次）、`scripts/validate.js`（720 行数据校验） | 快照和校验在手机上都需要替代方案或删掉 |
| express 依赖 | 所有 `routes/*.js` 和 `lib/vocabtest.js:5`（只用到 `express.Router()`） | 只用了 Router、get/post/delete、`req.params`/`query`/`body`、`res.status().json()`、`res.setHeader`、`res.send` |

---

## 2. 前端调用情况

### 2.1 调用出口

| 出口 | 定义 | 使用者 | 备注 |
|---|---|---|---|
| `api(url, opts)` / `NCE.api` | `public/app.js:22-39`；`window.NCE` 在 app.js:1356 导出 | app.js 及大部分 `feat-*.js` | 失败时弹 toast，文案是「网络请求失败，请确认服务是否在运行」 |
| `IE.get/post/del` | `public/js/feat-ielts.js:118`（request）,142,150,183 | 全部 `ielts-*-ui.js` | `post(..., {queueOffline})` 会改走 outbox（`feat-ielts.js:146-153`） |
| `NCE.outbox.post` | `public/js/offline-outbox.js`（311 行，localStorage 队列，最多 500 条，用 Web Locks 串行化） | 见 2.3 | 服务端靠 `lib/client-dedupe.js` 去重 |
| 裸 `fetch` | `public/profile.js:8`（档案）、`feat-backup.js:82`（导出）、`feat-dialogue.js:164,221`（`dlgApi`，带超时和离线包回退）、`feat-words.js:145`、`feat-ielts.js:218`（预取）、`ielts-listening-ui.js:760`（预取）、`pwa.js:319,377`、`app.js:2311-2331`（离线下载） | — | 本地 API 层如果靠 monkeypatch `window.fetch` 实现，这些调用都能覆盖；如果只替换 `api()`，就会漏掉它们 |

### 2.2 死端点（前端未调用）

| 端点 | 定义 | 说明 |
|---|---|---|
| GET `/api/official/meta` | routes/official.js:10 | 前端只调 `/api/official/:b/:l` |
| GET `/api/vocab/words` | routes/vocab.js:69 | 前端改用 `/api/words/list` |

其余 115 个都能在 `public/` 里找到调用方（`scripts/test-*.js` 里的调用不算）。

### 2.3 已接入离线补传的端点（outbox 或本地队列）

| 端点 | 前端 | 服务端幂等 |
|---|---|---|
| POST `/api/activity/log` | app.js:1857-1865（打卡）、feat-dictation.js:344-357 | clientId + clientTs（routes/activity.js:19-21） |
| POST `/api/dialogue/grade`、`/dialogue/complete` | feat-dialogue.js:282-304,1682-1699 | 同上（routes/dialogue.js:107-114,146-158） |
| POST `/api/srs/add`（对话错句） | feat-dialogue.js:252-263 | 无 clientId，但 addIds 本身幂等（routes/srs.js:120） |
| POST `/api/ielts/speaking/submit` | ielts-speaking-ui.js:1374-1384 | clientId + clientTs（routes/ielts.js:517,555,562） |
| POST `/api/words/rate`、`/words/spell` | feat-words.js:12-52，**自带的另一套 localStorage 队列**（key `nce_words_offline_queue`，不按档案隔离，没有 clientId） | 无去重；服务端也不收 clientTs |

文档写明「听力和阅读交卷要靠服务端判分，不要排队」（`feat-ielts.js:146-149`）。刷题判分、测验、句型转换、间隔复习、词汇量测试、计划设置、模考、写作提交等 POST 都**没有离线路径**。

### 2.4 非 API 的同源请求

`/audio/pronunc-index.json`（app.js:637）、`/audio/official-segments.json`（app.js:652）、`/data/word-bundle.json`（word-offline.js:150）、`/data/dialogue-bundle.json`（dialogue-offline.js:47）、`/audio/nce/*.mp3` 与 `/audio/pronunc/*.mp3`（`new Audio()`，app.js；按 official-segments 的 start、end 播放分段，**需要随机访问 / Range**）。前端**没有任何跨域外网请求**（grep 到的 https 只有 pronunc-index.json 里的版权链接）。

---

## 3. lib/ 模块分类

分类标准：A = 不碰 fs、path、env、express，直接或稍作包装就能在浏览器跑（可能 require 其他 lib 或 data 的 getter）；B = 自身用了 fs 或 store、profile，但读写集中在少数函数里，业务逻辑能剥离；C = 强依赖 Node；D = App 运行时用不到。

### A. 纯逻辑（18 个文件，3139 行；另加 `public/js/answer-match.js` 310 行，已经是 UMD）

| 文件 | 行 | 职责 | 依赖 |
|---|---|---|---|
| grade.js | 14 | 判分统一出口 | answer-match（`lib/grade.js:7`） |
| answer-equiv.js | 8 | 口语等价写法转出 | answer-match |
| client-ts.js | 31 | 离线记录的落账时间规则（90 天窗口、5 分钟超前容差） | — |
| dialogue-grade.js | 16 | 对话判分 | grade |
| dialogue-meta.js | 211 | 场景分类树 | — |
| dialogue-public.js | 102 | 去答案视图 | dialogue-meta |
| dialogue-srs.js | 65 | 对话错句复习键 | data, dialogue-grade |
| dict.js | 57 | 教材去重词表 + 缓存 | data（延迟 require） |
| transform-util.js | 68 | 转换步骤判分、复习键 | — |
| transform-cn.js | 246 | 转换答案中文 | — |
| weak-recommend.js | 164 | 薄弱语法统计和推荐 | data |
| word-forms.js | 295 | 词形变化 | dict |
| word-index.js | 52 | 词到课的索引 | dict, data |
| word-srs.js | 84 | 单词复习题 | dict, wordlookup（间接读 words 的 extras） |
| ielts-estimate.js | 157 | 四项估分口径 | ielts* 的 getter |
| ielts-external.js | 226 | 外部成绩校验和视图 | ielts, ielts-plan 的 getter |
| ielts-mock.js | 912 | 模考组卷、状态机、判分 | ielts* 的 getter |
| ielts-weakness.js | 431 | 弱项分析 | ielts* 的 getter |

### B. 依赖 fs，逻辑可剥离（16 个文件，5017 行）

| 文件 | 行 | fs / 用户数据接触点 | 可剥离的纯逻辑 |
|---|---|---|---|
| data.js | 108 | `readdirSync` + readJSON 合并分片（:26-65）；末尾 `reload()` 在 require 时就执行（:76） | publicQuestion、内存索引（QMAP 等） |
| ielts.js | 427 | 内容分片加载（:82-176）、`existsSync`（:118）、env（:71）；`loadUser`/`saveUser` 读写 ielts.json（:357-387） | 日期工具、档案校验、记录清洗与限量 |
| ielts-listening.js | 893 | 分片加载（:655-700） | 校验、判分、统计（大部分代码） |
| ielts-reading.js | 758 | 分片加载（:90-110） | 校验、判分、估分 |
| ielts-knowledge.js | 661 | 分片加载（:74-110）、env（:75） | 校验、进度清洗 |
| ielts-srs.js | 413 | `enqueue` 读写 srs.json（:380-396） | 键解析、出题、判分 |
| ielts-plan.js | 437 | `loadDailyCounts` 读 progress、transforms、activity（:120-134）；`loadPlanLevel` 读 plan（:405-408） | 时间线、周映射、计划视图（大部分代码） |
| vocabtest.js | 263 | 用 express Router 工厂、loadTests/saveTests（:140-147） | 分层抽样、选项生成、猜中基线剔除 |
| wordlookup.js | 281 | `loadExtras` 读 words.json（:10-14） | 合并词表、检索排序 |
| word-detail.js | 292 | 延迟加载 word-enrich.json（1.29 MB，:17） | 详情组装 |
| word-lexicon.js | 117 | 读 word-lexicon*.json（:23-27） | — |
| cambridge-grammar.js | 187 | 延迟读 reference/cambridge-grammar.json（:11） | 单元推断、覆盖率 |
| globalvocab.js | 68 | 读 global-vocab.json（:14） | buildGlobalDict |
| progress.js | 16 | progress.json | — |
| activity.js | 41 | activity.json（上限 3000 条） | — |
| client-dedupe.js | 55 | client-ids.json（上限 2000 条） | — |

### C. 强依赖 Node（4 个文件，507 行）

| 文件 | 行 | 原因 |
|---|---|---|
| store.js | 35 | 同步 fs、临时文件 + rename 原子写、损坏文件另存为 `.corrupt.<pid>`（用到 process.pid） |
| profile.js | 109 | 多档案目录：mkdir、rename、旧数据迁移；**require 时就执行 `ensureInit()`**（:107） |
| snapshot.js | 50 | `fs.cpSync`/`rmSync` 整目录快照 |
| ielts-ai.js | 313 | `@anthropic-ai/sdk`、process.env、外网。其中请求构造、回复解析、错误映射、每日计数约 230 行是纯函数（:39-228、:253-270） |

### D. 运行时用不到（5 个文件，594 行）

| 文件 | 行 | 实际使用者 |
|---|---|---|
| word-pick.js | 305 | 只有 scripts/backfill-word-eg.js、sync-lesson-words.js 用；但 `lib/data.js:71` 为了清缓存会 require 它，导致**启动时多读一次 lesson-texts.json**（`word-pick.js:11`） |
| word-match.js | 164 | 只被 word-pick 用 |
| nce-official-util.js | 71 | scripts/import-* |
| pronunc-util.js | 37 | scripts/fetch-pronunc.js |
| answer-variant.js | 17 | scripts/scan-dialogue-coverage.js |

**模块依赖要点**：`lib/data.js` 的 `invalidateDerivedCaches()`（:67-75）会 require dict、wordlookup、word-index、word-pick、ielts、ielts-knowledge；而 wordlookup → profile 会在 require 时触发 `ensureInit()`。加载顺序和副作用在浏览器端要单独处理。

---

## 4. 数据体量

### 4.1 内容数据（运行时会读的部分）

| 类别 | 路径 | 文件数 | 大小 | 条数（实测） | 加载方 |
|---|---|---|---|---|---|
| 题库 | data/questions/*.json（+ 空的 questions.json） | 29 | 660 KB | 1473 题 | data.js:41 |
| 课程 | data/lessons/*.json + lessons.json | 23 + 1 | 1663 KB + 124 KB | 276 课（全部带精读 article） | data.js:42 |
| 精读短文 | data/articles/ | 26 | 262 KB | 合并进课程 | data.js:46-52 |
| 句型转换 | data/transforms/ | 43 | 692 KB | 539 条 | data.js:56 |
| 情景对话 | data/dialogues/ | 128 | 1316 KB | 1202 篇 | data.js:60 |
| 原声课文 | data/official/passages.json | 1 | 1058 KB | 276 课 | data.js:62 |
| 元数据 | data/meta.json | 1 | 1.3 KB | — | data.js:53 |
| 雅思词汇 | data/ielts/vocab/ | 9 | 610 KB | 1641 词 | ielts.js:136 |
| 雅思写作 | data/ielts/writing/ | 8 | 326 KB | 94 题 | 同上 |
| 雅思口语 | data/ielts/speaking/ | 6 | 278 KB | 96 题 | 同上 |
| 雅思听力 | data/ielts/listening/ | 15 | 203 KB | 23 节 | ielts-listening.js:685 |
| 雅思阅读 | data/ielts/reading/ | 6 | 246 KB | 17 篇 | ielts-reading.js:123 |
| 雅思基础知识 | data/ielts/knowledge/ | 7 | 887 KB | 76 篇 | ielts-knowledge.js:112 |
| 雅思计划、评分标准 | data/ielts/plan.json、rubrics.json | 2 | 64 KB + 31 KB | — | ielts.js:169-170 |
| 全局词库 | data/global-vocab.json | 1 | 545 KB | 5288 词 | globalvocab.js:14 |
| 词条增强 | data/word-enrich.json | 1 | 1289 KB | — | word-detail.js:17（延迟） |
| 词群 | data/word-lexicon*.json | 5 | 108 KB | — | word-lexicon.js:23-27 |
| 剑桥语法对照 | data/reference/cambridge-grammar.json | 1 | 11 KB | — | cambridge-grammar.js:11 |
| 用户录入课文 | data/lesson-texts.json | 1 | 377 KB | — | lessontext.js:10；word-pick.js:11 |
| **合计** | | **约 315** | **约 10.5 MB**（gzip -9 约 2.7 MB） | 教材去重词表 3756 词 | |

**只给脚本用、不需要进 App 的**：data/lesson-texts-cn/（8 个文件，684 KB）、data/word-enrich-manual*.json（4 个文件，约 70 KB）、data/reference/nce-vocab-b1~4.json（570 KB，只有 word-pick 用）。`data/ielts/local/`（私有资料，被 gitignore）在本仓库里**不存在**。

### 4.2 启动时加载进内存的数据（node 实测，只读）

| 测量 | 结果 |
|---|---|
| `require('./lib/data')` 后的堆增量 | 约 7.5 MB；耗时约 76 ms |
| 再加载雅思四类内容、全局词库、剑桥语法、word-detail 后 | 堆增量共约 13.8 MB；再多约 45 ms |
| 各集合序列化后大小 | lessons 1.17 MB、ielts（词汇、写作、口语、标准、计划）1.07 MB、dialogues 0.84 MB、official 0.81 MB、global 0.54 MB、knowledge 0.49 MB、questions 0.43 MB、transforms 0.38 MB、reading 0.18 MB、listening 0.15 MB |

（以上在 Mac 上测得；iPhone WebView 里的解析耗时没有测，需要真机验证。）

### 4.3 public/ 静态资源

| 资源 | 大小 | 文件数 | 说明 |
|---|---|---|---|
| public/audio/nce/*.mp3 | **552 MB** | 276 | Git LFS 原声，本机已拉取 |
| public/audio/pronunc/*.mp3 | 20 MB | 1015 | 真人发音 |
| public/audio/official-segments.json | 720 KB | 1 | 句子到 MP3 时间段的映射 |
| public/audio/pronunc-index.json | 332 KB | 1 | 发音索引和版权信息 |
| public/data/dialogue-bundle.json | 1.7 MB | 1 | 情景对话离线包 |
| public/data/word-bundle.json | 828 KB | 1 | 教材词表离线包 |
| 前端代码（html、css、js） | 1.4 MB | 约 45 | app.js 3405 行，js/ 下 38 个文件；public 下 JS、HTML、CSS 合计 31205 行 |
| **App 静态资源合计** | **约 577 MB**（加上 4.1 节的内容数据约 587 MB） | | |

### 4.4 已有离线能力能覆盖多少

| 机制 | 文件 | 覆盖范围 | 对 iOS 方案的价值 |
|---|---|---|---|
| Service Worker | sw.js（431 行，`SW_VERSION v41`） | 预缓存 App 壳（`sw.js:31-82`）；所有 `/api/` GET 先走网络、失败读缓存（`:170-197`），**只能读到访问过的旧数据**；非 GET 一律不拦截（`:401`）；MP3 整文件缓存并按 Range 切片（`:199-371`） | App 内资源都在本地时，壳和音频缓存的作用大部分消失；Range 切片的经验可以参考 |
| 离线下载 | pwa.js（1163 行）、app.js:2279-2347 | 按课下载课程数据（`X-NCE-Offline` 头）和 MP3，存进不随发版清空的缓存 | 打包音频后可以去掉；如果改成按需下载音频，可以复用其中的 UI 和流程 |
| 词表离线包 | word-offline.js（230 行）+ word-bundle.json | 查词典断网时的检索回退（feat-dictionary.js:1198） | 本地 API 实现后就用不上了 |
| 对话离线包 | dialogue-offline.js（134 行）+ dialogue-bundle.json | 对话的 meta、list、get + 本地判分（用 answer-match） | 同上；它证明 answer-match 在浏览器里可用 |
| 离线补传队列 | offline-outbox.js（311 行）+ lib/client-dedupe.js + lib/client-ts.js | 5 类 POST（见 2.3） | 手机端完全本地后不再需要；如果设计 Mac 和手机之间的同步，它是现成的幂等基础 |
| 雅思预取 | feat-ielts.js:195-260 | 档案、知识库、口语、听力的 GET 预取到 SW 缓存 | 同 SW |
| UI 状态镜像 | profile-store.js（203 行） | 12 个 UI 键的 localStorage 镜像和待同步标记 | 可以直接改成本地存储为准 |

**覆盖率**：现在的 PWA 断网时，72 个 GET 里只有**访问或预取过的**能读到旧缓存；44 个 POST 里只有 7 个能暂存补传（2.3 节），其余在断网或服务停掉时都会失败。按「App 内所有功能都离线可用」的目标看，已有机制只覆盖了一小部分，**主体工作是把 117 个端点的逻辑搬到本地**。

---

## 5. 用户数据

### 5.1 每个档案下的文件（data/profiles/<id>/）

> `lib/profile.js:14` 的 `USER_FILES` 只有 8 项，而且**只在首次启动迁移旧数据时用**（`profile.js:35-39`），不能当作完整清单。下表是从各路由实际写入的文件汇总出来的。

| 文件 | 结构（从代码推断） | 写入位置 | 上限 | 增长估算（2 空格缩进的 JSON） | USER_FILES | 备份 KEYS |
|---|---|---|---|---|---|---|
| progress.json | `{attempts:[{id,correct,response,ts}], wrong:{qid:n}, perQuestion:{qid:{seen,correct}}}` | server.js:139-148；exam.js:91-99；reset server.js:178 | **attempts 无上限** | 每次作答约 130 B；按每天 50 题算，约 2.4 MB/年；perQuestion 最多 1473 题 × 64 B ≈ 94 KB | ✓ | ✓ |
| srs.json | `{items:{id:{step,dueAt,reps,lapses,addedAt}}}` | srs.js:114-126,180-194；ielts-srs.js:380-396 | 受题目总量约束 | 每条约 141 B | ✓ | ✓ |
| plan.json | `{goal, level}` | plan.js:73-76 | 固定 | <100 B | ✓ | ✓ |
| exams.json | `{exams:[{ts,scope,total,correct,accuracy,passed,durationSec}]}` | exam.js:117-119 | **无上限** | 每次测验约 200 B | ✓ | **✗** |
| vocab.json | `{stars:[{word,phon,pos,cn,eg,book,lesson}]}` | vocab.js:82-104 | 按词去重 | 每词约 200 B | ✓ | ✓ |
| words.json | `{states:{key:{level,correct,wrong,ts}}, extras:{key:{word,phon,pos,cn,eg,book,lesson,lessonTitle,band,bandLabel,source}}}` | words.js:118-196 | 受词表规模约束（约 1 万词） | states 每词约 108 B，最多约 1.1 MB | ✓ | ✓ |
| ui.json | 12 个白名单键（uistate.js:12-25） | uistate.js:35-48 | 键固定 | 小 | ✓ | ✓ |
| ielts.json | `{profile, writings[], speakings[], vocabChecks[], manualDone{date:[keys]}, listenings[], readings[], mocks[], externalTests[], knowledge{}, aiUsage{date:n}, ...保留未知字段}` | ielts.js:357-387 及所有 ielts 路由 | writings、speakings 各 500（ielts.js:15）；vocabChecks 200；manualDone 400 天；listenings 300（ielts-listening.js:43）；readings 300（ielts-reading.js:43）；mocks 50（ielts-mock.js:26）；externalTests 200（ielts-external.js:16）；knowledge 1000（ielts-knowledge.js:52）；aiUsage 30 天 | **最大头**：作文全文最长 20000 字符（ielts.js:18）加 AI 批改；口语 transcript 最长 6000（ielts.js:322）。正常使用约几 MB，极端情况可到 10 MB 以上 | ✓ | ✓ |
| transforms.json | `{attempts:[{id,step,kind,correct,ts}], perStep:{"id#idx":{seen,correct}}}` | transform.js:162-169 | **attempts 无上限** | 每步约 134 B | ✗ | ✓ |
| activity.json | `{log:[{ts,correct,source}]}` | activity.js:15-39 | 3000（:7） | 最多约 270 KB | ✗ | ✓ |
| dialogues.json | `{attempts:[{id,turn,correct,ts}], completed:{id:{count,best,last,ts}}}` | dialogue.js:110-112,145-157 | **attempts 无上限** | 每轮约 112 B | ✗ | ✓ |
| listen-vocab.json / read-vocab.json / global-vocab.json | `{tests:[{ts,asked,correct,estimate,dictTotal,bands[],book?}]}` | vocabtest.js:222-233 | 各 50 条 | 小 | ✗ | ✓ |
| client-ids.json | `{ids:[...]}` | client-dedupe.js:32-39 | 2000 | 最多约 80 KB | ✗ | **✗** |

**档案目录以外的用户态数据**：

| 位置 | 结构 | 说明 |
|---|---|---|
| data/profiles/profiles.json | `{current, profiles:[{id,name,emoji,createdAt}]}` | 档案元信息（profile.js:16-29），不在备份里 |
| data/profiles/.trash/ | 删除档案后的目录 | profile.js:97-103 |
| data/lesson-texts.json | `{texts:{"b-l":{en,cn,ts}}}` | **用户可写，但放在共享内容目录、并且已入库**（lessontext.js:2-10）；备份明确不包含它（backup.js:12） |
| data/backups/YYYY-MM-DD/ | profiles 整体快照，保留 7 份 | snapshot.js |

**本机现状**（只看了大小）：profiles.json 156 B、default/ui.json 482 B、default/progress.json 56 B。这台 Mac 上几乎没有学习数据，真实增长规模只能按上表的代码上限估算。

**写入方式**：每次写都把整个文件 pretty-print 后原子替换（store.js:29-33）。ielts.json 变大后，每次提交都要重写几 MB。

### 5.2 只存在浏览器里的用户态（不在服务端，也不在备份里）

| 存储 | key / 名称 | 内容 | 依据 |
|---|---|---|---|
| localStorage | 12 个 UI 键的镜像（非 default 档案加 `<pid>:` 前缀） | 服务端 ui.json 的离线镜像和待同步标记 | profile-store.js:9-40 |
| localStorage | `nce-outbox:<pid>` | 离线补传队列，最多 500 条 | offline-outbox.js:27,43 |
| localStorage | `nce_words_offline_queue` | 背单词离线队列（**不分档案**） | feat-words.js:12 |
| localStorage | `nce_dict_detail_cache` | 词条详情缓存 | feat-dictionary.js:11 |
| localStorage | `writing-draft:<id>`、阅读草稿、`mock-frozen:<id>`、口语设置、`listening-rate`、`knowledge-filter`（经 `IE.storeKey` 加档案前缀） | 写作和阅读草稿、模考冻结内容、各类设置 | ielts-writing-ui.js:138；ielts-reading-ui.js:206；ielts-mock-ui.js:386；ielts-speaking-ui.js:346；ielts-listening-ui.js:246；ielts-knowledge-ui.js:37；feat-ielts.js:347 |
| localStorage | `nce-theme`、`nce-tts-rate`、`nce-reminder`、`nce-reminder-fired`、`nce-last-dialogue`、引导标记 | 主题、语速、提醒、对话书签 | theme.js；app.js；pwa.js:41-42；feat-dialogue.js:675；feat-level.js:82 |
| Cache Storage | `nce-static-v41`、`nce-api-v41`、`nce-audio-v1`、`nce-offline-v1` | 壳、API 缓存、音频、离线下载 | sw.js:16-28 |
| 内存 blob URL | 录音 | 口语和对话录音只存在内存里，不上传、不落盘 | ielts-speaking-ui.js:303；ielts-mock-ui.js:312；feat-dialogue.js:546 |

### 5.3 备份格式（Mac 和手机之间迁移数据的现成通道）

- 导出：`GET /api/backup/export` → `{ app:'nce', version:1, exportedAt:ISO, data:{ progress, srs, vocab, plan, words, transforms, ui, activity, 'listen-vocab', 'read-vocab', 'global-vocab', dialogues, ielts } }`，缺失的文件用 `{}` 兜底（backup.js:13-22,41-51）。前端拿到后用 Blob 和 `<a download>` 保存为 `nce-backup-YYYYMMDD.json`（feat-backup.js:82-92）。
- 导入：`POST /api/backup/import`，校验 `app==='nce'` 并要求 data 是对象；**逐键整体覆盖**，不合并；值不是普通对象的键会被跳过（backup.js:54-71）。前端读文件后整页刷新（feat-backup.js:103-140）。请求体上限 10 MB（server.js:17）。
- 只作用于**当前档案**（backup.js:15）。
- **不在备份里的**：exams.json、client-ids.json、profiles.json（档案名和 emoji）、data/lesson-texts.json、5.2 节的全部 localStorage 内容（含未补传的 outbox 队列、写作草稿）。

---

## 6. 必须联网或无法离线的功能

| 功能 | 依据 | 断网表现 / 说明 |
|---|---|---|
| 写作 AI 批改 | routes/ielts-ai.js:34-109；lib/ielts-ai.js:221-236（SDK 客户端）、:38-48（只从服务端环境变量读 key）；设计原则是「API key 只从服务端环境变量读，不进仓库、不回传前端」（lib/ielts-ai.js:3） | 本质上需要联网。已批改过的结果存在 `writings[].ai` 里，离线可以看。App 里要么去掉这个功能，要么加中转服务，要么让用户自己填 key（安全上要权衡，见第 9 节） |
| 浏览器云端语音识别 | feat-dialogue.js（开口说）、ielts-speaking-ui.js（口语转写）用 `SpeechRecognition`/`webkitSpeechRecognition`；Chrome 的识别默认走云端，只有用了 `processLocally` 才在本机识别（local-asr.js:2-14） | 离线时只能退回打字或只计时。iOS 的情况见第 7 节（待验证） |
| 本机识别语言包下载 | local-asr.js:6,11-12（`SpeechRecognition.install`，约 60 MB，**只有 Chrome**） | 需要联网下载一次；iOS 上这个 API 不存在，supported 为 false |
| 云端 TTS 声音 | app.js:51,77-82（区分 `localService`；离线时跳过云端声音并提示，app.js:52-59） | iOS 的系统声音基本都在本机，影响较小（待验证） |
| 雅思听力 | ielts-listening-ui.js:2：「用浏览器 speechSynthesis 朗读脚本（不做任何音频文件）」 | 离线可用，前提是设备上有本机英文声音；模考的听力部分同样依赖 TTS（ielts-mock-ui.js:841-845） |
| AI 开关状态 | routes/ielts-ai.js:20（读 process.env） | 手机上没有环境变量，需要另行配置 |
| 内容更新 | 题库和课程靠改 `data/` 后重启（data.js:40 reload）；原声靠 `npm run import:official` | App 里的内容更新路径需要单独设计（随发版，还是下载内容包） |
| 数据迁移和同步 | 只有手动导出导入（5.3），而且是覆盖式 | 本身不需要联网，但没有任何自动同步机制 |

除此以外，刷题、测验、句型转换、对话、词典、背单词、词汇量测试、间隔复习、计划、徽章、统计，以及雅思的阅读、听力、写作自评、口语自评、模考、知识库、弱项分析，**逻辑上都不需要外网**，只是现在依赖本机 Node 服务。

---

## 7. 前端对浏览器能力的依赖（供评估 WKWebView）

> 「WKWebView 情况」一列来自已有知识，**本次没有真机验证**。把握程度：高、中、低。

| 能力 | 使用位置 | 用途 | WKWebView 情况 | 把握 |
|---|---|---|---|---|
| Service Worker | pwa.js:17-27（注册）；sw.js；feat-ielts.js:195-240；app.js（判断 controller）；ielts-listening-ui.js | 离线壳、API 缓存、音频 Range、预取 | 只在 App 声明 App-Bound Domains（WKAppBoundDomains，iOS 14+）、并且从这些 https 域名加载时才可用；file:// 和自定义 scheme 下不可用 | 中 |
| Cache Storage（`window.caches`） | app.js:1995,2217,2305-2307；pwa.js:297,823；feat-ielts.js:199-213；ielts-listening-ui.js | 判断某课、某题是否已离线可用 | 需要安全上下文；自定义 scheme 算不算安全上下文要验证 | 低 |
| IndexedDB | **没用到**（0 处） | — | WKWebView 支持；自定义 scheme 或 file:// 下是否可用要验证 | 中 |
| localStorage | 16 个文件（见 5.2） | UI 镜像、队列、草稿、设置 | 支持。存在 App 的 WebsiteDataStore 里；系统存储紧张或 WebKit 的存储策略会不会清掉它，要验证；单个来源的容量上限（常见约 5 MB）也要验证 | 中 |
| sessionStorage | app.js、feat-dictionary.js、ielts-history-ui.js、ielts-weakness-ui.js、ielts-plan-ui.js、ielts-knowledge-ui.js、vocabtest-ui.js | 一次性跳转标记 | 支持 | 高 |
| speechSynthesis / SpeechSynthesisUtterance | app.js（19 处）；ielts-listening-ui.js（11 处）；ielts-mock-ui.js；feat-dialogue.js；ielts-speaking-ui.js | 朗读、听写兜底、**雅思听力**、对话播放 | 支持，用系统本机声音，离线可用；`getVoices()` 的列表和 Safari 可能不同；增强语音要用户在系统设置里下载 | 中 |
| SpeechRecognition / webkitSpeechRecognition | feat-dialogue.js（开口说、`SpeechRecognitionPhrase`）；ielts-speaking-ui.js（转写）；local-asr.js；pwa.js | 口语转写、对话语音输入 | **不确定**：Safari（iOS 14.5+）提供 webkitSpeechRecognition，但 WKWebView 是否暴露、能否离线，都要真机验证。备选是原生 SFSpeechRecognizer（`requiresOnDeviceRecognition` 支持离线）通过桥接接入 | 低 |
| `processLocally`、`SpeechRecognition.available/install` | local-asr.js | 本机离线识别 | 只有 Chrome（代码注释 local-asr.js:4 已写明 Safari 没有）。iOS 上 supported 为 false，按现有逻辑降级 | 高 |
| MediaRecorder + getUserMedia | feat-dialogue.js:546（录音回放）；ielts-speaking-ui.js:303；ielts-mock-ui.js:312 | 录音只存内存里的 blob | getUserMedia 从 iOS 14.3 起可用，MediaRecorder 约 iOS 14.5+；需要 `NSMicrophoneUsageDescription`；输出 audio/mp4 而不是 webm（代码用 `recorder.mimeType` 兜底，没问题） | 中 |
| Web Locks（`navigator.locks`） | offline-outbox.js:20,44-50 | 多标签页队列串行 | Safari 15.4+；代码已有无锁降级；App 里只有单个 WebView，意义不大 | 中 |
| `navigator.storage.persist/estimate` | app.js:2321-2322；pwa.js:762-800 | 申请持久化、显示用量 | 新版 Safari 才有；代码做了特性检测 | 低 |
| Notification | pwa.js（每日提醒 `requestNotificationPermission`）；feat-plan.js | 学习提醒 | WKWebView **不支持**网页通知，需要原生本地通知（UNUserNotificationCenter） | 高 |
| beforeinstallprompt / manifest | pwa.js:31-39；manifest.json | 安装到桌面 | App 里不适用 | 高 |
| `document.cookie`（`nce_pid`） | profile-store.js:24-31；offline-outbox.js:35-42 | 档案 id，用作 localStorage 前缀 | 由服务端 `Set-Cookie` 下发（server.js:20-23）；没有服务端以后要改由本地层提供；自定义 scheme 下 cookie 也可能不可用 | 中 |
| `<a download>` + `URL.createObjectURL` | feat-backup.js:82-92（导出备份） | 下载备份文件 | WKWebView 默认不处理下载，需要 WKDownload（iOS 14.5+）或原生分享面板桥接 | 中 |
| `<input type=file>` + FileReader | feat-backup.js:103-110（导入） | 选择备份文件 | 支持（会调起文件 App） | 高 |
| `navigator.clipboard.writeText` | feat-dictionary.js | 复制 | 需要安全上下文和用户手势 | 中 |
| `crypto.randomUUID`（现在在服务端） | 9 处（见 1.4） | 记录 id | 搬到前端后需要安全上下文（Safari 15.4+） | 中 |
| requestIdleCallback | feat-ielts.js；ielts-listening-ui.js | 空闲时预取 | Safari 不支持（或只在实验开关里），代码已经特性检测 | 中 |
| `new Audio()` / `<audio>` 播放 MP3 并跳到指定位置 | app.js（原声分段 start、end；真人发音） | 听写、跟读 | sw.js:204 的注释说明 iOS 播放媒体必须收到 206；如果用 WKURLSchemeHandler 提供 MP3，要自己实现 Range；用 `loadFileURL` 加载本地文件则天然支持 | 中 |
| 绝对路径 `/api`、`/audio`、`/data` | 全部前端 | 请求和资源 | file:// 下以 `/` 开头的路径会解析到文件系统根目录，**全部失效**；需要有 origin 的加载方式（自定义 scheme，或 App 内本地 HTTP 服务） | 高 |
| `navigator.onLine` 与「本机服务可达」探测 | app.js（10 处）、feat-dialogue.js:136-150（`SERVER_TIMEOUT_MS`）、pwa.js、feat-ielts.js 等 | 区分「断外网」和「本机服务停了」 | App 里没有「本机服务」这个概念；约 30 处「本机服务」「服务是否在运行」之类的提示文案需要改 | 高 |

---

## 8. 离线化工作量粗估

> 只估规模和难点，不代表推荐方案。行数是现有代码量。

| 模块 | 涉及端点 | 现有代码 | 主要工作 | 难点 |
|---|---|---|---|---|
| ① 本地 API 层（取代 Express） | 117（实际要做 115，去掉 2 个死端点） | routes 4001 行 + server.js 222 行 | 实现一个 Router 替身（get、post、delete、`:param`、query、body、`status().json()`），再拦截前端请求 | 复刻 Express 的语义：重复 query 参数解析成数组、按注册顺序匹配（dialogue.js:54）、JSON 错误和 404；拦截点要覆盖裸 fetch（2.1 节）；只有 ai-review 是 async |
| ② 存储层 | 约 85 个端点读写用户数据 | store.js 35 行 + profile.js 109 行；调用点 readJSON 57、writeJSONAtomic 17、profile.file 43 | 把同步文件 I/O 换成浏览器或原生存储；处理多档案 | **全部业务都假设同步读写**：换成异步存储会影响所有 load/save 链路；保持同步就要「内存全量 + 异步落盘」，并解决耐久性（原子写、损坏备份 store.js:17-24）和容量 |
| ③ 内容数据加载 | 所有读内容的端点 | data.js 108 行 + 5 个 ielts/knowledge 加载器的加载部分 + 其他小加载器 | 构建期把约 315 个分片合并成单个或按领域拆分的包（约 10.5 MB，gzip 约 2.7 MB）；在运行时改成 fetch 或内嵌 | 和零构建原则的关系；冷启动解析耗时（Mac 约 120 ms，iPhone 未测）；是否按需加载（word-enrich 1.29 MB 已经是延迟加载） |
| ④ 纯逻辑 lib 移植 | — | A 类 3139 行 + B 类可剥离部分（估计 4000 行以上）+ answer-match 310 行 | 让 CommonJS 在浏览器里跑：要么做一个模块加载器，要么像 answer-match.js 那样改成 UMD | 项目原则是「零构建、不引入构建工具」（CLAUDE.md），和 CommonJS 在浏览器运行有冲突；require 时的副作用（data.js:76、profile.js:107）；循环和延迟 require（dict.js:21、ielts-knowledge.js:352,360） |
| ⑤ 判分、间隔复习、词典、雅思 | #5、34、36-40、43、52、58-64、86-117 | grade + answer-match + transform-util + 各类 srs + wordlookup、word-detail + ielts 系列约 5500 行 | 大部分只是随 ④ 一起搬过去 | ielts-srs 和 srs 要解析 5 类 id；雅思判分与清洗逻辑量大但都是纯函数；防作弊（答案不下发、内存 Map）在本地层里失去意义 |
| ⑥ 用户数据迁移 | #10-12 | backup.js 109 行 + feat-backup.js 181 行 | Mac → 手机的首次迁移；之后是否需要双向同步 | 备份缺 exams、client-ids、lesson-texts、localStorage（5.3）；导入是覆盖式；多档案一次只能导一个 |
| ⑦ 原生壳 | — | 无 | WKWebView 加载方式（自定义 scheme 或本地 HTTP）、MP3 的 Range、麦克风权限、语音识别桥接（待验证）、本地通知、文件导出导入、App 体积约 587 MB | 见第 7、9 节；音频 552 MB 的分发方式 |
| ⑧ 前端适配 | — | sw.js 431 + pwa.js 1163 + offline-outbox 311 + word-offline 230 + dialogue-offline 134 + profile-store 203 行，以及约 30 处提示文案 | 去掉或改写 SW、离线下载、服务可达探测、cookie 取 pid、outbox 和本地队列 | 改动分散在 feat-dialogue、feat-ielts、app.js 等大文件里（app.js 3405 行、feat-dialogue 1811 行） |
| ⑨ 写作 AI | #98、99 | routes/ielts-ai.js 111 行 + lib/ielts-ai.js 313 行 | 去掉、做中转，或让用户自填 key | 联网和密钥安全；SDK 能否在浏览器用（官方 SDK 默认禁止浏览器直连，需要显式开启选项，要核实） |
| ⑩ 运维类能力 | — | snapshot.js 50 行、validate.js 720 行 | 每日快照的替代方案；校验挪到构建期 | 手机上的数据安全兜底（误重置、坏导入以后怎么恢复） |

**量级参考**：搬过去的服务端代码合计约 13.5k 行（lib 9257 + routes 4001 + server 222），其中真正要重写的是 store、profile、snapshot、ai、HTTP 层和各分片加载器，大约 1.5k 行；其余主要是适配模块系统和存储接口。

---

## 9. 风险与待设计决定的问题

| # | 问题 | 现状依据 | 需要决定 / 验证什么 |
|---|---|---|---|
| 1 | **API 在哪里拦截、逻辑在哪里跑** | 前端有 4 类请求出口（2.1） | 可选：(a) 页面内 monkeypatch `fetch`，本地路由在 WebView 里跑；(b) 原生 WKURLSchemeHandler 拦截，逻辑放在 JavaScriptCore 里；(c) App 内嵌原生本地 HTTP 服务；(d) 用 nodejs-mobile 一类方案直接跑 server.js（项目只有 express 和纯 JS 的 SDK 两个依赖，没有原生依赖，理论上可行；但这类项目的维护状态、Node 版本、iOS 禁用 JIT 带来的性能问题都**需要另行调研**）。各方案在改动量、调试难度、App Store 审核上各有取舍 |
| 2 | **同步还是异步存储** | 74 处 readJSON/writeJSONAtomic，所有 load/save 都是同步的（1.4） | 内存全量 + 异步落盘（改动小，要处理崩溃窗口），还是全面改成 async（改动大） |
| 3 | **用户数据存在哪里** | 现在是文件；浏览器侧只有 localStorage，没用 IndexedDB | WebView 存储（localStorage 或 IndexedDB）还是原生文件（通过桥接）；WebKit 会不会清理 App 内 WebView 的存储，要验证；单个 ielts.json 可能达到 MB 级 |
| 4 | **零构建原则** | CLAUDE.md「不要引入构建工具」；lib 是 CommonJS | 浏览器端用手写模块加载器，还是把 lib 逐个改成 UMD，还是允许 App 打包专用的构建步骤（需要用户拍板，因为涉及项目原则） |
| 5 | 内容数据怎么打包、怎么更新 | 约 315 个分片，10.5 MB（4.1） | 构建期合并的格式；全量预加载还是按领域懒加载；内容更新随 App 发版，还是支持下载内容包 |
| 6 | **552 MB 原声的分发** | public/audio/nce（4.3） | 全部打进 App 包、首次启动下载、On-Demand Resources，还是按课下载（复用 pwa.js 的离线下载 UX）；App Store 对蜂窝网络下载大小的限制和提示策略**需要核实最新政策** |
| 7 | **Mac 和手机之间的数据关系** | 只有覆盖式导入导出（5.3）；现有的 outbox、clientId、clientTs 是「多客户端写一个服务端」的模型 | 一次性迁移、手动单向、还是双向同步；如果要合并，各文件需要合并规则（attempts 按 ts 合并去重、srs 按 dueAt、words 按 ts 等）；client-ts.js 的 90 天窗口规则在合并时还适不适用 |
| 8 | 备份覆盖不全 | exams.json、client-ids.json、profiles.json、lesson-texts.json、localStorage 草稿和设置都不在备份里（5.3） | 迁移前要不要先把备份范围补全（属于改现有功能） |
| 9 | 手机上还要不要多档案 | profile.js 用目录隔离；pid 靠 cookie 传给前端（server.js:21） | 保留（存储 key 要带档案前缀）还是简化成单档案 |
| 10 | **写作 AI 批改** | key 只放服务端（lib/ielts-ai.js:3）；每日限额存在 ielts.json 的 aiUsage | 去掉、联网时走自建中转、还是让用户自填 key（key 会落到设备上，有安全取舍）；离线时怎么提示 |
| 11 | **语音识别** | 对话的开口说、口语转写依赖 webkitSpeechRecognition（7 节） | 真机验证 WKWebView 是否可用；不可用时是否做原生 SFSpeechRecognizer 桥接（可以做本机离线识别），还是只保留打字和自评 |
| 12 | 防作弊设计 | publicQuestion 去答案并打乱（data.js:78-91）；理解训练和词汇诊断把答案存在服务端内存（1.4） | 本地化以后答案必然在设备上，是否接受；打乱选项的逻辑要保留（题库里答案多数排在第一个） |
| 13 | 无上限增长的数组 | progress.attempts、transforms.attempts、dialogues.attempts、exams.exams（5.1） | 手机上要不要加上限或归档；每次写都重写整个文件，带来性能和寿命成本 |
| 14 | 每日快照与数据安全 | snapshot.js 每天复制一份，保留 7 份；store.js 会备份损坏文件 | 手机上用什么兜底（本地多版本、iCloud 备份、导出提醒等） |
| 15 | 启动时的数据校验 | server.js:217 每次启动都跑 validate（720 行） | 挪到构建期还是保留运行时检查 |
| 16 | lesson-texts.json 的归属 | 用户可写，但放在共享 data/ 下并入库（lessontext.js:2-10） | App 里把它当内容（随包、只读）还是当用户数据（可编辑、进备份） |
| 17 | 私有雅思资料 | data/ielts/local/ 被 gitignore，本仓库没有（4.1） | 用户 Mac 上如果有，要不要打进个人构建的 App（有版权顾虑） |
| 18 | Service Worker 的去留 | sw.js、pwa.js、feat-ielts 预取都依赖它 | App 内不可用或不需要时，相关代码是删掉还是在 App 环境下绕过（Web 版 PWA 还要不要继续维护） |
| 19 | 通知、下载、剪贴板、麦克风等原生能力 | 7 节 | 原生桥接的范围（本地通知、导出备份走分享面板、麦克风权限说明） |
| 20 | 两套离线队列并存 | outbox 和 feat-words 的私有队列（2.3） | 本地化以后两者都可能不再需要；如果要做同步，要统一成一套 |
| 21 | 时区和日期口径 | plan.js、badges.js、ielts.js 都用运行环境的本地时区算 dateKey | 手机本地运行时口径一致；跨设备合并数据时按哪个时区算「当天」 |
| 22 | iPhone 上的性能 | 内容约 14 MB 堆，Mac 冷加载约 120 ms；全部是同步 JSON 解析 | 真机测冷启动和内存；需要的话按领域懒加载 |

# 闯关（分级学习路径）技术设计

- 日期：2026-12-25，基于提交 `c39b0e6`
- 输入：用户需求；`docs/research/learning-path-pedagogy-20261225.md`（学法调研）；内容草稿约定 `BRIEF.md`、`EXTRA.md`；10 个单元和 20 篇故事的草稿；`placement.json`（60 题）；`syllabus.json`（120 单元版总大纲）；`audio-report.md`；Tatoeba 授权核实记录 `LICENSE-NOTES.md` 和候选句 `candidates-NN.json`。除学法调研外，都在会话临时目录里，不入库，所以本文把需要的约定都写全。
- 信息来源不足：500 单元版总大纲写本文时还没有；Tatoeba 以外的开放内容（VOA 等）还没有结论。
- 全文结论来自读代码和读草稿，没有运行过任何程序。转换规则通读核对过的草稿是第 1 单元的 `unit`、`grammar` 和第一篇 `story`，其余只按模式搜索过。估算值和没核实的地方汇总在 §14.3。

---

## 1. 背景与目标

用户想要「打开就知道下一步学什么」。现有功能都要先选册、选课、选题型，缺一条从头走到尾的路径。

**目标用户**：这个项目的使用者本人，在 Mac 网页和 iPhone App 上学习，基础约 A2。
**核心场景**：每天打开 → 点「继续」→ 用 5 分钟左右做完一关 → 看到进度和连续天数。

**内容红线**：只借鉴通用学法。不抓取、复制或仿写 Duolingo 等产品的题目、句子、单元名、角色、配音和图标。内容来自三处：本项目数据、授权明确的开放内容（须署名，见 §4.6）、自己新写的内容。

**怎样算有效**（数据都在本地 `path.json`，不加埋点）。目标值都是**本项目自定的经验值，没有公开依据**，用一段时间后按实际情况调整：

| 指标 | 算法 | 目标 |
|---|---|---|
| 坚持 | 最近 14 天里有闯关记录的天数 | ≥ 8 |
| 难度合适 | 普通关首次作答正确率的中位数 | 75%～92%；更低说明太难，更高说明太易 |
| 复习有用 | 复习题首次正确率：`review` 里不在 `wrong` 里的比例 | 70%～90%，且逐月不下降 |
| 完成率 | 完成 4 关的核心单元 ÷ 开始过的核心单元 | ≥ 80% |
| 定级准确 | 定级后第一个单元的首次正确率 | 60%～90% |

## 2. 范围

### 2.1 MVP

- 闯关页：等级 → 阶段（section）→ 单元 → 关卡。格式和接口按 500 单元设计，先上线 10 个单元（A1、A2）。
- 每单元 4 个普通关、1 个可选挑战关；核心单元另有 2～3 个语法要点、2 篇小故事。
- 题型见 §4.7；答错的题关末重做；错词进入现有单词复习；**旧句子排进后面的关卡复习**。
- 自适应定级测试，可跳过已会的部分。
- 每日目标、连续天数接入现有统计；首页有「继续闯关」卡片。
- 句子、故事可带来源和录音；有「内容来源」页集中署名。
- 接入备份、合并导入、两台设备同步。

### 2.2 不做

- B1、B2 的内容（格式已支持，后续只加数据文件）。
- iPhone 专项适配。功能会随打包自动出现在 App 里，但不做专门布局和验收。
- 爱心、宝石、排行榜、经验值。单人学习用不上，还会打断练习。
- 语音打分、限时挑战、阶段复习节点、关内自适应难度（归类见 §10）。

### 2.3 规模

| 等级 | A1 | A2 | B1 | B2 | 合计 |
|---|---|---|---|---|---|
| 单元 | 60 | 80 | 200 | 160 | 500 |

全量约 20,000 句。建议每阶段 8～12 个单元，约 50 个阶段，以新版总大纲为准。

**单元分两类**（`kind`）：

| | `core` 核心 | `practice` 巩固 |
|---|---|---|
| 作用 | 引入新语法 | 用新话题和新词练已学语法，不引入新语法 |
| 普通关、挑战关 | 4 + 1 | 4 + 1 |
| 语法讲解 | 必须有 | 不写，显示 `practiceOf` 指向的核心单元的讲解 |
| 小故事 | 2 篇 | 0～2 篇 |
| 在主线上 | 必经 | **按需**：对应核心单元首次正确率低于 85% 时才排进主线，否则可选 |

巩固单元按需进入主线，是因为 500 个单元全部必经的话，每天做 3 关也要近两年才能做完普通关，学得好的人会被重复内容拖住。规则见 §7.3。

---

## 3. 整体架构

```mermaid
flowchart LR
  subgraph 内容
    Y[总大纲] --> G
    D[草稿 JSON] --> G[build-path-content.js]
    G --> P[data/path/*.json]
    P --> C[catalog.json 摘要]
  end
  subgraph 后端
    C --> L[lib/learning-path.js<br/>按需加载 · 出题 · 校验]
    P --> L
    L --> R[routes/learning-path.js]
    S[lib/learning-path-progress.js<br/>记录 · 状态推导 · 选复习题 · 错词入库] --> R
    S --> F[(path.json)]
    S --> W[(words.json / srs.json)]
    F --> PL[plan / badges]
    F --> B[backup-check / backup-merge / 同步]
  end
  subgraph 前端
    R --> M[feat-path.js 地图 + 内容来源]
    M --> Q[path-player.js 答题 + 定级]
    M --> T[path-story.js 故事 + 语法]
    AM[answer-match.js] --> Q
    AM --> L
  end
```

代码里的名字统一用 `learning-path`，因为 `path` 会和 Node 的 `path` 模块混淆。只有四处用 `path`：数据目录 `data/path/`、录音目录 `public/audio/path/`、接口前缀 `/api/path/`、档案文件 `path.json`（备份键 `path`）。

**和内容来源解耦**：程序只认 §4 的字段，不判断句子从哪来。换句子、换录音、补来源都只改数据文件。完成状态只看关卡 id，所以换句子不影响进度；记录里的旧题目 id 找不到时忽略。

### 3.1 已核实的现有机制

| 事实 | 出处 | 对设计的影响 |
|---|---|---|
| `routes/*.js` 自动挂载 | `server.js:40-54` | 不改 `server.js` |
| 服务启动时同步调用 `validate()`，不带参数 | `server.js:77` | 全量校验太慢，默认只做轻量检查（§5） |
| `activity.json` 最多 3000 条，超出丢最早的 | `lib/activity.js:7` | 闯关每关约 16 题，逐题写进去会挤掉旧记录，影响累计天数。所以由 `plan.js`、`badges.js` 直接读 `path.json`，和句型转换的做法一致 |
| `data/` 下没归类的条目会让 iOS 打包失败 | `scripts/ios-stage.js:334` | 必须把 `path` 加进 `DATA_LAYOUT` |
| `DATA_LAYOUT` 的 `dir` 类型可以按文件名规则选择打包或排除 | `scripts/ios-stage.js:308-320` | 只在制作时用的文件不进 App |
| 打包时的数据校验会用替身挡住 `lib/profile.js`，一调用就报错 | `scripts/ios-stage.js:270` | 内容校验不能调用 `wordlookup.buildLookupDict()`，它会读档案；改用 `buildDict`、`buildGlobalDict`、`ielts.getVocab` |
| App 端 `routes/`、`lib/` 做静态扫描，注释也算 | `scripts/ios-stage.js:451` | 不用 `Buffer`、`fs.statSync`、`crypto.createHash`，也不要在注释里写出来 |
| 对拍测试要求每个接口都有语料，且至少一次 2xx | `scripts/test-app-runtime.js:2537` | 接口、语料、内容要一起进主干，否则测试失败（§13.2） |
| 同步时，只有一边有的备份键整键跳过 | `lib/sync-server.js:99-103` | 手机和电脑版本不同时，闯关记录暂不同步，不会丢 |
| 请求体上限 10 MB；手机应用同步结果时，一个请求里有两份完整数据 | `server.js:16`、`routes/sync.js:65` | 闯关记录要控制体积（§5） |
| `NCE.speak` 在 `state.articleTab === 'orig'` 时先找课文原声，找不到就提示并返回，不出声 | `public/app.js:810-823`，赋值只在 `2822` | 见 §8 |
| 单词发音按每条的 `gain` 在播放时调整音量，不改文件；iPhone 上按原音量播放 | `public/app.js:604-671` | 录音响度用同样的办法处理 |
| Service Worker 只对 `/audio/pronunc/`、`/audio/nce/` 做整文件缓存和分段返回 | `public/sw.js:218` | 新录音目录要加进去，否则 Safari 播放和离线都会有问题 |
| 只有 `public/audio/nce/*.mp3` 走 Git LFS；打包时也只检查这个目录有没有 LFS 指针 | `.gitattributes`、`scripts/ios-stage.js:197` | 新录音目录两处都要加 |

---

## 4. 数据格式

### 4.1 稳定 id

单元用**稳定 id**，和显示顺序无关。

- 单元 id 以总大纲为准：`/^[a-z][a-z0-9-]{2,39}$/`，不含等级和序号，例如 `greetings-intro`。
- 阶段 id 同样的字符规则，例如 `a1-1`。
- 下级 id 用点号连接：

| 对象 | 格式 | 例 |
|---|---|---|
| 普通关 | `<单元>.l1`～`.l4` | `greetings-intro.l2` |
| 挑战关 | `<单元>.ch` | `greetings-intro.ch` |
| 句子 | `<关>.s01`～ | `greetings-intro.l2.s03` |
| 句子题 | `<句子>:<题型>` | `greetings-intro.l2.s03:build` |
| 语法要点 | `<单元>.g1`～ | `greetings-intro.g1` |
| 故事 | `<单元>.st1`、`.st2` | `greetings-intro.st1` |
| 定级题 | `pl.<单元>.<序号>` | `pl.greetings-intro.4` |

规则：

1. **单元、关卡、语法、故事、阶段的 id 上线后不改名、不复用、不删除。** 改标题、换内容、调顺序都不动 id。
2. **题目 id 自带句子和题型**，任何时候都能单独还原出这道题。复习题、重判都靠它（§6.6）。
3. 换成意思不同的句子时用新的句子编号，旧编号不再使用；只改错字不换号。
4. 档案只记 id，不记序号。显示的「第 N 单元」由当前顺序现算。
5. 确实要下线的单元写进 `index.json` 的 `retired`。生成脚本对比旧的 `catalog.json`，发现 id 消失又不在 `retired` 里就报错。
6. 本机内容里没有的 id 保留在档案里，推导状态时忽略。手机内容比电脑旧时，记录不会被清掉。

### 4.2 总大纲和草稿映射

总大纲要入库，后续批次还要用：由内容负责人存为 `docs/design/learning-path-syllabus.json`。

草稿编号到稳定 id 的映射用大纲里的 `draftUnit`，不另建映射表。以下来自 120 单元版大纲，**500 单元版必须沿用这 10 个 id**：

| 草稿 | 稳定 id | 草稿 | 稳定 id |
|---|---|---|---|
| 01 | `greetings-intro` | 06 | `home-directions` |
| 02 | `family-people` | 07 | `happening-now` |
| 03 | `everyday-objects` | 08 | `past-experiences` |
| 04 | `daily-routine` | 09 | `plans-weather` |
| 05 | `food-shopping` | 10 | `compare-advice` |

新版大纲每个单元至少要有：`id`、`order`、`section`、`cefr`、`title`、`kind`；巩固单元还要有 `practiceOf`（核心单元 id 数组）；这 10 个单元要有 `draftUnit`。缺任何一项脚本就报错，不猜。120 单元版没有 `kind` 和 `practiceOf`，不能直接用。

后续草稿直接用稳定 id 命名（`unit-where-from.json`），不再编号。

### 4.3 目录和文件

```
data/path/
  index.json              由大纲生成，可人工调整：等级 → 阶段 → 单元 的顺序
  catalog.json            脚本生成：已上线单元的摘要
  sources.json            内容来源登记、停用的录音分组
  unit-<id>.json          单元：词、短语、句子
  alt-<id>.json           其他中文译法，只在制作和校验时用，不进 App
  grammar-<id>.json       语法要点（只有核心单元）
  story-<id>-1.json       小故事，-1 / -2
  placement-<cefr>.json   定级题，a1 / a2 / b1 / b2
public/audio/path/        录音，可选，按授权分目录（§4.6）
  by/  by-sa/  nc/  nc-nd/  synth/
docs/licenses/            授权依据：核实记录、录音清单
```

`data/path/` 里每个文件是一个 JSON 对象。文件名不符合上面的规则算校验错误。文件按单元拆开，多人并行写内容时不会冲突。

**`index.json`**

```json
{
  "format": 1,
  "levels": [
    {
      "cefr": "A1",
      "title": "入门",
      "sections": [
        {
          "id": "a1-1", "title": "认识彼此", "goal": "能介绍自己和身边的人",
          "units": [
            { "id": "greetings-intro", "kind": "core" },
            { "id": "where-from", "kind": "practice", "practiceOf": ["greetings-intro"] }
          ]
        }
      ]
    }
  ],
  "retired": []
}
```

首次生成时写满 500 个单元。**没有 `unit-<id>.json` 的单元不进 `catalog.json`，页面看不到**；一个单元都没有的阶段也不显示。等级标题由脚本填：A1 入门、A2 初级、B1 中级、B2 中高级。

**`catalog.json`**（`npm run build:path` 生成，不手改）

```json
{
  "format": 1,
  "stats": { "units": 10, "core": 10, "practice": 0, "words": 226, "phrases": 96, "sentences": 400 },
  "sections": [
    {
      "id": "a1-1", "cefr": "A1", "levelTitle": "入门", "title": "认识彼此", "goal": "能介绍自己和身边的人",
      "units": [
        {
          "id": "greetings-intro", "kind": "core", "practiceOf": [],
          "title": "打招呼与介绍自己",
          "lessons": 4, "challenge": true,
          "grammar": [{ "id": "greetings-intro.g1", "title": "谁在做主语" }],
          "stories": [{ "id": "greetings-intro.st1", "title": "Two Sam Hills", "titleCn": "两个萨姆·希尔" }],
          "reviewWords": [], "reviewPhrases": [],
          "external": 0
        }
      ]
    }
  ],
  "sources": [{ "from": "original", "items": 400, "licenses": [] }]
}
```

**新学和复习**：同一个单词或短语，只在路径顺序中首次出现的单元算「新学」，之后的单元都是「复习」。

- 由 `build:path` 按 `index.json` 的顺序、在**已上线的单元**里自动判定，复习的词记在 `reviewWords`、`reviewPhrases` 里。单元文件里不存这个标记：调整顺序或插入单元后，首次出现的位置会变，重新生成 `catalog.json` 就对了。
- 比较时用 `normKey`（去首尾空格、转小写），只看拼写，不看词性和释义。
- `stats.words`、`stats.phrases` 按去重后统计。协调方给出首批的数字是 226 词、96 短语，验收时用脚本结果核对。

### 4.4 单元文件

`data/path/unit-greetings-intro.json`（取自真实草稿，数组有删节）：

```json
{
  "format": 1,
  "id": "greetings-intro",
  "title": "打招呼与介绍自己",
  "cefr": "A1",
  "grammar": ["be 动词随主语变化：I 用 am，he / she 用 is，you / we / they 用 are。"],
  "words": [
    { "word": "happy", "pos": "adj.", "cn": "高兴的；开心的", "level": 1, "srs": true },
    { "word": "am", "pos": "v.", "cn": "是（用于 I）", "level": 1, "srs": false }
  ],
  "phrases": [
    { "en": "good morning", "cn": "早上好", "level": 1 }
  ],
  "sentences": [
    {
      "id": "greetings-intro.l1.s04",
      "level": 1,
      "use": "order",
      "ch": null,
      "en": "I am happy.",
      "cn": "我很高兴。",
      "altEn": ["I'm happy.", "I am glad."],
      "avoid": [],
      "target": ["I", "happy"],
      "reviewWords": ["happy"],
      "tiles": ["I", "am", "happy"],
      "extraTiles": ["is", "hello"],
      "cloze": { "stem": "I am ___.", "answer": "happy", "distractors": ["hello", "from", "goodbye"] },
      "source": { "from": "original" }
    }
  ]
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 和文件名一致 |
| `title` | string | 是 | 中文标题 |
| `cefr` | `A1`/`A2`/`B1`/`B2` | 是 | 和 `index.json` 所在等级一致 |
| `grammar` | string[] | 是 | 一句话要点，用作单元说明和第 1 关前的语法卡；巩固单元写复习哪些要点 |
| `words[].word / pos / cn` | string | 是 | |
| `words[].level` | 1–4 | 是 | 在哪一关首次出现 |
| `words[].srs` | boolean | 是 | 错了是否进单词复习。冠词、介词、代词、连词、be 动词、助动词为 `false` |
| `phrases[].en / cn / level` | | 是 | |
| `sentences[].use` | 见 §4.7 | 是 | 普通关里出成什么题 |
| `sentences[].ch` | `"dictation"`/`"type_en"`/`null` | 是 | 挑战关里出成什么题；`null` 表示不进挑战关 |
| `sentences[].tiles` | string[] | 是 | 正确词块，按正确顺序存 |
| `sentences[].extraTiles` | string[] | 否 | 干扰词块；没有就不出「拼句」题 |
| `sentences[].cloze` | object | 否 | `stem` 里用 `___` 表示空；没有就不出填空题 |
| `sentences[].altEn` | string[] | 是 | 其他正确英文，可为空数组 |
| `sentences[].avoid` | string[] | 是 | 同单元里意思可能相同、不能互为干扰项的句子 id，由脚本算出 |
| `sentences[].reviewWords` | string[] | 是 | 答错时加入复习的单词，可为空数组 |
| `sentences[].source` | object | 是 | 见 §4.6；草稿可不写，脚本补 `original` |
| `sentences[].audio` | object[] | 否 | 按优先顺序排列的录音，见 §4.6 |

`use`、`ch`、`level`、`tiles`、`reviewWords` 都由脚本首次生成，之后可以人工改。改动直接落在正式文件里，不用重跑转换。

外部例句通常没有填空和干扰词。没有也能用，只是题型少一些，以后补上字段就会参与更多题型。填空、干扰词、`altEn` 是我们自己加的，不算改动原句。

**英式拼写**：所有主文本（`en`、单词、短语、语法例句、故事、定级题）统一用英式拼写。美式说法只写在 `altEn` 里。外部例句是美式拼写时有两种办法：换一句；或改成英式并记进 `changes`，同时**不能再用原录音**（§4.6）。

**其他译法只用于判分**

- `altEn`：拼句、整句输入判分时和 `en` 一起作为可接受答案。界面最多展示 3 条：标准答案 1 条，加「也可以说」最多 2 条，取 `altEn` 的前两条。所以编写时把最自然的说法排在前面。
- `altCn`：现在没有要求输入中文的题，它只用来判断哪些译文不能互为干扰项。个别句子超过 60 条，约占草稿的一半体积，按 500 单元算太大。所以**单独存进 `alt-<id>.json`**，由脚本算出 `avoid` 写进单元文件：两句的 `cn`、`altCn` 有相同的，或 `en`、`altEn` 有相同的，就互相写进 `avoid`。程序运行时只读 `avoid`，`alt-*.json` 不进 App，也不下发。

```json
{ "format": 1, "unit": "greetings-intro", "altCn": { "greetings-intro.l1.s04": ["我很开心。", "我很快乐。"] } }
```

**一个 `en` 里有两句话**

草稿里有些条目是两句连在一起，有的是一个人说的（I am not Jack. I am David.），有的是两人对话（unit-03 的 Thank you, Kate. You're welcome, Tom.）。第 10 单元有 11 条，禁止或拆开的改动太大，所以保留，统一这样处理：

1. 显示时每句各占一行，不标说话人。程序分不清是一个人还是两个人，标错反而误导。
2. 切分规则：在 `.`、`?`、`!` 后面跟空格和大写字母处切开，但 `Mr.`、`Mrs.`、`Ms.`、`Dr.` 后面不切。服务端在下发的 `en`、`stem` 里把切分处的空格换成换行符，页面按换行显示；朗读和判分都把换行当空格。
3. 可以出选词填空、拼句、英译中、听音选择。拼句时两句的词块放在一起，按整段顺序判分，题目上注明「共两句」。
4. **不出听写和整句输入**，太长，也容易因为一处小错整题判错。
5. 单元句子超过两句算校验错误。后续批次不再写两人对话，这类内容放进小故事。

### 4.5 语法、故事、定级

**`grammar-greetings-intro.json`**

```json
{
  "format": 1,
  "unit": "greetings-intro",
  "points": [
    {
      "id": "greetings-intro.g1",
      "title": "谁在做主语：I / you / he / she / it / we / they",
      "explain": "说“谁怎么样”，先把“谁”放在句首。",
      "pattern": "人称代词 + am / is / are + ……",
      "examples": [{ "en": "It is cold today.", "cn": "今天很冷。" }],
      "mistakes": [{ "wrong": "Is very hot.", "right": "It is very hot.", "why": "英语说天气必须有主语 it。" }],
      "quiz": [
        { "id": "greetings-intro.g1.q1", "stem": "Dad is at home. ___ is tired.", "cn": "爸爸在家，他累了。", "options": ["She", "They", "He", "We"], "answer": "He", "explain": "爸爸是男性，一个人，用 He。" }
      ],
      "related": ["人称代词"]
    }
  ]
}
```

`quiz[].cn` 是题目提示，只显示、**不朗读**。朗读只用 `stem`，答题后把空填上再读。语法讲解全部自编，不设来源字段。

**`story-greetings-intro-1.json`**

```json
{
  "format": 1,
  "id": "greetings-intro.st1",
  "unit": "greetings-intro",
  "title": "Two Sam Hills",
  "titleCn": "两个萨姆·希尔",
  "source": { "from": "original" },
  "characters": [{ "id": "anna", "name": "Anna" }, { "id": "sam", "name": "Sam Hill" }],
  "lines": [
    { "speaker": "narrator", "en": "Anna is at the station. She is nervous.", "cn": "安娜在车站，她有点紧张。" },
    { "speaker": "anna", "en": "Excuse me. Are you Sam Hill?", "cn": "打扰一下，您是萨姆·希尔吗？" },
    { "speaker": "sam", "en": "Yes, I am. Hello!", "cn": "对，我就是。你好！" }
  ],
  "checks": [
    {
      "id": "greetings-intro.st1.c1", "afterLine": 1, "kind": "choice",
      "prompt": "安娜在哪里？",
      "options": ["At the bank", "At the station", "At home"],
      "answer": "At the station",
      "explain": "第 1 行说 Anna is at the station。"
    },
    {
      "id": "greetings-intro.st1.c2", "afterLine": 2, "kind": "order",
      "prompt": "把词块排成故事里的一句话。",
      "tiles": ["Sam", "you", "Are", "Hill?"],
      "answers": ["Are you Sam Hill?"],
      "hideLine": 2,
      "explain": "疑问句把 be 动词 are 放到主语 you 前面。"
    },
    {
      "id": "greetings-intro.st1.c3", "afterLine": 3, "kind": "listen",
      "prompt": "听这句话，选出正确的中文意思。",
      "options": ["不，我不是。你好！", "对，我就是。你好！", "对，她就是。再见！"],
      "answer": "对，我就是。你好！",
      "hideLine": 3,
      "explain": "Yes, I am. 是肯定回答。"
    }
  ],
  "keywords": [{ "word": "station", "cn": "车站" }]
}
```

（第三题是为说明格式写的示例，不在草稿里。）

`checks[].kind` 有 `choice`、`order`、`listen`，选择题和听力题都是 3 个选项。

- **`listen`**：播放第 `afterLine` 行的英文，答案就是该行的 `cn`。**作答前必须隐藏该行的英文和中文。**
- **`order`**：词块**保留句首大写和句末标点**，例如 `Are`、`Hill?`，转换时不得去掉。故事拼句题没有中文提示，要靠它们保证语序唯一。判分仍然忽略标点和大小写。
- **`hideLine`**：答题前要遮住英文和中文的行号，由脚本生成。`listen` 等于 `afterLine`；`order` 是答案所在的行（答案常常就是刚显示的那一行，不遮等于直接给答案），找不到则不写。
- **`keywords`**：读完故事才显示。提前显示会剧透。
- 每一行可带 `audio`，格式和句子相同。整篇录音只有在授权允许改编时才能按行切开（§4.6）。

**`placement-a1.json`**

```json
{
  "format": 1,
  "cefr": "A1",
  "questions": [
    { "id": "pl.greetings-intro.1", "unit": "greetings-intro", "kind": "cloze", "stem": "Tom and I ___ in the same class.", "cn": "我和汤姆在同一个班。", "options": ["are", "am", "is", "be"], "answer": "are", "skill": "be 动词与主语一致", "explain": "Tom and I 相当于 we，用 are。" },
    { "id": "pl.greetings-intro.4", "unit": "greetings-intro", "kind": "listen", "speak": "They aren't teachers. They're students.", "options": ["他们是老师，不是学生。", "我们不是老师，是学生。", "你们不是老师，是学生。", "他们不是老师，是学生。"], "answer": "他们不是老师，是学生。", "skill": "be 动词否定与 they", "explain": "They 是“他们”。" },
    { "id": "pl.greetings-intro.6", "unit": "greetings-intro", "kind": "order", "cn": "我们不是伦敦人。", "tiles": ["from", "not", "we", "London", "are"], "answers": ["We are not from London."], "skill": "be 动词否定语序", "explain": "not 放在 be 动词后面。" }
  ]
}
```

### 4.6 来源与录音

依据是 `LICENSE-NOTES.md` 的核实结果：Tatoeba 的句子文本按 CC BY 2.0 FR 发布，**英文句和中文译句是两位作者的两份作品，都要署名**；录音由各贡献者自己选授权，多数是 CC BY-NC-ND 3.0，授权为空的不能在 Tatoeba 以外使用。

#### 来源登记 `data/path/sources.json`

```json
{
  "format": 1,
  "sources": [
    { "id": "original", "name": "本项目自编", "url": null, "notice": "" },
    { "id": "tatoeba", "name": "Tatoeba", "url": "https://tatoeba.org", "notice": "部分例句来自 Tatoeba，按 CC BY 2.0 FR 使用；部分中文译文经繁简转换和标点调整。" }
  ],
  "disabledAudio": []
}
```

#### 句子和故事的 `source`

自编：

```json
{ "from": "original" }
```

外部（英文和中文分开记）：

```json
{
  "from": "tatoeba",
  "en": {
    "id": "257596", "author": "英文句作者", "license": "CC-BY-2.0-FR",
    "url": "https://tatoeba.org/en/sentences/show/257596",
    "changes": []
  },
  "cn": {
    "id": "中文句编号", "author": "中文句作者", "license": "CC-BY-2.0-FR",
    "url": "https://tatoeba.org/en/sentences/show/…",
    "changes": ["繁转简"], "original": "改动前的中文原文"
  }
}
```

| 字段 | 说明 |
|---|---|
| `from` | 必须在 `sources.json` 里登记 |
| `en`、`cn` | 外部内容必须有 `en`。`cn` 为 `null` 表示译文是自编的 |
| `id`、`author`、`license`、`url` | 四项都必填；`url` 只允许 `https://` |
| `changes` | 改动说明，没改过为 `[]`。改过文字就必须写，来源页会显示 |
| `original` | `changes` 不为空时必填，保存原文，方便核对 |

候选句文件到草稿的字段对应：

| `candidates-NN.json` | 正式字段 |
|---|---|
| `enId`、`enAuthor`、`sourceUrl`、`license` | `source.en` 的 `id`、`author`、`url`、`license` |
| `cnId`、`cnAuthor`、`cnSourceUrl`、`license` | `source.cn` 的 `id`、`author`、`url`、`license` |
| `cnChanges`、`cnOriginal` | `source.cn.changes`、`source.cn.original` |
| `audio.id`、`audio.author`、`audio.license`、`audio.attributionUrl` | `audio[]` 的 `id`、`author`、`license`、`url` |

草稿里的句子可以直接带候选文件的这些字段，由脚本转换。授权名称统一写成短横线形式：`CC BY 2.0 FR` → `CC-BY-2.0-FR`。

#### 授权允许清单

文本和录音**分开定义**，写在 `lib/learning-path.js` 的 `LICENSES`，每种授权带名称和官方链接，来源页直接用：

| 授权 | 文本 | 录音 | 录音目录 |
|---|---|---|---|
| `CC0-1.0`、`PD`（公共领域） | 可 | 可 | `by/` |
| `CC-BY-2.0`、`2.0-FR`、`2.5`、`3.0`、`4.0` | 可 | 可 | `by/` |
| `CC-BY-SA-3.0`、`4.0` | 不可 | 可 | `by-sa/` |
| `CC-BY-NC-3.0`、`4.0` | 不可 | 可 | `nc/` |
| `CC-BY-NC-ND-3.0`、`4.0` | 不可 | 可 | `nc-nd/` |
| 空、未知、其他 | **报错** | **报错** | — |

文本比录音严，是因为我们要给句子加填空、改标点、混编进题目，ND 不允许改编，SA 可能要求整份内容用同样的授权。录音只是原样播放，所以可以放宽。

**NC 只能用于非商业用途。** 项目现在是个人学习用。以后如果要收费或商用，先停用 `nc`、`nc-nd` 两组。

#### 录音 `audio`

句子和故事行可带一个数组，**按优先顺序排列**，前面的放不了就用后面的，都放不了再用 TTS：

```json
[
  {
    "kind": "human",
    "file": "nc-nd/tatoeba-1278577.mp3",
    "text": "He's busy.",
    "from": "tatoeba", "id": "1278577", "author": "录音者",
    "license": "CC-BY-NC-ND-3.0",
    "url": "https://tatoeba.org/en/user/profile/…",
    "sha256": "下载时的文件哈希",
    "gain": -2.5
  },
  {
    "kind": "synth",
    "file": "synth/greetings-intro.l1.s03-9b1c22aa.mp3",
    "text": "He's busy.",
    "license": "original", "engine": "合成工具名称和版本",
    "sha256": "…", "gain": 0
  }
]
```

**真人录音原样保存**

- 下载下来的文件**一个字节都不改**：不裁剪、不拼接、不转码、不降噪、不变速另存。所有授权都这样做，规则简单，也不会误改 ND 的文件。
- `sha256` 记下载时的哈希，`audit:path` 会重算比对，发现改动就报错。
- 音量只在播放时按 `gain`（分贝）调整，和现有单词发音的做法一样。`gain` 是量出来的数字，不写回文件。慢速播放用播放器的倍速，也不另存。
- 文件名用来源加原始编号，同一个编号永远是同一份录音，不用担心浏览器缓存到旧的。

**合成录音**（`synth/`，可选）：预先用本地工具生成的声音，听起来比系统 TTS 稳定。文件名带内容哈希前 8 位。用哪个工具、要不要做，等合成音调研有结论再定；没有也不影响其他功能。

**录音必须和句子一字不差**

- `text` 是录音对应的原句，必须和当前 `en` **完全相同**，包括大小写、标点和拼写。这里比判分严：判分忽略标点，这里不忽略。
- 句子改动过文字（`source.en.changes` 不为空），就不得带原来的真人录音，哪怕只改了拼写。
- 想用录音，就保留原句；想改句子，就放弃录音，改用合成音或 TTS。

**整批停用或移除某一类录音**

1. 在 `sources.json` 的 `disabledAudio` 里写上目录名，例如 `["nc-nd"]`。服务端从此不再下发这组录音，自动用数组里的下一个，没有就用 TTS。
2. 确认没问题后删掉 `public/audio/path/nc-nd/`。已停用的分组不检查文件是否存在。

`sources.json` 读不出来，或里面没有 `disabledAudio` 时，不知道哪些已停用，所以**一条录音都不下发**（包括合成音），全部用 TTS；来源总览返回 500。结果不缓存，修好后不用重启。

不用改代码，也不用逐个改单元文件，学习进度不受影响。即使直接删了目录忘了写 `disabledAudio`，页面加载失败时也会自动用下一个；`npm run validate` 会提醒补上。要连 Git 历史里的文件一起清掉，需要另外处理，这里不涉及。

#### 体积

| 项目 | 说明 |
|---|---|
| 真人录音 | 用原文件，大小由对方决定，还没下载过，不清楚平均多大 |
| 合成录音 | MP3，单声道，24 kHz，48 kbps，3 秒约 18 KB；20,000 句全做约 360 MB |
| 总预算 | `public/audio/path/` 合计不超过 150 MB，超出时 `audit:path` 警告。先做 A1、A2，B1、B2 只给听力重点句 |

单个真人录音超过 500 KB 时警告，由人决定换一条还是保留，不能靠压缩解决。

**Git LFS**：`.gitattributes` 加 `public/audio/path/**/*.mp3`。录音以后会增减，放普通 Git 历史会越积越大。代价是 clone 后要 `git lfs pull`，还会占 LFS 配额（现有原声约 550 MB，剩余配额没有核实）。

**iOS 打包**：`public/` 整个目录会打进 App（`ios/project.yml:36`），录音自动包含，离线可用；用满预算时 App 从约 600 MB 增到约 750 MB。`ios-stage.js` 的 LFS 检查现在只看 `audio/nce`，要加上 `audio/path`，否则没拉下来的指针文件会被当成录音打包。

#### 署名

闯关页菜单里有「内容来源」页：

- 先列每个来源的名称、链接、说明文字（`notice`）、授权名称和**授权链接**、条数。
- 再按单元展开到每一条，英文、中文、录音分开列：内容、作者、原始链接、授权、改动说明。
- 自编内容只显示总数。

授权依据也要留存：核实记录和录音清单（`LICENSE-NOTES.md`、`audio-list.csv`）放进 `docs/licenses/`，注明导出文件日期。贡献者以后改授权时，这是当时允许使用的凭据。

### 4.7 题型和下发格式

判分在前后端各做一次，规则相同，见 §6.2。下面是 `GET /api/path/lesson/:id` 里每种题的完整示例。

| `kind` | 名称 | 来源 | 生成方式 |
|---|---|---|---|
| `cloze` | 选词填空 | 句子 | 用人工写的空和干扰项 |
| `order` | 连词成句 | 句子 | 正确词块打乱，没有干扰词 |
| `build` | 中译英拼句 | 句子 | 正确词块加人工写的干扰词块，打乱 |
| `choose_cn` | 英译中 | 句子 | 自动从同单元其他句子抽 3 个译文 |
| `listen` | 听音选择 | 单词或句子 | 自动抽 3 个同类译文 |
| `dictation` | 听写 | 句子 | 自动 |
| `match` | 配对 | 单词或短语 | 自动，4～6 对 |
| `type_en` | 整句翻译输入 | 句子 | 自动，只在挑战关 |
| `choice` | 理解选择 | 故事 | 人工编写 |

选项数量不固定：自动生成的是 4 个，故事是 3 个。页面按 `options` 的实际长度显示。

英译中不用词块拼句：中文没有天然分词，拼出来的语序也往往不唯一。

自动抽干扰译文时跳过 `avoid` 里的句子，优先抽同一关的。

```json
[
  { "id": "greetings-intro.l1.s02:cloze", "kind": "cloze",
    "stem": "He ___ Tom.", "cn": "他是汤姆。",
    "options": ["are", "is", "am", "be"], "answer": "is",
    "en": "He is Tom." },

  { "id": "greetings-intro.l1.s04:order", "kind": "order",
    "cn": "我很高兴。",
    "tiles": ["happy", "I", "am"],
    "answers": ["I am happy.", "I'm happy.", "I am glad."],
    "en": "I am happy.",
    "audio": [{ "url": "/audio/path/by/tatoeba-1234567.mp3", "gain": -2.5 }] },

  { "id": "greetings-intro.l4.s06:build", "kind": "build",
    "cn": "你累吗？不，我不累。", "sentences": 2,
    "tiles": ["not", "he", "I", "tired", "are", "no", "am", "you", "is"],
    "answers": ["Are you tired? No, I am not.", "Are you tired? No, I'm not."],
    "en": "Are you tired?\nNo, I am not." },

  { "id": "greetings-intro.l2.s04:choose_cn", "kind": "choose_cn",
    "en": "She is from China.",
    "options": ["他不在这里。", "她来自中国。", "他们在学校。", "你没迟到。"],
    "answer": "她来自中国。" },

  { "id": "greetings-intro.l1:listen:happy", "kind": "listen", "unitType": "word",
    "speak": "happy", "en": "happy",
    "options": ["累的；疲倦的", "高兴的；开心的", "忙的", "准备好的"], "answer": "高兴的；开心的" },

  { "id": "greetings-intro.l3.s06:listen", "kind": "listen", "unitType": "sentence",
    "speak": "Are they ready?", "en": "Are they ready?",
    "options": ["他们准备好了吗？", "她在家吗？", "我们迟到了吗？", "他今天忙吗？"],
    "answer": "他们准备好了吗？" },

  { "id": "greetings-intro.l3.s08:dictation", "kind": "dictation",
    "speak": "Is he busy today?", "en": "Is he busy today?", "cn": "他今天忙吗？",
    "answers": ["Is he busy today?"],
    "tiles": ["busy", "he", "today", "is"] },

  { "id": "greetings-intro.l1:match:w", "kind": "match",
    "pairs": [
      { "key": "happy", "en": "happy", "cn": "高兴的；开心的" },
      { "key": "tired", "en": "tired", "cn": "累的；疲倦的" },
      { "key": "busy", "en": "busy", "cn": "忙的" },
      { "key": "ready", "en": "ready", "cn": "准备好的" }
    ] },

  { "id": "greetings-intro.l4.s02:type_en", "kind": "type_en",
    "cn": "她今天没上班。",
    "answers": ["She is not at work today.", "She's not at work today.", "She isn't at work today."],
    "en": "She is not at work today." },

  { "id": "greetings-intro.st1.c1", "kind": "choice",
    "prompt": "安娜在哪里？", "options": ["At the bank", "At the station", "At home"],
    "answer": "At the station", "explain": "第 1 行说 Anna is at the station。" }
]
```

**旧句复习题**的格式和普通句子题完全相同，只多两个字段。例如在 `family-people.l1` 里出现：

```json
{ "id": "greetings-intro.l2.s04:build", "kind": "build",
  "review": true, "unitId": "greetings-intro",
  "cn": "她来自中国。",
  "tiles": ["from", "she", "at", "China", "is", "are"],
  "answers": ["She is from China.", "She's from China.", "She comes from China."],
  "en": "She is from China." }
```

- `answers` 第一条总是标准答案，后面依次是 `altEn`。
- `audio` 可选，任何句子题都可能有。按顺序尝试，已停用的分组不会出现；没有这个字段就用 TTS。
- `sentences: 2` 只在两句题上出现，页面据此提示「共两句」。
- 答题后统一显示 `en`、`cn`、`explain`（有就显示）。
- `dictation` 带 `tiles`，供没有声音时改成拼句。
- 不下发 `source`。署名在「内容来源」页，题目里不打扰。

### 4.8 每关怎么组题

每个普通关 = 10 道本关句子题 + 4 道词汇题 + **最多 2 道旧句复习题**，共 14～16 题。

**本关句子题**按 `use` 出，脚本按下表分配：

| 关 | 侧重 | choose_cn | listen | cloze | order | build | dictation |
|---|---|---|---|---|---|---|---|
| 1 | 认识新词和句子 | 3 | | 3 | 4 | | |
| 2 | 掌握句型 | 2 | | 3 | 2 | 3 | |
| 3 | 听力 | | 3 | 2 | | 2 | 3 |
| 4 | 综合运用 | | 1 | 2 | | 4 | 3 |

**词汇题**固定 4 道：单词配对 1 道、听单词选意思 2 道、短语配对 1 道。本关的词不够时，从同单元其他关补。新学的词优先出题，复习的词用来补足数量。

**题序固定，由认出到自己写**，不随机：

1. 单词配对放第 1 题。
2. 句子题按 `choose_cn` → `listen` → `cloze` → `order` → `build` → `dictation` 排，同题型内按句子编号。
3. 复习题按自己的题型插进同一顺序，排在同题型的最前面。
4. 听单词选意思插在第 4、9 题，短语配对插在第 12 题。

**旧句复习题怎么选**

- 从学过第 2 个单元开始出现：本单元之外，至少有一个做完过的普通关。
- 先从记录里算出每个旧句子「最后一次练是什么时候、对还是错」。普通关、挑战关和复习题都算。
- **第一优先**：最后一次是答错的，错得越早越先。答对一次后就不再算错过的。
- **第二优先**：很久没练的。先找最久没做过的关，再从里面挑最久没练的句子。
- 两道题尽量来自不同单元。
- **只考做过的内容**：定级跳过、从没做过的单元不会出现。
- 题型：错过的用当时错的题型；没错过的，有干扰词块就用 `build`，否则用它自己的 `use`。听写和两句题的限制照旧。
- 不随机。学习记录不变时，每次打开选出的都是同样两句。
- 候选不足 2 句时有几道出几道，不拿本关句子凑。

复习题是**加出来的，不顶掉本关新句**：顶掉的话总有句子练不到。代价是每关多约半分钟。

错过的句子直接从记录里的 `wrong` 取 id。要判断旧错句之后有没有在挑战关里答对，得知道挑战关出了哪些句子，这需要打开单元文件；每个单元只看一次，结果留在内存里，重载内容时清掉。做过很多挑战关时，服务启动后第一次取题会慢一些。

**挑战关**每单元 1 个，共 12 题：先 6 道 `dictation`，再 6 道 `type_en`，取自 `ch` 不为空的句子。它用的是同一份句子，只是换成更难的题型，不另写内容。提示也更少：没有词卡，听写最多放 3 次，没有慢速按钮。挑战关不加复习题。

**关前卡片**（都不计分，都可一键跳过）

- 第 1 关：先显示**语法卡**，用单元 `grammar` 的一句话要点，附「看完整讲解」。
- 每一关：显示词卡（词、释义、发音）。新学的词在前，复习的词标「复习」、放在后面。

### 4.9 草稿 → 正式文件

脚本 `scripts/build-path-content.js`：

```bash
# 由总大纲生成 index.json；已存在时不覆盖，加 --force 才覆盖
npm run build:path -- --syllabus docs/design/learning-path-syllabus.json
# 转换草稿；目标文件已存在时跳过并列出，加 --force 才覆盖
npm run build:path -- --drafts <草稿目录> [--only 01,02] [--force]
# 重新计算 avoid 并生成 catalog.json（改过正式文件、index.json 或 sources.json 后用）
npm run build:path
```

转换完**以 `data/path/` 为准**，草稿不再使用。`--force` 会覆盖人工修改，用之前要确认。脚本不联网，也不下载录音。

**总大纲**：`sections[]` 的 `id`、`title`、`goal`、`cefr` → 阶段；`units[]` 按 `order` 排序后放进 `section` 对应的阶段，带上 `kind`、`practiceOf`；`draftUnit` 用于找草稿。其他字段（`theme`、`canDo`、`targetWords`、`storyIdeas` 等）供编写内容时参考，不进正式文件。

**单元**（`unit-NN.json`）

| 草稿 | 正式 | 规则 |
|---|---|---|
| `unit` | `id` | 按大纲的 `draftUnit` 查；草稿直接写稳定 id 时原样用 |
| `title`、`cefr`、`grammar` | 同名 | 原样 |
| `words[]` | 加 `level`、`srs` | `level`：第一个在 `target` 或 `en` 里用到这个词的关；都没有就放进词最少的关。`srs`：按词性判断，虚词为 `false` |
| `phrases[]` | 加 `level` | 同上 |
| `sentences[]` 的顺序 | `id` | 按关内顺序编 `s01`、`s02`…… |
| `en` | `tiles` | 按空格切开，去掉词块首尾标点；保留撇号和词内连字符；`Mr.`、`Mrs.`、`Ms.`、`Dr.` 保留句点 |
| `extraTiles` | `extraTiles` | 原样；和正确词块重复的去掉并警告 |
| `blank` | `cloze` | 在 `en` 中按整词找到唯一一处换成 `___`；找到 0 处或多处就报错。`Tom's`、`don't` 算一个词 |
| `altEn` | 同名 | 原样，保持顺序 |
| `altCn` | `alt-<id>.json` | 原样，全部保留；同时算出 `avoid` |
| `target` | `reviewWords` | 见下 |
| `source`、`audio` | 同名 | 有就原样；也接受候选句文件的字段（§4.6）；都没有时补 `{ "from": "original" }` |
| — | `use`、`ch` | 见下 |

- **单元句首词块大小写**：单元拼句题有中文提示，保留大写和标点只会泄露第一个和最后一个词。所以去掉标点；小写形式在词库或其他草稿的句中出现过的，转小写；否则保留（`I`、人名、地名、星期）。两句题的第二句句首同样处理。**这条只用于单元句子，不用于故事和定级题。**
- **`reviewWords`**：取 `target` 里能对应到本单元 `words` 且 `srs` 为 `true` 的单词，用 `lib/word-forms.js` 识别 goes → go 这类变化；对应不到就查词库；短语和虚词跳过。
- **`use` 分配**：先定听写，条件是只有一句、没有人名地名、没有数字，词数 A1 不超过 8、A2 不超过 10、B1 和 B2 不超过 14，有录音的优先；再定拼句（3～12 词）、选词填空（有 `cloze`），剩下的给 `listen` 和 `choose_cn`。凑不满表里的数量时改用 `choose_cn` 并警告。结果只由内容决定，重复运行不变。
- **`ch` 分配**：从第 2～4 关里只有一句的句子中挑。听写挑 6 句最长的合格句；整句输入挑 6 句，优先 `altEn` 不为空的。两组不重复。

**语法**（`grammar-NN.json`）：`u01-g1` → `greetings-intro.g1`；`quiz[]` 补 `id`，`why` → `explain`。`prompt` 末尾全角括号里的中文拆到 `cn`，其余作为 `stem`，例如 `Dad is at home. ___ is tired.（爸爸在家，他累了。）`。没有括号时 `cn` 为空字符串。

**故事**（`story-NN-M.json`）：`s01-1` → `greetings-intro.st1`；`unit` 数字转 id；补 `source`；`checks[]` 补 `id`、`hideLine`，`type` → `kind`，`why` → `explain`。`order` 的 `options` → `tiles`，**逐字保留，不去标点、不改大小写**；`answer` → `answers: [answer]`。

**定级**（`placement.json`）：按 `unit` 映射后的等级拆成 `placement-<cefr>.json`。`pl-u01-1` → `pl.greetings-intro.1`。

| 草稿 `type` | 正式 `kind` | 字段 |
|---|---|---|
| `choice` | `cloze` | `en` → `stem`，`cn`、`options`、`answer` 保留 |
| `listen` | `listen` | `en` → `speak`；草稿 `cn` 为空，正式文件不写。答题前页面不能显示 `speak` |
| `order` | `order` | `options` → `tiles`，原样；`answer` → `answers: [answer]`；`cn` 作为提示；草稿 `en` 为空，不写 |

### 4.10 人工编写与自动生成

| 人工编写或挑选 | 自动生成 |
|---|---|
| 句子、译文、其他译法、来源、录音 | 题目 id、句子 id、`avoid`、`index.json`、`catalog.json` |
| 填空的位置和干扰项 | 单元句子的词块切分和打乱 |
| 拼句干扰词 | 英译中、听音选择的干扰项 |
| 语法讲解和小题 | 配对题，新学和复习的判定 |
| 故事和理解题 | 听写、整句输入、挑战关、旧句复习题、故事的 `hideLine` |
| 定级题 | 错题重做、来源统计 |

### 4.11 校验（`npm run validate`）

校验写在 `lib/learning-path.js`，分两档，都返回 `{ errors, warnings }`，由 `scripts/validate.js` 合并。消息以 `path/<文件名>` 开头。

- **轻量**：只读 `index.json`、`catalog.json`、`sources.json` 和文件名列表，做下面第 1～3 条里不需要打开单元文件的部分。服务启动时用。
- **完整**：读全部文件，做下面所有检查。`npm run validate` 和 iOS 打包时用。

`validate()` 不带参数时是轻量检查，所以 `server.js` 不用改；命令行和 `ios-stage.js` 传 `{ fullPath: true }`。`data/path/` 不存在只算警告，这样后端可以先开发。

**错误**

1. 文件名、`format`、必填字段、枚举值、id 格式不对；`id` 和文件名不一致；id 重复。
2. `index.json` 里同一单元出现两次；有单元文件但没列进 `index.json`；`cefr` 不一致；巩固单元的 `practiceOf` 为空、指向不存在或非核心的单元，或指向的单元排在它后面。
3. `catalog.json` 或 `avoid` 和内容对不上（提示运行 `npm run build:path`）。
4. 每关句子少于 8 句；单元句子的 `en` 超过两句；听写或整句输入用了两句的条目。
5. 选择类题目：选项少于 3 个、有重复，或答案不在选项里。**不限定为 4 个。**
6. `cloze`：`stem` 里不是恰好一个 `___`；填入答案后和 `en` 不一致。
7. 单元拼句：正确词块按顺序拼起来和 `en` 不一致；干扰词块和正确词块重复；`use` 需要的字段没有。
8. 故事拼句：词块重排后不能逐字（含大小写和标点）拼成答案；第一个词块没有大写，或最后一个词块没有句末标点。定级拼句：词块和答案用词不一致。
9. 同单元两句的 `cn` 相同；或某句能用的干扰译文不足 3 个。
10. 配对：同一单元里两个词的中文相同，且无法避开。
11. 故事：`speaker` 不在角色表里也不是 `narrator`；`afterLine`、`hideLine` 越界；`afterLine` 没有递增；`listen` 题的 `answer` 和第 `afterLine` 行的 `cn` 不同，或没有设 `hideLine`。
12. 语法：核心单元没有语法文件；`related` 不是题库或句型转换里已有的标签；`stem` 里有中文（说明括号提示没拆干净）。
13. **文本来源**：没有 `source`；`from` 没有登记；外部内容没有 `en`，或漏写 `cn`（自编译文要明确写 `null`）；`en`、`cn` 任一方缺少 `id`、`author`、`license`、`url`；授权不在**文本**清单里；`changes` 不为空但没有 `original`；`url` 不是 `https://`。
14. **录音**：
    - `license` 为空、缺失或不在**录音**清单里，一律报错，包括合成录音；
    - `license` 为 `original` 只允许用于 `kind: "synth"`，或者 `from` 为 `original` 的自己录音；
    - 真人录音缺少 `from`、`id`、`author`、`url`、`sha256` 任何一项；
    - 文件所在目录和授权对不上（例如 ND 录音放在 `by/`）；
    - `text` 和当前 `en` 不是逐字相同；
    - `source.en.changes` 不为空，却带着真人录音；
    - 文件不存在（已写进 `disabledAudio` 的分组除外），或路径跳出 `public/audio/path/`。文件检查放在 `scripts/validate.js`，因为 App 里没有这个目录的文件接口。
15. §4.12 里标为「错误」的重复。

**警告**

- 单词不在词库里（查教材词表、全局词库、雅思词汇）；这种词照常可用，答错时用草稿的释义补一条词条。
- **单关新学单词超过 8 个。**
- **故事里没学过的词超过 10%。** 已学的词指本单元及之前已上线单元的单词；虚词、人名地名、角色名不计；用 `lib/word-forms.js` 识别词形变化。路径上的第一个单元不检查，它之前没有学过的词。
- 主文本里有美式拼写，按 §6.2 的拼写对照表检查，不检查 `altEn`。
- 句子长度超过该等级建议：A1 10 词、A2 14 词、B1 18 词、B2 22 词；两句题按较长的一句算。
- 某关题型数量没配齐；核心单元不足 2 篇故事；某个定级点的题不够 8 道。

首批单元在大纲里不相邻，中间的单元没上线，「没学过的词」会偏高，所以只是警告，不要求清零。

**`npm run audit:path` 另外检查**：录音哈希和 `sha256` 是否一致、是否为 LFS 指针、单个大小和总预算、没有被引用的录音文件，以及 §4.12 的近似重复。

### 4.12 查重

用户要求内容不要重复太多。查重前先统一格式：转小写，去标点，合并空格，展开缩写。外部内容和自编内容用同一套规则。

| 比较 | 相同 | 只差一个词 |
|---|---|---|
| 单词、短语跨单元 | **提示**，自动标为复习 | — |
| 单词、短语在同一单元内 | 错误 | — |
| 单元句子之间 | **错误，不分长短** | ≥6 词且跨单元：警告；一个单元超过 4 句：错误 |
| 语法例句、故事行、定级题之间，以及它们和单元句子 | ≥4 词：错误；更短：不报 | ≥6 词：警告 |
| 和教材课文（`official`、`articles`） | ≥5 词：错误 | ≥6 词：警告 |
| 和现有题库、例句、句型转换、情景对话 | ≥5 词：警告 | 不查 |
| 故事和同一篇情景对话 | 有 3 行以上相同：错误 | — |
| 故事标题之间、故事和对话标题 | 错误 | — |
| 语法讲解和教材现有讲解 | 连续 12 个汉字相同：警告 | — |

故事和语法里的短句（如 Yes, I am.）很容易自然重复，所以按词数豁免。和教材比较时也不看短句，A1 的短句难免撞上。

**速度**：不做两两比较。

- 「相同」用一个 `Map`，每句查一次。
- 「只差一个词」：每句依次去掉一个词，把结果存进 `Map`；两句有共同的结果就是只差一个词。全量约 40,000 句（含故事、语法、定级），每句约 9 词，共约 36 万次写入，随内容量线性增长。

「相同」检查放进完整校验。「只差一个词」和语法讲解的比较放在 `npm run audit:path`，发现错误时退出码为 1，内容入库前必跑。目标是全量内容 15 秒内跑完（不含录音哈希），要在 T6 实测。

---

## 5. 性能（按 500 单元）

全量约 20,000 句，文件约 2000 个。以下为估算，未实测；假设核心单元约 200 个、巩固单元约 300 个。

| 项目 | 估算 | 处理 |
|---|---|---|
| `index.json` | 约 50 KB | — |
| `catalog.json` | 约 250～350 KB | 首次用到时读一次，常驻内存 |
| 单元文件 | 约 20～30 KB，不含 `altCn` | 用到时才读，内存里最多缓存 20 个；每句进不进挑战关另外缓存，不设上限 |
| 来源信息 | 外部句子每句约 0.5～1 KB（两位作者加录音） | 句子全用外部内容时，总量再加 10～20 MB；自编句子几乎不占 |
| 进 App 的全部内容 | 自编为主约 15～20 MB，外部为主约 25～40 MB | `altCn` 留在包里会再多约 10 MB，所以拆出去 |
| 服务启动时的校验 | 轻量检查 50 毫秒以内 | 不读单元文件 |
| 完整校验 | 约 2～4 秒 | 只在命令行和打包时跑 |
| 查重 `audit:path` | 目标 15 秒以内 | 哈希比较，不做两两比较 |
| 首页接口 `overview` | 约 15 KB | 只带当前阶段的单元，其他阶段只有汇总 |
| 阶段接口 | 约 3 KB | 展开时才取 |
| 单关接口 | 约 9 KB | 按需加载，不含来源 |
| iOS `content.pack` | 现约 11 MB，增至约 26～51 MB | 体积以 `pack-report.json` 为准 |
| iOS 启动 | 11 MB 的读取和解码估算是 30～80 毫秒，按比例约 80～370 毫秒 | JSON 仍按需解析。内容超过 100 单元时要在真机实测，超出预期再考虑按等级分包 |
| 学习记录 | 全部学完约 4000 条、1.2～1.5 MB | 见下 |

**页面渲染**：默认只展开当前阶段（8～12 个单元），其他阶段折叠成一行「标题 + 完成 3/10」，点开时再取数据。等级也可折叠。同一时间页面上最多几十个单元，不需要虚拟滚动。

**学习记录和同步**：手机应用同步结果时，一个请求里带两份完整数据，上限 10 MB。闯关记录全部学完时占约 3 MB，加上其他学习记录仍有余量，但要留意。单条记录控制在 350 字节左右，不存原始作答。

**网页离线**：打开过的接口和播过的录音由 Service Worker 自动缓存。开始一关时顺便取下一关；录音播放时才下载，离线没缓存就用 TTS。

App 里全部内容都在安装包中，离线可用。**新一批内容要重新打包安装 App 才能看到**，两台设备同步只传学习记录，不传内容。

---

## 6. 接口

统一约定：成功 200；出错返回 `{ "error": "中文说明" }`，状态码 400、404 或 500。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/path/overview` | 当前位置、阶段汇总、当前阶段的单元 |
| GET | `/api/path/section/:id` | 一个阶段的单元列表 |
| GET | `/api/path/unit/:id` | 一个单元的节点列表 |
| GET | `/api/path/lesson/:id` | 普通关或挑战关的题目 |
| GET | `/api/path/grammar/:unitId` | 语法讲解 |
| GET | `/api/path/story/:id` | 小故事 |
| GET | `/api/path/sources` | 内容来源 |
| POST | `/api/path/submit` | 提交关卡、挑战、故事或语法小题 |
| GET | `/api/path/placement` | 定级题 |
| POST | `/api/path/placement/submit` | 提交定级结果 |

### 6.1 `GET /api/path/overview`、`GET /api/path/section/:id`

```json
{
  "sections": [
    { "id": "a1-1", "cefr": "A1", "levelTitle": "入门", "title": "认识彼此", "goal": "能介绍自己和身边的人", "units": 3, "doneUnits": 1, "status": "current" },
    { "id": "a1-2", "cefr": "A1", "levelTitle": "入门", "title": "日常节奏", "goal": "能描述物品和人的样子", "units": 1, "doneUnits": 0, "status": "locked" }
  ],
  "currentSection": {
    "id": "a1-1",
    "units": [
      { "id": "greetings-intro", "no": 1, "kind": "core", "title": "打招呼与介绍自己", "status": "done", "doneLessons": 4, "lessons": 4, "stars": 11, "challengeDone": false, "storiesDone": 1, "stories": 2 },
      { "id": "family-people", "no": 2, "kind": "core", "title": "家人与身边的人", "status": "current", "doneLessons": 1, "lessons": 4, "stars": 3, "challengeDone": false, "storiesDone": 0, "stories": 2 },
      { "id": "everyday-objects", "no": 3, "kind": "core", "title": "身边的物品", "status": "locked", "doneLessons": 0, "lessons": 4, "stars": 0, "challengeDone": false, "storiesDone": 0, "stories": 2 }
    ]
  },
  "current": { "ref": "family-people.l2", "unitId": "family-people", "unitTitle": "家人与身边的人", "title": "第 2 关 · 掌握句型" },
  "placement": { "available": true, "taken": false, "lastAt": null, "sectionId": null },
  "totals": { "units": 10, "doneUnits": 1, "lessons": 40, "doneLessons": 5, "words": 226, "phrases": 96 }
}
```

`GET /api/path/section/:id` 返回和 `currentSection` 相同的结构。错误：404 `{ "error": "阶段不存在：xxx" }`。

- `no` 按已上线的单元连续编号，不跳号。新单元插入后编号会变，档案不受影响。
- 单元 `status`：`done` 4 关都完成；`current` 当前单元；`skipped` 定级跳过；`optional` 可选的巩固单元；`open` 可以学（位置在前但没学完，例如后来插入的单元）；`locked` 还没轮到。
- 阶段 `status`：`done`、`current`、`open`、`locked`。`doneUnits` 只数学完的核心单元和学完的巩固单元，可选没做的不影响阶段完成。
- 全部学完时 `current` 为 `null`，`currentSection` 为最后一个阶段。还没有内容时 `sections` 为 `[]`，`currentSection`、`current` 为 `null`，仍返回 200。
- 今日目标和连续天数不在这里，页面另取现有的 `/api/plan/overview`。

### 6.2 判分规则

**题目下发时带答案，页面立即判分；提交时服务端用原始作答重判，以服务端为准。** 这是自学工具，不防作弊；带答案才能即时反馈、断网也能做。

| `kind` | `response` | 正确条件 |
|---|---|---|
| `cloze`、`choose_cn`、`listen`、`choice` | 选中的文字 | 和 `answer` 完全相同 |
| `order`、`build` | 词块用空格连起来 | `matchSentence(response, answers)` |
| `dictation` | 输入的文字，或改成拼句后的词块 | `matchSentence(response, [en])` |
| `type_en` | 输入的文字 | `matchSentence(response, answers, { contractions: true })`，或 `override: true` |
| `match` | `{ "wrong": ["happy"] }`，配错过的 `key` | `wrong` 为空 |

**所有句子判分都忽略标点和大小写**，包括单元、挑战、复习、故事和定级。`Mr` 和 `Mr.`、`hello i'm amy` 和 `Hello, I'm Amy.` 都算相同。

`matchSentence` 新加在 `public/js/answer-match.js`，前后端共用，不影响现有判分：

```js
// 转小写；弯撇号统一成直撇号；去掉除撇号外的所有标点；连字符和换行当空格；合并空格；
// 美式拼写统一成英式（只换拼写，不换用词）。
// O.K.、a.m. 这类单字母缩写先去掉句点再处理，和 OK、am 相同
normalizeSentence(text, { contractions })
// answers 可以是字符串或数组
matchSentence(response, answers, { contractions })
// 美式 → 英式拼写对照表，内容校验也用它
US_TO_UK_SPELLING
```

- 标点换成空格而不是直接删掉，这样 `tired?no` 和 `tired? No` 相同。
- 拼写对照表只收读音相同、拼法不同的词，如 color/colour、favorite/favourite、center/centre、theater/theatre、gray/grey、traveling/travelling。这样听写时写美式拼写不算错。用词不同的（apartment/flat）靠 `altEn`。
- `contractions: true` 时两边都展开缩写：`n't`、`'m`、`'re`、`'ll`、`'ve`，以及 it's、that's、he's、she's、what's、where's、there's、here's、who's、how's。`Tom's` 这类所有格不展开。
- 听写不展开缩写：听到 I'm 就该写 I'm。
- 整句翻译不可能列全所有译法。`type_en` 判错后显示标准答案，并给「我的意思也对」按钮，按下后带 `override: true` 计为正确。其他题型忽略 `override`。

### 6.3 `GET /api/path/unit/:id`

```json
{
  "id": "family-people", "no": 2, "kind": "core", "practiceOf": [], "title": "家人与身边的人", "cefr": "A1", "status": "current",
  "grammar": ["my / your / his / her 放在名词前"],
  "nodes": [
    { "type": "lesson", "ref": "family-people.l1", "title": "第 1 关 · 认识新词", "status": "done", "stars": 3, "best": 93, "plays": 1 },
    { "type": "lesson", "ref": "family-people.l2", "title": "第 2 关 · 掌握句型", "status": "current", "stars": 0, "best": null, "plays": 0 },
    { "type": "story", "ref": "family-people.st1", "title": "Story One", "titleCn": "故事一", "status": "locked", "plays": 0 },
    { "type": "lesson", "ref": "family-people.l3", "title": "第 3 关 · 听力", "status": "locked", "stars": 0, "best": null, "plays": 0 },
    { "type": "lesson", "ref": "family-people.l4", "title": "第 4 关 · 综合运用", "status": "locked", "stars": 0, "best": null, "plays": 0 },
    { "type": "story", "ref": "family-people.st2", "title": "Story Two", "titleCn": "故事二", "status": "locked", "plays": 0 },
    { "type": "challenge", "ref": "family-people.ch", "title": "挑战", "status": "locked", "stars": 0, "best": null, "plays": 0 }
  ],
  "grammarPoints": [{ "id": "family-people.g1", "title": "my / your / his / her", "done": false }]
}
```

巩固单元的 `grammarPoints` 来自 `practiceOf` 的单元。错误：404 `{ "error": "单元不存在：xxx" }`。锁定只影响页面显示，接口不拦，免得两台设备进度不一致时打不开。

### 6.4 `GET /api/path/lesson/:id`

```json
{
  "ref": "family-people.l1", "kind": "lesson", "unitId": "family-people", "unitTitle": "家人与身边的人",
  "title": "第 1 关 · 认识新词", "cefr": "A1",
  "grammarCard": ["my / your / his / her 放在名词前"],
  "words": [
    { "word": "parent", "pos": "n.", "cn": "父亲或母亲", "isNew": true },
    { "word": "happy", "pos": "adj.", "cn": "高兴的", "isNew": false }
  ],
  "phrases": [{ "en": "my best friend", "cn": "我最好的朋友", "isNew": true }],
  "questions": []
}
```

- `questions` 按 §4.8 的固定顺序，元素见 §4.7；最多 2 道带 `review: true`。选项、词块由服务端打乱，每次不同。
- `grammarCard` 只在第 1 关有，其他关为空数组。
- `isNew: false` 表示前面的单元学过，页面标「复习」。
- 挑战关 `kind` 为 `challenge`，`words`、`phrases` 为空数组。
- 错误：404 `{ "error": "关卡不存在：xxx" }`。

### 6.5 语法、故事、来源

`GET /api/path/grammar/:unitId`、`GET /api/path/story/:id` 返回 §4.5 的内容，去掉 `format`、`source`；`quiz` 加 `kind: "cloze"`；选项和词块打乱；故事的 `listen` 题加 `speak`（第 `afterLine` 行的英文）；每行的 `audio` 换成 §4.7 的下发格式。巩固单元请求语法时，返回 `practiceOf` 各单元的要点。

```json
{ "unit": "family-people", "unitTitle": "家人与身边的人", "points": [] }
```

```json
{ "id": "family-people.st1", "unit": "family-people", "title": "Story One", "titleCn": "故事一", "characters": [], "lines": [], "checks": [], "keywords": [] }
```

`lines` 完整下发，遮挡由页面按 `hideLine` 做。`keywords` 也随同下发，页面到结尾才显示。

错误：404 `{ "error": "这个单元还没有语法讲解" }`、`{ "error": "故事不存在：xxx" }`。

`GET /api/path/sources` 返回总览；加 `?unit=<id>` 返回该单元的外部内容逐条署名：

```json
{
  "sources": [
    { "id": "original", "name": "本项目自编", "url": null, "notice": "", "items": 380, "licenses": [] },
    {
      "id": "tatoeba", "name": "Tatoeba", "url": "https://tatoeba.org", "notice": "部分例句来自 Tatoeba……", "items": 20,
      "licenses": [
        { "id": "CC-BY-2.0-FR", "name": "CC BY 2.0 FR", "url": "https://creativecommons.org/licenses/by/2.0/fr/", "part": "text", "items": 20 },
        { "id": "CC-BY-NC-ND-3.0", "name": "CC BY-NC-ND 3.0", "url": "https://creativecommons.org/licenses/by-nc-nd/3.0/", "part": "audio", "items": 12 }
      ]
    }
  ],
  "units": [{ "id": "greetings-intro", "title": "打招呼与介绍自己", "external": 20 }]
}
```

```json
{
  "unit": "greetings-intro",
  "items": [
    {
      "ref": "greetings-intro.l1.s03",
      "en": { "text": "I am in Tokyo today.", "from": "tatoeba", "author": "…", "license": "CC-BY-2.0-FR", "url": "https://tatoeba.org/en/sentences/show/257596", "changes": [] },
      "cn": { "text": "我今天在东京。", "from": "tatoeba", "author": "…", "license": "CC-BY-2.0-FR", "url": "https://tatoeba.org/en/sentences/show/…", "changes": ["繁转简"] },
      "audio": [{ "from": "tatoeba", "author": "Auride", "license": "CC-BY-SA-4.0", "url": "https://tatoeba.org/en/user/profile/Auride" }]
    }
  ]
}
```

- 自编译文的 `cn` 为 `null`；没有录音时 `audio` 为 `[]`；已停用的录音不列。
- 总览需要的条数由 `build:path` 写进 `catalog.json`，不在请求时读全部文件。
- 错误：404 `{ "error": "单元不存在：xxx" }`。

### 6.6 `POST /api/path/submit`

`ref` 决定类型：`.l1`～`.l4` 普通关，`.ch` 挑战，`.st1`、`.st2` 故事，`.g1`～ 语法要点。

请求（只交**第一次**作答，关末重做的不交）：

```json
{
  "ref": "family-people.l1",
  "durationSec": 268,
  "answers": [
    { "id": "family-people.l1.s01:choose_cn", "response": "这是我妈妈。" },
    { "id": "greetings-intro.l2.s04:build", "response": "she is from China" },
    { "id": "family-people.l1:match:w", "response": { "wrong": ["parent"] } }
  ],
  "clientId": "6f1c0b7e4b6f4c0e9f3a2d5b8c7e1a90",
  "clientTs": 1798185600000
}
```

页面用 `NCE.outbox.post()` 提交，它会自动加 `clientId`、`clientTs`，断网时排队补传。

响应：

```json
{
  "ok": true,
  "duplicate": false,
  "ref": "family-people.l1",
  "correct": 14, "total": 16, "accuracy": 88, "stars": 2, "firstTime": true,
  "wrong": ["family-people.l1:match:w", "family-people.l1.s07:order"],
  "review": { "correct": 2, "total": 2 },
  "reviewWords": [{ "word": "parent", "cn": "父亲或母亲" }],
  "next": { "type": "lesson", "ref": "family-people.l2", "title": "第 2 关 · 掌握句型" }
}
```

- `stars`：正确率 ≥90% 三星，≥70% 两星，其余一星；故事和语法为 0。复习题计入正确率。
- `wrong` 是答错的题目 id，交了又不在里面的就是答对。
- `next`：第 2 关后是故事 1，第 4 关后是故事 2，故事之后是下一关；单元完成后是下一个主线单元的第 1 关；挑战和语法为 `null`。单元缺故事时直接给下一关。

**题单存在哪里**

每次练习的题单（尤其是哪 2 道复习题）会随学习记录变化，所以不能在提交时重新选一遍。题单跟着练习走，服务端不存临时会话：

| 阶段 | 题单在哪 |
|---|---|
| 做题时 | 页面内存里的 `questions`。开始后不再重新获取 |
| 断网时 | 题目来自 Service Worker 缓存的那次响应；作答在离线队列里，带全部题目 id |
| 提交时 | `answers[].id`，就是完整题单 |
| 提交后 | `path.json` 的记录：`review` 存复习题 id，`wrong` 存答错的 id；其余是本关固定题目 |

服务端**按题目 id 逐题还原并重判**，不重新选题：

- `<句子>:<题型>` 能从内容直接还原，不管属于哪个单元。
- 本关题目按关卡内容接受；其他单元的句子题最多接受 2 道，算作复习题；多出的忽略。
- 普通关以外的 `ref` 只接受自己的题目。
- 不认识的 id 忽略，按收到且认识的题计分。这样断网期间换过句子，补传也不会整条拒收。

服务重启、换设备、几天后补传，结果都一样，因为不依赖服务端记住当时出过什么题。

**去重**：记录 id 就是 `clientId`。`path.json` 里已有这个 id 时不再写入，**直接用已存记录里的 `correct`、`total`、`wrong`、`review` 组成响应**，返回 `duplicate: true`。不重判，所以即使两次提交之间改过内容，结果也一致。没带或格式不对时由服务端生成 id，不做去重。不用 `client-ids.json`，它有条数上限，而记录本身就能判断。

错误：

| 状态 | 响应 | 情况 |
|---|---|---|
| 400 | `{ "error": "缺少 ref" }` | `ref` 不是字符串 |
| 400 | `{ "error": "answers 必须是数组" }` | |
| 400 | `{ "error": "没有可识别的作答" }` | 一题都对不上 |
| 404 | `{ "error": "关卡不存在：xxx" }` | |

400、404 会让离线队列丢弃这条记录（`offline-outbox.js:31`），所以只在记录确实无效时返回。

**内容读不出来返回 500，不是 400、404**：目录（`catalog.json`）里登记了的单元、故事、语法文件不存在、解析失败或结构不对时抛异常，这次练习不写记录，离线队列保留重试。读失败的结果不缓存，文件修好后不用重启。例外：

- `catalog.json` 不存在表示还没有内容，仍返回空结果；存在但读不出来时抛异常。
- 定级题读不出来时，地图照常显示，`placement.available` 为 `false`；提交定级仍返回 500。
- 选旧句复习题时跳过读不出来的单元，只记日志，不影响打开当前关。

内容文件不用 `store.readJSON` 读：它是给学习记录用的，解析失败时会在旁边留一份副本。

### 6.7 定级接口

`GET /api/path/placement`：

```json
{
  "rounds": 3,
  "startIndex": 2,
  "sections": [
    { "id": "a1-1", "cefr": "A1", "title": "认识彼此", "questions": [] }
  ]
}
```

- `sections` 按顺序列出这次用的定级点（§7.4），每个随机给 4 题：2 道填空、1 道听力、1 道连词；某类不够时用其他类补。
- `questions` 是 §4.5 的定级题格式。
- 定级点少于 2 个时，`overview.placement.available` 为 `false`，本接口返回 404 `{ "error": "定级测试还没有准备好" }`。

`POST /api/path/placement/submit`：

```json
{
  "durationSec": 212,
  "rounds": [
    { "sectionId": "a1-3", "answers": [{ "id": "pl.food-shopping.1", "response": "many" }] }
  ],
  "clientId": "0d3f5a7c9e1b4d2f8a6c0e4b2d8f6a1c", "clientTs": 1798185600000
}
```

```json
{
  "ok": true, "duplicate": false,
  "section": { "id": "a2-1", "cefr": "A2", "title": "此处此刻" },
  "skippedUnits": 5,
  "correct": 9, "total": 12,
  "rounds": [{ "sectionId": "a1-3", "correct": 4, "total": 4, "passed": true }],
  "current": { "ref": "home-directions.l1", "unitId": "home-directions", "unitTitle": "住处与问路", "title": "第 1 关 · 认识新词" }
}
```

全部通过时 `section` 为 `null`。错误：400 `{ "error": "rounds 不能为空" }`、`{ "error": "阶段不存在：xxx" }`。重复提交时用已存记录返回，`rounds` 为空数组。

---

## 7. 关键流程

### 7.1 做一关

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as path-player
  participant S as 服务端
  U->>P: 点「继续」
  P->>S: GET /path/lesson/:id
  S->>S: 固定题目 + 按记录选 2 道旧句
  S-->>P: 题单（之后不再变）
  P-->>S: 顺便预取下一关
  P->>U: 语法卡（第 1 关）→ 词卡 → 逐题作答
  P->>U: 每题：判分 → 显示并朗读正确句子
  Note over P: 答错的题放到队尾
  P->>U: 重做错题，直到全部答对
  P->>S: outbox.post /path/submit（首次作答）
  S->>S: 按题目 id 重判 → words → srs → path.json
  S->>P: 星级、复习单词、下一步
  P->>U: 结果页，「下一关」
```

- 只有首次作答计分。重做没有次数限制，每次答错都显示答案。配对题重做整组。
- **每道句子题答完，自动朗读正确的句子**，答对答错都读。工具栏有开关，存在本机 `localStorage`，不同步。关闭后仍可手动点 🔊；选了「现在不方便听」时不读。
- **答错时显示「看本单元语法」**，以浮层打开，关掉后回到原题，不丢进度。复习题打开的是它所属单元的语法。
- 复习题标「旧句复习」，让用户知道不是本关新内容。
- 做到一半切换标签再回来能接着做；刷新页面从头开始，退出前提示。
- 断网时页面用自己的判分结果显示，注明「已离线保存」，并在内存里把下一关设为可学。预取的下一关里，复习题按预取时的记录选，可能不是最新的，不影响判分。

### 7.2 错词进入单词复习

服务端从首次答错的题收集单词：单词题取该词，配对取 `wrong` 里的词，句子题（包括复习题）取 `reviewWords`。只收 `srs` 为 `true` 的，每次最多 8 个。

依次写三个文件：

1. `words.json`：等级低于 1 的设为 1（学习中）并记时间；已经是 1 以上的不动。词库里没有的词，用单元里的释义补进 `extras`。
2. `srs.json`：加入 `w:<单词>`，已在队列里的不动。
3. `path.json`：最后写记录。

前两步重复执行结果不变，所以中途失败返回 500 后，补传同一条记录是安全的。规则和现有的 `/api/words/mark-missed`、`/api/srs/add-words` 一致，但不改那两个文件。

单词在现有复习里练，句子在后面的关卡里练，两条线互不重复。

### 7.3 当前位置和解锁

档案只存记录，状态都是现算的：

1. **锚点**：最近一次普通关记录所在的单元；如果最近一次定级更晚，就用定级结果的阶段。都没有时是第一个单元。**最近一次定级起点之前的单元，上面的记录不算**：回头补做跳过的单元，主线停在原处。
2. **当前单元**：锚点单元没学完就是它；学完了，取它后面第一个没学完、没跳过、且在主线上的单元；后面没有了，再从头找。
3. **巩固单元何时在主线上**：`practiceOf` 的核心单元都学完，且这些核心单元 4 个普通关**第一次**做的正确率合计低于 85%。否则标为 `optional`，主线跳过它，用户随时可以点进去做。已经开始做的巩固单元，做完之前算在主线上。
4. **当前关**：当前单元里第一个没完成的普通关。
5. **可以学的单元**：当前单元，以及位置在它前面的全部单元。
6. **单元内**：前一关完成后开放下一关；跳过的和可选的单元全部开放。
7. 故事在对应关完成后开放；挑战在第 4 关完成后开放；语法随时可看。它们都不影响下一关。

85% 是自定的经验值，写成常量，方便调整。只看第一次的成绩，所以回头重做不会改变主线。

首批 10 个单元在大纲里并不相邻，之后会在中间补上其他单元。按上面的规则，补进来时当前位置不会倒退，新单元显示为「可补学」。

### 7.4 定级测试

目标是 5～8 分钟覆盖 A1～B2。按**阶段**定位，不逐个单元测。

- **定级点**：从题目够 4 道的阶段里选，最多 24 个。阶段更多时均匀取，第一个和最后一个一定取到。24 个以内最多 5 轮、20 题，按每题 15～20 秒算约 5～7 分钟；50 个阶段全测要 6～7 轮，会超过 8 分钟。
- 用二分法找分界。每轮考一个定级点的 4 题，**答对 3 题以上算会**。会就往后找，不会就往前找。
- 第一轮从大约 35% 的位置开始（`startIndex`），避免一上来就太难；`rounds` 是从这个位置开始最多要几轮。
- 靠猜通过的概率约 1.6%：连词题几乎猜不对，要三道四选一全部猜中。
- 题目中途不显示对错。有「不会」按钮，算答错，免得乱猜。
- 每题不限时；超过 8 分钟时提示可以用现有结果结束。

服务端用作答重判每一轮，结果取「通过的最后一个定级点**紧接着的下一个阶段**」，但不越过没通过的最前一个定级点。定级点之间隔着的阶段会算作没学，宁可从稍低处开始。不依赖页面的二分过程，页面实现有出入也不会算错。

**跳过规则**：结果之前的所有单元记为跳过，随时可以回去学。以最近一次定级的起点为界：重测到更低处时，起点之后以前跳过的单元重新要学，但不会锁上。回头做跳过的单元时，当前位置不变，原来的单元不会锁上；做完后「下一关」回到主线。已有学习记录不受影响。跳过的单元没有练习记录，所以不会出现在旧句复习里。

开始页提供两个入口：「测一测，从合适的地方开始」和「从头开始」。之后可以在闯关页菜单里重测。

**首批 10 个单元**按 120 单元版大纲分布在 6 个阶段，每个阶段至少 6 题，可以直接用：最多 3 轮、12 题，约 3～4 分钟。

**后续定级题需求**：24 个定级点，每个 12 题（6 道填空、3 道听力、3 道连词）。

| 等级 | 定级点（建议） | 需要 | 已有 | 还缺约 |
|---|---|---|---|---|
| A1 | 4 | 48 | 30 | 18 |
| A2 | 5 | 60 | 30 | 30 |
| B1 | 8 | 96 | 0 | 96 |
| B2 | 7 | 84 | 0 | 84 |
| 合计 | 24 | 288 | 60 | 228 |

- 「还缺」按现有题都能用上算；新版大纲重新划分阶段后，个别定级点可能要多补几道。
- 每个定级点的题来自至少 3 个不同单元，考该阶段的核心语法，不考偏词。最低要求 8 题，这样重测时题目不会完全一样。
- 填空和听力写 4 个选项，这样靠猜通过的概率才够低。
- 格式沿用现在的 `placement.json`，`unit` 直接写稳定 id。
- B1、B2 连词题不超过 9 个词块，听力句不超过 16 词，并保证语序唯一。

### 7.5 小故事

位置：故事 1 在第 2 关之后，故事 2 在第 4 关之后。学过一半再读第一篇，能遇到熟悉的词和句型；第二篇用来收尾。

- 每次点「继续」显示一行并朗读。逐行点击也解决了 iOS 必须由点击触发朗读的限制。
- 可打开「自动播放」，读完一行自动显示下一行，遇到理解题停下。
- 中文默认隐藏，点一行显示该行译文；有「显示全部中文」开关。
- 到 `afterLine` 时插入理解题。答对或看过答案后继续。首次作答计分，不重做。
- **遮挡**：页面加载故事时先收集所有 `hideLine`。显示到这些行时，英文和中文都不显示，只有「🔊 听一听」；「显示全部中文」开关对它们也无效。答完再露出来。`listen` 题播放的就是这一行。
- 点单词用现有词典浮层（`NCE.wrapPassageWords`、`NCE.bindPassageWords`）。
- **重点词只在读完后显示**，故事开头和中途都不显示，避免剧透。每个词可加入生词本（现有 `/api/vocab/star`）。
- 结尾提供「从头听一遍」。
- 角色分声音：用 `NCE.englishVoices()` 依次分配，旁白用默认声音；声音不够时调音高区分。

### 7.6 语法讲解

三个入口：第 1 关前的语法卡、答错时的「看本单元语法」、单元卡片上的「📖 语法」按钮（任何时候都能看，包括锁定的单元）。每个要点依次是讲解、句型、例句（可朗读）、常见错误、3 道小题。小题的中文提示只显示、不朗读。小题按要点提交。底部「多练几题」用 `related` 跳到现有刷题（`NCE.practiceGrammar`）；从答题浮层打开时不显示这个入口，免得离开当前关。

---

## 8. 朗读

**核实结果**：审查报告说的问题属实。`speak()` 一开始就判断 `state.articleTab === 'orig'`，不检查教材页是否正在显示；匹配不到课文原声时，`onFail()` 不带原因，只弹提示就返回（`public/app.js:810-823`）。`articleTab` 只在 `2822` 行赋值，离开教材页不清除。因此用户最后停在「教材原文」时，闯关里直接调用 `NCE.speak` 会没有声音。这是读代码得出的，没有实际复现。

所以在 `app.js` 新增两个入口，不改 `speak()`：

```js
// audio：[{ url, gain }]，按顺序尝试，前一个加载或播放失败就换下一个，都不行再用 TTS。
//   gain 是分贝，只在播放时调音量，用现有 playHumanAtGain，不改文件。
// source：没有 audio 时用。'auto' 有单词录音就用，否则 TTS；'tts' 只用 TTS。
// rate：相对顶栏语速的倍数，录音用 playbackRate
NCE.speakPlain(text, { audio: [], source: 'auto', rate: 1 })
// 现在能不能用 TTS 读英文：有 speechSynthesis 且选得到英文声音
NCE.canSpeak()
```

`speakPlain` 用现有的 `trySpeakHuman`、`playHumanAtGain`、`speakWithTts`、`makeUtterance`，不读 `state.articleTab`。录音沿用现有真人发音的播放变量，这样 `NCE.stopAllSpeakAudio()` 能停掉它。用户中途停止或换了一句时，不能当成失败去放下一个，做法和 `trySpeakHuman` 现有的判断一致。

| 场景 | 顺序 |
|---|---|
| 单词卡片、听单词选意思 | 单词录音 → TTS |
| 句子、故事行、答题后的正确句子 | 真人录音 → 合成录音 → TTS |
| 配对题里点英文发音 | 整题统一：每个词都有录音才用录音，否则全用 TTS |
| 短语、语法例句、定级听力 | TTS |

A1 词只有 33% 有单词录音，A2 为 17%，所以同一关里会混用录音和合成声音。听力题只播一个音，选项是中文，声音差异不会泄露答案。配对题统一来源也是为了这一点。以后如果有「听几个音选一个」的题，也要同一来源。

故事里只有部分行有录音时，整篇都用 TTS，免得同一个角色忽然换声音。

**没有声音时**

- 开始一关、一篇故事或定级时检查 `NCE.canSpeak()`。声音列表可能晚加载，最多等 1 秒。
- 不能用 TTS 时，有录音的题照常播放；没有录音的听力题改成非听力题：`listen` 显示英文选中文；`dictation` 改成用 `tiles` 拼句，并显示中文。故事里被遮住的行，听力题只露出英文，拼句题只露出中文。题目 id 和判分规则不变，所以不会记错。
- 录音全部加载失败且没有 TTS 时，这道题也当场改成非听力题。
- 每道听力题都有「现在不方便听」，按下后本关剩余的听力题也这样改。
- 页面顶部说明一次原因，用现有的安装语音提示。

---

## 9. 档案、合并与同步

### 9.1 存储

`data/profiles/<档案>/path.json`：

```json
{
  "runs": [
    {
      "id": "6f1c0b7e4b6f4c0e9f3a2d5b8c7e1a90", "ts": 1798185600000,
      "ref": "family-people.l1", "correct": 14, "total": 16, "durationSec": 268,
      "wrong": ["family-people.l1:match:w", "family-people.l1.s07:order"],
      "review": ["greetings-intro.l2.s04:build", "greetings-intro.l3.s08:dictation"]
    }
  ],
  "placements": [
    { "id": "0d3f5a7c9e1b4d2f8a6c0e4b2d8f6a1c", "ts": 1798180000000, "sectionId": "a2-1", "skipped": ["greetings-intro", "family-people"], "correct": 9, "total": 12 }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `ref` | 关卡、挑战、故事、语法都是一条 `run`，用它区分 |
| `wrong` | 首次答错的题目 id，服务端重判时写入；全对时为 `[]` |
| `review` | 这次出现的复习题 id，不管对错；没有时为 `[]` |
| `answered` | 只有没交全的挑战关才有：答过的句子，省去单元 id，如 `["l2.s01"]`，最多约 120 字节。没答的旧错句据此仍算答错。旧记录没有这个字段，题数不够整关时，整次挑战不当成练过 |

- 完成、星级、最好成绩、次数、错句和久没练的句子，全部由 `runs` 现算，不另存。只有一份数据，合并时不会互相矛盾。
- `runs` 不设上限。截断会让已完成的关变回未完成。
- `placements[].sectionId` 为 `null` 表示全部通过。`skipped` 记下当时跳过的单元。判断是否跳过时，最近一次定级起点之前的全部单元都算，后来插入的也不会变成必学。全部通过（`null`）时，起点是当时跳过的最后一个单元之后，更高阶段上线后照常要学。
- `ts` 用 `lib/client-ts.js` 的规则，离线补传记在实际学习那天。

### 9.2 合并

- `runs`、`placements` 按 `id` 取并集，用现有的 `mergeById`。
- **`wrong` 和 `review` 跟着所在的记录整条保留**，不跨记录合并，也不取并集或交集。
- 两台设备都学过同一关：两条记录都留，各自的 `wrong` 都在。最好成绩取较高的，次数相加。
- **一句话现在算不算错过**，由合并后的全部记录按 `ts` 从早到晚推出来，以最后一次为准。例如手机上周二答错、电脑上周三答对，合并后算答对；反过来则算错过。时间相同时按记录 `id` 排序，两边算出来一样。
- 同 `id` 内容不同（正常不会出现）：优先留有 `wrong` 数组的，再按内容固定选一份，和合并方向无关。
- 没有取消操作，所以 `lib/sync-merge.js` 不需要改。
- 当前位置和复习题由合并后的记录现算，两台设备结果一致（前提是内容版本相同）。

### 9.3 要改的文件

| 文件 | 改动 |
|---|---|
| `lib/backup-check.js` | `KEYS` **末尾**加 `path`（现有测试依赖原来的顺序）；`FIELD_RULES.path`：`runs`、`placements` 为对象数组，必需。记录里的 `wrong`、`review` 不用列，未列出的字段会原样保留 |
| `lib/backup-merge.js` | `MODULES.path` 和 `mergePath` |
| `routes/backup.js` | `/backup/info` 加 `path: { exists, runs, placements }` |
| `public/js/feat-backup.js` | 概览格、`KEY_LABELS`、`PREVIEW_ROWS` 各加一项「闯关」 |
| `scripts/test-backup-merge.js` | 模拟设备加 `path` 数据和闯关操作 |
| `scripts/test-app-runtime.js` | 新接口语料 |
| `scripts/ios-stage.js` | `DATA_LAYOUT` 加 `path`，按文件名规则排除 `alt-*.json`；LFS 检查加 `audio/path`（目录可以不存在）；校验改为完整档 |

不用改：`lib/sync-merge.js`、`lib/sync-server.js`、`routes/sync.js`（都按 `KEYS` 循环）；`lib/snapshot.js`（复制整个目录）；`lib/profile.js` 的 `USER_FILES`（只用于迁移早期旧文件）。

读取时要容错：`wrong`、`review` 不是数组时当作空数组，不丢整条记录。

写入时不容错：`path.json` 不是对象，或 `runs`、`placements` 有但不是数组时，提交返回 500，不写任何文件。把它们当成空数组写回去会覆盖旧记录。地图等读取接口仍照常返回。

**版本不同时**：旧版一端没有 `path` 键，两边都跳过，等都更新后再同步。旧代码导入新备份时会忽略这个键。

### 9.4 每日目标和连续天数

- `routes/plan.js`：`collectAllAttempts()` 把每条 `run` 和 `placement` 展开成 `total` 次练习，来源为 `path`；`SOURCE_LABEL` 加「闯关」；说明文字加上闯关。
- `routes/badges.js`：同样展开，连续天数和「神射手」会算上闯关。
- 展开函数放在 `lib/learning-path-progress.js`，两处共用。
- 默认每日目标是 10 次，做一关就能完成。
- 不计入「听说读写记」五项技能：一关混着多种技能，归到任何一项都不准。
- `lib/ielts-plan.js` 不改，雅思任务不使用这个来源。

---

## 10. 和同类产品的模块对照

原则：已有的只放入口，不重做。依据见学法调研。

| 模块 | 本项目现状 | 处理 | 理由 |
|---|---|---|---|
| 学习路径 | 没有 | **MVP** | 这次的核心 |
| 定级测试 | 有词汇量测试，没有定级 | **MVP** | 决定起点 |
| 旧句复习 | 没有 | **MVP**，每关 2 道 | 间隔练习和主动回忆是调研里依据较强的方法 |
| 语法讲解 | 教材每课有语法精讲，另有句型转换、雅思基础 | **MVP**：只写本单元 2～3 个要点，深入内容链接到刷题 | 现有讲解按课文组织，和路径单元对不上 |
| 小故事 | 教材精读、情景对话、理解训练 | **MVP** | 现有的都没有「逐行播放加行间提问」 |
| 听力 | 听写、理解训练（听力模式）、听力词汇量 | 关内有听力题；页面底部链接到「听写」 | 不另做独立听力模块 |
| 口语跟读 | 情景对话有跟读和识别 | 链接到「情景对话」；关内不打分的跟读放**后续第一批** | 识别代码是 `feat-dialogue.js` 的内部函数，抽出来要改现有功能 |
| 单词复习 | 背单词、默写、间隔复习 | 错词自动进入；链接到「背单词」 | 已完整 |
| 错题重练 | 间隔复习覆盖刷题、句型、单词 | 关末重做；错句进后面的关卡；错词进单词复习 | 不另做错题页 |
| 阶段复习节点 | 没有 | **后续** | 单元多了才有意义 |
| 关内自适应难度 | 没有 | **后续** | 要改出题接口，先看正确率 |
| 单句挂语法点 | 没有 | **后续** | 要逐句人工标注 |
| 配对 | 没有 | **MVP**，作为关内题型 | 不限时 |
| 限时配对 | 没有 | **后续** | A1、A2 阶段准确比速度重要 |
| 挑战难度 | 没有 | **MVP**（每单元 1 关，可选） | 用同一份内容生成，成本低 |
| 每日任务 | 学习计划里有每日目标和五项技能 | 闯关计入每日目标；链接到「学习计划」 | 已有 |
| 连续天数、日历 | 学习计划 | 闯关页顶部显示 | 已有 |
| 成就 | 学习计划页有徽章 | 闯关计入现有徽章；闯关专属徽章放**后续** | 等内容多了再定门槛 |
| 每日提醒 | App 已有 | 自动生效，它读同一个进度接口 | 已有 |
| 词典 | 查词典、点词浮层 | 故事里直接用 | 已有 |
| 进度分析 | 薄弱分析、词汇趋势 | 单元正确率分析放**后续** | 先积累数据，`wrong` 已经记下 |
| 排行榜、爱心、虚拟货币、经验值 | 没有 | 不做 | 单人使用没有意义；经验值容易诱导刷简单内容 |

闯关页底部「更多练习」一行放这些链接，用 `NCE.gotoTab`：`dictation`、`dialogue`、`words`、`review`、`plan`。

---

## 11. 首批 10 个单元

主题、语法点和位置以总大纲为准（映射见 §4.2），都是核心单元。目标词由草稿的 `words` 提供，去重后共 226 个单词、96 个短语；19 个单词、5 个短语在多个单元出现，由脚本标为复习。下表是核心词示例，已在 `data/global-vocab.json` 里逐个查到，实际用词以草稿为准。

| 草稿 | 单元 | 等级 | 语法点 | 核心词示例 |
|---|---|---|---|---|
| 01 | 打招呼与介绍自己 | A1 | am/is/are，人称代词 | hello, happy, China |
| 02 | 家人与身边的人 | A1 | my/your/his/her，名词所有格 | family, mother, father, sister, brother, son, daughter |
| 03 | 身边的物品 | A1 | a/an，this/that/these/those，复数 | bag, book, phone, key, umbrella, watch, box, cup |
| 04 | 我的一天 | A1 | 一般现在时（含三单），时间 | get up, breakfast, work, school, shower, usually, evening |
| 05 | 吃饭与购物 | A1 | some/any，可数与不可数，How much/many | bread, milk, egg, rice, coffee, price, money, cheap |
| 06 | 住处与问路 | A2 | there is/are，方位介词，祈使句 | kitchen, bedroom, table, station, bank, left, right, between |
| 07 | 正在发生的事 | A2 | 现在进行时，与一般现在时对比 | cook, read, write, wait, listen, wear, talk, now |
| 08 | 过去的经历 | A2 | 一般过去时，规则与不规则 | yesterday, visit, buy, travel, holiday, ago, last, see |
| 09 | 计划与天气 | A2 | be going to / will | plan, weather, rain, snow, sunny, cloudy, weekend, cold |
| 10 | 比较与建议 | A2 | 比较级、最高级，should / can | tall, small, fast, expensive, better, best, doctor, healthy |

每单元 4 关的侧重点（验收时参考；和大纲的 `lessonFocus` 或草稿不一致时，以它们为准，不返工）：

| 草稿 | 第 1 关 | 第 2 关 | 第 3 关 | 第 4 关 |
|---|---|---|---|---|
| 01 | 肯定句，I am / You are | 否定，来自哪里 | 疑问句 | 介绍自己和朋友 |
| 02 | 家庭成员，my/your | his/her | 听 's 所有格 | 介绍一家人 |
| 03 | 物品，a/an | this/that | 听 these/those 和复数 | 找东西、认物品 |
| 04 | 作息动词，I / we | he/she 加 s | 听钟点和频率 | 说完整的一天，do/does 提问 |
| 05 | 食物，可数与不可数 | some/any | 听价格和数量 | 点餐和付款 |
| 06 | 房间和家具，there is | there are，方位介词 | 听方位描述 | 问路和指路 |
| 07 | 动作词，I'm …ing | 否定和提问 | 听此刻的动作 | 平时和现在的对比 |
| 08 | was/were，规则动词 | 不规则动词 | 听过去的事，did 提问 | 讲一次经历 |
| 09 | 天气词，It will | be going to 说计划 | 听天气预报和安排 | 约定和改计划 |
| 10 | 形容词比较级 | 最高级 | 听比较，can / can't | 用 should 提建议 |

---

## 12. 方案取舍

| 问题 | 选择 | 其他方案和不选的原因 |
|---|---|---|
| 题目怎么存 | 存句子和标记，请求时组题 | **全部写成题目**：文件更大，改一个错字要改好几处。**完全自动决定题型**：没法人工调整个别句子 |
| 在哪判分 | 页面先判，服务端重判 | **只在服务端**：每题要等请求，断网不能做。**只在页面**：判分修正后没法统一 |
| 复习题的题单 | 跟着提交走，按题目 id 还原 | **服务端存会话**：重启、换设备、离线几天后就找不到，还要清理过期数据。**提交时重新选**：记录已经变了，选出来的不是用户做的那两道 |
| 复习题数量 | 加 2 道 | **顶掉 2 道新句**：时长不变，但总有新句练不到。**单独的复习关**：用户容易跳过 |
| 练习次数怎么计 | 从 `path.json` 读 | **写进 `activity.json`**：不用改 `plan.js`，但 3000 条上限很快用完，会挤掉旧记录 |
| 进度怎么存 | 只存记录，状态现算 | **另存完成表和错句表**：读得快，但合并时几份数据可能对不上 |
| 巩固单元 | 按需进主线 | **全部必经**：路径太长，学得好的人也要重复。**全部可选**：没掌握的人容易直接跳过 |
| 单元顺序 | 单独的 `index.json` | **写在单元文件里**：插入一个单元要改后面所有文件 |
| 单元列表 | 按阶段取 | **一次返回全部**：500 单元约 100 KB，每次打开都要传和渲染 |
| 新学和复习 | 生成 `catalog.json` 时判定 | **写进单元文件**：调整顺序后会过时 |
| 一条里有两句话 | 分两行显示，不出输入题 | **校验禁止**：第 10 单元就有 11 条要重写。**拆成两题**：答句单独出现没有意义 |
| 拼句词块的大写和标点 | 单元去掉，故事保留 | **都保留**：单元题会泄露首尾词。**都去掉**：故事题没有中文提示，语序可能不唯一 |
| 来源信息 | 英文、中文、录音分别记，集中展示 | **只在说明页写总来源**：不满足逐条署名，也没法查出某一句能不能用。**题目里逐条显示**：打扰做题 |
| 真人录音怎么处理 | 原文件不动，播放时调音量 | **统一转码和响度**：体积小、听感一致，但 ND 授权不允许分发改动后的版本，转码算不算改动没有定论 |
| 录音目录 | 按授权分 | **按单元分**：找文件直观，但要移除某一类授权时得逐个挑 |
| 录音存放 | Git LFS | **普通 Git**：clone 更简单，但录音增减后历史一直变大。**放外网**：离线和 App 都用不了 |
| 定级方式 | 最多 24 个定级点，二分 | **逐单元测**：太久。二分假设水平是连续的，前面有薄弱点会漏掉；补救办法是跳过的单元都能回去学 |
| 故事是否必须 | 不挡关卡 | **必须完成**：没有声音时体验差，也拖慢主线 |
| `SW_VERSION` | 不升 | 见下 |

**不升 `SW_VERSION`**：升版会清掉接口缓存和静态缓存。`sw.js` 本身因为预缓存列表和音频路径的改动而改变，浏览器会重新安装它，把新文件加进同一个缓存，旧缓存都保留。代价是更新后第一次打开看到的还是旧页面，刷新一次才出现「闯关」；升版也免不了这一点，因为静态文件本来就是先用缓存、后台更新。

---

## 13. 分工与任务

### 13.1 文件归属

三方只改自己名下的文件。需要别人改时提出来，不要自己动手。

| 负责人 | 新增 | 修改 |
|---|---|---|
| **后端** | `lib/learning-path.js`、`lib/learning-path-progress.js`、`routes/learning-path.js`、`scripts/build-path-content.js`、`scripts/audit-path.js`、`scripts/test-learning-path.js`、`docs/changes/2026-12-25-闯关.md` | `public/js/answer-match.js`、`lib/data.js`、`lib/backup-check.js`、`lib/backup-merge.js`、`routes/backup.js`、`routes/plan.js`、`routes/badges.js`、`scripts/validate.js`、`scripts/ios-stage.js`、`scripts/test-backup-merge.js`、`scripts/test-app-runtime.js`、**`package.json`**、**`CLAUDE.md`**、**`.gitattributes`** |
| **前端** | `public/js/feat-path.js`、`public/js/path-player.js`、`public/js/path-story.js` | **`public/index.html`**、**`public/sw.js`**、**`public/app.js`**、`public/js/feat-backup.js`、`public/help.html` |
| **内容** | `data/path/*.json`、`public/audio/path/**`、`docs/licenses/**`、`docs/design/learning-path-syllabus.json` | — |

- 粗体是共享文件，只由所列负责人改。
- `answer-match.js` 在 `public/js/` 下，但归后端，因为服务端也用它。前端按 §6.2 的签名调用。
- `build-path-content.js` 归后端写，由内容负责人运行，产物归内容负责人。

### 13.2 任务

依赖列为空的可以同时开始。「生成量」是 agent 写出代码或文字的估计，按每千 token 约 7.25 秒折算成时间；读代码、跑测试和返工没有依据可估，不包含在内。

| 编号 | 负责 | 任务 | 依赖 | 生成量 / 时间 | 验收 |
|---|---|---|---|---|---|
| **T1** | 后端 | `answer-match.js` 加 `normalizeSentence`、`matchSentence`、拼写对照表；`lib/learning-path.js` 的加载、缓存、固定题序、按 id 还原题目、两句切分、授权清单、录音下发；`lib/data.js` 重载时清缓存 | | 11k / 约 80 秒 | 用测试夹具能生成全部题型；任一句子题 id 都能单独还原；`test:equiv`、`test:answer-normalize` 通过；没有内容时不报错 |
| **T2** | 后端 | `lib/learning-path-progress.js`、`routes/learning-path.js`（§6、§7.2～7.4），含选复习题、巩固单元规则 | T1 | 12k / 约 90 秒 | 接口和示例一致；重复提交只记一次、响应相同；错词进入 `words.json`、`srs.json` |
| **T3** | 后端 | 备份、合并、同步：`backup-check.js`、`backup-merge.js`、`routes/backup.js`、`test-backup-merge.js` | T2 | 4k / 约 30 秒 | `test:backup`、`test:backup-merge`、`test:sync` 通过，包含闯关记录和 `wrong` |
| **T4** | 后端 | `plan.js`、`badges.js` 计入闯关 | T2 | 1k / 约 10 秒 | 做一关后今日次数加上该关题数，连续天数正确 |
| **T5** | 后端 | `build-path-content.js`：大纲、草稿、候选句字段、`avoid`、新学和复习、来源统计；`package.json` 加 `build:path`、`audit:path`、`test:path` | T1 | 10k / 约 75 秒 | 10 个单元、20 篇故事的草稿都能转换；故事词块逐字不变；带候选句字段的草稿能转成两位作者的 `source`；重复运行结果相同；不覆盖已有文件；单词、短语总数和 226、96 核对过 |
| **T6** | 后端 | `validate.js` 接入两档校验；`audit-path.js` 查重、录音哈希和体积 | T1 | 8k / 约 60 秒 | §4.11 每条错误都有反例；用 500 单元、40,000 句的模拟数据实测：轻量检查 ≤0.1 秒，完整校验 ≤5 秒，查重 ≤15 秒 |
| **T7** | 后端 | `ios-stage.js`：`path` 分类、录音 LFS 检查、完整校验；`.gitattributes` | T6 | 2k / 约 15 秒 | `test:ios-pack` 通过；`alt-*.json` 不在包里；`data/path/`、`audio/path/` 不存在时也能打包 |
| **T8** | 前端 | `app.js` 加 `speakPlain`、`canSpeak`、标签分组 `path: 'learn'`、首页卡片；`index.html` 加 3 个脚本；`sw.js` 预缓存列表加同样 3 个、`isAudioPath` 加 `/audio/path/`，不升版本；3 个脚本先建最小可加载版本 | | 4k / 约 30 秒 | 停在「教材原文」后离开，`speakPlain` 仍能出声；第一个录音失败时放第二个，都失败时用 TTS；接口失败时首页照常显示 |
| **T9** | 前端 | `feat-path.js` 地图、阶段折叠、单元展开、更多练习、内容来源页 | T8 | 8k / 约 60 秒 | 默认只展开当前阶段；用 500 单元的假数据仍流畅；六种状态显示正确；没有内容时有说明；来源页分别列出英文、中文、录音的作者、授权链接和改动 |
| **T10** | 前端 | `path-player.js` 语法卡、词卡、答题、答后朗读、语法浮层、重做、结果、定级、没有声音时换题 | T8 | 13k / 约 95 秒 | 全部题型可用键盘和触屏操作；3 个和 4 个选项都能显示；打开语法再关掉不丢进度；断网能做完并补传 |
| **T11** | 前端 | `path-story.js` 故事和语法 | T8 | 7k / 约 50 秒 | `hideLine` 的行答前不露中英文；重点词读完才出现；中文提示不朗读；切走标签时停止朗读 |
| **T12** | 前端 | `feat-backup.js`、`help.html` | | 1k / 约 10 秒 | 备份页显示闯关记录数 |
| **T13** | 内容 | 大纲入库；`sources.json`；授权依据放进 `docs/licenses/` | 新版大纲 | 1k / 约 10 秒 | 首批 10 个 id 都在；每个单元有 `kind`；`original`、`tatoeba` 已登记 |
| **T14** | 内容 | 运行转换，逐句检查自动分配的 `tiles`、`reviewWords`、`use`、`ch`、`hideLine` | T5、T6、T13 | 以检查为主 | `npm run validate` 没有闯关错误；`npm run audit:path` 通过 |
| **T15** | 后端 | `test-app-runtime.js` 加 10 个接口的语料 | T2、T14 | 2k / 约 15 秒 | `test:app-runtime` 通过；语料见 §15.2 |
| **T16** | 后端 | 联调，`CLAUDE.md`、变更文档 | T1～T15 | 2k / 约 15 秒 | §15 清单完成 |
| **T17** | 内容 | 用 Tatoeba 例句替换或补充，下载选用句子的录音；不影响先上线 | T14 | 以挑选和检查为主 | 每条都有完整署名；录音哈希和下载时一致；进度不变；试着停用 `nc-nd` 后仍能正常练习 |

- [x] 已实现 2026-12-25：T5
- [x] 已实现 2026-12-25：T6

**合并顺序**：接口、对拍语料、内容必须一起进主干。只合接口会让 `test:app-runtime` 因为「没覆盖到的端点」失败；没有内容时这些接口也拿不到 2xx。所以 T1～T7 先留在工作分支，等 T14、T15 完成后一起合回 `main`，仍然保留逐个提交。

**回滚**：新功能都在新文件里。撤掉 `index.html` 的 3 行脚本，标签就消失；首页卡片在接口 404 时不显示。`path.json` 留着不影响其他功能。

前后端并行时，前端先按 §4.7、§6 的示例写一份假数据，放在工作区外，不提交。后端测试用环境变量 `NCE_PATH_DIR` 指向临时内容目录，不等正式内容。

### 13.3 后续批次上线和替换内容

1. 写草稿，用稳定 id 命名；或直接改 `data/path/` 里的句子（换句子要用新编号）。
2. 有录音时把**原文件**放进对应授权的目录，填 `audio`、哈希和来源。
3. `npm run build:path`（新草稿加 `--drafts`），检查结果。
4. `npm run validate`、`npm run audit:path`。
5. 提交，重启服务。
6. 需要 App 也能看到时，重新打包安装。

不改代码。如果某批内容需要新题型，才需要改代码。

---

## 14. 安全、风险与未核实

### 14.1 安全

- 所有内容和用户输入在页面上都经过 `NCE.escapeHtml`，包括作者名和改动说明。来源链接只允许 `https://`，打开时加 `rel="noopener noreferrer"`。
- 接口里的 id 先用正则校验，再到 `catalog.json` 里查，查到才拼文件名，不能用来读别的文件。提交里的题目 id 同样处理。
- 每次提交最多 60 个作答，单个作答最多 500 字符，超出部分忽略。
- 本功能不删除任何缓存、音频或学习记录。停用录音只是不再下发，不清用户已缓存的文件。

### 14.2 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 外部内容授权判断错误，或贡献者本来就无权发布 | 侵权 | 文本、录音分开的白名单；逐条署名；留存授权依据；拿不准的不用，改用自编 |
| NC 录音被用于商业用途 | 违反授权 | 单独放在 `nc/`、`nc-nd/`，商用前整批停用 |
| ND 录音被改动后分发 | 违反授权 | 原样保存，哈希校验 |
| 外部译文质量不稳定，例句难度和用词不受控 | 误导、超纲、有歧义 | 长度和词库警告；人工挑选，不批量导入；很多中文是自动繁转简，要逐句看 |
| 真人录音的口音、音量不一致 | 听感差 | 播放时调音量；iPhone 上调不了，按原音量播 |
| 拼句有没列出的正确答案 | 答对被判错，还会作为错句反复出现 | 干扰词要求不能拼出其他答案；人工通读；补进 `altEn` 后不用改代码，下次答对就不再出现 |
| 自动抽的干扰译文意思相近 | 出现两个正确选项 | 用 `avoid` 排除；写法不同但意思相同的仍要靠人工检查 |
| `backup-check.js`、`backup-merge.js` 关系到全部学习记录 | 改错影响同步 | 只加一个键；随机合并测试必须通过才能合并 |
| `plan.js`、`badges.js` 是现有统计 | 改错会影响连续天数 | 只追加一个来源；没有 `path.json` 时结果和现在完全相同，加测试确认 |
| `answer-match.js` 是所有判分共用的 | 改错影响刷题和对话 | 只加新函数，不动现有函数；跑现有判分测试 |
| `validate.js` 分成两档 | 启动时不再报闯关内容的错误 | 其他内容的校验不变；闯关内容入库前和打包时必须跑完整档 |
| `app.js` 首页和朗读 | 影响首页 | 新增独立函数和占位；加载失败时不显示卡片 |
| `sw.js` 预缓存列表里有文件不存在 | 新版 Service Worker 装不上 | 三个脚本和列表在同一个提交里 |
| `ios-stage.js` 的检查改错 | App 打不了包 | 跑 `test:ios-pack`；录音目录不存在时跳过 |
| 学习记录越来越大 | 几年后同步请求接近 10 MB | 单条记录控制大小；备份页能看到条数，超过 5 MB 时再考虑归档 |
| 错词提高「已认识」统计 | 等级 1 就计入「词汇家」徽章 | 现有的词汇测试也是这样，保持一致 |
| 手机没更新 App | 看不到新单元，同步不带闯关记录 | 记录保留在有的一边，更新后自动同步 |

`NCE.speak` 停在「教材原文」时没有声音，会影响背单词等其他页面。这不在本次范围，建议单独修复。

### 14.3 没有核实

- 500 单元版大纲：写本文时还没有。阶段数、核心和巩固的比例都是假设。
- Tatoeba 以外来源（VOA 等）的授权；合成音用什么工具、声音的授权。
- Tatoeba 录音：除 CK 外，没有逐个打开贡献者页面核对授权；没有下载过，不知道实际大小和音质。
- GitHub 仓库是否公开没有核实。NC、ND 录音放进公开仓库属于再分发，按上面的规则（非商业、原样、署名）做，但这不是法律意见。
- 226 词、96 短语、19 和 5 个重复，是协调方给的数字，没有自己统计。
- 第 2～10 单元和其余 19 篇故事的草稿没有通读，是否全部符合 §4.11 要等脚本跑过才知道。
- §4.6、§5 的体积和耗时都是估算；Git LFS 剩余配额不清楚。
- 每关 2 道复习题、85% 的巩固门槛、§1 的目标值，都是自定的经验值。
- `NCE.speak` 没声音的问题只读了代码，没有复现。
- iPhone 真机上的启动耗时、声音列表、静音开关和闯关页布局。

---

## 15. 测试与验收

### 15.1 必须在仓库副本里跑

`test:*` 脚本可能切换真实档案，**不要在真实仓库里运行**：

```bash
REPO=/Users/shuangxi/github/double-happiness/nce-practice
COPY=$(mktemp -d)/nce
mkdir -p "$COPY"
# 只读取仓库；不复制学习数据、快照和 550 MB 原声
rsync -a --exclude .git --exclude data/profiles --exclude data/backups \
  --exclude public/audio/nce --exclude ios/build "$REPO/" "$COPY/"
cd "$COPY"
```

`scripts/test-learning-path.js` 第一行加载 `./isolate-profiles`，再加载 `lib/`。`ios:stage` 要检查原声，副本里没有，所以打包检查用 `test:ios-pack`；它是否需要真实原声没有核实，因缺文件失败时去掉 rsync 里那一项排除。

### 15.2 自动测试

- [ ] `npm run validate`，没有新增错误，并记录耗时
- [ ] `npm run audit:path`，并记录耗时
- [ ] `npm run test:path`
- [ ] `npm run test:equiv`、`test:answer-normalize`、`test:grade-answers`
- [ ] `npm run test:backup`、`test:backup-merge`、`test:sync`
- [ ] `npm run test:ios-pack`、`test:app-vfs`、`test:app-runtime`、`test:app-sync`

**对拍语料**（`test:app-runtime`）按固定顺序跑，两边学习记录相同，选出的复习题也就相同：

1. 没有记录时取 `greetings-intro.l1`，应为 14 题、没有复习题。
2. 提交这一关，故意答错两道句子题。
3. 取 `family-people.l1`，应为 16 题，两道复习题正是刚答错的句子。
4. 提交，其中一道复习题答对。
5. 用同一个 `clientId`（至少 8 个字符）再提交一次，应返回相同结果和 `duplicate: true`。
6. 取 `family-people.l2`，答对的那句不再优先出现。
7. 其余接口各至少一次成功和一次错误。

`test:path` 至少包含：

- [ ] 每种题型的正确、错误、大小写、标点、弯撇号；`Mr` 和 `Mr.` 相同，`OK` 和 `O.K.` 相同
- [ ] `Tom's` 不展开；听到 I'm 时听写写成 I am 判错，整句输入写成 I am 判对；听写写 color、colour 都对
- [ ] 题序：每关都是 `choose_cn` → `listen` → `cloze` → `order` → `build` → `dictation`，词汇题在固定位置
- [ ] 两句的条目：`Mr. Green` 不被切开；下发时有换行；带或不带标点都能判对；不会出成听写或整句输入
- [ ] `altCn` 不出现在任何接口响应里；干扰译文不包含 `avoid` 里的句子
- [ ] **复习题**：第一个单元没有；错过的优先，错得最早的在前；答对后不再优先；尽量来自两个单元；定级跳过的单元不出现；本关 10 句新句一句不少；候选不足时只出 0 或 1 道；记录不变时两次请求选出同样的句子
- [ ] **题单**：取题之后又做了别的关、再提交，仍按原来的题单判分；服务重启后提交结果相同；塞进第 3 道其他单元的题会被忽略
- [ ] **重复提交**：同一个 `clientId` 提交两次只有一条记录，今日次数不翻倍；两次之间改了内容，响应仍相同
- [ ] 写 `path.json` 失败后重试，单词和复习队列没有重复
- [ ] 不认识的题目 id 忽略，全部不认识返回 400
- [ ] **合并**：两台设备各做不同关和同一关，完成数取并集、成绩取较高、每条 `wrong` 都在；一边先错、另一边后对，合并后算答对，反过来算错过；合并方向互换结果相同
- [ ] 旧记录没有 `wrong`、`review` 时不报错
- [ ] **巩固单元**：核心单元首次正确率 84% 时排进主线，85% 时为可选；重做核心单元不改变结果
- [ ] 故事：拼句词块转换后逐字不变；`listen` 的答案等于该行 `cn`；两类题的 `hideLine` 都正确；3 个选项通过校验
- [ ] 语法小题的括号提示拆到 `cn`，`stem` 里没有中文
- [ ] 单关新词 9 个、故事没学过的词 11% 时只有警告，没有错误
- [ ] **文本来源**：自编通过；英文或中文任一方缺作者、缺授权、缺链接分别报错；NC、ND、SA 用于文本报错；有改动但没留原文报错；来源接口能列出两位作者和改动
- [ ] **录音授权**：空、缺失、未知授权报错；BY-NC-ND 用于录音通过；ND 文件放在 `by/` 报错；缺哈希报错；文件改动一个字节后 `audit:path` 报错
- [ ] **录音和句子**：`text` 和 `en` 只差一个标点或拼写也报错；`source.en.changes` 不为空时带真人录音报错，带合成录音且 `text` 一致时通过
- [ ] **停用录音**：把 `nc-nd` 写进 `disabledAudio` 后，接口不再下发这组，有合成音的下发合成音，没有的不带 `audio`；删掉目录后校验仍通过；进度不变
- [ ] **换掉一关里的全部句子后，已完成状态、星级和当前位置都不变**，旧的 `wrong` 被忽略
- [ ] 重复单词：后面的单元标为复习，总数去重；调换单元顺序后标记随之改变；重复单词不报错，重复句子报错
- [ ] 中间插入单元、调换顺序后，已完成的仍是完成，当前位置不倒退
- [ ] 定级：全对、全错、只有 2 个、6 个、24 个、50 个阶段都能在 5 轮内结束
- [ ] 没有 `path.json` 时，`/plan/overview` 的计数、`/badges` 与改动前相同
- [ ] `index.json` 列了但没有文件的单元不出现在接口里

### 15.3 手动检查

- [ ] 首次打开：能选定级或从头开始
- [ ] 第 1 关前出现语法卡，可以跳过；第 2～4 关没有
- [ ] 做完一关，错题重做到全对，错词出现在间隔复习
- [ ] 每道句子题答完自动朗读正确句子；关掉开关后不读，刷新后仍是关
- [ ] 答错时打开本单元语法，关掉后回到原题，已答的都在
- [ ] 第 2 个单元里出现标着「旧句复习」的题
- [ ] 首页「继续闯关」直接进入当前关
- [ ] 闯关页默认只展开当前阶段；点开其他阶段才加载
- [ ] 停在「教材原文」后切到闯关，听力题有声音
- [ ] 有录音的句子播放录音；直接删掉录音文件后，自动改用合成音或 TTS
- [ ] 模拟没有英文声音：没有录音的听力题自动换成非听力题
- [ ] 断网做完一关，恢复后自动补传，次数只加一次
- [ ] 故事：自动播放、逐行、点词查词典；打开「显示全部中文」后，被遮的行仍不露出；重点词读完才出现
- [ ] 语法：锁定单元也能看；中文提示不朗读；「多练几题」能跳到对应语法
- [ ] 内容来源页：来源说明、授权链接、两位作者、录音者和改动说明都在，链接能打开
- [ ] 浅色、深色主题和 375 px 宽度下可用
- [ ] 更新后刷新一次出现闯关；已下载的音频和离线课程仍在
- [ ] 导出备份 → 合并导入，预览里有「闯关」

### 15.4 内容验收

- [ ] 每单元 40 句、4 关各 10 句，约 24 个词，单关新词不超过 8 个
- [ ] 每句通读：译文准确，空和干扰项没有第二个正确答案
- [ ] 主文本是英式拼写，美式说法只在 `altEn` 里；`altEn` 前两条是最自然的说法
- [ ] 外部内容逐条核对过授权；没有来源不明的内容，没有 Duolingo 等产品的句子、单元名或角色
- [ ] 故事有情节，答案能从该行及之前的内容判断
- [ ] 巩固单元没有引入新语法

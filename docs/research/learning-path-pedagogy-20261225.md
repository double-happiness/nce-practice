# Duolingo 学习组织方式调研（供「闯关」参考）

## 摘要

- 结构：Section（对应 CEFR）→ Unit（一个主题加几个语法/词汇点）→ 路径节点（课、故事、听力、练习、挑战等）→ 题目。复习直接排在主路径上，不只靠单独的复习页。
- 课内：从认出到自己写；一课只加少量新内容；错题课末再做一遍；练习节点按间隔和正确率挑旧内容。
- 现有设计 `docs/design/learning-path-20261225.md` 在结构、题型、故事、定级、连续天数上已基本到位。
- 最大缺口：每关只出本单元内容，没有跨单元复习；`path.json` 只记对错总数，事后无法知道哪句错过。建议 MVP 就补这两项。
- 激励机制里，本次查到的 Duolingo 实验数据都是留存、参与类指标，不是学习效果。单人自用保留连续天数和每日目标即可。
- 两份 Duolingo 白皮书 PDF 未能解析出正文，本文没有引用其内容。

## 0. 范围和可信度

只看公开网页和公开论文；没有登录、没有调用接口、没有收集任何课程内容。调研日期 2026-12-25。

| 标记 | 含义 |
|---|---|
| 无标记 | 抓取过原文页面。抓取工具返回的是模型摘要，不是逐字原文，关键数字引用前建议点开复核 |
| 〔摘要〕 | 只看到搜索结果摘要，没有打开原文 |
| 〔第三方〕 | 非 Duolingo 来源 |
| 〔推断〕 | 本文推断，附依据 |
| 未核实 | 没找到依据 |

很多官方博客年代不一，产品改得快，下面描述的不保证是当前版本。帮助中心没有搜到可用页面，未核实。

## 1. 产品定位

面向大众的手机语言学习应用，核心场景是每天几分钟、沿一条固定路径往前走，用游戏化让人回来。本项目要借鉴的是「打开就知道下一步」和内容编排，不是它的留存和付费机制。

## 2. 分层、CEFR、复习和关卡类型

### 2.1 分层

- 2022 年起由技能树改为单一线性路径。路径上一个圆点是一个 level，不同技能的 level 交错排列；level 归入较小的 unit，unit 头部说明新概念，配 guidebook。[来源](https://blog.duolingo.com/new-duolingo-home-screen-design)
- unit 之上是 section。section 页能看到对应 CEFR 等级以及覆盖的词汇和语法。[来源](https://blog.duolingo.com/how-to-review-lessons-on-duolingo/)
- 一个 unit 覆盖少量词汇和语法主题，拆成多节短课。[来源](https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/)
- 一个 unit 有多少 level、一个 section 有多少 unit：第三方说法不一（[duoplanet](https://duoplanet.com/duolingo-learning-path/) 等〔摘要〕〔第三方〕），随课程和版本变化，未核实。

### 2.2 与 CEFR 对应

| 课程位置 | CEFR |
|---|---|
| Section 3 末 | A1 |
| Section 4 末 | A2 |
| Section 6 末 | B1 |
| Section 8 末 | B2 |

来源：[How long does it take](https://blog.duolingo.com/how-long-does-it-take-to-learn-spanish-french/)。英语课程另一篇写的是 Section 5–6 为 B1、7–8 为 B2，两者一致：[来源](https://blog.duolingo.com/how-duolingo-teaches-english)。

另有 0–160 的 Duolingo Score：30–59 为 A2，60–99 为 B1，100–129 为 B2。[来源](https://blog.duolingo.com/duolingo-score/)

这是课程内容的对标，不等于学完就达到该水平。

### 2.3 复习怎么穿插

- 路径混排新概念和需要复习的旧概念：刚学过不久先回来一次，之后间隔拉长。[来源](https://blog.duolingo.com/new-duolingo-home-screen-design)
- 路径上放专门的个性化练习节点，按间隔和正确率从整条路径（不限本单元）挑词和语法。[来源](https://blog.duolingo.com/spaced-repetition-for-learning)
- 调度模型的公开研究是 half-life regression（估计每个词在记忆里的半衰期），数据和代码公开。[代码](https://github.com/duolingo/halflife-regression)、[论文](https://research.duolingo.com/papers/settles.acl16.pdf)（论文 PDF 未能解析，只核对了 README）。当前线上是否仍用它，未核实。

### 2.4 节点类型

| 类型 | 做什么 | 层级 | 来源 |
|---|---|---|---|
| 普通课 | 新词、新语法加练习 | 核心 | [101](https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/) |
| Story | 短对话，边读听边答题 | 核心 | [redesign](https://blog.duolingo.com/new-duolingo-home-screen-design) |
| 个性化练习 | 复习到期内容和错题 | 核心 | [spaced repetition](https://blog.duolingo.com/spaced-repetition-for-learning) |
| DuoRadio | 短播客式听力，夹小题 | 核心（部分课程） | [101](https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/) |
| Legendary | 同内容更难、无提示 | 增值（可选挑战；当前收费方式未核实） | [ways to practice](https://blog.duolingo.com/ways-to-practice-in-duolingo) |
| Jump here | 做测验跳到后面 | 增值 | [fandom](https://duolingo.fandom.com/wiki/Jump_here%3F) 〔摘要〕〔第三方〕 |
| 限时挑战、Match Madness | 限时做题、配对 | 增值 | [ways to practice](https://blog.duolingo.com/ways-to-practice-in-duolingo) |
| Video Call / Roleplay | AI 对话 | Max 订阅 | [speaking](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-speaking-skills/) |

没有企业版。早年 section 末尾有测验（2019 年的[文章](https://blog.duolingo.com/how-are-duolingo-courses-evolving/)），现在是否还有未核实。

练习区还能按错题、词、口语、听力、故事单独复习。[来源](https://blog.duolingo.com/guide-to-duolingo-practice-hub/)。哪些免费，不同年份的文章说法不一（[2022 年](https://blog.duolingo.com/new-duolingo-home-screen-design)称 Practice Hub 为订阅功能）。

## 3. 一节课和各模块

### 3.1 题型和递进

- 题型包括选缺失词、配对、翻译（词块或输入）、听后点词、读段落后选答案、开口复述。[阅读](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-reading-skills/)、[口语](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-speaking-skills/)
- 先做认出类（识别词义），再到自己打出来。[来源](https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/)
- unit 开头阅读识别类题多，句子随课程推进变长变复杂。[来源](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-reading-skills/)
- 课内表现好时，末尾几题换成更难的。[来源](https://blog.duolingo.com/keeping-you-at-the-frontier-of-learning-with-adaptive-lessons/)
- 给难题打上「困难」标记后，学习者学得更多、次日回访更高（仍是参与指标）。[来源](https://blog.duolingo.com/duolingo-difficult-exercises/)

### 3.2 新词引入和复现

- 一课只加约 5–7 个新项目。[来源](https://blog.duolingo.com/right-level-of-difficulty)
- 新词放进由已学内容组成的句子里，靠上下文理解，可看提示。[来源](https://blog.duolingo.com/right-level-of-difficulty)
- 之后靠路径上的练习节点按间隔复现（见 2.3）。
- 目标正确率：公开文章没给数字，未核实。

### 3.3 错题回收

- 课内错题在课末再做一遍。[来源](https://blog.duolingo.com/spaced-repetition-for-learning)
- 历史错题进入错题练习。[来源](https://blog.duolingo.com/guide-to-duolingo-practice-hub/)
- 错一题扣一颗心是限流机制（[来源](https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/)），不采纳。

### 3.4 故事、听力、口语、语法

| 模块 | 位置和交互 |
|---|---|
| Story | 排在路径上，难度对齐前后课程。[来源](https://blog.duolingo.com/new-duolingo-home-screen-design) 逐行带配音，中间插理解题。[来源](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-reading-skills/) 用词约 90% 已学、10% 新，难猜的新内容配题检查。[来源](https://blog.duolingo.com/right-level-of-difficulty) 部分课程结尾有开放写作。[来源](https://blog.duolingo.com/duolingo-advanced-stories/) 〔摘要〕 |
| 听力 | 课内听音题，可重放和慢放 [来源](https://blog.duolingo.com/learning-with-hearing-aids/) 〔摘要〕。单元前期带文字、后期纯音频 [来源（葡语）](https://blog.duolingo.com/pt/como-o-duolingo-ensina-a-melhorar-a-escuta/) 〔摘要〕。另有 DuoRadio |
| 口语 | 从第一课就有复述、口头翻译、对话应答；很多书面题可改为开口答；另有纯口语练习。[来源](https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-speaking-skills/) 评分宽严和能否跳过，原文没说，未核实 |
| 语法 | 以隐性学习为主（多见多用），显性讲解放在 unit 的 guidebook 和专门的语法课开头；建议看完规则马上练。[来源](https://blog.duolingo.com/does-duolingo-teach-grammar/)、[隐性学习](https://blog.duolingo.com/what-is-implicit-learning/) 部分课程答题后可点开针对本题错误的解释。[来源](https://blog.duolingo.com/explain-my-answer-now-free/) |

## 4. 激励机制和依据

| 机制 | 公开数据 | 量的是什么 | 判断 |
|---|---|---|---|
| 连续天数 | 「做一课即续」与每日目标脱钩后，D14 留存 +3.3%、DAU +1% [来源](https://blog.duolingo.com/improving-the-streak/)；达到 7 天的人完课可能性为 3.6 倍（相关性，不能当因果）[来源](https://blog.duolingo.com/how-duolingo-streak-builds-habit/) | 留存 | 主要用于留存；对学习的作用只能间接推断（坚持学才学得到） |
| Streak Freeze | 可备 2 个时 DAU +0.38% [来源](https://blog.duolingo.com/how-duolingo-streak-builds-habit/) | 留存 | 留存 |
| Streak Wager、周末保护 | D7 留存 +14%；一周后回访 +4% [来源](https://blog.duolingo.com/how-streaks-keep-duolingo-learners-committed-to-their-language-goals/) | 留存 | 留存 |
| 每日任务 | 由易到难，用来把人引向主路径课 [来源](https://blog.duolingo.com/time-spent-learning-well/) | 学习时长代理指标 | 导向工具，没查到学习成效数据 |
| XP、排行榜 | XP 用于排行榜；月度挑战因刷 XP 改为按任务计 [来源](https://blog.duolingo.com/time-spent-learning-well/) | — | 会诱导刷低价值内容 |
| 爱心 | — | — | 限流和付费 |

Duolingo 用 Time Spent Learning Well（主路径课时长全权重、其他半权重）当学习代理指标，它仍是时长，不是能力测量。

学习科学里依据较强的是学习方法，不是激励外壳：

- 提取练习：延迟测验上，做测验优于重读。Roediger & Karpicke 2006 [摘要页](https://profiles.wustl.edu/en/publications/test-enhanced-learning-taking-memory-tests-improves-long-term-ret/) 〔摘要〕
- 间隔练习：二语元分析为中到大效应。Kim & Webb 2022 [链接](https://www.researchgate.net/publication/358406370_The_Effects_of_Spaced_Practice_on_Second_Language_Learning_A_Meta-Analysis) 〔摘要〕
- 语法交错练习：部分研究对长期正确率有利，结果不完全一致（Nakata & Suzuki 2019 等）。[相关论文](https://sc-pan.github.io/pdf/PRKL_2024.pdf) 〔摘要〕
- 游戏化整体（非专门针对语言学习）：Sailer & Homner 2020 元分析为小效应（认知 g=0.49、动机 0.36、行为 0.25），其中动机和行为效应在严格研究子集里不够稳定。[来源](https://opus.bibliothek.uni-augsburg.de/opus4/frontdoor/index/index/docId/109056) 〔摘要〕
- 连续天数单独对语言学习成效的研究：没找到，未核实。

Duolingo 自家成效研究把若干单元后的读听成绩与大学数个学期的学生相比较 [报告](https://duolingo-papers.s3.amazonaws.com/reports/duolingo-intermediate-efficacy-whitepaper.pdf) 〔摘要〕。属厂商研究，也不能说明某个单项机制有效。

## 5. 系统设计推断

| 项 | 内容 | 依据 |
|---|---|---|
| 实体 | Course → Section(CEFR) → Unit → Level → Exercise；另有按词或知识点记的学习者记忆状态 | 路径博客；HLR 数据集按「用户 × 词」记次数、正确数、间隔〔推断〕 |
| 课程生成 | 内容池加会话生成器，按学习者状态动态组课 | 自适应课程和练习节点的描述〔推断〕 |
| 进度 | 路径位置和记忆状态分开 | 按位置推进，同时跨单元复习〔推断〕 |
| 权限、集成、技术选型 | 与本项目无关或未找到公开资料 | — |

对本项目的启示：要做跨单元复习，记录层至少要到「哪道题错了」。

值得借鉴的交互：单一「继续」入口；节点图标区分类型；难题提前标记；故事逐行推进并插题；答完就地解释；听力可慢放。

## 6. 对照现状：采纳、改造、不采纳

现状：闯关尚未实现（主工作区没有 `lib/learning-path*.js`、`data/path/`）。已有标签页包括听写、情景对话（含识别）、句型转换、理解训练、背单词、间隔复习、学习计划、薄弱分析、词表、查词典、阶段测验、各词汇量测试、雅思备考。

### 6.1 采纳（现有设计已包含，保持）

| 点 | 理由 |
|---|---|
| 线性路径、首页「继续」 | 解决「不知道下一步学什么」 |
| 等级 → 阶段 → 单元 → 关卡，按 CEFR 分级 | 和公开做法一致 |
| 每单元约 24 词、分 4 关（每关约 6 词） | 落在 5–7 的范围内。另有短语约 10 个，新项目合计略超，可接受 |
| 关末重做错题 | 同课末回收 |
| 故事放在第 2、4 关后，逐行加行间题 | 同路径内 Story |
| 可选挑战关（更难题型、少提示） | 同 Legendary |
| 定级跳级 | 已会内容不必重做 |
| 任意一次作答即续连续天数（现有 `routes/plan.js` 按有作答的日期连续计算） | 与「脱钩」实验方向一致 |
| 语法讲解简短、任何时候可看 | 同 guidebook |

### 6.2 改造

| 点 | 改法 | 理由 | 阶段 |
|---|---|---|---|
| 跨单元复习 | 见 8.2 | 间隔和提取练习依据最强；现设计只靠单词进 SRS，句子和句型不复现 | **MVP** |
| 错题记录 | `runs` 增加错题 id | 复习、薄弱分析都要用；不记就补不回来 | **MVP** |
| 课内题序 | 认出 → 填空/排序 → 拼句 → 听写 | 递进；改动小 | **MVP** |
| 答后反馈 | 朗读标准句；提供「看本单元语法」入口 | 增加听力输入；讲解出现在出错时 | **MVP** |
| 语法出现时机 | 进第 1 关时显示要点卡，可跳过 | 现在要用户自己点开，容易不看 | **MVP** |
| 故事用词 | `audit:path` 加警告：超出已学词表的比例大于 10% | 90/10 做法 | **MVP**（仅警告） |
| 单句挂语法点 | `sentences[]` 可选字段 `g`，答错直接显示该要点 | 解释更准；要人工标注 | 后续 |
| 阶段复习节点 | 阶段末自动从本阶段错题和旧句抽题 | 单元多了才有意义 | 后续 |
| 课内自适应 | 前面全对时末尾 2 题换成输入题 | 难度更合适；需要改出题接口 | 后续 |
| 口语 | 先做不打分的「跟读」按钮（播放后自己读，可忽略），识别打分再后 | 现设计整体后置；不打分版本成本低 | 后续第一批 |
| 难题标记 | 挑战关、输入题标「较难」 | 降低挫败 | 后续 |
| 听力从带文字到纯音频 | 前两关的听力题可显示文本提示 | 只有葡语摘要依据，先看实际难度 | 后续 |
| 断签缓冲 | 闯关页同时显示「最近 14 天学了几天」 | 断一天不至于全归零 | 后续 |

### 6.3 不采纳

| 点 | 理由 |
|---|---|
| 爱心、体力 | 打断练习，目的是限流和付费 |
| 宝石、商店、Wager、购买 Freeze | 需要虚拟货币体系；单人自己定规则没有约束力 |
| 排行榜、联赛、好友任务 | 单人使用 |
| XP | 现有次数和星级够用；XP 容易诱导刷简单内容 |
| 每日任务系统 | 现有每日目标和五项技能已覆盖，再加一套互相干扰 |
| 限时配对（MVP） | A2 阶段准确比速度重要 |
| DuoRadio 式播客 | 内容制作成本高；已有听写、理解训练和原声 |
| AI 视频对话 | 超出范围；口语 AI 已决定后置 |
| 角色、美术、配音风格 | 内容红线 |

## 7. 最值得采纳的做法

1. 复习排进主路径，不指望用户自己去复习页（MVP）。
2. 记录到题目级别，才能做错题回收（MVP）。
3. 课内由认到写（MVP）。
4. 语法短讲解放在练习前和出错时（MVP）。
5. 每次答完都听一遍正确句子（MVP）。
6. 一关只加少量新内容，新词放在熟句里（已有，加校验警告）。
7. 故事以已学内容为主，逐行加理解题（已有，补比例检查）。
8. 激励只留连续天数和每日目标，且「做一关就算」（已有）。

## 8. 对现有设计的修改建议

章节号指 `docs/design/learning-path-20261225.md`。

### 8.1 §9.1 `runs` 增加 `wrong`

```json
{ "id": "…", "ts": 0, "ref": "family.l2", "correct": 12, "total": 14, "durationSec": 268,
  "wrong": ["family.l2.s03:order", "family.l2:match:w"] }
```

- 服务端重判时顺手写入，只记首次作答。
- 体积：按约 1200 条记录、每条几个 id 估，增量约 200 KB 以内〔推断〕。
- 同步、备份按记录 `id` 合并，整条带过去；实现时核对 `backup-check` 的字段规则允许这个可选字段。

### 8.2 §4.7 加复习题

- 从第 2 个单元起，每个普通关在 14 题之外加 2 道复习题。
- 来源按优先级：此前关卡 `wrong` 里还没再答对过的句子；否则取最久没见过的已完成单元里的句子。尽量来自不同单元。
- 定级跳过、从没做过的单元不进复习来源，避免考没学过的。
- 代价：一关从 14 题到 16 题，时间略增。另一种做法是顶掉 2 道本关题，时长不变，但有些新句子就练不到。建议加题。
- 连带修改：§4.6「题目 id 和顺序固定」对复习题不成立；§6.6 重判要能按 id 解析其他单元的题；§7.2 错词入库逻辑沿用；`test:app-runtime` 对拍要固定学习记录。

### 8.3 §4.7 固定题序

句子题按 `choose_cn` → `listen` → `cloze` → `order` → `build` → `dictation` 排，词汇题仍穿插。现设计规定了数量，没有写明顺序。

### 8.4 §7.1、§7.6 语法和反馈

- 第 1 关词卡前或后加一张要点卡（用单元 `grammar` 的一句话即可），可跳过。
- 结果条上自动朗读 `en`（可关），句子题加「本单元语法」链接。
- 中途打开语法不能丢失答题现场。

### 8.5 §4.10 / §4.11 校验

- 故事超出已学词表比例大于 10% 时警告。前几个单元已学词很少，需要把高频虚词和专有名词算作已学，或对首单元豁免。
- 单关新学单词超过 8 个时警告。

### 8.6 §1 指标

保留「首次正确率中位数 75%～92%」，但注明这是本项目自定的经验值，没有公开依据。建议另加「复习题首次正确率」，用来看间隔复习有没有用。

### 8.7 不需要改的

§10 模块对照、§7.4 定级、§7.5 故事位置、不做爱心和排行榜，都和调研结论不冲突。

## 9. 未核实

- 当前线上版本的 unit 内节点数量和顺序、guidebook 和 Jump here 的现行规则。
- 目标正确率、复习题占比（8.2 的「2 题」是本文建议，不是 Duolingo 的数值）。
- 口语评分和跳过规则。
- 白皮书和 HLR 论文正文（PDF 未解析）。
- 连续天数对语言学习成效的直接研究。

## 10. 信息来源

Duolingo 官方：

- https://blog.duolingo.com/new-duolingo-home-screen-design
- https://blog.duolingo.com/how-duolingo-teaches-english
- https://blog.duolingo.com/duolingo-101-how-to-learn-a-language-on-duolingo/
- https://blog.duolingo.com/how-long-does-it-take-to-learn-spanish-french/
- https://blog.duolingo.com/duolingo-score/
- https://blog.duolingo.com/how-to-review-lessons-on-duolingo/
- https://blog.duolingo.com/how-are-duolingo-courses-evolving/
- https://blog.duolingo.com/spaced-repetition-for-learning
- https://blog.duolingo.com/ways-to-practice-in-duolingo
- https://blog.duolingo.com/guide-to-duolingo-practice-hub/
- https://blog.duolingo.com/keeping-you-at-the-frontier-of-learning-with-adaptive-lessons/
- https://blog.duolingo.com/right-level-of-difficulty
- https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-reading-skills/
- https://blog.duolingo.com/covering-all-the-bases-duolingos-approach-to-speaking-skills/
- https://blog.duolingo.com/does-duolingo-teach-grammar/
- https://blog.duolingo.com/what-is-implicit-learning/
- https://blog.duolingo.com/explain-my-answer-now-free/
- https://blog.duolingo.com/duolingo-difficult-exercises/
- https://blog.duolingo.com/duolingo-advanced-stories/
- https://blog.duolingo.com/learning-with-hearing-aids/
- https://blog.duolingo.com/pt/como-o-duolingo-ensina-a-melhorar-a-escuta/
- https://blog.duolingo.com/improving-the-streak/
- https://blog.duolingo.com/how-duolingo-streak-builds-habit/
- https://blog.duolingo.com/how-streaks-keep-duolingo-learners-committed-to-their-language-goals/
- https://blog.duolingo.com/time-spent-learning-well/
- https://github.com/duolingo/halflife-regression
- https://research.duolingo.com/papers/settles.acl16.pdf （未解析）
- https://duolingo-papers.s3.amazonaws.com/reports/duolingo-intermediate-efficacy-whitepaper.pdf （仅摘要）

第三方和研究：

- https://duoplanet.com/duolingo-learning-path/
- https://duolingo.fandom.com/wiki/Jump_here%3F
- https://profiles.wustl.edu/en/publications/test-enhanced-learning-taking-memory-tests-improves-long-term-ret/
- https://www.researchgate.net/publication/358406370_The_Effects_of_Spaced_Practice_on_Second_Language_Learning_A_Meta-Analysis
- https://sc-pan.github.io/pdf/PRKL_2024.pdf
- https://opus.bibliothek.uni-augsburg.de/opus4/frontdoor/index/index/docId/109056

## 下一步

建议把第 8 节交给 tech-designer 更新设计文档；实现前再用 feature-auditor 对照 `docs/research/learning-path-pedagogy-20261225.md` 盘点项目。

'use strict';

// 全局搜索的目录索引：每条内容叫什么、在哪里、和哪些场景有关，不放正文；
// 匹配和排序在浏览器里做（public/js/global-search.js），断网也能搜。
// 全部用数组不用对象，少传重复的字段名。改字段顺序时，前端的 buildItems 要一起改。
// 各处的 tags 是场景标记，含义见 lib/search-scenes.js 的 createTagger。
const path = require('path');
const data = require('./data');
const { readJSON } = require('./store');
const { CATEGORIES } = require('./dialogue-meta');
const { buildDict, normKey } = require('./dict');
const { buildGlobalDict } = require('./globalvocab');
const ielts = require('./ielts');
const { loadScenes, createTagger } = require('./search-scenes');

const PATH_CATALOG = path.join(data.DATA_DIR, 'path', 'catalog.json');

// 语法点标签是中文的，配上常用英文名才能用英文搜到。标签本身是英文的（used to、as...as）不用配；
// 没配到的新标签仍能用中文搜
const GRAMMAR_EN = {
  be动词: 'verb be (am / is / are)',
  疑问句: 'questions',
  物主代词: 'possessive pronouns',
  人称代词: 'personal pronouns',
  反身代词: 'reflexive pronouns',
  否定代词: 'negative pronouns',
  名词单复数: 'singular and plural nouns',
  名词所有格: 'possessive nouns',
  '冠词a/an': 'articles a / an',
  冠词: 'articles',
  'there be句型': 'there is / there are',
  介词: 'prepositions',
  时间介词: 'prepositions of time',
  介词短语: 'prepositional phrases',
  动词介词搭配: 'verb + preposition',
  可数不可数: 'countable and uncountable nouns',
  可数不可数名词: 'countable and uncountable nouns',
  数量词: 'quantifiers',
  形容词: 'adjectives',
  频率副词: 'adverbs of frequency',
  祈使句: 'imperatives',
  感叹句: 'exclamations',
  时态: 'tenses',
  一般现在时: 'present simple',
  现在进行时: 'present continuous',
  现在完成时: 'present perfect',
  '现在完成时 + since/for': 'present perfect with since / for',
  '现在完成时 vs 一般过去时': 'present perfect vs past simple',
  现在完成进行时: 'present perfect continuous',
  一般过去时: 'past simple',
  一般过去时否定: 'past simple negative',
  过去进行时: 'past continuous',
  过去完成时: 'past perfect',
  过去完成时被动: 'past perfect passive',
  过去完成进行时: 'past perfect continuous',
  过去将来时: 'future in the past',
  将来时: 'future',
  一般将来时: 'future simple',
  将来进行时: 'future continuous',
  将来完成时: 'future perfect',
  被动语态: 'passive voice',
  情态动词: 'modal verbs',
  情态动词must: 'modal verb must',
  情态动词can: 'modal verb can',
  情态动词表推测: 'modals of deduction',
  '情态动词 + have done 推测': 'modals of deduction in the past',
  比较级: 'comparatives',
  最高级: 'superlatives',
  形容词比较级: 'comparative adjectives',
  形容词最高级: 'superlative adjectives',
  比较级和最高级: 'comparatives and superlatives',
  比较结构: 'comparison',
  对比结构: 'contrast',
  间接引语: 'reported speech / indirect speech',
  间接疑问句: 'indirect questions',
  反意疑问句: 'question tags',
  反义疑问句: 'question tags',
  条件句: 'conditionals',
  虚拟条件句: 'unreal conditionals',
  '虚拟条件句(even if)': 'unreal conditionals with even if',
  虚拟语气: 'subjunctive',
  定语从句: 'relative clauses',
  '定语从句(非限制性)': 'non-defining relative clauses',
  宾语从句: 'object clauses',
  同位语从句: 'appositive clauses',
  同位语: 'apposition',
  状语从句: 'adverbial clauses',
  时间状语从句: 'time clauses',
  原因状语从句: 'clauses of reason',
  让步状语: 'clauses of concession',
  'what 主语从句': 'subject clauses with what',
  动词不定式: 'infinitive',
  动名词: 'gerund (-ing form)',
  动名词作主语: 'gerund as subject',
  动名词与不定式: 'gerund and infinitive',
  现在分词: 'present participle',
  非谓语动词: 'non-finite verbs',
  '非谓语动词(不定式)': 'non-finite verbs: infinitive',
  '非谓语动词(分词)': 'non-finite verbs: participles',
  '非谓语动词(动名词)': 'non-finite verbs: gerund',
  使役结构: 'causative',
  倒装: 'inversion',
  强调句: 'cleft sentences / emphasis',
  双重否定: 'double negatives',
  并列结构: 'parallel structure',
  连词: 'conjunctions',
  连接词: 'linking words',
  短语动词: 'phrasal verbs',
  动词搭配: 'verb collocations',
  词汇辨析: 'confusing words',
};

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');

// 每个标签：[标签, 英文名, 刷题题数, 句型转换句数, 第一个讲它的课的册, 课]
function buildGrammar(lessons, questions, transforms) {
  const byTag = new Map();
  const entry = (tag) => {
    if (!byTag.has(tag)) byTag.set(tag, [tag, GRAMMAR_EN[tag] || '', 0, 0, 0, 0]);
    return byTag.get(tag);
  };
  for (const q of questions) for (const tag of arr(q.grammar)) entry(tag)[2]++;
  for (const t of transforms) for (const tag of arr(t.grammar)) entry(tag)[3]++;
  for (const l of lessons) {
    for (const tag of arr(l.grammarTags)) {
      const e = entry(tag);
      if (!e[4]) {
        e[4] = l.book;
        e[5] = l.lesson;
      }
    }
  }
  return [...byTag.values()];
}

// 按情景对话自己的场景归拢：[场景 id, 场景名, [[对话 id, 中文标题, 英文标题, 情景描述, tags], ...]]
// 对话所在的场景属于哪些搜索场景由 scenes 的 cats 给出，不在每条上重复
function buildDialogues(dialogues, tag) {
  const byCategory = new Map();
  for (const d of dialogues) {
    if (!byCategory.has(d.category)) {
      const c = CATEGORIES[d.category];
      byCategory.set(d.category, [d.category, (c && c.label) || d.category, []]);
    }
    const title = str(d.title);
    const titleCn = str(d.titleCn);
    const scene = str(d.scene).replace(/（对话链：[^）]*）/g, ''); // 链名每一环都重复，不用传
    const chain = d.chain ? `${str(d.chain.titleCn)} ${str(d.chain.title)}` : '';
    byCategory.get(d.category)[2].push([d.id, titleCn, title, scene, tag(`${titleCn} ${title}`, `${scene} ${chain}`)]);
  }
  return [...byCategory.values()];
}

// 闯关：格式见 docs/design/learning-path-20261225.md §4.3。还没有内容或结构不对时三类都为空。
// 单元的 theme、canDo 是可选字段：有就用来判断场景，没有才退到整个阶段的目标（那一阶段的单元都会沾上，只算弱相关）
function buildPath(catalog, tag) {
  const out = { units: [], stories: [], grammar: [] };
  for (const sec of arr(catalog && catalog.sections)) {
    const where = [str(sec && sec.cefr), str(sec && sec.title)].filter(Boolean).join(' ');
    for (const u of arr(sec && sec.units)) {
      if (!u || !u.id) continue;
      const title = str(u.title);
      const about = [str(u.theme), str(u.canDo)].filter(Boolean).join(' ');
      out.units.push([u.id, title, where, about, tag(`${title} ${about}`, about ? '' : str(sec.goal))]);
      for (const s of arr(u.stories)) {
        if (s && s.id) out.stories.push([s.id, str(s.title), str(s.titleCn), title, tag(`${str(s.title)} ${str(s.titleCn)}`, `${title} ${about}`)]);
      }
      for (const g of arr(u.grammar)) if (g && g.id) out.grammar.push([g.id, str(g.title), title]);
    }
  }
  return out;
}

// 写作题干后半句是固定的作答要求，标题只留前面讲话题的部分
const beforeInstructions = (s) => str(s).split(/请选取并说明|请给|Summarise the information|Write a letter/)[0].trim();

function buildIelts(speaking, writing, tag) {
  return {
    // [id, Part, 中文题目, 英文题目, tags]
    speaking: speaking.map((s) => {
      const card = s.cueCard || {};
      const cn = str(s.topicCn) || str(card.titleCn);
      const en = str(s.topic) || str(card.title);
      return [s.id, Number(s.part), cn, en, tag(`${cn} ${en}`)];
    }),
    // [id, Task, A 类 / G 类（Task 2 为空）, 中文题目, 英文题目, tags]
    writing: writing.map((w) => {
      const cn = beforeInstructions(w.promptCn);
      const en = beforeInstructions(w.prompt);
      return [w.id, Number(w.task), str(w.variant), cn, en, tag('', `${cn} ${en}`)];
    }),
  };
}

// [id, 场景名, 是否快捷按钮, 情景对话场景 id, 搜索说法, 更宽泛的说法, [[单词, 释义], ...]]
// 单词的释义取自词典，词典里没有的词不下发
function buildScenes(scenes, dictionary) {
  return scenes.map((s) => [
    s.id,
    s.label,
    s.quick ? 1 : 0,
    arr(s.cats),
    arr(s.words),
    arr(s.also),
    arr(s.vocab).filter((w) => dictionary.has(normKey(w))).map((w) => [w, dictionary.get(normKey(w))]),
  ]);
}

// 单词 → 释义：教材词表优先，其次全局词库和雅思词汇，和查词典能查到的范围一致
function buildDictionary() {
  const out = new Map();
  for (const w of [...buildDict(), ...buildGlobalDict(), ...ielts.getVocab()]) {
    const key = normKey(w.word);
    if (!out.has(key)) out.set(key, str(w.cn));
  }
  return out;
}

function buildIndex({ lessons, questions, transforms, dialogues, catalog, scenes, dictionary, speaking, writing }) {
  const tag = createTagger(scenes);
  return {
    scenes: buildScenes(scenes, dictionary),
    // [册, 课, 英文标题, 中文标题, [语法精讲要点, ...], tags]；课文情景较长，只用来打标，不下发
    lessons: lessons.map((l) => {
      const points = arr(l.grammar).map((g) => str(g.point)).filter(Boolean);
      return [l.book, l.lesson, str(l.title), str(l.titleCn), points, tag(`${str(l.title)} ${str(l.titleCn)}`, l.scene)];
    }),
    grammar: buildGrammar(lessons, questions, transforms),
    dialogues: buildDialogues(dialogues, tag),
    // [id, 册, 课, 中文原句, 英文译句, tags]：英文只用来匹配，页面不显示（它就是第一步的答案）
    transforms: transforms.map((t) => {
      const first = arr(t.steps).find((s) => s.kind === 'translate');
      const en = str(arr(first && first.answers)[0]);
      return [t.id, t.book, t.lesson, str(t.cn), en, tag(`${str(t.cn)} ${en}`)];
    }),
    path: buildPath(catalog, tag),
    ielts: buildIelts(speaking, writing, tag),
  };
}

// data.reload() 每次都换成新数组，所以拿课程数组的引用当版本号：引用变了就重建，不用在 lib/data.js 里再挂一处失效
let cached = null;
let builtFrom = null;
function getIndex() {
  const lessons = data.getLessons();
  if (cached && builtFrom === lessons) return cached;
  cached = buildIndex({
    lessons,
    questions: data.getQuestions(),
    transforms: data.getTransforms(),
    dialogues: data.getDialogues(),
    catalog: readJSON(PATH_CATALOG, null),
    scenes: loadScenes(),
    dictionary: buildDictionary(),
    speaking: ielts.getSpeakingList(),
    writing: ielts.getWritingList(),
  });
  builtFrom = lessons;
  return cached;
}

module.exports = { buildIndex, getIndex, buildDictionary };

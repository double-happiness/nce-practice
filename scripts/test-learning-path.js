'use strict';
/*
 * 闯关接口测试：出题、题序、旧句复习、题单、去重、巩固单元、定级、当前位置、来源、停用录音、每日目标。
 *
 * 运行：node scripts/test-learning-path.js      有失败时退出码 1
 *
 * 内容用临时目录里的小夹具（NCE_PATH_DIR），学习记录用临时档案（isolate-profiles），都在退出时删除。
 */
const { PROFILES_DIR } = require('./isolate-profiles'); // 须在加载 lib/ 之前
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const CONTENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-test-path-'));
process.env.NCE_PATH_DIR = CONTENT_DIR;
process.on('exit', () => fs.rmSync(CONTENT_DIR, { recursive: true, force: true }));

const content = require('../lib/learning-path');
const profile = require('../lib/profile');
const data = require('../lib/data');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const DAY = 86400000;
const T0 = Date.now() - 30 * DAY; // 夹具记录的起点，落在 clientTs 的有效范围内

// ---------- 内容夹具 ----------

const USE = {
  1: { choose_cn: 3, cloze: 3, order: 4 },
  2: { choose_cn: 2, cloze: 3, order: 2, build: 3 },
  3: { listen: 3, cloze: 2, build: 2, dictation: 3 },
  4: { listen: 1, cloze: 2, build: 4, dictation: 3 },
};
const pad = (n) => String(n).padStart(2, '0');
// 只含字母的编号，避免单词里出现数字：12 → bc
const letters = (n) => String(n).split('').map((digit) => 'abcdefghij'[digit]).join('');
let unitCount = 0;

function makeSentence(unitId, tag, level, number, use) {
  const thing = `thing${tag}${letters(level * 100 + number)}`;
  const en = `Kim likes ${thing} very much.`;
  return {
    id: `${unitId}.l${level}.s${pad(number)}`,
    level,
    use,
    ch: level === 1 || number > 4 ? null : number <= 2 ? 'dictation' : 'type_en',
    en,
    cn: `金很喜欢${thing}。`,
    altEn: [`Kim is fond of ${thing}.`],
    avoid: [],
    target: [thing],
    reviewWords: [`word${tag}${letters(level * 10 + 1)}`],
    tiles: ['Kim', 'likes', thing, 'very', 'much'],
    extraTiles: ['is', 'often'],
    cloze: { stem: `Kim ___ ${thing} very much.`, answer: 'likes', distractors: ['like', 'liking', 'liked'] },
    source: { from: 'original' },
  };
}

function makeUnit(id, options = {}) {
  const tag = letters(++unitCount);
  const levels = [1, 2, 3, 4];
  return {
    kind: 'core',
    practiceOf: [],
    section: 'a1-1',
    cefr: 'A1',
    placement: 0,
    ...options,
    file: {
      format: 1,
      id,
      title: `单元 ${id}`,
      cefr: 'A1',
      grammar: [`${id} 的语法要点`],
      words: levels.flatMap((level) =>
        [1, 2, 3, 4, 5, 6].map((n) => ({
          word: `word${tag}${letters(level * 10 + n)}`, pos: 'n.', cn: `词义${tag}${level}${n}`, level, srs: n !== 6,
        }))),
      phrases: levels.flatMap((level) =>
        [1, 2, 3].map((n) => ({ en: `phrase ${tag} ${letters(level * 10 + n)}`, cn: `短语${tag}${level}${n}`, level }))),
      sentences: levels.flatMap((level) =>
        Object.entries(USE[level]).flatMap(([use, count]) => Array(count).fill(use))
          .map((use, i) => makeSentence(id, tag, level, i + 1, use))),
    },
    grammar: {
      format: 1,
      unit: id,
      points: [{
        id: `${id}.g1`, title: `${id} 要点`, explain: '讲解', pattern: 'A + B', examples: [{ en: 'It is cold.', cn: '很冷。' }], mistakes: [],
        quiz: [
          { id: `${id}.g1.q1`, stem: 'Dad is here. ___ is tired.', cn: '他累了。', options: ['She', 'He', 'They', 'We'], answer: 'He', explain: '男性' },
          { id: `${id}.g1.q2`, stem: '___ am Tom.', cn: '我是汤姆。', options: ['I', 'He', 'We'], answer: 'I', explain: '我' },
        ],
        related: [],
      }],
    },
    stories: [1, 2].map((n) => makeStory(id, n)),
  };
}

function makeStory(id, n) {
  return {
    format: 1, id: `${id}.st${n}`, unit: id, title: `Story ${n}`, titleCn: `故事${n}`, source: { from: 'original' },
    characters: [{ id: 'sam', name: 'Sam Hill' }],
    lines: [
      { speaker: 'narrator', en: 'Anna is at the station.', cn: '安娜在车站。' },
      { speaker: 'narrator', en: 'Are you Sam Hill?', cn: '您是萨姆·希尔吗？' },
      { speaker: 'sam', en: 'Yes, I am. Hello!', cn: '对，我就是。你好！' },
    ],
    checks: [
      { id: `${id}.st${n}.c1`, afterLine: 1, kind: 'choice', prompt: '在哪里？', options: ['At the bank', 'At the station', 'At home'], answer: 'At the station', explain: '第 1 行' },
      { id: `${id}.st${n}.c2`, afterLine: 2, kind: 'order', prompt: '排序', tiles: ['Sam', 'you', 'Are', 'Hill?'], answers: ['Are you Sam Hill?'], hideLine: 2, explain: '疑问句' },
      { id: `${id}.st${n}.c3`, afterLine: 3, kind: 'listen', prompt: '听', options: ['不，我不是。', '对，我就是。你好！', '再见！'], answer: '对，我就是。你好！', hideLine: 3, explain: '肯定' },
    ],
    keywords: [{ word: 'station', cn: '车站' }],
  };
}

function placementQuestions(id, count) {
  const kinds = ['cloze', 'cloze', 'listen', 'order'];
  return Array.from({ length: count }, (_, i) => {
    const kind = kinds[i % 4];
    const common = { id: `pl.${id}.${i + 1}`, unit: id, kind, skill: '技能', explain: '解释' };
    if (kind === 'order') return { ...common, cn: '我们不是伦敦人。', tiles: ['from', 'not', 'we', 'London', 'are'], answers: ['We are not from London.'] };
    if (kind === 'listen') return { ...common, speak: 'They are here.', options: ['他们在这里。', '我在这里。', '你在这里。', '她在这里。'], answer: '他们在这里。' };
    return { ...common, stem: 'Tom ___ here.', cn: '汤姆在。', options: ['are', 'am', 'is', 'be'], answer: 'is' };
  });
}

const write = (name, value) => fs.writeFileSync(path.join(CONTENT_DIR, name), JSON.stringify(value));

// 写出内容目录；units 的顺序就是路径顺序。catalog 由 build:path 生成，这里按 §4.3 的格式拼一份
function setContent(units, { disabledAudio = [], sources = [{ from: 'original', items: 1, licenses: [] }] } = {}) {
  for (const name of fs.readdirSync(CONTENT_DIR)) fs.rmSync(path.join(CONTENT_DIR, name));
  const sections = [];
  const seenWords = new Set();
  const seenPhrases = new Set();
  const placement = {};
  const repeated = (keys, seen) => {
    const out = keys.filter((key) => seen.has(key));
    keys.forEach((key) => seen.add(key));
    return out;
  };
  for (const unit of units) {
    const { file } = unit;
    let section = sections.find((item) => item.id === unit.section);
    if (!section) {
      section = { id: unit.section, cefr: unit.cefr, levelTitle: '入门', title: `阶段 ${unit.section}`, goal: '目标', units: [] };
      sections.push(section);
    }
    const grammar = unit.kind === 'core' ? unit.grammar : null;
    section.units.push({
      id: file.id, kind: unit.kind, practiceOf: unit.practiceOf, title: file.title, lessons: 4, challenge: true,
      grammar: grammar ? grammar.points.map(({ id, title }) => ({ id, title })) : [],
      stories: unit.stories.map(({ id, title, titleCn }) => ({ id, title, titleCn })),
      reviewWords: repeated(file.words.map((item) => item.word), seenWords),
      reviewPhrases: repeated(file.phrases.map((item) => item.en), seenPhrases),
      external: file.sentences.filter((item) => item.source.from !== 'original').length,
    });
    write(`unit-${file.id}.json`, file);
    write(`alt-${file.id}.json`, { format: 1, unit: file.id, altCn: { [file.sentences[0].id]: ['绝不下发的译文'] } });
    if (grammar) write(`grammar-${file.id}.json`, grammar);
    unit.stories.forEach((story, i) => write(`story-${file.id}-${i + 1}.json`, story));
    if (unit.placement) (placement[unit.cefr.toLowerCase()] ||= []).push(...placementQuestions(file.id, unit.placement));
  }
  for (const [cefr, questions] of Object.entries(placement)) write(`placement-${cefr}.json`, { format: 1, cefr: cefr.toUpperCase(), questions });
  write('catalog.json', { format: 1, stats: { units: units.length, words: seenWords.size, phrases: seenPhrases.size }, sections, sources });
  write('sources.json', {
    format: 1,
    sources: [
      { id: 'original', name: '本项目自编', url: null, notice: '' },
      { id: 'tatoeba', name: 'Tatoeba', url: 'https://tatoeba.org', notice: '说明' },
    ],
    disabledAudio,
  });
  content.reload();
}

const IDS = ['greetings-intro', 'family-people', 'everyday-objects', 'daily-routine'];
const [U1, U2, U3, U4] = IDS;
const standardUnits = () => IDS.map((id, i) => makeUnit(id, { section: i < 2 ? 'a1-1' : 'a1-2' }));
const sentenceOf = (unit, id) => unit.file.sentences.find((item) => item.id.endsWith(id));

// ---------- 请求和作答 ----------

let base = '';
async function request(url, body) {
  const res = await fetch(`${base}/api${url}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.ok(!text.includes('绝不下发的译文') && !text.includes('altCn'), `响应里出现了 altCn：${url}`);
  return { status: res.status, body: JSON.parse(text) };
}
async function get(url) {
  const res = await request(url);
  assert.strictEqual(res.status, 200, `${url} → ${JSON.stringify(res.body)}`);
  return res.body;
}
async function post(url, body) {
  const res = await request(url, body);
  assert.strictEqual(res.status, 200, `${url} → ${JSON.stringify(res.body)}`);
  return res.body;
}
async function rejects(url, status, error, body) {
  assert.deepStrictEqual(await request(url, body), { status, body: { error } });
}

const file = (name) => profile.file(name);
const readRecord = (name) => (fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : null);
const seed = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
const runs = () => (readRecord('path.json') || { runs: [] }).runs;

function rightAnswer(question) {
  if (question.kind === 'match') return { wrong: [] };
  return question.answers ? question.answers[0] : question.answer;
}
const answersFor = (questions, wrongIds = []) =>
  questions.map((question) => ({
    id: question.id,
    response: !wrongIds.includes(question.id) ? rightAnswer(question) : question.kind === 'match' ? { wrong: [question.pairs[0].key] } : 'xxx',
  }));

let clock = 0;
let idCounter = 0;
const nextId = () => `client-id-${++idCounter}`;

/** 取题并提交；wrong(questions) 返回要答错的题目 id */
async function play(ref, wrong = () => [], extra = {}) {
  const lesson = await get(`/path/lesson/${ref}`);
  const body = {
    ref, durationSec: 60, answers: answersFor(lesson.questions, wrong(lesson.questions)),
    clientId: nextId(), clientTs: T0 + ++clock * 60000, ...extra,
  };
  return { lesson, body, result: await post('/path/submit', body) };
}

// 直接写记录，免得每个用例都把前面的关做一遍
function seedRuns(entries, placements = []) {
  seed('path.json', {
    runs: entries.map((entry, i) => ({ id: `seed-run-${pad(i)}`, ts: T0 + i * 1000, correct: 15, total: 15, durationSec: 60, wrong: [], review: [], ...entry })),
    placements,
  });
}
const allLessons = (id, extra = {}) => [1, 2, 3, 4].map((n) => ({ ref: `${id}.l${n}`, ...extra }));
const reviewsIn = (lesson) => lesson.questions.filter((question) => question.review);
const statuses = async () => {
  const { sections } = await get('/path/overview');
  const out = {};
  for (const section of sections) for (const unit of (await get(`/path/section/${section.id}`)).units) out[unit.id] = unit.status;
  return out;
};
const byKind = (questions, kind) => questions.find((question) => question.kind === kind && question.unitType !== 'word');
const correctOf = async (ref, id, response, more = {}) =>
  (await post('/path/submit', { ref, answers: [{ id, response, ...more }] })).correct === 1;

// ---------- 没有内容 ----------

test('没有内容：overview、sources 返回空结果，其余 404，不报错', async () => {
  for (const name of fs.readdirSync(CONTENT_DIR)) fs.rmSync(path.join(CONTENT_DIR, name));
  content.reload();
  const overview = await get('/path/overview');
  assert.deepStrictEqual(overview, {
    sections: [], currentSection: null, current: null,
    placement: { available: false, taken: false, lastAt: null, sectionId: null },
    totals: { units: 0, doneUnits: 0, lessons: 0, doneLessons: 0, words: 0, phrases: 0 },
  });
  assert.deepStrictEqual(await get('/path/sources'), { sources: [], units: [] });
  await rejects('/path/placement', 404, '定级测试还没有准备好');
  await rejects(`/path/lesson/${U1}.l1`, 404, `关卡不存在：${U1}.l1`);
  await rejects('/path/submit', 404, `关卡不存在：${U1}.l1`, { ref: `${U1}.l1`, answers: [] });
  assert.strictEqual(readRecord('path.json'), null);
});

// ---------- 内容读不出来 ----------

const contentPath = (name) => path.join(CONTENT_DIR, name);
// 三种读不出来的情况：文件不在、只写了一半、内容不是预期的结构
const BREAKS = {
  缺失: (name) => fs.rmSync(contentPath(name)),
  写了一半: (name) => fs.writeFileSync(contentPath(name), fs.readFileSync(contentPath(name), 'utf8').slice(0, 40)),
  结构不对: (name) => fs.writeFileSync(contentPath(name), '[]'),
};

/** 静音 console.error 跑 fn，返回这期间的日志 */
async function quietly(fn) {
  const { error } = console;
  const lines = [];
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.error = error;
  }
  return lines;
}

/** 弄坏一个内容文件跑 fn，再恢复；不清缓存，和线上改文件时一样 */
async function whileBroken(name, how, fn) {
  const saved = fs.readFileSync(contentPath(name), 'utf8');
  content.reload();
  BREAKS[how](name);
  try {
    return await quietly(fn);
  } finally {
    fs.writeFileSync(contentPath(name), saved);
  }
}
const fails = async (url, body) => {
  const res = await request(url, body);
  assert.strictEqual(res.status, 500, `${url} → ${res.status} ${JSON.stringify(res.body)}`);
};

test('内容读不出来：提交返回 500 且不写记录，修好后不用重启就能提交', async () => {
  const answers = [{ id: `${U1}.l1.s01:cloze`, response: 'likes' }];
  const cases = [
    [`unit-${U1}.json`, { ref: `${U1}.l1`, answers }],
    [`unit-${U1}.json`, { ref: `${U2}.l1`, answers: [{ id: `${U2}.l1.s01:cloze`, response: 'likes' }, ...answers] }], // 坏的是复习题所在的单元
    [`story-${U1}-1.json`, { ref: `${U1}.st1`, answers: [{ id: `${U1}.st1.c1`, response: 'x' }] }],
    [`grammar-${U1}.json`, { ref: `${U1}.g1`, answers: [{ id: `${U1}.g1.q1`, response: 'x' }] }],
    ['catalog.json', { ref: `${U1}.l1`, answers }],
  ];
  for (const [name, input] of cases) {
    for (const how of Object.keys(BREAKS)) {
      if (name === 'catalog.json' && how === '缺失') continue; // 等于还没有内容，见上面的用例
      const body = { ...input, clientId: nextId() };
      const before = runs().length;
      await whileBroken(name, how, () => fails('/path/submit', body));
      assert.strictEqual(runs().length, before, `${name} ${how}`);
      assert.strictEqual((await post('/path/submit', body)).total, input.answers.length, `${name} ${how}，修好后`);
    }
  }
});

test('定级题读不出来：提交返回 500，地图照常显示，修好后恢复', async () => {
  placementContent(2);
  const [{ id, questions }] = (await get('/path/placement')).sections;
  const name = 'placement-a1.json';
  for (const how of Object.keys(BREAKS)) {
    const body = { rounds: [{ sectionId: id, answers: answersFor(questions) }], clientId: nextId() };
    await whileBroken(name, how, async () => {
      await fails('/path/placement/submit', body);
      assert.strictEqual((await get('/path/overview')).placement.available, false);
    });
    assert.strictEqual((await post('/path/placement/submit', body)).correct, 4, how);
    assert.strictEqual((await get('/path/overview')).placement.available, true, how);
  }
});

test('catalog.json 后来才出现：不用重启就能看到', async () => {
  const saved = fs.readFileSync(contentPath('catalog.json'), 'utf8');
  fs.rmSync(contentPath('catalog.json'));
  content.reload();
  assert.deepStrictEqual((await get('/path/overview')).sections, []);
  fs.writeFileSync(contentPath('catalog.json'), saved);
  assert.strictEqual((await get('/path/overview')).totals.units, 4);
});

test('内容读不出来：不在内容目录里留副本；一个旧单元坏了，其他关仍能打开', async () => {
  seedRuns([...allLessons(U1), ...allLessons(U2)]);
  const before = fs.readdirSync(CONTENT_DIR).sort();
  await whileBroken(`unit-${U1}.json`, '写了一半', async () => {
    for (let i = 0; i < 3; i++) await fails(`/path/unit/${U1}`);
    const reviews = reviewsIn(await get(`/path/lesson/${U3}.l1`));
    assert.deepStrictEqual(reviews.map((question) => question.unitId), [U2, U2]);
    assert.deepStrictEqual(fs.readdirSync(CONTENT_DIR).sort(), before);
  });
});

// ---------- 出题 ----------

test('题序：由认出到自己写，词汇题在第 1、4、9、12 题', async () => {
  const order = ['choose_cn', 'listen', 'cloze', 'order', 'build', 'dictation'];
  for (let level = 1; level <= 4; level++) {
    const { questions } = await get(`/path/lesson/${U1}.l${level}`);
    assert.strictEqual(questions.length, 14);
    assert.strictEqual(questions[0].id, `${U1}.l${level}:match:w`);
    for (const i of [3, 8]) assert.strictEqual(questions[i].unitType, 'word', `第 ${i + 1} 题`);
    assert.strictEqual(questions[11].id, `${U1}.l${level}:match:p`);
    const sentences = questions.filter((question) => question.kind !== 'match' && question.unitType !== 'word');
    const expected = Object.entries(USE[level]).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).flatMap(([kind, n]) => Array(n).fill(kind));
    assert.deepStrictEqual(sentences.map((question) => question.kind), expected);
    assert.strictEqual(new Set(sentences.map((question) => question.id.split(':')[0])).size, 10);
  }
});

test('下发格式：选项含答案且不重复，词块齐全，不带来源', async () => {
  for (const level of [1, 2, 3, 4]) {
    const { questions } = await get(`/path/lesson/${U1}.l${level}`);
    for (const question of questions) {
      assert.ok(!('source' in question));
      if (question.options) {
        assert.strictEqual(new Set(question.options).size, 4, question.id);
        assert.ok(question.options.includes(question.answer), question.id);
      }
      if (question.kind === 'order') assert.strictEqual(question.tiles.length, 5);
      if (question.kind === 'build') assert.strictEqual(question.tiles.length, 7);
      if (question.kind === 'match') {
        assert.ok(question.pairs.length >= 4 && question.pairs.length <= 6, question.id);
        assert.strictEqual(new Set(question.pairs.map((pair) => pair.cn)).size, question.pairs.length);
      }
    }
  }
});

test('关前卡片：语法卡只在第 1 关，新词在前、复习的词在后', async () => {
  const units = standardUnits();
  units[1].file.words[0] = { ...units[0].file.words[0], level: 1 };
  setContent(units);
  const first = await get(`/path/lesson/${U2}.l1`);
  assert.deepStrictEqual(first.grammarCard, [`${U2} 的语法要点`]);
  assert.deepStrictEqual(first.words.map((word) => word.isNew), [true, true, true, true, true, false]);
  assert.deepStrictEqual(Object.keys(first.words[0]), ['word', 'pos', 'cn', 'isNew']);
  assert.deepStrictEqual((await get(`/path/lesson/${U2}.l2`)).grammarCard, []);
  // 调换单元顺序后标记跟着变
  setContent([units[1], units[0], units[2], units[3]]);
  assert.ok((await get(`/path/lesson/${U2}.l1`)).words.every((word) => word.isNew));
  assert.strictEqual((await get(`/path/lesson/${U1}.l1`)).words.filter((word) => !word.isNew).length, 1);
});

test('挑战关：先听写后整句输入，没有词卡和复习题', async () => {
  seedRuns(allLessons(U2));
  const lesson = await get(`/path/lesson/${U1}.ch`);
  assert.strictEqual(lesson.kind, 'challenge');
  assert.deepStrictEqual([lesson.words, lesson.phrases, lesson.grammarCard], [[], [], []]);
  assert.deepStrictEqual(lesson.questions.map((question) => question.kind), [...Array(6).fill('dictation'), ...Array(6).fill('type_en')]);
  assert.strictEqual(reviewsIn(lesson).length, 0);
});

test('干扰译文不包含 avoid 里的句子，两个方向都排除', async () => {
  const units = standardUnits();
  const [first, second, third] = units[0].file.sentences;
  first.avoid = [second.id];
  third.avoid = [first.id];
  setContent(units);
  for (let i = 0; i < 40; i++) {
    const question = (await get(`/path/lesson/${U1}.l1`)).questions.find((item) => item.id === `${first.id}:choose_cn`);
    assert.ok(!question.options.includes(second.cn) && !question.options.includes(third.cn));
  }
});

test('任一句子题 id 都能单独还原', async () => {
  for (const id of [`${U3}.l1.s01`, `${U4}.l4.s10`]) {
    for (const kind of ['choose_cn', 'listen', 'cloze', 'order', 'build', 'dictation', 'type_en']) {
      content.reload();
      const question = content.resolveQuestion(`${id}:${kind}`);
      assert.strictEqual(question.sentence.id, id);
      assert.strictEqual(question.kind, kind);
    }
  }
  for (const bad of ['', ':', `${U1}.l1.s99:build`, `${U1}.l1.s01:nope`, '../../x:build', `${U1}.l1:listen:nope`, null, 5]) {
    assert.strictEqual(content.resolveQuestion(bad), null, String(bad));
  }
});

// ---------- 判分 ----------

function specialUnits() {
  const units = standardUnits();
  const set = (id, fields) => Object.assign(sentenceOf(units[0], id), { altEn: [], ...fields });
  set('l3.s08', { en: "I'm here, Mr. Green.", cn: '我在这儿，格林先生。', tiles: ["I'm", 'here', 'Mr.', 'Green'], cloze: undefined });
  set('l3.s09', { en: 'My favourite colour is grey.', cn: '我最喜欢灰色。', tiles: ['my', 'favourite', 'colour', 'is', 'grey'], cloze: undefined });
  set('l3.s10', { en: "Tom's book is O.K.", cn: '汤姆的书还行。', tiles: ["Tom's", 'book', 'is', 'O.K'], cloze: undefined });
  set('l4.s05', {
    en: 'Is Mr. Green tired? No, he is not.', cn: '格林先生累吗？不，他不累。', use: 'build', ch: 'dictation',
    altEn: ["Is Mr. Green tired? No, he isn't."], tiles: ['is', 'Mr.', 'Green', 'tired', 'no', 'he', 'is', 'not'], extraTiles: ['she'],
    cloze: { stem: 'Is Mr. Green tired? ___, he is not.', answer: 'No', distractors: ['Yes', 'Not', 'Hi'] },
  });
  return units;
}

test('选择类要完全相同，拼句忽略大小写、标点、弯撇号', async () => {
  setContent(specialUnits());
  const id = `${U1}.l1.s01`;
  const { cn } = specialUnits()[0].file.sentences[0];
  const sentence = content.getSentence(id);
  assert.ok(cn);
  assert.ok(await correctOf(`${U1}.l1`, `${id}:choose_cn`, sentence.cn));
  assert.ok(!(await correctOf(`${U1}.l1`, `${id}:choose_cn`, `${sentence.cn} `)));
  assert.ok(await correctOf(`${U1}.l1`, `${id}:listen`, sentence.cn));
  assert.ok(await correctOf(`${U1}.l1`, `${id}:cloze`, 'likes'));
  assert.ok(!(await correctOf(`${U1}.l1`, `${id}:cloze`, 'like')));
  assert.ok(await correctOf(`${U1}.l1`, `${id}:order`, sentence.en.toUpperCase().replace('.', '')));
  assert.ok(await correctOf(`${U1}.l1`, `${id}:build`, sentence.altEn[0]));
  assert.ok(!(await correctOf(`${U1}.l1`, `${id}:build`, 'Kim likes')));
  assert.ok(await correctOf(`${U1}.l3`, `${U1}.l3.s08:build`, 'i’m here mr green'));
  assert.ok(await correctOf(`${U1}.l3`, `${U1}.l3.s10:build`, "tom's book is ok"));
});

test('听写不展开缩写，接受美式拼写；整句输入展开缩写，override 只对它有效', async () => {
  setContent(specialUnits());
  const say = (id, response, more) => correctOf(`${U1}.l3`, `${U1}.l3.${id}:dictation`, response, more);
  assert.ok(await say('s08', "i'm here mr green"));
  assert.ok(!(await say('s08', 'I am here, Mr. Green.')));
  assert.ok(!(await say('s08', 'I am here, Mr. Green.', { override: true })));
  assert.ok(await say('s09', 'My favorite color is gray'));
  assert.ok(await say('s09', 'My favourite colour is grey'));
  const type = (id, response, more) => correctOf(`${U1}.ch`, `${U1}.l3.${id}:type_en`, response, more);
  assert.ok(await type('s08', 'I am here, Mr Green'));
  assert.ok(!(await type('s10', 'Tom is book is OK')));
  assert.ok(await type('s10', 'My own way to say it', { override: true }));
});

test('配对题看 wrong 是否为空，格式不对算错', async () => {
  const id = `${U1}.l1:match:w`;
  assert.ok(await correctOf(`${U1}.l1`, id, { wrong: [] }));
  for (const response of [{ wrong: ['x'] }, { wrong: [5] }, {}, 'x', null]) assert.ok(!(await correctOf(`${U1}.l1`, id, response)));
});

test('两句的条目：分行下发，Mr. 不切开，不出听写和整句输入', async () => {
  const units = specialUnits();
  setContent(units);
  const id = `${U1}.l4.s05`;
  const inLesson = async (use) => {
    sentenceOf(units[0], 'l4.s05').use = use;
    setContent(units);
    return (await get(`/path/lesson/${U1}.l4`)).questions.find((question) => question.id.startsWith(id));
  };
  const build = await inLesson('build');
  assert.strictEqual(build.kind, 'build');
  assert.strictEqual(build.sentences, 2);
  assert.strictEqual(build.en, 'Is Mr. Green tired?\nNo, he is not.');
  assert.strictEqual((await inLesson('cloze')).stem, 'Is Mr. Green tired?\n___, he is not.');
  assert.strictEqual((await inLesson('choose_cn')).en, build.en);
  assert.strictEqual((await inLesson('dictation')).kind, 'order');
  assert.strictEqual((await inLesson('type_en')).kind, 'order');
  assert.ok(!(await get(`/path/lesson/${U1}.ch`)).questions.some((question) => question.id.startsWith(id)));
  for (const response of [build.en, 'is mr green tired no he is not', 'Is Mr. Green tired? No, he is not.']) {
    assert.ok(await correctOf(`${U1}.l4`, `${id}:build`, response), response);
  }
});

// ---------- 提交 ----------

test('提交一关：成绩、星级、错词、下一步，错词进 words.json 和 srs.json', async () => {
  const { lesson, result } = await play(`${U1}.l1`, (questions) => [`${U1}.l1:match:w`, byKind(questions, 'order').id]);
  const pair = lesson.questions[0].pairs[0];
  const word = lesson.words[0]; // 句子的 reviewWords 也是本关第一个词
  assert.deepStrictEqual(result, {
    ok: true, duplicate: false, ref: `${U1}.l1`, correct: 12, total: 14, accuracy: 86, stars: 2, firstTime: true,
    wrong: [`${U1}.l1:match:w`, byKind(lesson.questions, 'order').id],
    review: { correct: 0, total: 0 },
    reviewWords: [{ word: word.word, cn: word.cn }],
    next: { type: 'lesson', ref: `${U1}.l2`, title: '第 2 关 · 掌握句型' },
  });
  assert.strictEqual(pair.key, word.word);
  assert.strictEqual(readRecord('words.json').states[pair.key].level, 1);
  assert.strictEqual(readRecord('words.json').extras[pair.key].cn, word.cn); // 夹具里的词不在词库
  assert.deepStrictEqual(Object.keys(readRecord('srs.json').items), [`w:${pair.key}`]);
  assert.strictEqual((await get('/srs/due')).questions[0].id, `w:${pair.key}`);
  const [run] = runs();
  assert.strictEqual(run.durationSec, 60);
  assert.strictEqual(run.ts, T0 + clock * 60000);
});

test('错词：srs 为 false 的不收，已在学的等级不动', async () => {
  const [unit] = standardUnits();
  setContent([unit]);
  const [first, second, , , , last] = unit.file.words;
  seed('words.json', { states: { [first.word]: { level: 3, correct: 5, wrong: 0, ts: 1 } }, extras: {} });
  const result = await post('/path/submit', {
    ref: `${U1}.l1`, answers: [{ id: `${U1}.l1:match:w`, response: { wrong: [first.word, second.word, last.word, 'unknown'] } }],
  });
  assert.deepStrictEqual(result.reviewWords.map((item) => item.word), [first.word, second.word]);
  assert.deepStrictEqual(readRecord('words.json').states[first.word], { level: 3, correct: 5, wrong: 0, ts: 1 });
});

test('错误请求：400 和 404 的说明与设计一致，不写记录', async () => {
  const url = '/path/submit';
  await rejects(url, 400, '缺少 ref', {});
  await rejects(url, 400, '缺少 ref', { ref: 5, answers: [] });
  await rejects(url, 400, 'answers 必须是数组', { ref: `${U1}.l1` });
  await rejects(url, 400, '没有可识别的作答', { ref: `${U1}.l1`, answers: [null, 5, { id: 'x' }, { id: `${U1}.l1.s99:build`, response: 'a' }] });
  await rejects(url, 404, '关卡不存在：nope.l1', { ref: 'nope.l1', answers: [] });
  await rejects(url, 404, `关卡不存在：${U1}.l5`, { ref: `${U1}.l5`, answers: [] });
  await rejects('/path/section/zz-9', 404, '阶段不存在：zz-9');
  await rejects('/path/unit/nope', 404, '单元不存在：nope');
  await rejects('/path/lesson/nope.l1', 404, '关卡不存在：nope.l1');
  await rejects('/path/story/nope.st1', 404, '故事不存在：nope.st1');
  await rejects('/path/grammar/nope', 404, '这个单元还没有语法讲解');
  await rejects('/path/sources?unit=nope', 404, '单元不存在：nope');
  await rejects(`/path/unit/${encodeURIComponent('../catalog')}`, 404, '单元不存在：../catalog');
  assert.strictEqual(readRecord('path.json'), null);
});

test('不认识的题忽略；同一题只算第一次作答；最多 60 个作答', async () => {
  const { questions } = await get(`/path/lesson/${U1}.l1`);
  const good = answersFor(questions);
  const result = await post('/path/submit', {
    ref: `${U1}.l1`, answers: [...good, { id: good[0].id, response: { wrong: ['a'] } }, { id: 'gone.l1.s01:build', response: 'x' }, { id: `${U1}.l2.s01:cloze`, response: 'likes' }],
  });
  assert.deepStrictEqual([result.correct, result.total], [14, 14]);
  const padded = [...Array(60).fill({ id: 'x', response: '' }), ...good];
  await rejects('/path/submit', 400, '没有可识别的作答', { ref: `${U1}.l1`, answers: padded });
});

test('重复提交：只有一条记录，响应相同，今日次数不翻倍；中间改内容也相同', async () => {
  const { body, result } = await play(`${U1}.l1`, (questions) => [questions[0].id, byKind(questions, 'cloze').id], { clientTs: Date.now() });
  const before = (await get('/plan/overview')).todayCount;
  assert.strictEqual(before, 14);
  assert.deepStrictEqual(await post('/path/submit', body), { ...result, duplicate: true });
  const units = standardUnits();
  setContent(units); // 新夹具的词和句子都不同
  assert.deepStrictEqual(await post('/path/submit', body), { ...result, duplicate: true });
  assert.strictEqual(runs().length, 1);
  assert.strictEqual((await get('/plan/overview')).todayCount, before);
});

test('clientId 格式不对时由服务端生成 id，不去重', async () => {
  const answers = [{ id: `${U1}.l1:match:w`, response: { wrong: [] } }];
  for (let i = 0; i < 2; i++) await post('/path/submit', { ref: `${U1}.l1`, answers, clientId: 'x' });
  assert.strictEqual(new Set(runs().map((run) => run.id)).size, 2);
});

test('写 path.json 失败返回 500，重试后单词和复习队列没有重复', async () => {
  const { questions } = await get(`/path/lesson/${U1}.l1`);
  const body = { ref: `${U1}.l1`, answers: answersFor(questions, [questions[0].id]), clientId: nextId(), clientTs: T0 };
  const { renameSync } = fs;
  const { error } = console;
  fs.renameSync = (from, to) => {
    if (to.endsWith('path.json')) throw new Error('磁盘已满');
    return renameSync(from, to);
  };
  console.error = () => {};
  try {
    await rejects('/path/submit', 500, '闯关处理失败：磁盘已满', body);
  } finally {
    fs.renameSync = renameSync;
    console.error = error;
  }
  const saved = [readRecord('words.json'), readRecord('srs.json')];
  assert.strictEqual(Object.keys(saved[1].items).length, 1);
  assert.strictEqual((await post('/path/submit', body)).duplicate, false);
  assert.deepStrictEqual([readRecord('words.json'), readRecord('srs.json')], saved);
  assert.strictEqual(runs().length, 1);
});

test('path.json 结构不对：提交返回 500，三个文件都不动；读取仍可用', async () => {
  placementContent(2);
  const unitId = content.getCatalog().units[0].id;
  const [{ id, questions }] = (await get('/path/placement')).sections;
  const run = { id: 'old-run-1', ts: T0, ref: `${unitId}.l1`, correct: 9, total: 10, wrong: [], review: [] };
  const damaged = [{ runs: { 0: run }, placements: [] }, { runs: [run], placements: { a: 1 } }, { runs: null, placements: [] }, [run]];
  for (const value of damaged) {
    seed('path.json', value);
    await get('/path/overview');
    await quietly(async () => {
      await fails('/path/submit', { ref: `${unitId}.l1`, answers: [{ id: `${unitId}.l1:match:w`, response: { wrong: [] } }], clientId: nextId() });
      await fails('/path/placement/submit', { rounds: [{ sectionId: id, answers: answersFor(questions) }], clientId: nextId() });
    });
    assert.deepStrictEqual(readRecord('path.json'), value);
  }
  setContent(standardUnits());
  await quietly(() => fails('/path/submit', { ref: `${U1}.l1`, answers: [{ id: `${U1}.l1.s01:cloze`, response: 'x' }] }));
  assert.deepStrictEqual([readRecord('words.json'), readRecord('srs.json')], [null, null]);
});

test('空作答（看答案、不会）按答错计入 total 和 wrong，不当成无效作答', async () => {
  const story = await get(`/path/story/${U1}.st1`);
  const ids = story.checks.map((check) => check.id);
  const result = await post('/path/submit', { ref: `${U1}.st1`, answers: ids.map((id) => ({ id, response: '' })) });
  assert.deepStrictEqual([result.correct, result.total, result.wrong], [0, 3, ids]);
  assert.deepStrictEqual(runs()[0].wrong, ids);

  const { questions } = await get(`/path/lesson/${U1}.l3`);
  const lesson = await post('/path/submit', { ref: `${U1}.l3`, answers: questions.map(({ id }) => ({ id, response: '' })) });
  assert.deepStrictEqual([lesson.correct, lesson.total, lesson.wrong.length], [0, 14, 14]);

  placementContent(2);
  const rounds = (await get('/path/placement')).sections.map((section) => ({
    sectionId: section.id, answers: section.questions.map(({ id }) => ({ id, response: '' })),
  }));
  const placed = await post('/path/placement/submit', { rounds });
  assert.deepStrictEqual([placed.correct, placed.total, placed.section.id], [0, 8, sectionId(0)]);
  assert.ok(placed.rounds.every((round) => round.total === 4 && !round.passed));
});

// ---------- 题单 ----------

test('题单：取题后又做了别的关、服务重启，再提交仍按原题单判分', async () => {
  seedRuns(allLessons(U1));
  const { questions } = await get(`/path/lesson/${U2}.l1`);
  const reviews = questions.filter((question) => question.review).map((question) => question.id);
  assert.strictEqual(reviews.length, 2);
  await play(`${U1}.l1`);
  await play(`${U1}.l2`);
  const server = await startServer(true);
  try {
    const result = await post('/path/submit', { ref: `${U2}.l1`, answers: answersFor(questions, [reviews[0]]), clientTs: T0 + DAY });
    assert.deepStrictEqual([result.correct, result.total, result.wrong], [15, 16, [reviews[0]]]);
    assert.deepStrictEqual(result.review, { correct: 1, total: 2 });
  } finally {
    server.stop();
  }
  assert.deepStrictEqual(runs().pop().review, reviews);
});

test('其他单元的题最多接受 2 道；挑战关不接受其他单元的题', async () => {
  const foreign = [1, 2, 3].map((n) => ({ id: `${U1}.l1.s0${n}:cloze`, response: 'likes' }));
  const result = await post('/path/submit', { ref: `${U2}.l1`, answers: [...foreign, { id: `${U2}.l1:match:w`, response: { wrong: [] } }] });
  assert.deepStrictEqual([result.total, result.review.total], [3, 2]);
  await rejects('/path/submit', 400, '没有可识别的作答', { ref: `${U2}.ch`, answers: [{ id: `${U1}.l2.s01:dictation`, response: 'x' }] });
});

// ---------- 旧句复习 ----------

test('复习题：第一个单元没有；第二个单元先考答错的，排在同题型最前，本关新句一句不少', async () => {
  const { result } = await play(`${U1}.l1`, (questions) => [byKind(questions, 'cloze').id, byKind(questions, 'order').id]);
  assert.strictEqual(reviewsIn(await get(`/path/lesson/${U1}.l2`)).length, 0);
  const lesson = await get(`/path/lesson/${U2}.l1`);
  assert.strictEqual(lesson.questions.length, 16);
  assert.deepStrictEqual(reviewsIn(lesson).map((question) => question.id), result.wrong);
  assert.ok(reviewsIn(lesson).every((question) => question.unitId === U1));
  for (const kind of ['cloze', 'order']) assert.strictEqual(byKind(lesson.questions, kind).review, true);
  const own = lesson.questions.filter((question) => question.id.startsWith(`${U2}.l1.s`));
  assert.strictEqual(own.length, 10);
  for (const i of [3, 8]) assert.strictEqual(lesson.questions[i].unitType, 'word');
  assert.strictEqual(lesson.questions[11].id, `${U2}.l1:match:p`);
});

test('复习题：答对后不再优先，仍然错的继续优先；记录不变时两次选出的相同', async () => {
  const { result } = await play(`${U1}.l1`, (questions) => [byKind(questions, 'cloze').id, byKind(questions, 'order').id]);
  const [first, second] = result.wrong;
  await play(`${U2}.l1`, () => [second]);
  const ids = reviewsIn(await get(`/path/lesson/${U2}.l2`)).map((question) => question.id);
  assert.ok(!ids.some((id) => id.startsWith(first.split(':')[0])));
  assert.ok(ids.includes(second));
  assert.deepStrictEqual(reviewsIn(await get(`/path/lesson/${U2}.l2`)).map((question) => question.id), ids);
});

test('复习题：错得最早的在前，尽量来自两个单元', async () => {
  seedRuns([
    { ref: `${U1}.l1`, wrong: [`${U1}.l1.s05:cloze`, `${U1}.l1.s06:cloze`] },
    { ref: `${U2}.l1`, wrong: [`${U2}.l1.s04:cloze`] },
    { ref: `${U3}.l1`, wrong: [`${U3}.l1.s04:cloze`] },
  ]);
  const pick = async (ref) => reviewsIn(await get(`/path/lesson/${ref}`)).map((question) => question.id).sort();
  assert.deepStrictEqual(await pick(`${U4}.l1`), [`${U2}.l1.s04:cloze`, `${U1}.l1.s05:cloze`].sort());
  assert.deepStrictEqual(await pick(`${U1}.l1`), [`${U3}.l1.s04:cloze`, `${U2}.l1.s04:cloze`].sort());
});

test('复习题：没错过的先考最久没练的，优先用拼句；全练过一遍后轮到下一关', async () => {
  seedRuns([...allLessons(U1), ...allLessons(U2)]);
  const ids = () => get(`/path/lesson/${U3}.l1`).then((lesson) => reviewsIn(lesson).map((question) => question.id).sort());
  assert.deepStrictEqual(await ids(), [`${U2}.l1.s01:build`, `${U1}.l1.s01:build`]);
  const review = [`${U1}.l1.s01:build`, `${U2}.l1.s01:build`];
  seedRuns([...allLessons(U1), ...allLessons(U2), { ref: `${U3}.l1`, review }]);
  assert.deepStrictEqual(await ids(), [`${U2}.l1.s02:build`, `${U1}.l1.s02:build`]);
  const whole = Array.from({ length: 10 }, (_, i) => `${U1}.l1.s${pad(i + 1)}:build`);
  seedRuns([...allLessons(U1), { ref: `${U2}.l1`, review: whole }]);
  assert.ok((await ids()).includes(`${U1}.l2.s01:build`));
});

test('复习题：挑战关里答对也算答对，不在挑战关里的句子不受影响', async () => {
  const wrong = [`${U1}.l2.s01:choose_cn`, `${U1}.l2.s09:build`]; // s01 进挑战关，s09 不进
  seedRuns([...allLessons(U1), { ref: `${U1}.l2`, wrong }, { ref: `${U1}.ch` }]);
  const ids = reviewsIn(await get(`/path/lesson/${U2}.l1`)).map((question) => question.id);
  assert.ok(ids.includes(wrong[1]) && !ids.some((id) => id.startsWith(`${U1}.l2.s01`)));
  seedRuns([...allLessons(U1), { ref: `${U1}.ch`, wrong: [`${U1}.l2.s03:type_en`] }]);
  assert.ok(reviewsIn(await get(`/path/lesson/${U2}.l1`)).some((question) => question.kind === 'type_en'));
});

test('复习题：挑战关只交了一部分时，没作答的旧错句仍算答错', async () => {
  const wrong = [`${U1}.l2.s01:choose_cn`, `${U1}.l3.s01:listen`]; // 两句都进挑战关
  const before = [...allLessons(U1), { ref: `${U1}.l2`, wrong: [wrong[0]] }, { ref: `${U1}.l3`, wrong: [wrong[1]] }];
  const picked = async () => reviewsIn(await get(`/path/lesson/${U2}.l1`)).map((question) => question.id).filter((id) => wrong.includes(id));
  const { questions } = await get(`/path/lesson/${U1}.ch`);
  const submit = (list) => post('/path/submit', { ref: `${U1}.ch`, answers: answersFor(list), clientId: nextId(), clientTs: T0 + DAY });

  seedRuns(before);
  assert.deepStrictEqual((await picked()).sort(), wrong);
  const partial = await submit(questions.filter((question) => !question.id.startsWith(`${U1}.l3.s01`)).slice(0, 5));
  assert.deepStrictEqual(await picked(), [wrong[1]]);
  assert.ok(!('answered' in partial));
  const run = runs().pop();
  assert.ok(run.answered.includes('l2.s01') && run.answered.length === 5);
  assert.ok(JSON.stringify(run.answered).length < 60, '字段要小');

  // 交全了不存这个字段，两句都算答对
  seedRuns(before);
  await submit(questions);
  assert.ok(!('answered' in runs().pop()));
  assert.deepStrictEqual(await picked(), []);

  // 旧记录没有这个字段：题数不够整关时不当成答对，够了就算；字段格式不对时按没有处理
  for (const answered of [undefined, 'x']) {
    seedRuns([...before, { ref: `${U1}.ch`, correct: 5, total: 5, answered }]);
    assert.deepStrictEqual((await picked()).sort(), wrong);
    seedRuns([...before, { ref: `${U1}.ch`, correct: 12, total: 12, answered }]);
    assert.deepStrictEqual(await picked(), []);
  }
});

test('复习题：最久没练的，挑战关里没作答的句子不算练过', async () => {
  // U1 只有第 2 关有记录，所以按顺序轮到的第一句是 l2.s01；它在挑战关里没作答
  const answered = ['l2.s02'];
  const review = Array.from({ length: 8 }, (_, i) => `${U1}.l2.s${pad(i + 3)}:build`);
  const first = async (extra) => {
    seedRuns([{ ref: `${U1}.l2` }, { ref: `${U3}.l1`, review }, { ref: `${U1}.ch`, correct: 1, total: 1, ...extra }]);
    return reviewsIn(await get(`/path/lesson/${U2}.l1`)).map((question) => question.id.split(':')[0]).filter((id) => id.startsWith(U1));
  };
  assert.ok((await first({ answered })).includes(`${U1}.l2.s01`));
  assert.ok(!(await first({ answered: ['l2.s01', 'l2.s02'] })).includes(`${U1}.l2.s01`));
});

test('复习题：只算挑战关里真正出过的题，每种题型前 6 句', async () => {
  const units = standardUnits();
  const extra = sentenceOf(units[0], 'l4.s09'); // 前面已有 6 句听写，这句排不进去
  Object.assign(extra, { ch: 'dictation' });
  setContent(units);
  assert.ok(!(await get(`/path/lesson/${U1}.ch`)).questions.some((question) => question.id.startsWith(extra.id)));
  seedRuns([...allLessons(U1), { ref: `${U1}.l4`, wrong: [`${extra.id}:build`] }, { ref: `${U1}.ch` }]);
  assert.ok(reviewsIn(await get(`/path/lesson/${U2}.l1`)).some((question) => question.id === `${extra.id}:build`));
});

test('复习题：做过很多挑战关后，再次取题不用重新打开单元文件', async () => {
  const units = Array.from({ length: 60 }, (_, i) => makeUnit(`many-${letters(100 + i)}`));
  setContent(units);
  const last = units[units.length - 1].file.id;
  seedRuns(units.slice(0, -1).flatMap(({ file: { id } }) => [
    ...allLessons(id), { ref: `${id}.l2`, wrong: [`${id}.l2.s01:choose_cn`] }, { ref: `${id}.ch` },
  ]));
  const { readFileSync } = fs;
  const opened = async () => {
    let count = 0;
    fs.readFileSync = (name, ...args) => {
      if (path.basename(String(name)).startsWith('unit-')) count++;
      return readFileSync(name, ...args);
    };
    try {
      await get(`/path/lesson/${last}.l1`);
    } finally {
      fs.readFileSync = readFileSync;
    }
    return count;
  };
  assert.ok((await opened()) >= 59); // 第一次要逐个看
  const again = await opened();
  assert.ok(again <= 3, `又打开了 ${again} 个单元文件`);
  content.reload();
  assert.ok((await opened()) >= 59, '重载后要重新看');
});

test('复习题：定级跳过的单元不出现；候选不足时有几道出几道', async () => {
  seedRuns([], [{ id: 'placement-1', ts: T0, sectionId: 'a1-2', skipped: [U1, U2], correct: 4, total: 4 }]);
  assert.strictEqual(reviewsIn(await get(`/path/lesson/${U3}.l1`)).length, 0);
  const units = standardUnits();
  units[0].file.sentences = units[0].file.sentences.filter((item) => item.level !== 1 || item.id.endsWith('s01'));
  setContent(units);
  seedRuns([{ ref: `${U1}.l1` }]);
  const lesson = await get(`/path/lesson/${U2}.l1`);
  assert.strictEqual(reviewsIn(lesson).length, 1);
  assert.strictEqual(lesson.questions.length, 15);
});

test('一边先错另一边后对：按时间先后算，和记录在文件里的顺序无关', async () => {
  const id = `${U1}.l1.s05:cloze`;
  const wrongRun = (ts) => ({ id: 'device-a-1', ref: `${U1}.l1`, ts, wrong: [id] });
  const rightRun = (ts) => ({ id: 'device-b-1', ref: `${U1}.l1`, ts });
  const reviewed = async (entries) => {
    seedRuns(entries);
    return reviewsIn(await get(`/path/lesson/${U2}.l1`)).some((question) => question.id === id);
  };
  assert.strictEqual(await reviewed([wrongRun(T0), rightRun(T0 + 1)]), false);
  assert.strictEqual(await reviewed([rightRun(T0 + 1), wrongRun(T0)]), false);
  assert.strictEqual(await reviewed([rightRun(T0), wrongRun(T0 + 1)]), true);
  assert.strictEqual(await reviewed([wrongRun(T0 + 1), rightRun(T0)]), true);
});

test('旧记录没有 wrong、review，或整条格式不对，都不报错也不丢', async () => {
  seed('path.json', { runs: [{ id: 'old-run-1', ts: T0, ref: `${U1}.l1`, correct: 9, total: 10 }, null, { id: 'x' }, { ref: 'gone-unit.l1', ts: T0, wrong: 'x' }] });
  assert.strictEqual((await get('/path/overview')).totals.doneLessons, 1);
  assert.strictEqual(reviewsIn(await get(`/path/lesson/${U2}.l1`)).length, 2);
  await get('/plan/overview');
  await get('/badges');
  await play(`${U1}.l2`);
  assert.strictEqual(runs().length, 5);
});

// ---------- 当前位置 ----------

test('地图：六种状态、星级和当前关', async () => {
  const empty = await get('/path/overview');
  assert.deepStrictEqual(empty.current, { ref: `${U1}.l1`, unitId: U1, unitTitle: `单元 ${U1}`, title: '第 1 关 · 认识新词' });
  assert.deepStrictEqual(empty.sections.map((section) => section.status), ['current', 'locked']);
  seedRuns([...allLessons(U1), { ref: `${U1}.l1`, correct: 5 }, { ref: `${U1}.st1` }, { ref: `${U1}.ch` }, { ref: `${U2}.l1`, correct: 11 }]);
  const overview = await get('/path/overview');
  assert.deepStrictEqual(overview.currentSection.units, [
    { id: U1, no: 1, kind: 'core', title: `单元 ${U1}`, status: 'done', doneLessons: 4, lessons: 4, stars: 12, challengeDone: true, storiesDone: 1, stories: 2 },
    { id: U2, no: 2, kind: 'core', title: `单元 ${U2}`, status: 'current', doneLessons: 1, lessons: 4, stars: 2, challengeDone: false, storiesDone: 0, stories: 2 },
  ]);
  assert.strictEqual(overview.current.ref, `${U2}.l2`);
  assert.deepStrictEqual(overview.totals, { units: 4, doneUnits: 1, lessons: 16, doneLessons: 5, words: 96, phrases: 48 });
  assert.deepStrictEqual(await get('/path/section/a1-1'), overview.currentSection);
  seedRuns(IDS.flatMap((id) => allLessons(id)));
  const finished = await get('/path/overview');
  assert.deepStrictEqual([finished.current, finished.currentSection.id], [null, 'a1-2']);
  assert.ok(finished.sections.every((section) => section.status === 'done' && section.doneUnits === 2));
});

test('单元节点：故事在第 2、4 关后，逐个解锁', async () => {
  seedRuns([{ ref: `${U1}.l1`, correct: 14 }, { ref: `${U1}.l2` }, { ref: `${U1}.g1` }]);
  const unit = await get(`/path/unit/${U1}`);
  assert.deepStrictEqual(unit.nodes.map((node) => [node.ref.slice(U1.length + 1), node.status]), [
    ['l1', 'done'], ['l2', 'done'], ['st1', 'open'], ['l3', 'current'], ['l4', 'locked'], ['st2', 'locked'], ['ch', 'locked'],
  ]);
  assert.deepStrictEqual(unit.nodes[0], { type: 'lesson', ref: `${U1}.l1`, title: '第 1 关 · 认识新词', status: 'done', stars: 3, best: 93, plays: 1 });
  assert.deepStrictEqual(unit.nodes[2], { type: 'story', ref: `${U1}.st1`, title: 'Story 1', titleCn: '故事1', status: 'open', plays: 0 });
  assert.deepStrictEqual(unit.grammarPoints, [{ id: `${U1}.g1`, title: `${U1} 要点`, done: true }]);
  assert.ok((await get(`/path/unit/${U3}`)).nodes.every((node) => node.status === 'locked'));
});

test('next：关、故事、下一单元依次衔接；没有故事时直接下一关；挑战和语法为 null', async () => {
  const next = async (ref) => ((await play(ref)).result.next || {}).ref;
  const submit = (ref, id) => post('/path/submit', { ref, answers: [{ id, response: 'x' }], clientTs: T0 + ++clock * 60000 });
  assert.strictEqual(await next(`${U1}.l1`), `${U1}.l2`);
  assert.strictEqual(await next(`${U1}.l2`), `${U1}.st1`);
  assert.strictEqual((await submit(`${U1}.st1`, `${U1}.st1.c1`)).next.ref, `${U1}.l3`);
  assert.strictEqual(await next(`${U1}.l3`), `${U1}.l4`);
  assert.strictEqual(await next(`${U1}.l4`), `${U1}.st2`);
  assert.strictEqual((await submit(`${U1}.st2`, `${U1}.st2.c1`)).next.ref, `${U2}.l1`);
  assert.strictEqual(await next(`${U1}.ch`), undefined);
  assert.strictEqual((await submit(`${U1}.g1`, `${U1}.g1.q1`)).next, null);
  const units = standardUnits();
  units[1].stories = [];
  setContent(units);
  assert.strictEqual(await next(`${U2}.l2`), `${U2}.l3`);
});

test('中间插入单元、调换顺序：已完成的仍完成，当前位置不倒退；没有文件的单元不出现', async () => {
  seedRuns([...allLessons(U1), { ref: `${U2}.l1` }]);
  const units = standardUnits();
  const added = makeUnit('where-from');
  setContent([units[0], added, ...units.slice(1)]);
  assert.deepStrictEqual(await statuses(), { [U1]: 'done', 'where-from': 'open', [U2]: 'current', [U3]: 'locked', [U4]: 'locked' });
  assert.strictEqual((await get('/path/overview')).current.ref, `${U2}.l2`);
  setContent([units[1], units[0], units[2], units[3]]);
  assert.strictEqual((await statuses())[U1], 'done');
  assert.strictEqual((await get('/path/overview')).current.ref, `${U2}.l2`);
  // index.json 列了、但没有进 catalog 的单元
  write('index.json', { format: 1, levels: [{ cefr: 'A1', title: '入门', sections: [{ id: 'a1-1', units: [{ id: 'not-online', kind: 'core' }] }] }], retired: [] });
  content.reload();
  await rejects('/path/unit/not-online', 404, '单元不存在：not-online');
  assert.ok(!('not-online' in (await statuses())));
});

test('换掉一关里的全部句子：完成、星级、当前位置不变，旧的 wrong 被忽略', async () => {
  const units = standardUnits();
  setContent(units);
  seedRuns([{ ref: `${U1}.l1`, correct: 14, wrong: [`${U1}.l1.s05:cloze`] }]);
  const before = await get('/path/overview');
  units[0].file.sentences = units[0].file.sentences.map((item) => (item.level === 1 ? { ...item, id: item.id.replace(/s(\d+)$/, (_, n) => `s${Number(n) + 20}`) } : item));
  setContent(units);
  assert.deepStrictEqual(await get('/path/overview'), before);
  const ids = reviewsIn(await get(`/path/lesson/${U2}.l1`)).map((question) => question.id);
  assert.deepStrictEqual(ids, [`${U1}.l1.s21:build`, `${U1}.l1.s22:build`]);
});

test('巩固单元：首次正确率 84% 进主线，85% 可选；重做不改变；语法用核心单元的', async () => {
  const units = standardUnits();
  const practice = makeUnit('greet-again', { kind: 'practice', practiceOf: [U1] });
  practice.stories = [];
  setContent([units[0], practice, ...units.slice(1)]);
  const statusWith = async (correct, more = []) => {
    seedRuns([...allLessons(U1, { correct, total: 100 }), ...more]);
    return { status: (await statuses())['greet-again'], current: (await get('/path/overview')).current.unitId };
  };
  assert.deepStrictEqual(await statusWith(84), { status: 'current', current: 'greet-again' });
  assert.deepStrictEqual(await statusWith(85), { status: 'optional', current: U2 });
  assert.deepStrictEqual(await statusWith(84, allLessons(U1, { correct: 100, total: 100 })), { status: 'current', current: 'greet-again' });
  assert.deepStrictEqual(await statusWith(85, allLessons(U1, { correct: 0, total: 100 })), { status: 'optional', current: U2 });
  // 可选的开始做了，做完之前算在主线上
  assert.deepStrictEqual(await statusWith(100, [{ ref: 'greet-again.l1' }]), { status: 'current', current: 'greet-again' });
  seedRuns(allLessons(U1));
  const detail = await get('/path/unit/greet-again');
  assert.ok(detail.nodes.every((node) => node.status === 'open'));
  assert.strictEqual(detail.grammarPoints[0].id, `${U1}.g1`);
  const grammar = await get('/path/grammar/greet-again');
  assert.deepStrictEqual([grammar.unit, grammar.points[0].id], ['greet-again', `${U1}.g1`]);
  // 可选没做的不影响阶段完成
  seedRuns([...allLessons(U1), ...allLessons(U2)]);
  assert.deepStrictEqual((await get('/path/overview')).sections[0].status, 'done');
});

// ---------- 语法和故事 ----------

test('语法：小题带 kind，提交后标为完成，不给星', async () => {
  const { points } = await get(`/path/grammar/${U1}`);
  assert.ok(points[0].quiz.every((quiz) => quiz.kind === 'cloze' && quiz.options.includes(quiz.answer)));
  const result = await post('/path/submit', { ref: `${U1}.g1`, answers: answersFor(points[0].quiz, [`${U1}.g1.q2`]) });
  assert.deepStrictEqual([result.correct, result.total, result.stars, result.next], [1, 2, 0, null]);
  assert.strictEqual((await get('/path/overview')).totals.doneLessons, 0);
  assert.strictEqual((await get(`/path/unit/${U1}`)).grammarPoints[0].done, true);
});

test('语法索引：没有记录时列出全部要点、没有薄弱点；小题成绩取最近一次', async () => {
  const empty = await get('/path/grammar-index');
  const points = empty.groups.flatMap((group) => group.points);
  assert.ok(points.some((point) => point.id === `${U1}.g1` && point.result === null));
  assert.strictEqual(new Set(points.map((point) => point.id)).size, points.length);
  assert.deepStrictEqual([empty.weak, empty.answered], [[], false]);
  seedRuns([{ ref: `${U1}.g1`, correct: 0, total: 2 }, { ref: `${U1}.g1`, correct: 2, total: 2 }]);
  const after = (await get('/path/grammar-index')).groups.flatMap((group) => group.points);
  assert.deepStrictEqual(after.find((point) => point.id === `${U1}.g1`).result, { correct: 2, total: 2 });
});

test('薄弱点：低于 85% 才列出，按正确率从低到高；旧句复习题不算在本单元；重做对了就消失', async () => {
  const weak = async (runs) => {
    seedRuns(runs);
    return (await get('/path/grammar-index')).weak;
  };
  const rows = await weak([
    { ref: `${U1}.l1`, correct: 8, total: 10 }, { ref: `${U2}.l1`, correct: 9, total: 10 }, { ref: `${U2}.l2`, correct: 5, total: 10 },
  ]);
  assert.deepStrictEqual(rows.map((row) => [row.unitId, row.accuracy, row.wrong, row.redo.ref]), [[U2, 70, 6, `${U2}.l2`], [U1, 80, 2, `${U1}.l1`]]);
  assert.strictEqual(rows[1].grammarRef, `${U1}.g1`);
  assert.deepStrictEqual(await weak([{ ref: `${U1}.l1`, correct: 85, total: 100 }]), []);
  assert.deepStrictEqual(await weak([{ ref: `${U1}.l1`, correct: 0, total: 7 }]), []); // 题太少不下结论
  const old = [`${U1}.l1.s01:build`, `${U1}.l1.s02:build`];
  assert.deepStrictEqual(await weak([{ ref: `${U2}.l1`, correct: 10, total: 12, wrong: old, review: old }]), []);
  assert.deepStrictEqual(await weak([{ ref: `${U1}.l1`, correct: 2, total: 10 }, { ref: `${U1}.l1`, correct: 10, total: 10 }]), []);
});

test('故事：词块逐字不变，听力题带 speak，不带来源；三种题都能判', async () => {
  const story = await get(`/path/story/${U1}.st1`);
  assert.ok(!('source' in story) && !('format' in story));
  const [choice, order, listen] = story.checks;
  assert.strictEqual(choice.options.length, 3);
  assert.deepStrictEqual(order.tiles.slice().sort(), ['Are', 'Hill?', 'Sam', 'you']);
  assert.strictEqual(order.hideLine, 2);
  assert.strictEqual(listen.speak, 'Yes, I am. Hello!');
  assert.strictEqual(listen.answer, story.lines[listen.hideLine - 1].cn);
  assert.strictEqual(story.keywords.length, 1);
  const submit = (answers) => post('/path/submit', { ref: `${U1}.st1`, answers });
  const right = await submit([{ id: choice.id, response: 'At the station' }, { id: order.id, response: 'are you sam hill' }, { id: listen.id, response: listen.answer }]);
  assert.deepStrictEqual([right.correct, right.total, right.stars], [3, 3, 0]);
  assert.strictEqual((await submit([{ id: order.id, response: 'Sam Hill? Are you' }])).correct, 0);
});

// ---------- 定级 ----------

const sectionId = (i) => `stage-${letters(100 + i)}`;
function placementContent(count) {
  const cefrs = ['A1', 'A2', 'B1', 'B2'];
  const unit = makeUnit(U1); // 单元内容不参与定级，共用一份能省时间
  setContent(Array.from({ length: count }, (_, i) => ({
    ...unit, file: { ...unit.file, id: `unit-${letters(100 + i)}` }, stories: [], section: sectionId(i), cefr: cefrs[Math.floor((i * 4) / count)], placement: 8,
  })));
}
// 按页面的二分过程走一遍；ability：前多少个阶段是会的
async function takePlacement(ability) {
  const { sections, rounds: limit, startIndex } = await get('/path/placement');
  const rounds = [];
  let low = 0;
  let high = sections.length - 1;
  let at = startIndex;
  while (low <= high) {
    const { id, questions } = sections[at];
    const position = content.getSection(id).index;
    const passed = position < ability;
    rounds.push({ sectionId: id, answers: answersFor(questions, passed ? [questions[0].id] : questions.slice(0, 2).map((question) => question.id)) });
    if (passed) low = at + 1;
    else high = at - 1;
    at = Math.floor((low + high) / 2);
  }
  assert.ok(rounds.length <= limit && limit <= 5, `${rounds.length} 轮，上限 ${limit}`);
  const result = await post('/path/placement/submit', { rounds, clientId: nextId(), clientTs: Date.now() });
  return { result, sections, rounds };
}

test('定级：2、6、24、50 个阶段，全对、全错和中间水平都在 5 轮内结束', async () => {
  for (const count of [2, 6, 24, 50]) {
    placementContent(count);
    for (const ability of [0, 1, Math.floor(count / 2), count]) {
      fs.rmSync(file('path.json'), { force: true });
      const { result, sections } = await takePlacement(ability);
      assert.ok(sections.length <= 24);
      assert.deepStrictEqual([sections[0].id, sections[sections.length - 1].id], [sectionId(0), sectionId(count - 1)]);
      if (ability === count) {
        assert.deepStrictEqual([result.section, result.current, result.skippedUnits], [null, null, count]);
        continue;
      }
      const placed = content.getSection(result.section.id).index;
      assert.ok(placed <= ability, `${count} 个阶段，会 ${ability} 个，定到第 ${placed + 1} 个`);
      if (count <= 24) assert.strictEqual(placed, ability);
      assert.strictEqual(result.skippedUnits, placed);
      assert.strictEqual(result.current.unitId, `unit-${letters(100 + placed)}`);
    }
  }
});

test('定级题：每轮 2 填空 1 听力 1 连词；定级点少于 2 个时不可用', async () => {
  placementContent(6);
  const body = await get('/path/placement');
  assert.deepStrictEqual([body.rounds, body.startIndex], [3, 2]);
  for (const { questions } of body.sections) assert.deepStrictEqual(questions.map((question) => question.kind), ['cloze', 'cloze', 'listen', 'order']);
  assert.strictEqual((await get('/path/overview')).placement.available, true);
  placementContent(1);
  assert.strictEqual((await get('/path/overview')).placement.available, false);
  await rejects('/path/placement', 404, '定级测试还没有准备好');
});

test('定级提交：重复提交返回已存结果；不越过没通过的；错误请求', async () => {
  placementContent(6);
  const round = async (i, passed) => {
    const { questions } = (await get('/path/placement')).sections[i];
    return { sectionId: sectionId(i), answers: answersFor(questions, passed ? [] : questions.map((question) => question.id)) };
  };
  const url = '/path/placement/submit';
  const body = { rounds: [await round(4, true), await round(1, false)], clientId: nextId(), clientTs: T0 };
  const result = await post(url, body);
  assert.strictEqual(result.section.id, sectionId(1));
  assert.deepStrictEqual(result.rounds[0], { sectionId: sectionId(4), correct: 4, total: 4, passed: true });
  assert.deepStrictEqual(await post(url, body), { ...result, duplicate: true, rounds: [] });
  assert.strictEqual(readRecord('path.json').placements.length, 1);
  await rejects(url, 400, 'rounds 不能为空', { rounds: [] });
  await rejects(url, 400, '阶段不存在：nope', { rounds: [{ sectionId: 'nope', answers: [] }] });
  await rejects(url, 400, '没有可识别的作答', { rounds: [{ sectionId: sectionId(0), answers: [{ id: 'x' }] }] });
});

test('定级后：跳过的单元全部开放；重测更低时从新结果开始，之前跳过的要学但不锁上；做题后以最近的为准', async () => {
  const skipTo = (id, skipped, ts) => ({ id: `placement-${ts}`, ts, sectionId: id, skipped, correct: 4, total: 4 });
  seedRuns([], [skipTo('a1-2', [U1, U2], T0)]);
  assert.deepStrictEqual(await statuses(), { [U1]: 'skipped', [U2]: 'skipped', [U3]: 'current', [U4]: 'locked' });
  assert.ok((await get(`/path/unit/${U1}`)).nodes.every((node) => node.status === 'open'));
  assert.deepStrictEqual((await get('/path/overview')).placement, { available: false, taken: true, lastAt: T0, sectionId: 'a1-2' });
  seedRuns([], [skipTo('a1-2', [U1, U2], T0), skipTo('a1-1', [], T0 + 1)]);
  assert.deepStrictEqual(await statuses(), { [U1]: 'current', [U2]: 'open', [U3]: 'locked', [U4]: 'locked' });
  // 后来插到定级阶段之前的单元不会变成必学；全部通过后新上线的单元照常要学
  seedRuns([], [skipTo('a1-2', [U1, U2], T0)]);
  setContent([makeUnit('where-from'), ...standardUnits()]);
  assert.strictEqual((await statuses())['where-from'], 'skipped');
  seedRuns([], [skipTo(null, IDS, T0)]);
  setContent([...standardUnits(), makeUnit('new-higher', { section: 'a2-1' })]);
  assert.strictEqual((await get('/path/overview')).current.unitId, 'new-higher');
  // 全部通过后，在前面补进来的单元也算跳过，不会把人拉回最低级
  setContent([makeUnit('where-from'), ...standardUnits(), makeUnit('new-higher', { section: 'a2-1' })]);
  assert.strictEqual((await statuses())['where-from'], 'skipped');
  assert.strictEqual((await get('/path/overview')).current.unitId, 'new-higher');
});

test('定级后回头做跳过的单元：主线不动，原来的单元不会锁上', async () => {
  const placed = (sectionId, skipped, ts = T0) => [{ id: `placement-${ts}`, ts, sectionId, skipped, correct: 4, total: 4 }];
  const at = async () => ({ ref: ((await get('/path/overview')).current || {}).ref, ...(await statuses()) });
  const skippedTwo = placed('a1-2', [U1, U2]);
  // 还没开始主线就回头做
  seedRuns([{ ref: `${U1}.l1`, ts: T0 + 5 }], skippedTwo);
  assert.deepStrictEqual(await at(), { ref: `${U3}.l1`, [U1]: 'skipped', [U2]: 'skipped', [U3]: 'current', [U4]: 'locked' });
  // 主线做到第 4 个单元后回头，把跳过的单元做完也一样
  const onMain = [...allLessons(U3), { ref: `${U4}.l1` }];
  seedRuns([...onMain, ...allLessons(U1)].map((run, i) => ({ ...run, ts: T0 + 5 + i })), skippedTwo);
  assert.deepStrictEqual(await at(), { ref: `${U4}.l2`, [U1]: 'done', [U2]: 'skipped', [U3]: 'done', [U4]: 'current' });
  // 提交响应里的下一步：单元内接着做，做完后回到主线
  seedRuns([1, 2, 3].map((n) => ({ ref: `${U2}.l${n}`, ts: T0 + n })), skippedTwo);
  const { result } = await play(`${U2}.l4`, () => [], { clientTs: T0 + DAY });
  assert.strictEqual(result.next.ref, `${U2}.st2`);
  assert.strictEqual((await at()).ref, `${U3}.l1`);
  // 全部通过后回头做，新上线的单元仍是当前单元
  setContent([...standardUnits(), makeUnit('new-higher', { section: 'a2-1' })]);
  seedRuns([{ ref: `${U1}.l1`, ts: T0 + 5 }], placed(null, IDS));
  assert.strictEqual((await at()).ref, 'new-higher.l1');
});

test('没定过级，或做题比定级晚且在起点之后：仍以最近做的单元为准', async () => {
  const current = async () => (await get('/path/overview')).current.ref;
  seedRuns([...allLessons(U1), { ref: `${U2}.l1` }, { ref: `${U1}.l1` }]);
  assert.strictEqual(await current(), `${U2}.l2`);
  seedRuns([{ ref: `${U3}.l1` }, { ref: `${U2}.l1` }]);
  assert.strictEqual(await current(), `${U2}.l2`);
  const placement = [{ id: 'placement-1', ts: T0, sectionId: 'a1-2', skipped: [U1, U2], correct: 4, total: 4 }];
  seedRuns([{ ref: `${U3}.l1`, ts: T0 + 5 }, { ref: `${U4}.l1`, ts: T0 + 6 }], placement);
  assert.strictEqual(await current(), `${U4}.l2`);
  seedRuns([{ ref: `${U4}.l1`, ts: T0 - 5 }], placement); // 定级更晚
  assert.strictEqual(await current(), `${U3}.l1`);
});

// ---------- 来源和录音 ----------

const human = (dir, id) => ({
  kind: 'human', file: `${dir}/tatoeba-${id}.mp3`, text: '', from: 'tatoeba', id, author: `录音者${id}`,
  license: dir === 'by' ? 'CC-BY-4.0' : 'CC-BY-NC-ND-3.0', url: 'https://tatoeba.org/en/user/profile/x', sha256: 'x', gain: -2.5,
});
const synth = { kind: 'synth', file: 'synth/greetings-intro.l1.s01-9b1c22aa.mp3', text: '', license: 'original', engine: 'x', sha256: 'x', gain: 0 };
function externalUnits() {
  const units = standardUnits();
  const part = (id, author, changes = []) => ({ id, author, license: 'CC-BY-2.0-FR', url: `https://tatoeba.org/en/sentences/show/${id}`, changes, original: '原文' });
  const [first, second, third] = units[0].file.sentences;
  first.source = { from: 'tatoeba', en: part('1', '甲'), cn: part('2', '乙', ['繁转简']) };
  first.audio = [human('nc-nd', '1'), synth];
  second.source = { from: 'tatoeba', en: part('3', '丙'), cn: null };
  second.audio = [human('nc-nd', '3')];
  third.audio = [human('by', '5'), { ...human('by', '6'), file: 'by/../../../x.mp3' }];
  return units;
}
const SOURCES = [
  { from: 'original', items: 158, licenses: [] },
  { from: 'tatoeba', items: 2, licenses: [{ id: 'CC-BY-2.0-FR', part: 'text', items: 2 }, { id: 'CC-BY-NC-ND-3.0', part: 'audio', items: 2 }] },
];

test('来源：总览带授权名称和链接；单元列出两位作者和改动，自编译文为 null', async () => {
  setContent(externalUnits(), { sources: SOURCES });
  const overview = await get('/path/sources');
  assert.deepStrictEqual(overview.sources[1], {
    id: 'tatoeba', name: 'Tatoeba', url: 'https://tatoeba.org', notice: '说明', items: 2,
    licenses: [
      { id: 'CC-BY-2.0-FR', name: 'CC BY 2.0 FR', url: 'https://creativecommons.org/licenses/by/2.0/fr/', part: 'text', items: 2 },
      { id: 'CC-BY-NC-ND-3.0', name: 'CC BY-NC-ND 3.0', url: 'https://creativecommons.org/licenses/by-nc-nd/3.0/', part: 'audio', items: 2 },
    ],
  });
  assert.deepStrictEqual(overview.units, [{ id: U1, title: `单元 ${U1}`, external: 2 }]);
  const { unit, items } = await get(`/path/sources?unit=${U1}`);
  assert.strictEqual(unit, U1);
  assert.strictEqual(items.length, 3);
  assert.deepStrictEqual([items[0].en.author, items[0].cn.author, items[0].cn.changes], ['甲', '乙', ['繁转简']]);
  assert.strictEqual(items[0].audio.length, 1); // 合成音不用署名
  assert.strictEqual(items[1].cn, null);
  assert.deepStrictEqual([items[2].en.from, items[2].audio.length], ['original', 1]); // 自编句子配了外部录音
  assert.deepStrictEqual((await get(`/path/sources?unit=${U2}`)).items, []);
});

test('录音：按优先顺序下发，路径不合规的丢弃；停用后换下一个，没有就不带，进度不变', async () => {
  seedRuns([{ ref: `${U1}.l1` }]);
  const audioOf = async () => {
    const { questions } = await get(`/path/lesson/${U1}.l1`);
    return [1, 2, 3, 4].map((n) => questions.find((question) => question.id.startsWith(`${U1}.l1.s0${n}:`)).audio);
  };
  const synthOut = { url: `/audio/path/${synth.file}`, gain: 0 };
  const by = [{ url: '/audio/path/by/tatoeba-5.mp3', gain: -2.5 }];
  const units = externalUnits();
  setContent(units, { sources: SOURCES });
  const before = await get('/path/overview');
  assert.deepStrictEqual(await audioOf(), [
    [{ url: '/audio/path/nc-nd/tatoeba-1.mp3', gain: -2.5 }, synthOut], [{ url: '/audio/path/nc-nd/tatoeba-3.mp3', gain: -2.5 }], by, undefined,
  ]);
  setContent(units, { sources: SOURCES, disabledAudio: ['nc-nd'] });
  assert.deepStrictEqual(await audioOf(), [[synthOut], undefined, by, undefined]);
  assert.deepStrictEqual(await get('/path/overview'), before);
  assert.deepStrictEqual((await get('/path/sources')).sources[1].licenses.map((item) => item.part), ['text']);
  assert.deepStrictEqual((await get(`/path/sources?unit=${U1}`)).items.map((item) => item.audio.length), [0, 0, 1]);
});

test('sources.json 读不出来：不下发任何录音，题目照常；修好后恢复，停用的仍停用', async () => {
  const units = externalUnits();
  setContent(units, { sources: SOURCES, disabledAudio: ['nc-nd'] });
  const urls = async () => (await get(`/path/lesson/${U1}.l1`)).questions.flatMap((question) => question.audio || []).map((item) => item.url);
  const enabled = await urls();
  assert.deepStrictEqual(enabled.slice().sort(), [`/audio/path/by/tatoeba-5.mp3`, `/audio/path/${synth.file}`]);
  const damaged = { ...BREAKS, 没有停用列表: (name) => write(name, { format: 1, sources: [] }) };
  for (const how of Object.keys(damaged)) {
    const saved = fs.readFileSync(contentPath('sources.json'), 'utf8');
    content.reload();
    damaged[how]('sources.json');
    const logs = await quietly(async () => {
      assert.deepStrictEqual(await urls(), [], how);
      assert.strictEqual((await get(`/path/lesson/${U1}.l1`)).questions.length, 14);
      assert.ok((await get(`/path/sources?unit=${U1}`)).items.every((item) => !item.audio.length));
    });
    assert.strictEqual(logs.length, 1, logs.join('\n')); // 同样的错误只记一次
    await quietly(() => fails('/path/sources'));
    fs.writeFileSync(contentPath('sources.json'), saved);
    assert.deepStrictEqual(await urls(), enabled, `${how}，修好后`);
  }
});

// ---------- 每日目标和徽章 ----------

const PLAN_NOTE = '今日目标统计刷题、句型转换、背单词、词汇量测试、听写、情景对话、雅思写作与口语等所有练习次数';

test('没有 path.json 时，每日目标和徽章与原来相同，也不会新建文件', async () => {
  const now = Date.now();
  seed('activity.json', { log: [{ ts: now, correct: true, source: 'words' }, { ts: now - DAY, correct: false, source: 'dictation' }] });
  seed('progress.json', { attempts: [{ ts: now, correct: false, id: 'q' }], wrong: {}, perQuestion: {} });
  const plan = await get('/plan/overview');
  assert.deepStrictEqual([plan.todayCount, plan.todayCorrect, plan.streak, plan.totalDays], [2, 1, 2, 2]);
  assert.deepStrictEqual(plan.todayBySource, { quiz: 1, words: 1 });
  assert.strictEqual(plan.metricNote, PLAN_NOTE);
  const { badges } = await get('/badges');
  assert.strictEqual(badges.find((badge) => badge.key === 'streak3').progress.cur, 2);
  assert.strictEqual(readRecord('path.json'), null);
  seed('path.json', { runs: [], placements: [] });
  assert.deepStrictEqual(await get('/plan/overview'), plan);
  assert.deepStrictEqual((await get('/badges')).badges, badges);
});

test('做一关后今日次数加上题数，连续天数和神射手算上闯关，不计入五项技能', async () => {
  const now = Date.now();
  await play(`${U1}.l1`, (questions) => [questions[0].id], { clientTs: now - DAY });
  await play(`${U1}.l1`, () => [], { clientTs: now });
  await play(`${U1}.l2`, () => [], { clientTs: now });
  const plan = await get('/plan/overview');
  assert.deepStrictEqual([plan.todayCount, plan.todayCorrect, plan.streak], [28, 28, 2]);
  assert.deepStrictEqual(plan.todayLines, [{ source: 'path', label: '闯关', count: 28 }]);
  assert.strictEqual(plan.skillsMet, 0);
  assert.ok(plan.metricNote.includes('闯关'));
  const badge = (await get('/badges')).badges;
  assert.strictEqual(badge.find((item) => item.key === 'streak3').progress.cur, 2);
  assert.strictEqual(badge.find((item) => item.key === 'sharpshooter').earned, true);
  assert.strictEqual(readRecord('activity.json'), null);
});

// ---------- 运行 ----------

// fresh：清掉已加载的 lib/、routes/ 再挂载，相当于服务重启
async function startServer(fresh = false) {
  const root = path.join(__dirname, '..');
  const isApp = (name) => ['lib', 'routes'].some((dir) => name.startsWith(path.join(root, dir) + path.sep));
  const cached = Object.keys(require.cache).filter(isApp).map((name) => [name, require.cache[name]]);
  if (fresh) for (const [name] of cached) delete require.cache[name];
  const app = express();
  app.use(express.json());
  for (const name of ['learning-path', 'plan', 'badges', 'srs']) app.use('/api', require(`../routes/${name}`));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  const previous = base;
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    stop() {
      server.close();
      server.closeAllConnections();
      base = previous;
      if (fresh) for (const [name, module] of cached) require.cache[name] = module;
    },
  };
}

async function main() {
  assert.ok(file('path.json').startsWith(PROFILES_DIR), '必须使用临时档案');
  data.reload();
  const server = await startServer();
  let failed = 0;
  for (const { name, fn } of tests) {
    for (const entry of fs.readdirSync(path.dirname(file('x')))) fs.rmSync(file(entry));
    setContent(standardUnits());
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (e) {
      failed++;
      console.log(`✗ ${name}\n    ${String(e.stack || e).split('\n').slice(0, 30).join('\n    ')}`);
    }
  }
  server.stop();
  console.log(`\n共 ${tests.length} 项：通过 ${tests.length - failed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

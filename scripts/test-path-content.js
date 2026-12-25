'use strict';
// 闯关内容的转换、校验、查重测试：npm run test:path；只测耗时：node scripts/test-path-content.js --perf
// 全部用现编的内容，写在临时目录，不读 data/path，不碰学习档案。
require('./isolate-profiles');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, buildIndex, checkSyllabus, toTiles, splitPrompt, FIRST_UNITS } = require('./build-path-content');
const { validatePath } = require('./validate');
const { audit } = require('./audit-path');
const { validateLight, validateFull } = require('../lib/learning-path-validate');
const derive = require('../lib/learning-path-derive');
const dedupe = require('../lib/learning-path-dedupe');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-path-content-'));
process.on('exit', () => fs.rmSync(ROOT, { recursive: true, force: true }));
let dirCount = 0;
const newDir = () => {
  const dir = path.join(ROOT, `d${dirCount++}`);
  fs.mkdirSync(dir);
  return dir;
};
const clone = (value) => JSON.parse(JSON.stringify(value));
const readJSONFile = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const writeFiles = (dir, files) => Object.entries(files).forEach(([name, value]) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
const readFiles = (dir) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, readJSONFile(dir, name)]));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`❌ ${name}\n${e.stack}`);
    process.exitCode = 1;
  }
}

// ---------- 现编的草稿 ----------
const ADJECTIVES = 'red old new big small warm cold empty heavy quiet clean'.split(' ');
const NOUNS = 'lamp desk chair boat piano cup clock coat basket ladder bottle'.split(' ');
const PLACES = 'river bank hill gate tower bridge station garden forest harbour market'.split(' ');
const VERBS = 'stands waits stays rests sits'.split(' ');

/** 第 n 句：取模 11（质数），任意两句至少差两个词，不会触发查重 */
function sampleSentence(n) {
  const a = n % 11;
  const b = Math.floor(n / 11) % 11;
  const c = Math.floor(n / 121);
  return `the ${ADJECTIVES[a]} ${NOUNS[(a + b + c) % 11]} ${VERBS[c]} near the ${PLACES[(a + 2 * b + 3 * c) % 11]}`;
}
const capital = (text) => `${text[0].toUpperCase()}${text.slice(1)}.`;

function draftUnit(unit, no) {
  const sentences = [];
  for (let i = 0; i < 40; i++) {
    const text = sampleSentence(no * 40 + i);
    const [, adjective, noun] = text.split(' ');
    sentences.push({
      level: Math.floor(i / 10) + 1, en: capital(text), cn: `第${no}组第${i}句`, altEn: [`${capital(text).slice(0, -1)} now.`], altCn: [`另一种${no}之${i}`],
      target: [adjective, noun], blank: { answer: noun, distractors: ['under', 'sings', 'they'] }, extraTiles: ['under', 'they'],
    });
  }
  return {
    unit, title: `单元${no}`, cefr: 'A1', grammar: ['要点'],
    words: NOUNS.slice(0, 10).map((word, i) => ({ word, pos: 'n.', cn: `名词${i}` })),
    phrases: PLACES.slice(0, 5).map((place, i) => ({ en: `near the ${place}`, cn: `短语${i}` })),
    sentences,
  };
}
const draftGrammar = (unit, no) => ({
  unit,
  points: [{
    id: `u0${no}-g1`, title: '要点', explain: '讲解', pattern: '句型',
    examples: [{ en: `Grammar sample number ${no} goes here.`, cn: '例句' }], mistakes: [{ wrong: 'a', right: 'b', why: 'c' }],
    quiz: [{ prompt: 'Dad is at home. ___ is tired.（爸爸在家，他累了。）', options: ['She', 'They', 'He', 'We'], answer: 'He', why: '用 He' }, { prompt: '___ is late.', options: ['He', 'They', 'We'], answer: 'He', why: '单数' }],
    related: ['be动词'],
  }],
});
const draftStory = (unit, no, part) => ({
  id: `s0${no}-${part}`, unit, title: `Zebra Tale ${no}${part}`, titleCn: `斑马故事${no}${part}`, characters: [{ id: 'sam', name: 'Sam Hill' }],
  lines: [
    { speaker: 'narrator', en: `Story ${no}${part} opens with rain tonight.`, cn: `开头${no}${part}` },
    { speaker: 'sam', en: 'Are you Sam Hill?', cn: `你是山姆吗${no}${part}` },
    { speaker: 'sam', en: 'Yes, I am.', cn: '对，我就是。' },
  ].map((line, i) => (i === 1 ? { ...line, en: `Are you Sam${no}${part} Hill?` } : line)),
  checks: [
    { afterLine: 1, type: 'choice', prompt: '问', options: ['a', 'b', 'c'], answer: 'b', why: '因' },
    { afterLine: 2, type: 'order', prompt: '排', options: [`Sam${no}${part}`, 'you', 'Are', 'Hill?'], answer: `Are you Sam${no}${part} Hill?`, why: '因' },
    { afterLine: 3, type: 'listen', prompt: '听', options: ['不，我不是。', '对，我就是。', '对，她是。'], answer: '对，我就是。', why: '因' },
  ],
  keywords: [{ word: 'rain', cn: '雨' }],
});
const draftPlacement = () => ({
  questions: [
    { id: 'pl-u01-1', unit: 1, type: 'choice', prompt: '', en: 'Placement blank ___ goes here.', cn: '提示', options: ['one', 'two', 'three', 'four'], answer: 'one', skill: 's', why: 'w' },
    { id: 'pl-u01-2', unit: 1, type: 'listen', prompt: '', en: 'Placement listening text goes here.', cn: '', options: ['甲', '乙', '丙'], answer: '乙', skill: 's', why: 'w' },
    { id: 'pl-u02-6', unit: 2, type: 'order', prompt: '', en: '', cn: '提示', options: ['from', 'not', 'we', 'London', 'are'], answer: 'We are not from London.', skill: 's', why: 'w' },
  ],
});

/** 首批 10 个单元，第 2 个后面插一个巩固单元 where-from */
function sampleSyllabus() {
  const units = FIRST_UNITS.map((id, i) => ({ id, order: i < 2 ? i + 1 : i + 2, section: 'a1-1', cefr: 'A1', title: id, kind: 'core', draftUnit: i + 1, theme: `场景${i}`, canDo: `能做${i}` }));
  units.push({ id: 'where-from', order: 3, section: 'a1-1', cefr: 'A1', title: '来自哪里', kind: 'practice', practiceOf: ['greetings-intro'] });
  return { sections: [{ id: 'a1-1', cefr: 'A1', title: '阶段', goal: '目标' }], units };
}

function writeDrafts(files = {}) {
  const draftDir = newDir();
  writeFiles(draftDir, {
    'syllabus.json': sampleSyllabus(),
    'unit-01.json': draftUnit(1, 1), 'unit-02.json': draftUnit(2, 2), 'unit-where-from.json': draftUnit('where-from', 3),
    'grammar-01.json': draftGrammar(1, 1), 'grammar-02.json': draftGrammar(2, 2),
    'story-01-1.json': draftStory(1, 1, 1), 'story-01-2.json': draftStory(1, 1, 2), 'story-02-1.json': draftStory(2, 2, 1), 'story-02-2.json': draftStory(2, 2, 2),
    'placement.json': draftPlacement(),
    ...files,
  });
  return draftDir;
}
function convert(files, options = {}) {
  const draftDir = writeDrafts(files);
  const dir = options.dir || newDir();
  const report = run({ dir, draftDir, syllabusFile: path.join(draftDir, 'syllabus.json'), ...options });
  return { dir, draftDir, report, files: readFiles(dir) };
}
const convertError = (files, pattern) => {
  const dir = newDir();
  assert.throws(() => convert(files, { dir }), (e) => pattern.test(e.message) || assert.fail(`报错不符：${e.message}`));
  assert.deepStrictEqual(fs.readdirSync(dir), [], '有错误时不能写文件');
};
const editDraft = (draft, edit) => {
  edit(draft);
  return draft;
};

const BASE = convert();
const G = 'unit-greetings-intro.json';

function testConvert() {
  test('转换结果通过校验', () => {
    assert.deepStrictEqual(validateFull(BASE.dir).errors, []);
    assert.deepStrictEqual(validateLight(BASE.dir).errors, []);
  });
  test('大纲：必填项、首批 id、order', () => {
    assert.deepStrictEqual(checkSyllabus(sampleSyllabus()), []);
    const broken = (edit) => checkSyllabus(editDraft(sampleSyllabus(), edit)).join('\n');
    for (const field of ['kind', 'section', 'cefr', 'title', 'order']) assert.match(broken((s) => { delete s.units[3][field]; }), new RegExp(`缺少 ${field}`));
    assert.match(broken((s) => { delete s.units[10].practiceOf; }), /缺少 practiceOf/);
    assert.match(broken((s) => { delete s.units[0].draftUnit; }), /draftUnit 应为 1/);
    assert.match(broken((s) => { s.units[0].id = 'renamed-unit'; }), /缺少首批单元 greetings-intro/);
  });
  test('index 按 order 排，theme、canDo 带进 catalog，缺了不报错', () => {
    const index = buildIndex(sampleSyllabus(), []);
    assert.deepStrictEqual(index.levels[0].sections[0].units.slice(0, 4).map((u) => u.id), ['greetings-intro', 'family-people', 'where-from', 'everyday-objects']);
    const units = BASE.files['catalog.json'].sections[0].units;
    assert.deepStrictEqual([units[0].theme, units[0].canDo], ['场景0', '能做0']);
    assert.ok(!('theme' in units[2]));
  });
  test('重复运行结果相同，已有文件不覆盖，--force 才覆盖', () => {
    const { dir, draftDir } = convert();
    const syllabusFile = path.join(draftDir, 'syllabus.json');
    assert.deepStrictEqual(run({ dir, draftDir, syllabusFile, force: true }).written, []);
    const unit = readJSONFile(dir, G);
    unit.title = '人工改过';
    writeFiles(dir, { [G]: unit });
    const report = run({ dir, draftDir, syllabusFile });
    assert.ok(report.skipped.includes(G) && report.skipped.includes('index.json'));
    assert.strictEqual(readJSONFile(dir, G).title, '人工改过');
    assert.strictEqual(readJSONFile(dir, 'catalog.json').sections[0].units[0].title, '人工改过');
    run({ dir, draftDir, syllabusFile, force: true });
    assert.strictEqual(readJSONFile(dir, G).title, '单元1');
  });
  test('--only 只转选中的单元，定级题后续按单元补进同一个文件', () => {
    const { dir, draftDir, files } = convert({}, { only: ['01'] });
    assert.deepStrictEqual(Object.keys(files).filter((n) => /^(unit|story|grammar)/.test(n)), ['grammar-greetings-intro.json', 'story-greetings-intro-1.json', 'story-greetings-intro-2.json', G]);
    assert.deepStrictEqual(files['placement-a1.json'].questions.map((q) => q.unit), ['greetings-intro', 'greetings-intro']);
    run({ dir, draftDir, syllabusFile: path.join(draftDir, 'syllabus.json') });
    assert.deepStrictEqual(readFiles(dir), BASE.files);
  });
  test('分词：称谓、缩写、撇号、连字符', () => {
    assert.deepStrictEqual(toTiles(`"Hi," said Mr. Green, at 6 a.m. It's my parents' well-known T-shirt!`), ['Hi', 'said', 'Mr.', 'Green', 'at', '6', 'a.m.', "It's", 'my', "parents'", 'well-known', 'T-shirt']);
    assert.deepStrictEqual(toTiles("He said 'hello'."), ['He', 'said', 'hello']);
  });
  test('单元词块：句首转小写，人名地名和 I 保留，第二句同样处理，重复干扰词去掉', () => {
    const draft = draftUnit(1, 1);
    const set = (i, en, answer, extraTiles) => Object.assign(draft.sentences[i], { en, blank: { answer, distractors: ['under', 'sings', 'they'] }, extraTiles });
    set(0, 'Are you tired? No, I am not.', 'tired', ['is', 'Are', 'is']);
    set(1, 'Kate is here with Mr. Hill.', 'here', ['Are', 'Hill']);
    set(2, "It's near Tom's house.", "Tom's", ['was']);
    const { files, report } = convert({ 'unit-01.json': draft });
    const [a, b, c] = files[G].sentences;
    assert.deepStrictEqual(a.tiles, ['are', 'you', 'tired', 'no', 'I', 'am', 'not']);
    assert.deepStrictEqual(a.extraTiles, ['is']);
    assert.ok(report.warnings.some((w) => /干扰词块 are 和已有词块重复/.test(w)));
    assert.notStrictEqual(a.use, 'dictation');
    assert.strictEqual(a.ch, null);
    assert.deepStrictEqual(b.tiles, ['Kate', 'is', 'here', 'with', 'Mr.', 'Hill']);
    assert.deepStrictEqual(b.extraTiles, ['are'], '干扰词块也转小写，人名保留');
    assert.deepStrictEqual([c.tiles[0], c.cloze.stem], ["it's", "It's near ___ house."]);
  });
  test('填空：找不到、出现多次、词的一部分都报错', () => {
    const withBlank = (en, answer) => ({ 'unit-01.json': editDraft(draftUnit(1, 1), (d) => Object.assign(d.sentences[0], { en, blank: { answer, distractors: ['x', 'y', 'z'] } })) });
    convertError(withBlank('The cat sees the dog.', 'bird'), /出现 0 次/);
    convertError(withBlank('It is the cat and the dog.', 'the'), /出现 2 次/);
    convertError(withBlank("This is Tom's bag.", 'Tom'), /出现 0 次/);
  });
  test('level、srs、reviewWords：第一次用到的关、虚词、词形变化', () => {
    const draft = draftUnit(1, 1);
    draft.words.push({ word: 'go', pos: 'v.', cn: '去' }, { word: 'am', pos: 'v.', cn: '是' }, { word: 'from', pos: 'prep.', cn: '从' });
    draft.phrases.push({ en: 'have a cold', cn: '感冒' });
    Object.assign(draft.sentences[20], { en: 'She goes home because she has a cold.', target: ['goes', 'have a cold', 'from'], blank: null });
    const unit = convert({ 'unit-01.json': draft }).files[G];
    const word = (name) => unit.words.find((w) => w.word === name);
    assert.deepStrictEqual([word('go').level, word('go').srs, word('am').srs, word('from').srs], [3, true, false, false]);
    assert.strictEqual(unit.phrases.at(-1).level, 3);
    const sentence = unit.sentences.find((s) => s.id === 'greetings-intro.l3.s01');
    assert.deepStrictEqual(sentence.reviewWords, ['go']);
    assert.ok(!('cloze' in sentence));
  });
  test('题型按关分配，挑战关两组不重复', () => {
    const { sentences } = BASE.files[G];
    const count = (level) => sentences.filter((s) => s.level === level).reduce((sum, s) => ({ ...sum, [s.use]: (sum[s.use] || 0) + 1 }), {});
    assert.deepStrictEqual(count(1), { order: 4, cloze: 3, choose_cn: 3 });
    assert.deepStrictEqual(count(3), { dictation: 3, build: 2, cloze: 2, listen: 3 });
    for (const kind of ['dictation', 'type_en']) assert.strictEqual(sentences.filter((s) => s.ch === kind && s.level > 1).length, 6);
  });
  test('avoid 和 alt：译文或英文有相同的互相避开', () => {
    const draft = draftUnit(1, 1);
    draft.sentences[1].altCn = [draft.sentences[0].cn];
    draft.sentences[5].altEn = [draft.sentences[7].en];
    const { files } = convert({ 'unit-01.json': draft });
    const avoid = (i) => files[G].sentences[i].avoid.map((id) => id.slice(-3));
    assert.deepStrictEqual([avoid(0), avoid(1), avoid(5), avoid(7), avoid(2)], [['s02'], ['s01'], ['s08'], ['s06'], []]);
    assert.deepStrictEqual(files['alt-greetings-intro.json'].altCn['greetings-intro.l1.s02'], [draft.sentences[0].cn]);
  });
  test('候选句字段转成两位作者的 source 和录音', () => {
    const draft = draftUnit(1, 1);
    Object.assign(draft.sentences[0], {
      enId: 1, cnId: 2, enAuthor: 'A', cnAuthor: 'B', license: 'CC BY 2.0 FR', sourceUrl: 'https://tatoeba.org/en/sentences/show/1', cnSourceUrl: 'https://tatoeba.org/en/sentences/show/2',
      cnChanges: ['繁转简'], cnOriginal: '原文', audio: { id: 9, author: 'C', license: 'CC BY-NC-ND 3.0', attributionUrl: 'https://tatoeba.org/en/user/profile/C' },
    });
    const { files } = convert({ 'unit-01.json': draft });
    const [s] = files[G].sentences;
    assert.deepStrictEqual(s.source, {
      from: 'tatoeba',
      en: { id: '1', author: 'A', license: 'CC-BY-2.0-FR', url: 'https://tatoeba.org/en/sentences/show/1', changes: [] },
      cn: { id: '2', author: 'B', license: 'CC-BY-2.0-FR', url: 'https://tatoeba.org/en/sentences/show/2', changes: ['繁转简'], original: '原文' },
    });
    assert.deepStrictEqual(s.audio, [{ kind: 'human', file: 'nc-nd/tatoeba-9.mp3', text: s.en, from: 'tatoeba', id: '9', author: 'C', license: 'CC-BY-NC-ND-3.0', url: 'https://tatoeba.org/en/user/profile/C' }]);
    const { sources, sections } = files['catalog.json'];
    assert.strictEqual(sections[0].units[0].external, 1);
    assert.deepStrictEqual(sources[1], { from: 'tatoeba', items: 1, licenses: [{ id: 'CC-BY-2.0-FR', part: 'text', items: 1 }, { id: 'CC-BY-NC-ND-3.0', part: 'audio', items: 1 }] });
  });
  test('语法：括号提示拆到 cn，没有时为空', () => {
    assert.deepStrictEqual(splitPrompt('Dad is at home. ___ is tired.（爸爸在家，他累了。）'), { stem: 'Dad is at home. ___ is tired.', cn: '爸爸在家，他累了。' });
    const [a, b] = BASE.files['grammar-greetings-intro.json'].points[0].quiz;
    assert.deepStrictEqual([a.id, a.stem, a.cn, a.explain, b.cn], ['greetings-intro.g1.q1', 'Dad is at home. ___ is tired.', '爸爸在家，他累了。', '用 He', '']);
  });
  test('故事：词块逐字不变，hideLine 正确', () => {
    const { checks, source } = BASE.files['story-greetings-intro-1.json'];
    assert.deepStrictEqual(source, { from: 'original' });
    assert.deepStrictEqual(checks[1].tiles, ['Sam11', 'you', 'Are', 'Hill?']);
    assert.deepStrictEqual([checks[0].hideLine, checks[1].hideLine, checks[2].hideLine], [undefined, 2, 3]);
    const story = editDraft(draftStory(1, 1, 1), (d) => { d.checks[1].options = ['here', 'Not', 'now.']; d.checks[1].answer = 'Not here now.'; });
    assert.ok(!('hideLine' in convert({ 'story-01-1.json': story }).files['story-greetings-intro-1.json'].checks[1]));
  });
  test('定级：三种题型的字段，修正文件按 id 替换', () => {
    const [cloze, listen, order] = BASE.files['placement-a1.json'].questions;
    assert.deepStrictEqual([cloze.id, cloze.kind, cloze.stem], ['pl.greetings-intro.1', 'cloze', 'Placement blank ___ goes here.']);
    assert.ok(listen.speak && !('cn' in listen));
    assert.deepStrictEqual([order.id, order.answers, 'stem' in order], ['pl.family-people.6', ['We are not from London.'], false]);
    const fixed = { ...draftPlacement().questions[1], en: 'A corrected listening text goes here.' };
    assert.strictEqual(convert({ 'placement-fix-01-05.json': [fixed] }).files['placement-a1.json'].questions[1].speak, fixed.en);
    assert.strictEqual(convert({ 'placement-fix-06-10.json': { questions: [fixed] } }).files['placement-a1.json'].questions[1].speak, fixed.en);
    convertError({ 'placement-fix-01-05.json': [{ ...fixed, id: 'pl-u01-99' }] }, /没有这道题/);
    convertError({ 'placement-fix-01-05.json': [fixed], 'placement-fix-06-10.json': [fixed] }, /已经修过/);
  });
  test('复习的词由顺序决定，总数去重；调换顺序后标记随之改变', () => {
    const { stats, sections } = BASE.files['catalog.json'];
    assert.deepStrictEqual([stats.words, stats.phrases, stats.sentences, stats.practice], [10, 5, 120, 1]);
    assert.deepStrictEqual(sections[0].units.map((u) => u.reviewWords.length), [0, 10, 10]);
    const files = clone(BASE.files);
    const { units } = files['index.json'].levels[0].sections[0];
    [units[0], units[1]] = [units[1], units[0]];
    const dir = newDir();
    writeFiles(dir, files);
    run({ dir });
    assert.deepStrictEqual(readJSONFile(dir, 'catalog.json').sections[0].units.map((u) => [u.id, u.reviewWords.length]), [['family-people', 0], ['greetings-intro', 10], ['where-from', 10]]);
  });
  test('上线过的 id 消失时报错，写进 retired 后通过', () => {
    const dir = newDir();
    writeFiles(dir, clone(BASE.files));
    for (const name of ['unit-where-from.json', 'alt-where-from.json']) fs.rmSync(path.join(dir, name));
    assert.throws(() => run({ dir }), /where-from/);
    const index = readJSONFile(dir, 'index.json');
    index.retired = ['where-from'];
    index.levels[0].sections[0].units = index.levels[0].sections[0].units.filter((u) => u.id !== 'where-from');
    writeFiles(dir, { 'index.json': index });
    assert.strictEqual(run({ dir }).catalog.stats.units, 2);
    assert.deepStrictEqual(validateFull(dir).errors, []);
  });
  test('草稿的 unit 和文件名不一致、没有 index 时报错', () => {
    convertError({ 'unit-02.json': draftUnit(1, 2) }, /和文件名不一致/);
    assert.throws(() => run({ dir: newDir() }), /还没有 index.json/);
  });
}

// ---------- 校验：每条错误一个反例 ----------
const TATOEBA = (id) => ({ id, author: '作者', license: 'CC-BY-2.0-FR', url: `https://tatoeba.org/en/sentences/show/${id}`, changes: [] });
const external = () => ({ from: 'tatoeba', en: TATOEBA('1'), cn: TATOEBA('2') });
const humanAudio = (text) => ({ kind: 'human', file: 'nc-nd/tatoeba-1.mp3', text, from: 'tatoeba', id: '1', author: '录音者', license: 'CC-BY-NC-ND-3.0', url: 'https://tatoeba.org/en/user/profile/x', sha256: 'ab', gain: -1 });
const synthAudio = (text) => ({ kind: 'synth', file: 'synth/a-12345678.mp3', text, license: 'original', engine: 'x', sha256: 'ab', gain: 0 });

function validateEdited(edit, { rebuild = false } = {}) {
  const files = clone(BASE.files);
  edit(files);
  const dir = newDir();
  writeFiles(dir, files);
  if (rebuild) run({ dir });
  return { dir, ...validateFull(dir) };
}
function expectError(name, edit, pattern, options) {
  test(`校验报错：${name}`, () => {
    const { errors } = validateEdited(edit, options);
    assert.ok(errors.some((e) => pattern.test(e) && e.startsWith('path')), `没有报出 ${pattern}，实际：\n${errors.slice(0, 5).join('\n')}`);
  });
}
function expectClean(name, edit) {
  test(`校验通过：${name}`, () => assert.deepStrictEqual(validateEdited(edit, { rebuild: true }).errors, []));
}
function expectWarning(name, edit, pattern) {
  test(`只有警告：${name}`, () => {
    const { errors, warnings } = validateEdited(edit, { rebuild: true });
    assert.deepStrictEqual(errors, []);
    assert.ok(warnings.some((w) => pattern.test(w)), warnings.join('\n'));
  });
}

function testValidate() {
  const S = (files) => files[G].sentences[0];
  const units = (files) => files['index.json'].levels[0].sections[0].units;
  const story = (files) => files['story-greetings-intro-1.json'];
  const point = (files) => files['grammar-greetings-intro.json'].points[0];
  const question = (files, i = 0) => files['placement-a1.json'].questions[i];

  // 1 文件名、format、必填、枚举、id
  expectError('文件名不合规则', (f) => { f['Unit_1.json'] = {}; }, /文件名不符合规则/);
  expectError('JSON 损坏', (f) => { f[G] = '{'; }, /读取失败/);
  for (const name of Object.keys(BASE.files)) expectError(`${name} 的 format`, (f) => { f[name].format = 2; }, /format 必须是 1/);
  expectError('单元 id 和文件名不同', (f) => { f[G].id = 'other-unit'; }, /id 和文件名不一致/);
  expectError('缺标题', (f) => { f[G].title = ''; }, /缺少 title/);
  expectError('缺单词释义', (f) => { delete f[G].words[0].cn; }, /缺少 cn/);
  expectError('单词 level', (f) => { f[G].words[0].level = 5; }, /level 必须是 1–4/);
  expectError('单词 srs', (f) => { delete f[G].words[0].srs; }, /srs 必须是/);
  expectError('use 非法', (f) => { S(f).use = 'type_en'; }, /use 非法/);
  expectError('ch 缺失', (f) => { delete S(f).ch; }, /ch 必须是/);
  expectError('句子 id 重复', (f) => { f[G].sentences[1].id = S(f).id; }, /句子 id 重复/);
  expectError('句子 id 和关不符', (f) => { S(f).id = 'greetings-intro.l2.s77'; }, /句子 id 和单元、关卡不符/);
  expectError('句子不是对象', (f) => { f[G].sentences.push(null); }, /每一项都必须是对象/);
  expectError('故事题 id', (f) => { story(f).checks[0].id = 'x'; }, /id 不合规则/);
  expectError('定级题 id 重复', (f) => { question(f, 1).id = question(f).id; }, /id 重复/);
  expectError('没有 sources.json', (f) => { delete f['sources.json']; }, /sources.json: 文件不存在/);
  expectError('disabledAudio 写错', (f) => { f['sources.json'].disabledAudio = ['ncnd']; }, /没有这个分组/);
  // 2 index
  expectError('单元列两次', (f) => { units(f).push(units(f)[0]); }, /出现两次/);
  expectError('单元没列进 index', (f) => { units(f).splice(0, 1); }, /没有列进 index.json/);
  expectError('cefr 不一致', (f) => { f[G].cefr = 'A2'; }, /cefr 是 A2/);
  expectError('practiceOf 为空', (f) => { units(f)[2].practiceOf = []; }, /practiceOf 不能为空/);
  expectError('practiceOf 不存在', (f) => { units(f)[2].practiceOf = ['nobody']; }, /指向不存在的单元/);
  expectError('practiceOf 非核心', (f) => { units(f).push({ id: 'more-practice', kind: 'practice', practiceOf: ['where-from'] }); }, /指向非核心单元/);
  expectError('practiceOf 在后面', (f) => { units(f)[2].practiceOf = ['daily-routine']; }, /排在后面/);
  expectError('retired 又出现', (f) => { f['index.json'].retired = ['where-from']; }, /已写进 retired/);
  expectError('theme 类型', (f) => { units(f)[0].theme = ['x']; }, /theme 必须是文字/);
  // 3 catalog、avoid
  expectError('catalog 的 canDo 和 index 不同', (f) => { units(f)[0].canDo = '改过'; }, /catalog.json: 和 index.json 或现有文件对不上.*build:path/);
  expectError('catalog 过期', (f) => { f[G].title = '新标题'; }, /catalog.json: 单元 greetings-intro和内容对不上.*build:path/);
  expectError('没有 catalog', (f) => { delete f['catalog.json']; }, /catalog.json: 文件不存在/);
  expectError('avoid 过期', (f) => { f[G].sentences[1].altEn = [S(f).en]; }, /avoid 和内容对不上.*build:path/);
  // 4 句数、两句话
  expectError('一关不足 8 句', (f) => { f[G].sentences.splice(0, 3); }, /只有 7 句/);
  expectError('三句话', (f) => { S(f).en = 'It is red. It is old. It is new.'; }, /有 3 句话/);
  expectError('两句话听写', (f) => { Object.assign(S(f), { en: 'It is red. It is old.', use: 'dictation' }); }, /是两句话/);
  expectError('两句话整句输入', (f) => { Object.assign(S(f), { en: 'It is red. It is old.', ch: 'type_en' }); }, /是两句话/);
  // 5 选项
  expectError('填空干扰项不足', (f) => { S(f).cloze.distractors = ['x']; }, /选项少于 3 个/);
  expectError('选项重复', (f) => { point(f).quiz[0].options[1] = 'he'; }, /选项重复/);
  expectError('答案不在选项里', (f) => { question(f).answer = 'five'; }, /答案不在选项里/);
  expectClean('故事 3 个选项', () => {});
  // 6 填空
  expectError('没有空', (f) => { S(f).cloze.stem = S(f).en; }, /恰好有一个 ___/);
  expectError('两个空', (f) => { question(f).stem = '___ and ___.'; }, /恰好有一个 ___/);
  expectError('空的长度不对', (f) => { question(f).stem = 'A ____ here.'; }, /恰好有一个 ___/);
  expectError('填回后不一致', (f) => { S(f).cloze.stem = 'Another ___.'; }, /填入答案后和 en 不一致/);
  // 7 单元拼句
  expectError('词块和句子不一致', (f) => { S(f).tiles.reverse(); }, /拼起来和句子不一致/);
  expectError('干扰词块重复', (f) => { S(f).extraTiles = ['The']; }, /干扰词块和正确词块重复/);
  expectError('build 没有干扰词块', (f) => { const s = f[G].sentences.find((x) => x.use === 'build'); delete s.extraTiles; }, /没有 extraTiles/);
  expectError('cloze 没有填空', (f) => { const s = f[G].sentences.find((x) => x.use === 'cloze'); delete s.cloze; }, /没有 cloze/);
  // 8 故事和定级拼句
  expectError('故事词块差大小写', (f) => { story(f).checks[1].tiles[2] = 'are'; }, /不能逐字拼成答案/);
  expectError('故事词块差标点', (f) => { story(f).checks[1].tiles[3] = 'Hill'; }, /不能逐字拼成答案/);
  expectError('故事拼句没有大写', (f) => { Object.assign(story(f).checks[1], { tiles: ['go', 'now.'], answers: ['go now.'] }); }, /没有大写/);
  expectError('故事拼句没有句末标点', (f) => { Object.assign(story(f).checks[1], { tiles: ['Go', 'now'], answers: ['Go now'] }); }, /没有句末标点/);
  expectError('定级词块用词不同', (f) => { question(f, 2).tiles[0] = 'to'; }, /用词不一致/);
  // 9、10 干扰项、配对
  expectError('中文相同', (f) => { f[G].sentences[1].cn = S(f).cn; }, /中文相同/);
  expectError('干扰译文不足', (f) => { f[G].sentences.slice(1, 40).forEach((s) => { s.altEn = [S(f).en]; }); }, /能用的干扰译文只有 0 个/, { rebuild: true });
  expectError('配对的词中文相同', (f) => { f[G].words.forEach((w) => { w.cn = '同'; }); }, /配对题至少要 4 个/);
  // 11 故事
  expectError('speaker 不在角色表', (f) => { story(f).lines[1].speaker = 'bob'; }, /speaker 不在角色表/);
  expectError('afterLine 越界', (f) => { story(f).checks[2].afterLine = 9; }, /afterLine 越界/);
  expectError('hideLine 越界', (f) => { story(f).checks[1].hideLine = 0; }, /hideLine 越界/);
  expectError('afterLine 没有递增', (f) => { story(f).checks[1].afterLine = 1; }, /没有递增/);
  expectError('听力答案和行不同', (f) => { story(f).checks[2].answer = '不，我不是。'; }, /和第 3 行的中文不同/);
  expectError('听力没有 hideLine', (f) => { delete story(f).checks[2].hideLine; }, /没有设 hideLine/);
  // 12 语法
  expectError('核心单元没有语法', (f) => { delete f['grammar-greetings-intro.json']; }, /核心单元没有 grammar-/);
  expectError('related 标签不存在', (f) => { point(f).related = ['没有这个标签']; }, /不是已有的标签/);
  expectError('stem 里有中文', (f) => { point(f).quiz[0].stem = '___ is late.（他迟到）'; }, /stem 里有中文/);
  // 13 文本来源
  expectError('没有 source', (f) => { delete S(f).source; }, /没有 source/);
  expectError('来源没登记', (f) => { S(f).source = { ...external(), from: 'voa' }; }, /没有在 sources.json 登记/);
  expectError('外部内容没有 en', (f) => { S(f).source = { from: 'tatoeba', cn: null }; }, /缺少 en/);
  expectError('漏写 cn', (f) => { const s = external(); delete s.cn; S(f).source = s; }, /漏写 cn/);
  for (const side of ['en', 'cn']) {
    for (const field of ['id', 'author', 'license', 'url']) {
      expectError(`${side} 缺 ${field}`, (f) => { const s = external(); delete s[side][field]; S(f).source = s; }, new RegExp(`source\\.${side}: 缺少 ${field}`));
    }
    expectError(`${side} 改动没留原文`, (f) => { const s = external(); s[side].changes = ['改标点']; S(f).source = s; }, /必须在 original 里留原文/);
  }
  for (const license of ['CC-BY-NC-4.0', 'CC-BY-NC-ND-3.0', 'CC-BY-SA-4.0']) {
    expectError(`${license} 用于文本`, (f) => { const s = external(); s.en.license = license; S(f).source = s; }, /不能用于文本/);
  }
  expectError('未知文本授权', (f) => { const s = external(); s.cn.license = 'ABC'; S(f).source = s; }, /授权不认识/);
  expectError('http 链接', (f) => { const s = external(); s.en.url = 'http://a.b'; S(f).source = s; }, /https:/);
  expectClean('外部内容两位作者', (f) => { S(f).source = external(); });
  expectClean('自编译文写 null', (f) => { S(f).source = { ...external(), cn: null }; });
  // 14 录音
  const audio = (edit, make = humanAudio) => (f) => { const a = make(S(f).en); S(f).audio = [a]; edit(a, S(f)); };
  expectClean('BY-NC-ND 真人录音', audio(() => {}));
  expectClean('合成录音', audio(() => {}, synthAudio));
  expectError('录音没有授权', audio((a) => { a.license = ''; }), /没有授权/);
  expectError('合成录音没有授权', audio((a) => { delete a.license; }, synthAudio), /没有授权/);
  expectError('录音授权未知', audio((a) => { a.license = 'ABC'; }), /授权不认识/);
  expectError('真人录音写 original', audio((a) => { a.license = 'original'; }), /不是合成录音或自己录的/);
  expectClean('自己录的', audio((a) => { Object.assign(a, { license: 'original', from: 'original', file: 'by/me-1.mp3' }); delete a.url; }));
  for (const field of ['from', 'id', 'author', 'url', 'sha256']) expectError(`真人录音缺 ${field}`, audio((a) => { delete a[field]; }), new RegExp(`audio\\[0\\]: 缺少 ${field}`));
  expectError('ND 放在 by/', audio((a) => { a.file = 'by/tatoeba-1.mp3'; }), /应放在 nc-nd\//);
  expectError('录音少一个标点', audio((a) => { a.text = a.text.slice(0, -1); }), /不是逐字相同/);
  const changed = (s) => { s.source = external(); Object.assign(s.source.en, { changes: ['改拼写'], original: 'old' }); };
  expectError('改过英文还带真人录音', audio((a, s) => changed(s)), /不能再用原录音/);
  expectClean('改过英文带合成录音', audio((a, s) => changed(s), synthAudio));
  for (const file of ['nc-nd/../../x.mp3', '../x.mp3', '/etc/x.mp3', 'nc-nd/x.wav']) expectError(`录音路径 ${file}`, audio((a) => { a.file = file; }), /file 不合规则/);
  expectError('故事行录音不一致', (f) => { story(f).lines[0].audio = [humanAudio('x')]; }, /第 1 行 的 audio\[0\] 的 text/);
  test('录音文件不存在报错，停用分组后通过', () => {
    const { dir } = validateEdited(audio(() => {}), { rebuild: true });
    const audioDir = newDir();
    assert.ok(validatePath({ full: true, dir, audioDir }).errors.some((e) => /录音文件不存在/.test(e)));
    writeFiles(dir, { 'sources.json': { ...BASE.files['sources.json'], disabledAudio: ['nc-nd'] } });
    const { catalog } = run({ dir });
    assert.deepStrictEqual(catalog.sources.flatMap((s) => s.licenses), []);
    assert.deepStrictEqual(validatePath({ full: true, dir, audioDir }).errors, []);
  });
  // 15 查重
  const set = (sentence, en) => { sentence.en = en; };
  expectError('单词在本单元重复', (f) => { f[G].words.push(clone(f[G].words[0])); }, /单词 lamp 在本单元重复/);
  expectError('短语在本单元重复', (f) => { f[G].phrases.push(clone(f[G].phrases[0])); }, /短语 near the river 在本单元重复/);
  expectError('短句跨单元重复', (f) => { set(S(f), 'I am.'); set(f['unit-family-people.json'].sentences[0], "I'm!"); }, /family-people\.l1\.s01 和 unit-greetings-intro\.json greetings-intro\.l1\.s01 重复/);
  expectError('故事行和单元句子重复', (f) => { story(f).lines[0].en = S(f).en; }, /第 1 行 和 unit-greetings-intro\.json/);
  expectError('定级题和语法例句重复', (f) => { point(f).examples[0].en = question(f, 1).speak; }, /pl\.greetings-intro\.2 和 grammar-greetings-intro\.json/);
  const { textbook, project } = dedupe.collectReferences(require('../lib/data'), []);
  const pick = (map) => [...map.keys()].find((key) => key.split(' ').length === 6 && !/'/.test(key));
  expectError('和课文相同', (f) => { set(S(f), capital(pick(textbook))); }, /课文相同/);
  test('和现有题库相同只是警告', () => {
    const { errors, warnings } = validateEdited((f) => { point(f).examples[0].en = capital([...project.keys()].find((key) => key.split(' ').length === 6 && !textbook.has(key))); });
    assert.deepStrictEqual(errors, []);
    assert.ok(warnings.some((w) => /和现有内容/.test(w)));
  });
  const dialogue = require('../lib/data').getDialogues()[0];
  expectError('故事和情景对话 3 行相同', (f) => { story(f).lines.push(...dialogue.turns.slice(0, 3).map((t) => ({ speaker: 'sam', en: t.en, cn: t.cn }))); }, /有 3 行相同/);
  expectError('故事标题重复', (f) => { story(f).title = f['story-greetings-intro-2.json'].title; }, /标题和.*重复/);
  expectError('故事和对话标题重复', (f) => { story(f).title = dialogue.title; }, /标题和情景对话/);

  // 警告
  const NEW_WORDS = 'apple bread milk river house school garden window table'.split(' ');
  expectWarning('单关新词 9 个', (f) => { f[G].words = NEW_WORDS.map((word, i) => ({ word, pos: 'n.', cn: `词${i}`, level: 1, srs: true })); }, /第 1 关新学单词 9 个/);
  expectWarning('单词不在词库', (f) => { f[G].words[0].word = 'zzyzx'; }, /zzyzx 不在词库里/);
  expectWarning('美式拼写', (f) => { story(f).lines[0].en = 'My favorite rain opens this tale.'; }, /favorite，应为 favourite/);
  expectWarning('句子过长', (f) => { Object.assign(S(f), { en: 'It is a very very very very very old lamp here.', tiles: 'it is a very very very very very old lamp here'.split(' '), cloze: undefined, use: 'choose_cn', ch: null }); }, /有 11 个词/);
  expectWarning('题型没配齐', (f) => { f[G].sentences.find((s) => s.use === 'order').use = 'choose_cn'; }, /order 3\/4/);
  expectWarning('故事不足 2 篇', (f) => { delete f['story-greetings-intro-2.json']; f['catalog.json'].sections[0].units[0].stories.pop(); }, /只有 1 篇故事/);
  expectWarning('定级题不足', () => {}, /定级题只有 3 道/);
  test('故事没学过的词：超过 10% 警告，第一个单元不查', () => {
    const withWords = (known) => validateEdited((f) => {
      f['story-family-people-1.json'].lines[0].en = `${'lamp '.repeat(known)}elephant.`;
      f['story-family-people-1.json'].lines.splice(1);
      f['story-family-people-1.json'].checks.splice(1);
    }, { rebuild: true });
    const hits = ({ warnings }) => warnings.filter((w) => /story-family-people-1.*没学过的词/.test(w)).length;
    assert.strictEqual(hits(withWords(8)), 1); // 1/9 = 11%
    assert.strictEqual(hits(withWords(9)), 0); // 1/10 = 10%
    assert.ok(!validateFull(BASE.dir).warnings.some((w) => /story-greetings-intro.*没学过/.test(w)));
  });
  test('目录不存在只是警告；校验不写文件', () => {
    for (const fn of [validateLight, validateFull]) {
      const { errors, warnings } = fn(path.join(ROOT, 'missing'));
      assert.deepStrictEqual([errors.length, warnings.length], [0, 1]);
    }
    const dir = newDir();
    writeFiles(dir, { 'index.json': '{' });
    assert.ok(validateFull(dir).errors.length);
    assert.deepStrictEqual(fs.readdirSync(dir), ['index.json']);
  });
}

// ---------- audit:path ----------
function auditEdited(edit) {
  const audioDir = newDir();
  const { dir } = validateEdited((files) => edit(files, audioDir));
  return audit({ dir, audioDir });
}

function testAudit() {
  const F = 'unit-family-people.json';
  test('只差一个词：4 句警告，5 句报错；同单元内不算', () => {
    const near = (count) => auditEdited((f) => {
      for (let i = 0; i < count; i++) f[F].sentences[i].en = f[G].sentences[i].en.replace(/^The (\w+)/, 'The purple');
    });
    const four = near(4);
    assert.deepStrictEqual(four.errors, []);
    assert.strictEqual(four.warnings.filter((w) => /unit-family-people\.json: .*只差一个词/.test(w)).length, 4);
    assert.ok(near(5).errors.some((e) => /unit-family-people\.json: 有 5 句/.test(e)));
    const inside = auditEdited((f) => { f[G].sentences[1].en = f[G].sentences[0].en.replace(/^The (\w+)/, 'The purple'); });
    assert.ok(!inside.warnings.some((w) => /unit-.*只差一个词/.test(w)));
  });
  test('语法讲解连续 12 个汉字和教材相同时警告', () => {
    const text = require('../lib/data').getTransforms().map((t) => t.explanation).find((e) => /[\u4e00-\u9fff]{12}/.test(e || ''));
    const { warnings } = auditEdited((f) => { f['grammar-greetings-intro.json'].points[0].explain = text; });
    assert.ok(warnings.some((w) => /连续 12 个汉字相同/.test(w)));
  });
  test('录音：哈希一致通过，改一个字节报错，LFS 指针报错，过大、没引用警告', () => {
    const bytes = Buffer.alloc(600 * 1024, 7);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const check = (content) => auditEdited((f, audioDir) => {
      f[G].sentences[0].audio = [{ ...humanAudio(f[G].sentences[0].en), sha256 }];
      fs.mkdirSync(path.join(audioDir, 'nc-nd'));
      fs.writeFileSync(path.join(audioDir, 'nc-nd', 'tatoeba-1.mp3'), content);
      fs.writeFileSync(path.join(audioDir, 'nc-nd', 'unused.mp3'), 'x');
    });
    const good = check(bytes);
    assert.deepStrictEqual(good.errors, []);
    assert.ok(good.warnings.some((w) => /600 KB/.test(w)) && good.warnings.some((w) => /unused\.mp3: 没有被引用/.test(w)));
    const touched = Buffer.from(bytes);
    touched[9] = 8;
    assert.ok(check(touched).errors.some((e) => /和 sha256 不一致/.test(e)));
    assert.ok(check('version https://git-lfs.github.com/spec/v1\n').errors.some((e) => /LFS 指针/.test(e)));
  });
}

// ---------- 耗时 ----------
// 500 单元、每单元 40 句，加上故事、语法、定级，凑到约 40,000 句
function writeSimulation(dir) {
  // 固定种子的随机数，每次生成的内容相同
  let seed = 20261225;
  const random = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  const lexicon = [...derive.getLexicon().byKey.values()].filter((entry) => /^[a-z]{3,}$/.test(entry.word)).map((entry) => entry.word);
  const cn = (n) => `模拟译文${n}`;
  let serial = 0;
  const sentence = () => {
    const words = Array.from({ length: 6 + random(7) }, () => lexicon[random(lexicon.length)]);
    return capital(words.join(' '));
  };
  const CEFR = [['A1', 60], ['A2', 80], ['B1', 200], ['B2', 160]];
  const index = { format: 1, levels: [], retired: [] };
  const files = { 'sources.json': BASE.files['sources.json'] };
  const placement = {};
  for (const [cefr, count] of CEFR) {
    const level = { cefr, title: cefr, sections: [] };
    for (let n = 0; n < count; n++) {
      if (n % 10 === 0) level.sections.push({ id: `${cefr.toLowerCase()}-${n / 10 + 1}`, title: '阶段', goal: '目标', units: [] });
      const id = `${cefr.toLowerCase()}-unit-${n}`;
      const isCore = n % 5 < 2;
      const info = isCore ? { id, kind: 'core' } : { id, kind: 'practice', practiceOf: [`${cefr.toLowerCase()}-unit-${n - (n % 5)}`] };
      level.sections.at(-1).units.push({ ...info, theme: '模拟场景说明', canDo: '能用学过的句子谈论这个场景' });
      const altCn = {};
      const sentences = Array.from({ length: 40 }, (_, i) => {
        const en = sentence();
        const tiles = toTiles(en).map((tile) => tile.toLowerCase());
        const sid = `${id}.l${Math.floor(i / 10) + 1}.s${String((i % 10) + 1).padStart(2, '0')}`;
        altCn[sid] = Array.from({ length: 12 }, () => cn(serial++));
        return {
          id: sid, level: Math.floor(i / 10) + 1, use: 'choose_cn', ch: null, en, cn: cn(serial++), altEn: [`${en.slice(0, -1)} indeed.`, `${en.slice(0, -1)} today.`],
          avoid: [], target: [tiles[1]], reviewWords: [tiles[1]], tiles, extraTiles: ['zz', 'yy'],
          cloze: { stem: `___${en.slice(en.indexOf(' '))}`, answer: en.split(' ')[0], distractors: ['zz', 'yy', 'xx'] },
          source: i % 2 ? { from: 'original' } : external(),
        };
      });
      files[`unit-${id}.json`] = {
        format: 1, id, title: `单元${id}`, cefr, grammar: ['要点'], sentences,
        words: Array.from({ length: 24 }, (_, i) => ({ word: lexicon[(serial + i) % lexicon.length], pos: 'n.', cn: `词${i}`, level: (i % 4) + 1, srs: true })),
        phrases: Array.from({ length: 10 }, (_, i) => ({ en: `${lexicon[random(lexicon.length)]} ${lexicon[random(lexicon.length)]} ${i}`, cn: `短语${i}`, level: (i % 4) + 1 })),
      };
      files[`alt-${id}.json`] = { format: 1, unit: id, altCn };
      if (isCore) {
        files[`grammar-${id}.json`] = {
          format: 1, unit: id,
          points: [1, 2, 3].map((p) => ({
            id: `${id}.g${p}`, title: '要点', explain: Array.from({ length: 140 }, () => String.fromCharCode(0x4e00 + random(3000))).join(''), pattern: '句型',
            examples: [1, 2, 3].map(() => ({ en: sentence(), cn: '例' })), mistakes: [], related: ['be动词'],
            quiz: [1, 2, 3].map((q) => ({ id: `${id}.g${p}.q${q}`, stem: '___ is late.', cn: '', options: ['He', 'They', 'We'], answer: 'He', explain: '因' })),
          })),
        };
      }
      // 故事行数按凑满 40,000 句来定
      for (const no of isCore ? [1, 2] : [1]) {
        const lines = Array.from({ length: 24 }, () => ({ speaker: 'narrator', en: sentence(), cn: cn(serial++) }));
        files[`story-${id}-${no}.json`] = {
          format: 1, id: `${id}.st${no}`, unit: id, title: `Simulated ${id} ${no}`, titleCn: `模拟故事 ${id} ${no}`, source: { from: 'original' }, characters: [], lines,
          checks: [5, 10, 15, 20].map((line, i) => ({ id: `${id}.st${no}.c${i + 1}`, afterLine: line, kind: 'choice', prompt: '问', options: ['a', 'b', 'c'], answer: 'a', explain: '因' })), keywords: [],
        };
      }
      const list = placement[cefr] || (placement[cefr] = []);
      for (let q = 1; q <= 6; q++) list.push({ id: `pl.${id}.${q}`, unit: id, kind: 'listen', speak: sentence(), options: ['甲', '乙', '丙', '丁'], answer: '甲', skill: 's', explain: 'w' });
    }
    index.levels.push(level);
  }
  files['index.json'] = index;
  for (const [cefr, questions] of Object.entries(placement)) files[`placement-${cefr.toLowerCase()}.json`] = { format: 1, cefr, questions };
  writeFiles(dir, files);
}

function measurePerformance() {
  const dir = newDir();
  writeSimulation(dir);
  const time = (fn) => {
    const start = performance.now();
    const value = fn();
    return [value, Math.round(performance.now() - start)];
  };
  const [, build] = time(() => run({ dir }));
  // 词库、教材已随 build 加载，各项量三次取最慢；命令行冷启动另加几百毫秒
  const slowest = (fn) => [0, 1, 2].map(() => time(fn)).reduce((a, b) => (b[1] > a[1] ? b : a));
  const [light, lightMs] = slowest(() => validateLight(dir));
  const [full, fullMs] = slowest(() => validateFull(dir));
  const [audited, auditMs] = slowest(() => audit({ dir, audioDir: newDir() }));
  const names = fs.readdirSync(dir);
  const bytes = names.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
  console.log(`模拟内容：500 单元，${names.length} 个文件，${(bytes / 1024 / 1024).toFixed(1)} MB，查重 ${audited.texts} 句`);
  console.log(`build:path ${build} 毫秒；轻量检查 ${lightMs} 毫秒（目标 ≤100）；完整校验 ${fullMs} 毫秒（目标 ≤5000）；查重 ${auditMs} 毫秒（目标 ≤15000）`);
  console.log(`catalog.json ${Math.round(fs.statSync(path.join(dir, 'catalog.json')).size / 1024)} KB，index.json ${Math.round(fs.statSync(path.join(dir, 'index.json')).size / 1024)} KB；`
    + `轻量 ${light.errors.length} 个错误，完整 ${full.errors.length} 个错误、${full.warnings.length} 个警告，查重 ${audited.errors.length} 个错误`);
  full.errors.slice(0, 5).forEach((e) => console.log(`  ${e}`));
}

if (process.argv.includes('--perf')) measurePerformance();
else {
  testConvert();
  testValidate();
  testAudit();
  console.log(process.exitCode ? `\n${passed} 项通过，有失败` : `闯关内容：${passed} 项全部通过`);
}

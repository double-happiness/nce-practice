'use strict';
/*
 * 全局搜索：场景词表、目录索引（lib/search-index.js、lib/search-scenes.js）、
 * 匹配和排序（public/js/global-search.js 里不碰页面的部分）、GET /api/search/index
 *
 * 运行：node scripts/test-search.js      有失败时退出码 1。只读，不碰学习档案
 */

require('./isolate-profiles'); // 须在加载 lib/ 之前
const assert = require('node:assert');
const express = require('express');
const data = require('../lib/data');
const ielts = require('../lib/ielts');
const { normKey } = require('../lib/dict');
const { CATEGORIES } = require('../lib/dialogue-meta');
const { loadScenes } = require('../lib/search-scenes');
const { buildIndex, getIndex, buildDictionary } = require('../lib/search-index');
const { norm, parseLessonNo, similarScenes, search, buildCatalog } = require('../public/js/global-search');

const MAX_BYTES = 700 * 1024; // 500 个闯关单元全部上线后约 608 KB；明显变大时应先想想是不是把正文放进来了
const scenes = loadScenes();
const catalog = buildCatalog(getIndex());
const find = (q) => search(catalog, q);
const group = (result, id) => (result.groups.find((g) => g.id === id) || { items: [] }).items;
const sceneIds = (q) => find(q).scenes.map((s) => s.id);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('词表：场景 id、场景名和各种说法都不重复', () => {
  const owner = new Map();
  for (const s of scenes) {
    for (const key of [`id:${s.id}`, `label:${s.label}`, ...new Set([s.label, ...s.words].map(norm)), ...s.also.map(norm)]) {
      assert.ok(key, `${s.id} 有空的说法`);
      assert.ok(!owner.has(key), `「${key}」重复：${owner.get(key)} 和 ${s.id}`);
      owner.set(key, s.id);
    }
  }
});

test('词表：cats 都是现有的对话场景，且每个对话场景都被用到；相关单词词典里都有', () => {
  const used = new Set(scenes.flatMap((s) => s.cats));
  assert.deepStrictEqual([...used].filter((c) => !CATEGORIES[c]), [], '不存在的对话场景');
  assert.deepStrictEqual(Object.keys(CATEGORIES).filter((c) => !used.has(c)), [], '没归入任何搜索场景的对话场景');
  const dictionary = buildDictionary();
  assert.deepStrictEqual(scenes.flatMap((s) => s.vocab.filter((w) => !dictionary.has(normKey(w))).map((w) => `${s.id}:${w}`)), []);
});

test('每个场景的每种说法都能搜到这个场景，且有单词以外的内容', () => {
  for (const s of scenes) {
    for (const said of [s.label, ...s.words, ...s.also]) {
      const r = find(said);
      assert.ok(r.scenes.some((x) => x.id === s.id), `搜「${said}」没有对上场景 ${s.id}`);
      assert.ok(r.groups.some((g) => !['word', 'feature'].includes(g.id)), `搜「${said}」没有内容`);
    }
  }
});

test('同义说法、整句、没打完的词都落到同一场景', () => {
  for (const q of ['看病', '医院', '医生', '不舒服', 'doctor', 'Hospital', '去医院看牙', 'I need to see a doctor', 'hospi']) {
    assert.deepStrictEqual(sceneIds(q), ['hospital'], q);
  }
  assert.deepStrictEqual(sceneIds('at the airport'), ['airport']);
});

test('场景结果按固定顺序分组，整个对话场景排在单篇前面', () => {
  const order = ['dialogue', 'path', 'lesson', 'language', 'ielts', 'word', 'feature'];
  for (const q of ['机场', '看病', '点餐', '租房', '面试']) {
    const ids = find(q).groups.map((g) => g.id);
    assert.deepStrictEqual(ids, order.filter((id) => ids.includes(id)), q);
    assert.strictEqual(group(find(q), 'dialogue')[0].t, 'scene', q);
  }
});

test('打标按整词和本义：parent 不算 rent，「网站会」不算「站会」', () => {
  const renting = group(find('租房'), 'language').map((x) => x.title).join();
  assert.ok(!/父母/.test(renting), renting);
  assert.ok(!group(find('开会'), 'ielts').some((x) => /网站会/.test(x.title)));
});

test('课号写法', () => {
  const cases = {
    15: [0, 15], '第15课': [0, 15], '第 15 课': [0, 15], '第十五课': [0, 15], '第三课': [0, 3], '第二十课': [0, 20], L15: [0, 15], 'lesson 15': [0, 15],
    '2-15': [2, 15], '第二册第15课': [2, 15], '第2册15课': [2, 15], b2l15: [2, 15], '２－１５': [2, 15],
  };
  for (const [q, [book, lesson]] of Object.entries(cases)) assert.deepStrictEqual(parseLessonNo(q), { book, lesson }, q);
  for (const q of ['', '一', '十', 'apple', '第课', '2-', '1234', '第0课']) assert.strictEqual(parseLessonNo(q), null, q);
  assert.strictEqual(group(find('2-15'), 'lesson')[0].id, 'lesson:2-15');
  assert.strictEqual(find('2-15').groups[0].id, 'lesson');
  assert.strictEqual(group(find('1-2'), 'lesson')[0].id, 'lesson:1-1'); // 双数课是上一课的配套练习
});

test('按名称搜：中英文、大小写、标点、完全一致优先；是名称时不当成场景', () => {
  for (const q of ['Excuse me!', 'excuse ME', '对不起', 'ｅｘｃｕｓｅ　ｍｅ']) assert.strictEqual(group(find(q), 'lesson')[0].id, 'lesson:1-1', q);
  assert.strictEqual(group(find('被动语态'), 'language')[0].id, 'grammar:被动语态');
  assert.strictEqual(group(find('passive voice'), 'language')[0].id, 'grammar:被动语态');
  assert.deepStrictEqual(sceneIds('present perfect'), []);
  const feature = { t: 'feature', group: 'feature', id: 'feature:plan', title: '学习计划', sub: '', a: ['plan'], names: ['学习计划', 'plan'], hay: '学习计划 plan', tags: [], desc: '' };
  const r = search({ scenes: catalog.scenes, items: catalog.items.concat(feature) }, '学习计划');
  assert.strictEqual(r.groups[0].id, 'feature');
  assert.deepStrictEqual(r.scenes, []);
});

test('没有内容时返回空，并能给出相近场景；一点不沾边时不硬凑', () => {
  for (const q of ['游艇', 'xyzzy', '!!!', '   ']) assert.deepStrictEqual(find(q).groups, [], q);
  assert.ok(similarScenes(catalog.scenes, 'airpot', 4).some((s) => s.id === 'airport'));
  assert.ok(similarScenes(catalog.scenes, '病房', 4).some((s) => s.id === 'hospital'));
  assert.deepStrictEqual(similarScenes(catalog.scenes, 'xyzzy', 4), []);
});

test('特殊字符不会当成正则执行', () => {
  for (const q of ['(', '[a', 'a.*b', '\\', '<img src=x onerror=1>', '$&']) assert.ok(Array.isArray(find(q).groups), q);
});

const EMPTY_PATH = { units: [], stories: [], grammar: [] };
function indexWith(catalogJson) {
  return buildIndex({ lessons: [], questions: [], transforms: [], dialogues: [], speaking: [], writing: [], dictionary: new Map(), scenes, catalog: catalogJson });
}
const pathCatalog = (extra) => ({
  sections: [{
    id: 'a1-3', cefr: 'A1', title: '喜好与选择', goal: '能谈喜好、点餐、买衣服',
    units: [
      { id: 'body-health', title: '哪里不舒服', stories: [{ id: 'body-health.st1', title: 'At the Doctor', titleCn: '看医生' }], grammar: [{ id: 'body-health.g1', title: 'have got' }] },
      Object.assign({ id: 'our-table', title: '我们这一桌', stories: [], grammar: [] }, extra),
    ],
  }],
});

test('闯关：没有目录或结构不对时为空，不报错', () => {
  for (const bad of [null, {}, [], { sections: 'x' }, { sections: [null, {}, { units: [null, {}] }] }]) assert.deepStrictEqual(indexWith(bad).path, EMPTY_PATH);
});

test('闯关：标题、故事、阶段目标参与场景匹配；有 theme、canDo 时改用它们', () => {
  const run = (extra, q) => group(search(buildCatalog(indexWith(pathCatalog(extra))), q), 'path').map((x) => x.id);
  assert.deepStrictEqual(run({}, '看病').slice(0, 2).sort(), ['path:body-health', 'path:body-health.st1']);
  assert.ok(run({}, '点餐').includes('path:our-table'), '没有 theme 时按阶段目标');
  assert.ok(!run({ theme: '天气' }, '点餐').includes('path:our-table'), '有 theme 后不再按阶段目标');
  assert.ok(run({ theme: '餐厅点单' }, 'restaurant').includes('path:our-table'));
  assert.ok(run({ canDo: '能在酒店办理入住' }, 'hotel').includes('path:our-table'));
  assert.ok(run({}, 'have got').includes('path:body-health.g1'));
  const items = buildCatalog(indexWith(pathCatalog({}))).items.filter((x) => x.t === 'path');
  assert.ok(items.every((x) => x.id === `path:${x.a[0]}`), '跳转参数就是内容 id');
});

test('跳转参数都指向真实存在的内容，id 不重复', () => {
  const lessons = new Set(data.getLessons().map((l) => `${l.book}-${l.lesson}`));
  const check = {
    lesson: ([b, l]) => lessons.has(`${b}-${l}`),
    point: ([b, l]) => lessons.has(`${b}-${l}`),
    grammar: ([, quiz, transform, b, l]) => quiz > 0 || transform > 0 || lessons.has(`${b}-${l}`),
    scene: ([c]) => !!CATEGORIES[c],
    dialogue: ([c, id]) => (data.getDLGMAP().get(id) || {}).category === c,
    transform: ([id, b, l]) => { const t = data.getTRMAP().get(id); return !!t && t.book === b && t.lesson === l; },
    speaking: ([id, part]) => Number((ielts.getSpeaking(id) || {}).part) === part,
    writing: ([id, task]) => Number((ielts.getWriting(id) || {}).task) === task,
    path: () => true,
  };
  for (const item of catalog.items) assert.ok(check[item.t](item.a), item.id);
  assert.strictEqual(new Set(catalog.items.map((x) => x.id)).size, catalog.items.length);
});

test('缓存：同一份数据不重建，data.reload() 后重建', () => {
  const before = getIndex();
  assert.strictEqual(getIndex(), before);
  data.reload();
  assert.notStrictEqual(getIndex(), before);
  assert.deepStrictEqual(getIndex(), before);
});

test('GET /api/search/index 返回目录，体积在上限内', async () => {
  const app = express();
  app.use('/api', require('../routes/search'));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/search/index`);
    const text = await res.text();
    const bytes = new TextEncoder().encode(text).length;
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(text), getIndex());
    console.log(`    索引 ${(bytes / 1024).toFixed(1)} KB，${catalog.items.length} 条内容，${scenes.length} 个场景`);
    assert.ok(bytes < MAX_BYTES, `索引 ${bytes} 字节，超过上限 ${MAX_BYTES}`);
  } finally {
    server.close();
  }
});

async function main() {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✓ ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`✗ ${t.name}\n    ${String(e.message).split('\n').join('\n    ')}`);
    }
  }
  console.log(`\n共 ${tests.length} 项：通过 ${tests.length - failed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main();

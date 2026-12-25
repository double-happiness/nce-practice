'use strict';
/*
 * 学习记录合并（lib/backup-merge.js）的测试，依据 docs/design/ios-standalone-app-20261216.md §10.2
 *
 * 运行：node scripts/test-backup-merge.js      有失败时退出码 1
 *   NCE_MERGE_ROUNDS=20000   随机场景的轮数（默认 3000）
 *   NCE_MERGE_SEED=123       随机种子（默认固定值；失败时会打印出错的种子，用它单独复现）
 *   --perf                   只测耗时：两台设备各学半年的数据量
 *
 * 三组：
 *   1. 随机场景：两台模拟设备从同一份数据出发（或其中一台从零开始），各自按线上的写入方式学一阵，
 *      互相合并、继续学、再合并。每次合并都检查：
 *        不丢、重复合并不变、两个方向一致、统计与明细一致、统计不倒退、不改动输入；
 *      并和「把两边的操作按时间先后放在一台设备上做」的结果比对。
 *   2. 随机坏数据：缺字段、类型不对、统计比明细多、同一毫秒大量重复。只要求不抛错、重复合并不变、方向无关。
 *   3. 定点用例：评审时列出的容易出错的情形，每条对应一个具体故事。
 *
 * 全部数据在内存里造，不读写 data/profiles 和 data/backups。
 */

const assert = require('node:assert');
const merge = require('../lib/backup-merge');
const rules = require('../lib/study-rules');
const knowledge = require('../lib/ielts-knowledge');
const mockLib = require('../lib/ielts-mock');
const activity = require('../lib/activity');
const { MAX_TESTS } = require('../lib/vocabtest');
const ielts = require('../lib/ielts');
const { KEYS, checkKey } = require('../lib/backup-check');

const { mergeBackup, mergeModule, MODULE_KEYS } = merge;
const DAY = 86400000;
const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);

const ROUNDS = Number(process.env.NCE_MERGE_ROUNDS) || 3000;
const SEED = Number(process.env.NCE_MERGE_SEED) || 20261217;

// ---------- 小工具 ----------
const clone = (v) => JSON.parse(JSON.stringify(v));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function rng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (list) => list[int(list.length)], chance: (p) => next() < p };
}

// 深度冻结：合并函数一旦改动传入的数据就会在严格模式下抛错
function freeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    Object.values(v).forEach(freeze);
  }
  return v;
}

const tally = (list) => {
  const m = new Map();
  for (const x of list) {
    const k = JSON.stringify(x);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
};

// 只属于本机、允许两边不同的部分（设计 §10.2 的「设置类」）；比较两边是否一致时去掉
const DEVICE_UI_KEYS = ['nce-last-lesson', 'dct-pos', 'nce-wordhub-tab', 'nce-dict-book', 'nce-dict-history', 'nce-last-dialogue', 'nce-onboarded'];
function learning(data) {
  const out = clone(data);
  delete out.plan;
  if (out.ielts) delete out.ielts.profile;
  for (const k of DEVICE_UI_KEYS) if (out.ui) delete out.ui[k];
  return out;
}

// ---------- 模拟设备：写入方式照抄各路由 ----------
const QUESTIONS = Array.from({ length: 10 }, (_, i) => `1-${i}`);
const WORDS = ['apple', 'book', 'Cat ', 'dog', 'egg', 'fish'];
const LESSONS = ['1-1', '1-3', '1-5', '2-1', '2-2'];
const DIALOGUES = ['d-1', 'd-2', 'd-3'];
const PATH_REFS = ['greetings-intro.l1', 'greetings-intro.ch', 'family-people.l1', 'greetings-intro.st1', 'greetings-intro.g1'];

const emptyDevice = () => ({
  progress: { attempts: [], wrong: {}, perQuestion: {} },
  srs: { items: {} },
  vocab: { stars: [] },
  plan: {},
  words: { states: {}, extras: {} },
  transforms: { attempts: [], perStep: {} },
  ui: {},
  activity: { log: [] },
  'listen-vocab': { tests: [] },
  'read-vocab': { tests: [] },
  'global-vocab': { tests: [] },
  dialogues: { attempts: [], completed: {} },
  ielts: {},
  exams: { exams: [] },
  path: { runs: [], placements: [] },
});

let uuid = 0;
const newId = () => `rec-${(uuid++).toString(36)}`;
const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);
const BANDS = [4, 5, 5.5, 6, 7];
const PAPER = {
  listening: ['l1-a', 'l2-a', 'l3-a', 'l4-a'],
  reading: ['rd-a', 'rd-b', 'rd-c'],
  writing: { task1: 'w1', task2: 'w2' },
  speaking: { part1: 's1', part2: 's2' },
};

function logActivity(d, ts, correct, source) {
  d.activity.log.push({ ts, correct, source });
  if (d.activity.log.length > activity.MAX) d.activity.log = d.activity.log.slice(-activity.MAX);
}
const listOf = (d, k) => (d.ielts[k] || (d.ielts[k] = []));

// 每个操作：(设备, 随机源, 当前时间)。能做减法的（取消收藏、重置等）放在 REMOVALS 里，需要时才混进来
const OPS = {
  grade(d, r, ts) {
    const n = 1 + r.int(4); // 一次交多题，同一毫秒；偶尔同一题出现两次
    for (let i = 0; i < n; i++) {
      const a = { id: r.pick(QUESTIONS), correct: r.chance(0.6), response: r.pick(['a', 'b', '']), ts };
      d.progress.attempts.push(a);
      rules.tallyQuestion(d.progress, a);
    }
  },
  exam(d, r, ts) {
    const total = 1 + r.int(5);
    let correct = 0;
    for (let i = 0; i < total; i++) {
      const a = { id: QUESTIONS[i], correct: r.chance(0.5), response: 'x', ts };
      if (a.correct) correct++;
      d.progress.attempts.push(a);
      rules.tallyQuestion(d.progress, a);
    }
    d.exams.exams.push({ ts, scope: { book: 1 }, total, correct, accuracy: Math.round((correct / total) * 100), passed: correct * 2 > total, durationSec: 60 });
  },
  transform(d, r, ts) {
    const a = { id: r.pick(['t1', 't2', 't3']), step: r.int(3), kind: 'translate', correct: r.chance(0.5), ts };
    d.transforms.attempts.push(a);
    rules.tallyStep(d.transforms, a);
  },
  srsAdd(d, r, ts) {
    const id = r.pick(QUESTIONS);
    if (!d.srs.items[id]) d.srs.items[id] = { step: 0, dueAt: ts, reps: 0, lapses: 0, addedAt: ts };
  },
  srsGrade(d, r, ts) {
    const id = r.pick(QUESTIONS);
    const it = d.srs.items[id] || { step: 0, dueAt: ts, reps: 0, lapses: 0, addedAt: ts };
    rules.applyReview(it, r.chance(0.6), ts);
    d.srs.items[id] = it;
    d.reviewed[id] = ts;
  },
  star(d, r, ts) {
    const word = r.pick(WORDS);
    if (!d.vocab.stars.some((s) => s.word === word)) d.vocab.stars.push({ word, phon: '', pos: 'n.', cn: `释义${word}`, eg: '', book: 1, lesson: r.int(3) });
  },
  word(d, r, ts) {
    const key = r.pick(WORDS).trim().toLowerCase();
    const s = d.words.states[key] || { level: 0, correct: 0, wrong: 0, ts: 0 };
    const kind = r.pick(['known', 'unknown', 'spellOk', 'spellBad', 'vague']);
    if (kind === 'known') s.level = Math.min(3, s.level + 1);
    if (kind === 'unknown') s.level = 0;
    if (kind === 'spellOk') { s.correct++; s.level = Math.min(3, s.level + 1); }
    if (kind === 'spellBad' || kind === 'vague') { s.wrong++; s.level = Math.max(0, s.level - 1); }
    s.ts = ts;
    d.words.states[key] = s;
    if (r.chance(0.5)) d.words.extras[key] = { word: key, cn: `释义${r.int(3)}`, source: 'extra' };
    logActivity(d, ts, kind === 'known' || kind === 'spellOk', 'words');
  },
  comprehension(d, r, ts) {
    for (let i = 0; i < 5; i++) logActivity(d, ts, r.chance(0.7), 'comprehension'); // 同一毫秒 5 条，内容可能完全一样
  },
  vocabTest(d, r, ts) {
    const db = d[r.pick(['listen-vocab', 'read-vocab', 'global-vocab'])];
    db.tests.push({ ts, asked: 24, correct: r.int(24), estimate: r.int(900), dictTotal: 900, bands: [{ band: 0, est: 1 }], book: 1 });
    if (db.tests.length > MAX_TESTS) db.tests = db.tests.slice(-MAX_TESTS);
  },
  dialogue(d, r, ts) {
    const correct = r.chance(0.6);
    d.dialogues.attempts.push({ id: r.pick(DIALOGUES), turn: r.int(4), correct, ts });
    logActivity(d, ts, correct, 'dialogue');
  },
  dialogueDone(d, r, ts) {
    const id = r.pick(DIALOGUES);
    const prev = d.dialogues.completed[id] || { count: 0, best: 0 };
    const score = r.int(101);
    d.dialogues.completed[id] = { count: prev.count + 1, best: Math.max(prev.best, score), last: score, ts };
  },
  lessonViewed(d, r) {
    const s = new Set(d.ui['nce-viewed-lessons'] || []);
    s.add(r.pick(LESSONS));
    d.ui['nce-viewed-lessons'] = [...s];
    d.ui['nce-last-lesson'] = { book: 1, lesson: r.int(9) };
  },
  lessonMastered(d, r) {
    const s = new Set(d.ui['nce-mastered-lessons'] || []);
    s.add(r.pick(LESSONS));
    d.ui['nce-mastered-lessons'] = [...s];
  },
  checkin(d, r, ts) {
    const key = r.pick(LESSONS);
    const map = { ...(d.ui['nce-checkin-lessons'] || {}) };
    if (!map[key]) {
      map[key] = dayKey(ts);
      logActivity(d, ts, true, 'lesson');
    }
    d.ui['nce-checkin-lessons'] = map;
  },
  dictation(d, r, ts) {
    const avg = r.int(101);
    d.ui['dct-last'] = { avg, count: 5, book: 1, lesson: r.int(9), date: new Date(ts).toISOString().replace('T', ' ').slice(0, 19).replace(/-/g, '/') };
    if (d.ui['dct-best'] == null || avg > d.ui['dct-best']) d.ui['dct-best'] = avg;
    d.ui['dct-pos'] = { ...(d.ui['dct-pos'] || {}), [r.pick(LESSONS)]: r.int(20) };
  },
  // 闯关记录的 id 由 ts 得出（每次操作的 ts 都不同），「放在一台设备上做」的对照重放时才会得到同一个 id
  pathRun(d, r, ts) {
    const ref = r.pick(PATH_REFS);
    const wrong = [1, 2, 3].filter(() => r.chance(0.3)).map((n) => `${ref}.s0${n}:build`);
    const review = r.chance(0.5) ? ['greetings-intro.l2.s04:build'] : [];
    d.path.runs.push({ id: `run-${ts}`, ts, ref, correct: 14 - wrong.length, total: 14, durationSec: r.int(400), wrong, review });
  },
  pathPlacement(d, r, ts) {
    d.path.placements.push({ id: `place-${ts}`, ts, sectionId: r.pick(['a1-2', 'a2-1', null]), skipped: r.chance(0.5) ? ['greetings-intro'] : [], correct: r.int(13), total: 12 });
  },
  settings(d, r) {
    if (r.chance(0.5)) d.plan.goal = 10 + r.int(20);
    else d.plan.level = r.pick(['starter', 'medium', 'ielts']);
    d.ui['nce-dict-history'] = [r.pick(WORDS)];
  },
  ieltsProfile(d, r, ts) {
    d.ielts.profile = { active: true, examType: 'A', examDate: '2027-05-24', startDate: dayKey(ts), baseline: 'A2', target: { overall: r.pick([6.5, 7]) } };
  },
  writing(d, r, ts) {
    listOf(d, 'writings').push({ id: newId(), promptId: 'w1', task: 2, text: `essay ${ts}`, wordCount: 260, band: r.pick(BANDS), ts });
  },
  aiReview(d, r, ts) {
    const list = listOf(d, 'writings');
    if (!list.length) return;
    r.pick(list).ai = { ts, band: r.pick(BANDS) };
    const usage = (d.ielts.aiUsage = d.ielts.aiUsage || {});
    usage[dayKey(ts)] = (usage[dayKey(ts)] || 0) + 1;
  },
  speaking(d, r, ts) {
    listOf(d, 'speakings').push({ id: newId(), itemId: 's1', part: 1, durationSec: 60, band: r.pick(BANDS), notes: '', ts });
  },
  listening(d, r, ts) {
    listOf(d, 'listenings').push({ id: newId(), sectionId: 'l1-a', part: 1, mode: 'exam', raw: r.int(11), total: 10, band: r.pick(BANDS), answers: {}, ts });
  },
  reading(d, r, ts) {
    listOf(d, 'readings').push({ id: newId(), passageId: 'rd-a', mode: 'exam', raw: r.int(14), total: 13, band: r.pick(BANDS), durationSec: 9, wrong: ['q1'], date: dayKey(ts), ts });
  },
  vocabCheck(d, r, ts) {
    listOf(d, 'vocabChecks').push({ ts, byBand: { B1: { total: 10, correct: 5, coverage: 40 } }, overall: r.int(101) });
  },
  external(d, r, ts) {
    listOf(d, 'externalTests').push({
      id: newId(), date: dayKey(ts - r.int(30) * DAY), ts, examType: 'A', book: 18, test: 1, title: '',
      listening: { raw: 30, band: 7, bandFrom: 'table' }, reading: null, writing: null, speaking: null, notes: '',
    });
  },
  knowledge(d, r, ts) {
    const id = r.pick(['ka-1', 'ka-2']);
    const map = (d.ielts.knowledge = d.ielts.knowledge || {});
    const parsed = r.chance(0.4) ? { kind: 'read' } : { kind: 'quiz', score: r.int(6), total: 5 };
    map[id] = knowledge.applyProgress(map[id], parsed, ts);
  },
  tick(d, r, ts) {
    const map = (d.ielts.manualDone = d.ielts.manualDone || {});
    const key = dayKey(ts);
    map[key] = [...new Set([...(map[key] || []), r.pick(['cam-lr', 'cam-mock', 'podcast'])])];
  },
  mock(d, r, ts) {
    const list = listOf(d, 'mocks');
    let m = mockLib.activeMock(list);
    if (!m) {
      m = mockLib.createMock({ id: newId(), paper: PAPER, examType: 'A', now: ts });
      list.push(m);
      return;
    }
    const cur = mockLib.currentSection(m);
    if (!cur) {
      m.status = 'finished';
      m.finishedAt = ts;
      m.updatedAt = ts;
      m.result = { listening: null, reading: null, writing: null, speaking: null, overall: null, complete: false };
    } else if (r.chance(0.15)) mockLib.abandonMock(m, ts);
    else if (m.sections[cur].state === 'pending') mockLib.beginSection(m, cur, ts);
    else {
      const extra = { listening: { raw: 20, total: 40 }, reading: { raw: 20, total: 39 }, writing: { tasks: {} }, speaking: { selfScores: {} } }[cur];
      m.sections[cur] = { ...m.sections[cur], state: 'done', submittedAt: ts, band: r.pick(BANDS), durationSec: 60, ...extra };
      m.updatedAt = ts;
    }
  },
};
const REMOVALS = {
  unstar(d, r) { const word = r.pick(WORDS); d.vocab.stars = d.vocab.stars.filter((s) => s.word !== word); },
  unmaster(d) { if (d.ui['nce-mastered-lessons']) d.ui['nce-mastered-lessons'] = d.ui['nce-mastered-lessons'].slice(1); },
  resetProgress(d) { d.progress = { attempts: [], wrong: {}, perQuestion: {} }; },
  untick(d) { const m = d.ielts.manualDone; if (m) for (const k of Object.keys(m).slice(0, 1)) delete m[k]; },
};

// 时钟：两台设备共用一条时间线，每次操作的时间都不同（同一次操作内的多条记录同一毫秒）
function makeClock(r) {
  let t = T0;
  return () => (t += 1 + r.int(r.chance(0.1) ? 2 * DAY : 5000));
}

// 在设备上随机做 n 次操作；返回操作日志，供「放在一台设备上做」的对照重放
function study(device, r, clock, n, withRemovals) {
  const names = Object.keys(OPS);
  const done = [];
  for (let i = 0; i < n; i++) {
    const ts = clock();
    const removal = withRemovals && r.chance(0.1);
    const name = removal ? r.pick(Object.keys(REMOVALS)) : r.pick(names);
    const seed = r.int(2 ** 31);
    const ops = removal ? REMOVALS : OPS;
    ops[name](device, rng(seed), ts);
    done.push({ name, seed, ts });
  }
  return done;
}

const withReviews = (d) => {
  if (!d.reviewed) Object.defineProperty(d, 'reviewed', { value: {}, enumerable: false, writable: true });
  return d;
};
const newDevice = () => withReviews(emptyDevice());
const copyDevice = (d) => {
  const c = withReviews(clone(d));
  Object.assign(c.reviewed, d.reviewed);
  return c;
};

// ---------- 每次合并都要成立的检查 ----------
const LISTS = [
  ['progress', 'attempts'], ['transforms', 'attempts'], ['dialogues', 'attempts'], ['exams', 'exams'], ['activity', 'log'],
  ['listen-vocab', 'tests'], ['read-vocab', 'tests'], ['global-vocab', 'tests'],
  ['path', 'runs'], ['path', 'placements'],
];
const IELTS_ID_LISTS = ['writings', 'speakings', 'listenings', 'readings', 'mocks', 'externalTests'];

function checkNothingLost(side, merged, who) {
  for (const [mod, field] of LISTS) {
    const have = tally(merged[mod][field]);
    for (const [k, n] of tally(side[mod][field])) {
      assert.ok((have.get(k) || 0) >= n, `${who} 的 ${mod}.${field} 丢了记录：${k}（应有 ${n} 份，实际 ${have.get(k) || 0}）`);
    }
  }
  for (const field of IELTS_ID_LISTS) {
    const ids = new Set((merged.ielts[field] || []).map((x) => x.id));
    for (const x of side.ielts[field] || []) assert.ok(ids.has(x.id), `${who} 的 ielts.${field} 丢了 ${x.id}`);
  }
  const checks = tally(merged.ielts.vocabChecks || []);
  for (const k of tally(side.ielts.vocabChecks || []).keys()) assert.ok(checks.has(k), `${who} 的词汇诊断丢了`);
  const maps = (d) => [d.srs.items, d.words.states, d.words.extras, d.dialogues.completed, d.ielts.knowledge || {}, d.ui['nce-checkin-lessons'] || {}];
  maps(side).forEach((m, i) => {
    for (const k of Object.keys(m)) assert.ok(k in maps(merged)[i], `${who} 第 ${i} 个表丢了 ${k}`);
  });
  const stars = merged.vocab.stars.map((s) => s.word);
  for (const s of side.vocab.stars) assert.ok(stars.includes(s.word), `${who} 的收藏丢了 ${s.word}`);
  for (const key of ['nce-viewed-lessons', 'nce-mastered-lessons']) {
    for (const x of side.ui[key] || []) assert.ok(merged.ui[key].includes(x), `${who} 的 ${key} 丢了 ${x}`);
  }
  for (const [date, keys] of Object.entries(side.ielts.manualDone || {})) {
    for (const k of keys) assert.ok(merged.ielts.manualDone[date].includes(k), `${who} 的打勾丢了 ${date} ${k}`);
  }
  const done = (m) => mockLib.SECTIONS.filter((k) => m.sections[k].state === 'done');
  for (const m of side.ielts.mocks || []) {
    const got = merged.ielts.mocks.find((x) => x.id === m.id);
    assert.ok(done(got).length >= done(m).length, `${who} 的模考 ${m.id} 做完的部分变少了`);
    if (m.status === 'finished') assert.strictEqual(got.status, 'finished', `${who} 已出分的模考被改成 ${got.status}`);
  }
  const active = (merged.ielts.mocks || []).filter((m) => m.status === 'in-progress').length;
  const had = (side.ielts.mocks || []).some((m) => m.status === 'in-progress');
  assert.ok(active <= 1, `合并后有 ${active} 套进行中的模考`);
  if (had && !active) {
    // 进行中的那套只会因为另一台做完或放弃了同一套而消失，不能两套都被合并放弃
    assert.ok(side.ielts.mocks.filter((m) => m.status === 'in-progress').every((m) => merged.elsewhere.has(m.id)), '进行中的模考全没了');
  }
  for (const w of side.ielts.writings || []) {
    if (w.ai) assert.ok(merged.ielts.writings.find((x) => x.id === w.id).ai, `${who} 的 AI 批改丢了`);
  }
}

// 统计不比任何一边少
function checkNoRegression(side, merged, who) {
  const tallies = [['progress', 'perQuestion'], ['transforms', 'perStep']];
  for (const [mod, field] of tallies) {
    for (const [k, v] of Object.entries(side[mod][field])) {
      const m = merged[mod][field][k];
      assert.ok(m && m.seen >= v.seen && m.correct >= v.correct, `${who} 的 ${mod}.${field}[${k}] 倒退：${JSON.stringify(v)} → ${JSON.stringify(m)}`);
    }
  }
  for (const [k, v] of Object.entries(side.srs.items)) {
    const m = merged.srs.items[k];
    assert.ok(m.reps >= v.reps && m.lapses >= v.lapses && m.addedAt <= v.addedAt, `${who} 的 srs[${k}] 次数倒退`);
  }
  for (const [k, v] of Object.entries(side.words.states)) {
    const m = merged.words.states[k];
    assert.ok(m.correct >= v.correct && m.wrong >= v.wrong && m.ts >= v.ts, `${who} 的 words[${k}] 次数倒退`);
  }
  for (const [k, v] of Object.entries(side.dialogues.completed)) {
    const m = merged.dialogues.completed[k];
    assert.ok(m.count >= v.count && m.best >= v.best && m.ts >= v.ts, `${who} 的对话完成记录倒退`);
  }
  for (const [k, v] of Object.entries(side.ielts.knowledge || {})) {
    const m = merged.ielts.knowledge[k];
    assert.ok(m.attempts >= v.attempts && (v.best == null || m.best / m.total >= v.best / v.total), `${who} 的知识库成绩倒退`);
    if (v.readAt) assert.ok(m.readAt && m.readAt <= v.readAt, `${who} 的已读时间不对`);
  }
  if (side.ui['dct-best'] != null) assert.ok(merged.ui['dct-best'] >= side.ui['dct-best'], `${who} 的听写最好成绩倒退`);
}

// 统计和明细一致：这里另写一份朴素的重算，不用 lib/study-rules.js
function checkDerived(data) {
  const seen = {};
  const wrong = {};
  for (const a of data.progress.attempts) {
    const t = seen[a.id] || (seen[a.id] = { seen: 0, correct: 0 });
    t.seen += 1;
    t.correct += a.correct ? 1 : 0;
    if (a.correct) delete wrong[a.id];
    else wrong[a.id] = (wrong[a.id] || 0) + 1;
  }
  assert.deepStrictEqual(data.progress.perQuestion, seen, 'perQuestion 和明细对不上');
  assert.deepStrictEqual(data.progress.wrong, wrong, 'wrong 和明细对不上');
  const steps = {};
  for (const a of data.transforms.attempts) {
    const t = steps[`${a.id}#${a.step}`] || (steps[`${a.id}#${a.step}`] = { seen: 0, correct: 0 });
    t.seen += 1;
    t.correct += a.correct ? 1 : 0;
  }
  assert.deepStrictEqual(data.transforms.perStep, steps, 'perStep 和明细对不上');
}

const SORTED = [...LISTS, ['ielts', 'writings'], ['ielts', 'speakings'], ['ielts', 'listenings'], ['ielts', 'readings'], ['ielts', 'vocabChecks']];
function checkSorted(data) {
  for (const [mod, field] of SORTED) {
    const list = data[mod][field] || [];
    for (let i = 1; i < list.length; i++) assert.ok(!(list[i - 1].ts > list[i].ts), `${mod}.${field} 没按时间排序`);
  }
}

// added 等于合并后比当前多出来的条数（没有上限截断时）
function checkStats(cur, inc, modules) {
  const stat = Object.fromEntries(modules.map((m) => [m.key, m]));
  for (const [mod, field] of LISTS) {
    const have = tally(cur[mod][field]);
    let expected = 0;
    for (const [k, n] of tally(inc[mod][field])) expected += Math.max(0, n - (have.get(k) || 0));
    const p = stat[mod].parts.find((x) => x.name === field);
    assert.strictEqual(p.added, expected, `${mod}.${field} 的新增条数不对`);
  }
  const newItems = Object.keys(inc.srs.items).filter((k) => !(k in cur.srs.items)).length;
  assert.strictEqual(stat.srs.added, newItems, 'srs 新增数不对');
}

/** A、B 互相合并，检查全部性质；返回 [A 合并后, B 合并后] */
function mergeBoth(a, b) {
  freeze(a);
  freeze(b);
  const ab = mergeBackup(a, b);
  const ba = mergeBackup(b, a);
  // 在某一台上已经出分或放弃了的模考
  const elsewhere = new Set([a, b].flatMap((d) => d.ielts.mocks || []).filter((m) => m.status !== 'in-progress').map((m) => m.id));
  for (const [side, who] of [[a, 'A'], [b, 'B']]) {
    checkNothingLost(side, { ...ab.data, elsewhere }, who);
    checkNoRegression(side, ab.data, who);
  }
  assert.deepStrictEqual(learning(ab.data), learning(ba.data), '两个方向合并的学习数据不一致');
  assert.deepStrictEqual(mergeBackup(ab.data, b).data, ab.data, '同一份备份合并第二次，结果变了');
  assert.deepStrictEqual(mergeBackup(ab.data, a).data, ab.data, '把合并前的自己再合并一次，结果变了');
  const again = mergeBackup(ab.data, b).modules.filter((m) => m.changed || m.added || m.updated || m.trimmed);
  assert.deepStrictEqual(again, [], '第二次合并不应该有任何变化');
  // 把合并结果导回另一台：它应当追平
  assert.deepStrictEqual(learning(mergeBackup(b, ab.data).data), learning(ab.data), '导回另一台后没有追平');
  checkDerived(ab.data);
  checkSorted(ab.data);
  checkStats(a, b, ab.modules);
  const settings = (d) => [d.plan, d.ielts.profile, ...DEVICE_UI_KEYS.filter((k) => k !== 'dct-pos').map((k) => d.ui[k])];
  settings(a).forEach((v, i) => {
    if (v !== undefined && i !== 0) assert.deepStrictEqual(settings(ab.data)[i], v, '当前设备的设置被备份改掉了');
  });
  for (const [k, v] of Object.entries(a.plan)) assert.strictEqual(ab.data.plan[k], v, '当前设备的学习计划被改掉了');
  return [ab.data, ba.data];
}

const deviceFrom = (data, ...sources) => {
  const d = withReviews(clone(data));
  for (const s of sources) for (const [id, ts] of Object.entries(s.reviewed)) d.reviewed[id] = Math.max(d.reviewed[id] || 0, ts);
  return d;
};

// 复习进度、单词掌握：整条来自最近一次操作的那台设备
function checkLatestWins(a, b, merged) {
  for (const [id, m] of Object.entries(merged.srs.items)) {
    const ta = a.reviewed[id] || 0;
    const tb = b.reviewed[id] || 0;
    if (!ta && !tb) continue;
    const from = (ta >= tb ? a : b).srs.items[id];
    assert.deepStrictEqual([m.step, m.dueAt], [from.step, from.dueAt], `srs[${id}] 没有采用最近一次复习的进度（A ${ta}，B ${tb}）`);
  }
  for (const [k, m] of Object.entries(merged.words.states)) {
    const sides = [a, b].map((d) => d.words.states[k]).filter(Boolean).sort((x, y) => y.ts - x.ts);
    assert.strictEqual(m.level, sides[0].level, `words[${k}] 没有采用最近一次的掌握程度`);
  }
}

function randomScenario(seed) {
  const r = rng(seed);
  const clock = makeClock(r);
  const removals = r.chance(0.3);
  const base = newDevice();
  const baseOps = study(base, r, clock, r.int(12), false);
  let a = copyDevice(base);
  let b = r.chance(0.25) ? newDevice() : copyDevice(base); // 四分之一的场景里第二台从零开始

  // 两台交替学：时间线上有先有后
  const logs = [];
  for (let i = 0; i < 1 + r.int(4); i++) {
    logs.push(...study(a, r, clock, r.int(6), removals));
    logs.push(...study(b, r, clock, r.int(6), removals));
  }
  // 三分之一的场景里两台各自往下做模考：接着做同一套，或者各开一套
  const mockOnBoth = (n) => {
    if (r.chance(0.33)) for (const d of [a, b, a, b]) for (let i = r.int(n); i > 0; i--) OPS.mock(d, r, clock());
  };
  mockOnBoth(6);
  const [a1, b1] = mergeBoth(a, b);
  checkLatestWins(a, b, a1);

  // 对照：两边的操作按时间先后在一台设备上做一遍，明细和统计应当完全一样
  // （activity 不在内：同一课在两台设备上各打一次卡会记两条，一台设备上只记一条）
  if (!removals) {
    const single = newDevice();
    for (const op of [...baseOps, ...logs]) OPS[op.name](single, rng(op.seed), op.ts);
    for (const k of ['progress', 'transforms', 'exams', 'listen-vocab', 'read-vocab', 'global-vocab', 'path']) {
      assert.deepStrictEqual(a1[k], single[k], `${k} 和在一台设备上学的结果不一致`);
    }
    assert.deepStrictEqual(a1.dialogues.attempts, single.dialogues.attempts, '对话明细和在一台设备上学的结果不一致');
  }

  // 各自继续学，再合并一次
  a = deviceFrom(a1, a, b);
  b = deviceFrom(b1, a, b);
  study(a, r, clock, r.int(8), removals);
  study(b, r, clock, r.int(8), removals);
  mockOnBoth(4);
  const [a2] = mergeBoth(a, b);
  checkLatestWins(a, b, a2);
}

// ---------- 随机坏数据 ----------
function junkValue(r) {
  return r.pick([null, '', 'x', -1, 0, 3, 1e15, true, [], {}, [1], { a: 1 }]);
}
function junkDevice(r) {
  const d = newDevice();
  const times = [T0, T0 + 1, undefined, null, 'x', T0 + DAY];
  const maybe = (o, p = 0.15) => {
    for (const k of Object.keys(o)) {
      if (r.chance(p)) o[k] = junkValue(r);
      else if (r.chance(0.05)) delete o[k];
    }
    if (r.chance(0.1)) o.extraField = junkValue(r);
    return o;
  };
  const many = (n, f) => Array.from({ length: r.int(n) }, f);
  const ts = () => r.pick(times);
  d.progress.attempts = many(12, () => maybe({ id: r.pick(QUESTIONS.slice(0, 4).concat('__proto__', 'constructor')), correct: r.chance(0.5), response: 'a', ts: ts() }));
  for (const q of QUESTIONS.slice(0, 5)) {
    if (r.chance(0.5)) d.progress.perQuestion[q] = maybe({ seen: r.int(6), correct: r.int(6) });
    if (r.chance(0.4)) d.progress.wrong[q] = r.pick([1, 2, 5, null, 'x', true]);
  }
  d.transforms.attempts = many(8, () => maybe({ id: 't1', step: r.int(2), kind: 'k', correct: r.chance(0.5), ts: ts() }));
  if (r.chance(0.5)) d.transforms.perStep['t1#0'] = maybe({ seen: r.int(6), correct: r.int(6) });
  d.activity.log = many(12, () => maybe({ ts: ts(), correct: true, source: 'words' }));
  d.exams.exams = many(4, () => ({ ts: r.pick([T0, T0 + 5]), accuracy: r.int(3) }));
  d.path.runs = many(8, () => maybe({ id: r.pick(['p1', 'p2', 'p3', '', undefined]), ts: ts(), ref: r.pick(PATH_REFS), correct: r.int(15), total: 14, wrong: r.pick([[], ['x'], undefined, 'x']), review: [] }));
  d.path.placements = many(4, () => maybe({ id: r.pick(['q1', 'q2']), ts: ts(), sectionId: r.pick(['a1-2', null]), skipped: [] }));
  d['listen-vocab'].tests = many(4, () => maybe({ ts: ts(), book: 1, estimate: r.int(3) }));
  for (const q of QUESTIONS.slice(0, 4)) {
    if (r.chance(0.6)) d.srs.items[q] = maybe({ step: r.int(9), dueAt: T0 + r.int(5) * DAY, reps: r.int(3), lapses: r.int(3), addedAt: T0 - r.int(5) });
  }
  for (const w of ['apple', 'book', '__proto__']) {
    if (r.chance(0.6)) Object.defineProperty(d.words.states, w, { value: maybe({ level: r.int(4), correct: r.int(3), wrong: r.int(3), ts: ts() }), enumerable: true, configurable: true, writable: true });
    if (r.chance(0.4)) Object.defineProperty(d.words.extras, w, { value: maybe({ word: w, cn: `${r.int(3)}` }), enumerable: true, configurable: true, writable: true });
  }
  d.vocab.stars = many(5, () => maybe({ word: r.pick(['apple', 'Apple ', 'book', '']), cn: `${r.int(3)}`, eg: r.pick(['', 'long example']) }));
  for (const id of DIALOGUES) if (r.chance(0.6)) d.dialogues.completed[id] = maybe({ count: r.int(4), best: r.int(101), last: r.int(101), ts: ts() });
  d.ielts = maybe({
    writings: many(4, () => maybe({ id: r.pick(['w1', 'w2', '', undefined]), text: 't', band: 5, ts: ts(), ai: r.pick([undefined, null, { ts: 1 }, { ts: 2 }]) })),
    readings: many(3, () => maybe({ id: r.pick(['r1', 'r2']), passageId: 'rd-a', mode: 'exam', raw: r.int(3), total: 10, band: 5, ts: T0 + r.int(3) })),
    mocks: many(3, () => maybe(mockLib.createMock({ id: r.pick(['m1', 'm2']), paper: PAPER, examType: 'A', now: T0 + r.int(3) }), 0.05)),
    knowledge: { 'ka-1': maybe({ readAt: r.pick([null, 5, 9]), best: r.int(6), total: 5, attempts: r.int(3) }), Bad: 1 },
    manualDone: { '2026-12-01': r.pick([['a'], ['b', 'a'], 'x', [1]]), nope: ['a'] },
    aiUsage: { '2026-12-01': r.pick([1, 2, 'x', null]) },
    profile: r.pick([{}, { active: true }, { startDate: '2026-12-01' }]),
  }, 0);
  d.ui = maybe({
    'nce-viewed-lessons': many(5, () => r.pick(LESSONS)), 'nce-mastered-lessons': many(5, () => r.pick(LESSONS)),
    'nce-checkin-lessons': { '1-1': r.pick(['2026-12-01', '2026-12-02', null, 3]) }, 'dct-best': r.int(100),
    'dct-last': { avg: r.int(100), date: r.pick(['2026/12/1 08:00:00', '2026/12/10 08:00:00', 'x', undefined]) }, 'dct-pos': { '1-1': r.int(5) },
  });
  d.plan = r.pick([{}, { goal: 5 }, { level: 'x', goal: null }]);
  return clone(d);
}

// ---------- 用例 ----------
test(`随机场景 ${ROUNDS} 轮：不丢、重复合并不变、两边一致、统计与明细一致，再学再合并也成立`, () => {
  for (let i = 0; i < ROUNDS; i++) {
    const seed = SEED + i;
    try {
      randomScenario(seed);
    } catch (e) {
      e.message = `种子 ${seed}（NCE_MERGE_SEED=${seed} NCE_MERGE_ROUNDS=1 可复现）：${e.message}`;
      throw e;
    }
  }
});

test(`随机坏数据 ${ROUNDS} 轮：不抛错、重复合并不变、方向无关、不污染原型`, () => {
  for (let i = 0; i < ROUNDS; i++) {
    const r = rng(SEED * 7 + i);
    const a = freeze(junkDevice(r));
    const b = freeze(junkDevice(r));
    const seed = `第 ${i} 轮`;
    const ab = mergeBackup(a, b).data;
    const ba = mergeBackup(b, a).data;
    // ui / ielts 里被塞了坏值的键不在一致性要求内，只比较学习记录
    const core = (d) => {
      const c = learning(d);
      delete c.ui;
      for (const k of Object.keys(c.ielts)) if (![...IELTS_ID_LISTS, 'vocabChecks', 'knowledge', 'manualDone'].includes(k)) delete c.ielts[k];
      for (const k of MODULE_KEYS) if (k !== 'ielts' && c[k]) c[k] = Object.fromEntries(Object.entries(c[k]).filter(([f]) => f !== 'extraField'));
      return c;
    };
    assert.deepStrictEqual(core(ab), core(ba), `${seed}：两个方向不一致`);
    assert.deepStrictEqual(mergeBackup(ab, b).data, ab, `${seed}：重复合并变了`);
    assert.deepStrictEqual(mergeBackup(ab, a).data, ab, `${seed}：再合并自己变了`);
    checkNoRegressionTallies(a, ab, seed);
    checkNoRegressionTallies(b, ab, seed);
    assert.strictEqual({}.seen, undefined, '污染了 Object.prototype');
    assert.strictEqual(Object.seen, undefined, '污染了 Object');
  }
});
function checkNoRegressionTallies(side, merged, seed) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  for (const [k, v] of Object.entries(side.progress.perQuestion)) {
    if (!n(v.seen) || n(v.correct) > n(v.seen)) continue;
    const m = merged.progress.perQuestion[k];
    assert.ok(m.seen >= n(v.seen) && m.correct >= n(v.correct), `${seed}：perQuestion[${k}] 倒退 ${JSON.stringify(v)} → ${JSON.stringify(m)}`);
  }
}

test('三台设备：先后顺序不影响最后的记录', () => {
  for (let i = 0; i < Math.ceil(ROUNDS / 10); i++) {
    const r = rng(SEED * 13 + i);
    const clock = makeClock(r);
    const base = newDevice();
    study(base, r, clock, 6, false);
    const [a, b, c] = [copyDevice(base), copyDevice(base), copyDevice(base)];
    for (const d of [a, b, c, a, b]) study(d, r, clock, r.int(6), false);
    // 三台各有一套没做完的模考时，先合并哪两台会影响留下哪一套；只要求模考一套不少、进行中的最多一套
    const mocksOf = (data) => {
      const list = data.ielts.mocks || [];
      assert.ok(list.filter((m) => m.status === 'in-progress').length <= 1);
      if (data.ielts.mocks) data.ielts.mocks = list.map(({ status: _s, ...m }) => m);
      return data;
    };
    const left = mergeBackup(mergeBackup(a, b).data, c).data;
    const right = mergeBackup(a, mergeBackup(b, c).data).data;
    assert.deepStrictEqual(mocksOf(learning(left)), mocksOf(learning(right)));
  }
});

test('条数上限：活动、词汇量测试、雅思记录超出时留最新的，之后继续合并不变', () => {
  const a = emptyDevice();
  const b = emptyDevice();
  for (let i = 0; i < activity.MAX; i++) {
    a.activity.log.push({ ts: T0 + i * 10, correct: true, source: 'words' });
    b.activity.log.push({ ts: T0 + i * 10 + 5, correct: true, source: 'words' });
  }
  for (let i = 0; i < MAX_TESTS; i++) {
    a['read-vocab'].tests.push({ ts: T0 + i * 10, estimate: i });
    b['read-vocab'].tests.push({ ts: T0 + i * 10 + 5, estimate: i });
  }
  const reading = (id, ts) => ({ id, passageId: 'rd-a', mode: 'exam', raw: 5, total: 10, band: 5, ts });
  a.ielts.readings = Array.from({ length: 300 }, (_, i) => reading(`a${i}`, T0 + i * 10));
  b.ielts.readings = Array.from({ length: 300 }, (_, i) => reading(`b${i}`, T0 + i * 10 + 5));
  const ab = mergeBackup(a, b);
  const newest = [...a.activity.log, ...b.activity.log].sort((x, y) => x.ts - y.ts).slice(-activity.MAX);
  assert.deepStrictEqual(ab.data.activity.log, newest);
  assert.strictEqual(ab.data['read-vocab'].tests.length, MAX_TESTS);
  assert.strictEqual(ab.data.ielts.readings.length, 300);
  assert.strictEqual(ab.data.ielts.readings[299].id, 'b299');
  const act = ab.modules.find((m) => m.key === 'activity');
  assert.deepStrictEqual([act.added, act.trimmed], [activity.MAX / 2, activity.MAX / 2], '新增多少、挤掉多少要报出来');
  assert.deepStrictEqual(mergeBackup(ab.data, b).data, ab.data);
  assert.deepStrictEqual(learning(mergeBackup(b, a).data), learning(ab.data));
});

test('同一毫秒：一次提交写下的多条相同活动记录不会被并成一条；整卷提交逐题保留', () => {
  const five = Array.from({ length: 5 }, () => ({ ts: T0, correct: true, source: 'comprehension' }));
  const r = mergeModule('activity', { log: five }, { log: five.slice(0, 3) });
  assert.strictEqual(r.value.log.length, 5);
  assert.strictEqual(r.added, 0);
  const back = mergeModule('activity', { log: five.slice(0, 3) }, { log: five });
  assert.deepStrictEqual([back.value.log.length, back.added], [5, 2]);
  const exam = QUESTIONS.map((id) => ({ id, correct: true, response: 'a', ts: T0 }));
  assert.strictEqual(mergeModule('progress', undefined, { attempts: exam, wrong: {}, perQuestion: {} }).value.attempts.length, QUESTIONS.length);
  const sameMs = [{ ts: T0, scope: {}, total: 10, correct: 5 }, { ts: T0, scope: {}, total: 10, correct: 6 }];
  assert.strictEqual(mergeModule('exams', { exams: [sameMs[0]] }, { exams: [sameMs[1]] }).value.exams.length, 2, '同一毫秒但内容不同的两次测验都要留');
});

test('同一题在一次提交里先错后对：错题本按原来的先后算，不因排序改变', () => {
  for (const order of [[false, true], [true, false]]) {
    const db = { attempts: [], wrong: {}, perQuestion: {} };
    for (const correct of order) {
      const a = { id: 'q', correct, response: 'a', ts: T0 };
      db.attempts.push(a);
      rules.tallyQuestion(db, a);
    }
    const r = mergeModule('progress', db, { attempts: [], wrong: {}, perQuestion: {} });
    assert.strictEqual(r.changed, false);
    assert.deepStrictEqual(r.value.wrong, db.wrong);
    const other = mergeModule('progress', { attempts: [], wrong: {}, perQuestion: {} }, db);
    assert.deepStrictEqual(other.value, db);
  }
});

test('复习：另一台上刚答错、被打回的进度不会被次数更多的旧进度盖掉', () => {
  const base = { step: 0, dueAt: T0, reps: 0, lapses: 0, addedAt: T0 };
  const a = { ...base };
  for (let i = 0; i < 6; i++) rules.applyReview(a, true, T0 + i * DAY); // 6 次全对，第 6 档
  const b = { ...a };
  rules.applyReview(b, false, T0 + 9 * DAY); // 另一台后来答错
  const c = { ...a };
  for (let i = 0; i < 3; i++) rules.applyReview(c, true, T0 + (6 + i) * DAY); // 这台又对了 3 次，但都更早
  for (const r of [mergeModule('srs', { items: { q: c } }, { items: { q: b } }), mergeModule('srs', { items: { q: b } }, { items: { q: c } })]) {
    assert.deepStrictEqual(r.value.items.q, { step: 0, dueAt: b.dueAt, reps: 9, lapses: 1, addedAt: T0 });
  }
  // 反过来：答错之后又在另一台答对，以答对为准
  const d = { ...b };
  rules.applyReview(d, true, T0 + 10 * DAY);
  assert.strictEqual(mergeModule('srs', { items: { q: b } }, { items: { q: d } }).value.items.q.step, 1);
});

test('复习：只是加入队列、还没复习过的条目不会把另一台的进度清零', () => {
  const a = { step: 0, dueAt: T0, reps: 0, lapses: 0, addedAt: T0 };
  rules.applyReview(a, true, T0 + DAY);
  const b = { step: 0, dueAt: T0 + 5 * DAY, reps: 0, lapses: 0, addedAt: T0 + 5 * DAY }; // 后来在另一台答错，重新加入
  const r = mergeModule('srs', { items: { q: b } }, { items: { q: a } }).value.items.q;
  assert.deepStrictEqual([r.step, r.dueAt, r.addedAt], [a.step, a.dueAt, T0]);
});

test('由 dueAt 反推的复习时间等于真实的复习时间（每一档、答对答错都对）', () => {
  const it = { step: 0, dueAt: T0, reps: 0, lapses: 0, addedAt: T0 };
  assert.strictEqual(rules.lastReviewAt(it), null);
  let t = T0;
  for (let i = 0; i < 40; i++) {
    t += 12345 + i * DAY;
    rules.applyReview(it, i % 11 !== 10, t);
    assert.strictEqual(rules.lastReviewAt(it), t, `第 ${i} 次`);
  }
});

test('间隔表没有变：合并靠它从已存的 dueAt 倒推复习时间', () => {
  assert.deepStrictEqual(
    { STEPS: rules.STEPS, DAY: rules.DAY, LAPSE_DELAY: rules.LAPSE_DELAY },
    { STEPS: [0, 1, 2, 4, 7, 15, 30, 60], DAY: 86400000, LAPSE_DELAY: 600000 },
    '复习间隔表（lib/study-rules.js）被改了。用户已有的 dueAt 是按旧表算的，lastReviewAt 会把复习时间推错，' +
      '合并两台设备时就会悄悄选错更新的那一边。请先按该文件里的说明把复习时间存进条目，再改表，最后更新这条测试。'
  );
  // 用写死的旧数据再核一遍：2026-12-01 08:00 复习，第 4 档（7 天）到期；答错 10 分钟后到期
  assert.strictEqual(rules.lastReviewAt({ step: 4, dueAt: T0 + 7 * 86400000, reps: 4, lapses: 0, addedAt: 0 }), T0);
  assert.strictEqual(rules.lastReviewAt({ step: 0, dueAt: T0 + 600000, reps: 5, lapses: 1, addedAt: 0 }), T0);
});

test('单词：最近标了「不认识」的不会被旧的「已掌握」盖掉；默写次数取较大', () => {
  const a = { states: { apple: { level: 3, correct: 5, wrong: 1, ts: T0 } }, extras: {} };
  const b = { states: { apple: { level: 0, correct: 2, wrong: 4, ts: T0 + 1 } }, extras: {} };
  const want = { apple: { level: 0, correct: 5, wrong: 4, ts: T0 + 1 } };
  assert.deepStrictEqual(mergeModule('words', a, b).value.states, want);
  assert.deepStrictEqual(mergeModule('words', b, a).value.states, want);
});

test('统计比明细多（明细被截断过）：不倒退、重复合并不增加、两边共有的部分不重复算', () => {
  const at = (id, correct, ts) => ({ id, correct, response: 'a', ts });
  const a = { attempts: [at('q', true, T0)], perQuestion: { q: { seen: 8, correct: 5 } }, wrong: { z: 3 } };
  const b = { attempts: [at('q', false, T0 + 1)], perQuestion: { q: { seen: 8, correct: 4 } }, wrong: { q: 1, z: 2 } };
  const r = mergeModule('progress', a, b).value;
  assert.deepStrictEqual(r.perQuestion.q, { seen: 9, correct: 5 }, '7 次（两边共有的历史）+ 合并后的 2 条明细');
  assert.deepStrictEqual(r.wrong, { q: 1, z: 3 });
  assert.deepStrictEqual(mergeModule('progress', r, b).value, r);
  assert.deepStrictEqual(mergeModule('progress', b, a).value, r);
});

test('明细被截断过的随机场景：统计不倒退、不翻倍，重复合并不变，两个方向一致', () => {
  for (let i = 0; i < Math.ceil(ROUNDS / 3); i++) {
    const r = rng(SEED * 17 + i);
    const clock = makeClock(r);
    const grade = (d, n) => {
      for (let j = 0; j < n; j++) OPS.grade(d, r, clock());
    };
    const base = newDevice();
    grade(base, 2 + r.int(8));
    const full = [copyDevice(base), copyDevice(base)];
    for (const d of full) grade(d, r.int(5));
    const cut = full.map((d) => {
      const c = clone(d);
      if (r.chance(0.6)) c.progress.attempts = c.progress.attempts.slice(-r.int(c.progress.attempts.length)); // 只删明细，统计留着
      return freeze(c);
    });
    const truth = mergeBackup(full[0], full[1]).data.progress.perQuestion;
    const [a, b] = cut;
    const ab = mergeBackup(a, b).data;
    for (const [id, t] of Object.entries(truth)) {
      const m = ab.progress.perQuestion[id];
      const most = (f) => Math.max(...cut.map((d) => (d.progress.perQuestion[id] || { [f]: 0 })[f]));
      assert.ok(m.seen >= most('seen') && m.correct >= most('correct'), `第 ${i} 轮 ${id} 倒退：${JSON.stringify(m)}`);
      assert.ok(m.seen <= t.seen && m.correct <= t.correct, `第 ${i} 轮 ${id} 多算：${JSON.stringify(m)}，实际只做过 ${JSON.stringify(t)}`);
    }
    assert.deepStrictEqual(mergeBackup(b, a).data, ab);
    assert.deepStrictEqual(mergeBackup(ab, b).data, ab);
    assert.deepStrictEqual(mergeBackup(ab, a).data, ab);
  }
});

test('错题本：一边答错、另一边后来答对 → 移出；先对后错 → 留下', () => {
  const side = (correct, ts) => {
    const db = { attempts: [], wrong: {}, perQuestion: {} };
    const a = { id: 'q', correct, response: 'a', ts };
    db.attempts.push(a);
    rules.tallyQuestion(db, a);
    return db;
  };
  assert.deepStrictEqual(mergeModule('progress', side(false, T0), side(true, T0 + 1)).value.wrong, {});
  assert.deepStrictEqual(mergeModule('progress', side(false, T0 + 1), side(true, T0)).value.wrong, { q: 1 });
});

test('取消收藏、取消打勾：另一边还有时会回来（取并集），不会反过来删掉另一边的', () => {
  const star = (word) => ({ word, cn: '义' });
  const r = mergeModule('vocab', { stars: [star('book')] }, { stars: [star('apple'), star('book')] });
  assert.deepStrictEqual(r.value.stars.map((s) => s.word), ['apple', 'book']);
  assert.strictEqual(r.added, 1);
  const ui = mergeModule('ui', { 'nce-mastered-lessons': [] }, { 'nce-mastered-lessons': ['1-1'] });
  assert.deepStrictEqual(ui.value['nce-mastered-lessons'], ['1-1']);
});

test('收藏词保留各自的先后，两边结果一样', () => {
  const s = (w) => ({ word: w });
  const words = (v) => v.value.stars.map((x) => x.word);
  const a = { stars: ['m', 'n', 'z', 'a'].map(s) };
  const b = { stars: ['m', 'n', 'k', 'b'].map(s) };
  const ab = words(mergeModule('vocab', a, b));
  assert.deepStrictEqual(ab, words(mergeModule('vocab', b, a)));
  for (const side of [a, b]) {
    const own = side.stars.map((x) => x.word);
    assert.deepStrictEqual(ab.filter((w) => own.includes(w)), own, '原来的先后被打乱');
  }
});

test('打卡日期：同一课两边日期不同取较早的；听写最近成绩按时间取新的', () => {
  const a = { 'nce-checkin-lessons': { '1-1': '2026-12-02', '1-3': '2026-12-02' }, 'dct-last': { avg: 50, date: '2026/12/9 23:00:00' }, 'dct-best': 50 };
  const b = { 'nce-checkin-lessons': { '1-1': '2026-12-01' }, 'dct-last': { avg: 40, date: '2026/12/10 08:00:00' }, 'dct-best': 90 };
  for (const v of [mergeModule('ui', a, b).value, mergeModule('ui', b, a).value]) {
    assert.deepStrictEqual(v['nce-checkin-lessons'], { '1-1': '2026-12-01', '1-3': '2026-12-02' });
    assert.strictEqual(v['dct-last'].avg, 40);
    assert.strictEqual(v['dct-best'], 90);
  }
});

test('设置：当前设备有的不动并报告「两边不同」，没有的用备份补上', () => {
  const r = mergeModule('plan', { goal: 10 }, { goal: 30, level: 'ielts' });
  assert.deepStrictEqual(r.value, { goal: 10, level: 'ielts' });
  assert.deepStrictEqual([r.kept, r.updated], [['settings'], 1]);
  const on = (date) => ({ profile: { active: true, startDate: '2026-11-24', examDate: date } });
  const off = { profile: { active: false, startDate: null, examDate: '2027-05-24' } };
  assert.strictEqual(mergeModule('ielts', on('2027-05-24'), on('2027-06-30')).value.profile.examDate, '2027-05-24');
  assert.deepStrictEqual(mergeModule('ielts', on('2027-05-24'), on('2027-06-30')).kept, ['settings']);
  assert.strictEqual(mergeModule('ielts', off, on('2027-06-30')).value.profile.examDate, '2027-06-30', '没开启过备考的设备采用备份里的');
  assert.strictEqual(mergeModule('ielts', on('2027-05-24'), off).value.profile.active, true);
});

test('雅思：AI 批改不丢，两边都批过取新的；同一套模考出了分的优先于另一台上放弃的', () => {
  const w = { id: 'w1', text: 't', band: 5, ts: T0 };
  const older = { ...w, ai: { ts: T0 + 8, band: 5 } };
  const reviewed = { ...w, ai: { ts: T0 + 9, band: 6 } };
  for (const [x, y] of [[w, reviewed], [reviewed, w], [older, reviewed], [reviewed, older]]) {
    assert.deepStrictEqual(mergeModule('ielts', { writings: [x] }, { writings: [y] }).value.writings, [reviewed]);
  }
  const m = mockLib.createMock({ id: 'm1', paper: PAPER, examType: 'A', now: T0 });
  const abandoned = clone(m);
  mockLib.abandonMock(abandoned, T0 + 99);
  const finished = { ...clone(m), status: 'finished', finishedAt: T0 + 50, updatedAt: T0 + 50, result: { listening: null, reading: null, writing: null, speaking: null, overall: null, complete: false } };
  for (const [x, y] of [[abandoned, finished], [finished, abandoned]]) {
    assert.deepStrictEqual(mergeModule('ielts', { mocks: [x] }, { mocks: [y] }).value.mocks, [finished]);
  }
});

test('雅思：两台各开了一套模考 → 只留一套进行中，另一套记为放弃、做完的部分还在；方向无关，重复合并不变', () => {
  const start = (id, ts) => mockLib.createMock({ id, paper: PAPER, examType: 'A', now: ts });
  const listeningDone = (m, ts) => {
    mockLib.beginSection(m, 'listening', ts - 1);
    m.sections.listening = { ...m.sections.listening, state: 'done', submittedAt: ts, band: 6, durationSec: 60, raw: 20, total: 40, answers: { 'l1-a': { 1: 'x' } } };
    m.updatedAt = ts;
    return m;
  };
  const cases = [
    ['做得多的留下，哪怕更早开始、更久没动', listeningDone(start('m1', T0), T0 + 10), start('m2', T0 + 500), 'm1'],
    ['做得一样多，留最近还在做的', start('m1', T0), start('m2', T0 + 500), 'm2'],
    ['同一毫秒开始，也只留一套', start('m1', T0), start('m2', T0), 'm1'],
  ];
  for (const [name, m1, m2, keep] of cases) {
    const a = freeze({ mocks: [m1] });
    const b = freeze({ mocks: [m2] });
    const ab = mergeModule('ielts', a, b);
    const byId = Object.fromEntries(ab.value.mocks.map((m) => [m.id, m]));
    const lose = keep === 'm1' ? m2 : m1;
    assert.strictEqual(byId[keep].status, 'in-progress', name);
    assert.deepStrictEqual(byId[lose.id], { ...lose, status: 'abandoned' }, `${name}：除了状态都不变`);
    assert.strictEqual(ab.parts.find((p) => p.name === 'mocks').closed, 1);
    assert.deepStrictEqual(mergeModule('ielts', b, a).value, ab.value, `${name}：方向无关`);
    for (const again of [a, b]) {
      const r = mergeModule('ielts', ab.value, again);
      assert.deepStrictEqual([r.value, r.changed, r.parts.find((p) => p.name === 'mocks').closed], [ab.value, false, 0], `${name}：再合并一次不变`);
    }
  }
  // 被放弃的那套在没同步的那台上又往下做了：下次合并以做得多的为准，仍然只有一套
  const a = { mocks: [start('m1', T0)] };
  const b = { mocks: [start('m2', T0 + 5)] };
  const synced = mergeModule('ielts', a, b).value; // m1 被放弃
  const kept = { mocks: [listeningDone(clone(a.mocks[0]), T0 + 99)] };
  for (const [x, y] of [[synced, kept], [kept, synced]]) {
    const r = mergeModule('ielts', x, y).value.mocks;
    assert.deepStrictEqual(r.map((m) => [m.id, m.status]), [['m1', 'in-progress'], ['m2', 'abandoned']]);
  }
});

test('雅思：同一套模考在两台上进度不同 → 整套取做完部分多的；一样多取较新的；放弃的不会变回进行中', () => {
  const m = mockLib.createMock({ id: 'm1', paper: PAPER, examType: 'A', now: T0 });
  const step = (from, ts, states) => {
    const c = { ...clone(from), updatedAt: ts };
    Object.entries(states).forEach(([k, state]) => {
      c.sections[k] = { ...c.sections[k], state, startedAt: ts, submittedAt: ts };
      if (state === 'done') Object.assign(c.sections[k], { band: 6, durationSec: 9, raw: 1, total: 40 });
    });
    return c;
  };
  const one = step(m, T0 + 50, { listening: 'done' });
  const two = step(m, T0 + 20, { listening: 'done', reading: 'done' });
  const skipped = step(m, T0 + 60, { listening: 'done', reading: 'skipped' });
  const closed = { ...clone(one), status: 'abandoned' };
  for (const [x, y, want] of [[one, two, two], [one, skipped, skipped], [m, one, one], [one, closed, closed]]) {
    assert.deepStrictEqual(mergeModule('ielts', { mocks: [x] }, { mocks: [y] }).value.mocks, [want]);
    assert.deepStrictEqual(mergeModule('ielts', { mocks: [y] }, { mocks: [x] }).value.mocks, [want]);
  }
});

test('雅思：不合法的记录不参与合并，不会挤占条数上限', () => {
  const bad = Array.from({ length: ielts.MAX_RECORDS }, (_, i) => ({ id: `x${i}`, ts: T0 + DAY + i }));
  const good = { id: 'ok', text: 't', band: 5, ts: T0 };
  const r = mergeModule('ielts', { writings: [good] }, { writings: [null, 3, ...bad] });
  assert.deepStrictEqual(r.value.writings, [good]);
  assert.strictEqual(r.changed, false);
});

test('备份的键和合并规则一一对应；闯关加在末尾，原来的键和顺序不变', () => {
  assert.deepStrictEqual([...MODULE_KEYS].sort(), [...KEYS].sort());
  assert.deepStrictEqual(KEYS, ['progress', 'srs', 'vocab', 'plan', 'words', 'transforms', 'ui', 'activity', 'listen-vocab', 'read-vocab', 'global-vocab', 'dialogues', 'ielts', 'exams', 'path']);
});

test('闯关：结构校验。缺的数组补空，坏结构整键跳过，记录里没有 wrong、review 或多出字段都原样保留', () => {
  assert.deepStrictEqual(checkKey('path', {}), { value: { runs: [], placements: [] } });
  const old = { runs: [{ id: 'r1', ts: T0, ref: 'greetings-intro.l1', extra: 1 }], placements: [], later: 2 };
  assert.deepStrictEqual(checkKey('path', old), { value: old });
  for (const bad of [null, [], { runs: {} }, { runs: [null] }, { runs: [], placements: 'x' }, { placements: [3] }]) {
    assert.ok(checkKey('path', bad).error, `应当不合格：${JSON.stringify(bad)}`);
  }
});

// 一句话现在算不算错过：按记录顺序看最后一次出现时有没有答错（朴素重算，读取方的实现在 lib/learning-path-progress.js）
function stillWrong(runs, ref, itemId) {
  let wrong = false;
  for (const run of runs) if (run.ref === ref || (run.review || []).includes(itemId)) wrong = (run.wrong || []).includes(itemId);
  return wrong;
}

test('闯关：两台设备都做过同一关，两条记录和各自的 wrong 都在；先错后对算答对，先对后错算错过', () => {
  const ref = 'greetings-intro.l2';
  const item = `${ref}.s04:build`;
  const run = (id, ts, wrong, extra) => ({ id, ts, ref, correct: 14 - wrong.length, total: 14, durationSec: 60, wrong, review: [], ...extra });
  const missed = run('phone', T0, [item, `${ref}.s05:order`]);
  // 另一台上是在别的关里作为复习题答对的
  const solved = run('mac', T0 + DAY, ['family-people.l1.s01:build'], { ref: 'family-people.l1', review: [item] });
  const again = run('mac2', T0 + DAY, []);
  const side = (...runs) => ({ runs, placements: [] });
  for (const right of [solved, again]) {
    for (const [x, y] of [[missed, right], [right, missed]]) {
      const r = mergeModule('path', side(x), side(y));
      assert.deepStrictEqual(r.value.runs, [missed, right], '按时间排列，wrong、review 整条保留');
      assert.strictEqual(r.added, 1);
      assert.strictEqual(stillWrong(r.value.runs, ref, item), false, '先错后对');
    }
    const later = { ...missed, ts: T0 + 2 * DAY };
    for (const [x, y] of [[later, right], [right, later]]) {
      assert.strictEqual(stillWrong(mergeModule('path', side(x), side(y)).value.runs, ref, item), true, '先对后错');
    }
  }
  // 时间相同时按 id 排，两边算出来一样
  const tie = { ...again, id: 'a', ts: T0 };
  for (const [x, y] of [[missed, tie], [tie, missed]]) {
    assert.deepStrictEqual(mergeModule('path', side(x), side(y)).value.runs.map((v) => v.id), ['a', 'phone']);
  }
});

test('闯关：同 id 内容不同时留有 wrong 的，都有时固定选一份；不设条数上限；定级记录取并集', () => {
  const full = { id: 'r', ts: T0, ref: 'a.l1', correct: 1, total: 2, wrong: ['a.l1.s01:build'], review: [] };
  const { wrong: _w, ...bare } = full;
  const other = { ...full, correct: 2, wrong: [] };
  const merged = (x, y) => mergeModule('path', { runs: [x], placements: [] }, { runs: [y], placements: [] }).value.runs;
  for (const [x, y] of [[full, bare], [bare, full]]) assert.deepStrictEqual(merged(x, y), [full]);
  assert.deepStrictEqual(merged(full, other), merged(other, full));

  const many = (p) => Array.from({ length: 4000 }, (_, i) => ({ ...full, id: `${p}${i}`, ts: T0 + i }));
  const big = mergeModule('path', { runs: many('a'), placements: [] }, { runs: many('b'), placements: [] });
  assert.deepStrictEqual([big.value.runs.length, big.added, big.trimmed], [8000, 4000, 0]);

  const place = (id, sectionId, skipped) => ({ id, ts: T0, sectionId, skipped, correct: 9, total: 12 });
  const [p1, p2] = [place('p1', 'a2-1', ['greetings-intro']), place('p2', null, [])];
  assert.deepStrictEqual(mergeModule('path', { runs: [], placements: [p2] }, { runs: [], placements: [p1] }).value.placements, [p1, p2]);
});

test('空备份、缺的模块：不改动当前数据，也不报有变化', () => {
  const d = newDevice();
  study(d, rng(5), makeClock(rng(6)), 60, false);
  const data = clone(d);
  const r = mergeBackup(data, Object.fromEntries(MODULE_KEYS.map((k) => [k, {}])));
  assert.deepStrictEqual(r.modules.filter((m) => m.changed), []);
  const partial = mergeBackup(data, { exams: { exams: [{ ts: 1 }] } });
  assert.deepStrictEqual(partial.modules.map((m) => m.key), ['exams']);
  assert.deepStrictEqual(partial.data.progress, data.progress);
  assert.deepStrictEqual(mergeBackup({}, data).data, mergeBackup(emptyDevice(), data).data, '合并进空档案');
});

// ---------- 耗时 ----------
function bigDevice(seed, base) {
  const r = rng(seed);
  const d = base ? clone(base) : emptyDevice();
  const from = base ? T0 + 90 * DAY : T0;
  for (let day = 0; day < 90; day++) {
    let t = from + day * DAY + seed * 1000;
    const tick = () => (t += 1000 + r.int(20000));
    for (let i = 0; i < 120; i++) {
      const a = { id: `1-${r.int(1400)}`, correct: r.chance(0.7), response: 'has been working', ts: tick() };
      d.progress.attempts.push(a);
      rules.tallyQuestion(d.progress, a);
    }
    for (let i = 0; i < 40; i++) {
      const a = { id: `t${r.int(600)}`, step: r.int(4), kind: 'translate', correct: r.chance(0.6), ts: tick() };
      d.transforms.attempts.push(a);
      rules.tallyStep(d.transforms, a);
      d.dialogues.attempts.push({ id: `dlg-${r.int(400)}`, turn: r.int(8), correct: r.chance(0.6), ts: tick() });
      const key = `word${r.int(5000)}`;
      d.words.states[key] = { level: r.int(4), correct: r.int(5), wrong: r.int(5), ts: tick() };
      d.words.extras[key] = { word: key, phon: '/wɜːd/', pos: 'n.', cn: '单词；词语', eg: 'This is an example sentence.', band: 2, bandLabel: 'B1', source: 'global' };
      logActivity(d, t, true, 'words');
    }
    for (let i = 0; i < 20; i++) {
      const id = `1-${r.int(1400)}`;
      const it = d.srs.items[id] || { step: 0, dueAt: t, reps: 0, lapses: 0, addedAt: t };
      rules.applyReview(it, r.chance(0.7), tick());
      d.srs.items[id] = it;
    }
    for (let i = 0; i < 20; i++) OPS.pathRun(d, r, tick());
    OPS.exam(d, r, tick());
    listOf(d, 'writings').push({ id: newId(), promptId: 'w1', task: 2, text: 'In recent years many people argue. '.repeat(50), wordCount: 300, band: 6, ts: tick() });
    OPS.listening(d, r, tick());
    OPS.reading(d, r, tick());
    OPS.speaking(d, r, tick());
  }
  return d;
}

function perf() {
  const base = bigDevice(1);
  const a = bigDevice(2, base);
  const b = bigDevice(3, base);
  const mb = (d) => `${(JSON.stringify(d).length / 1048576).toFixed(1)} MB`;
  console.log(`每台：刷题 ${a.progress.attempts.length} 条，句型 ${a.transforms.attempts.length}，对话 ${a.dialogues.attempts.length}，` +
    `单词 ${Object.keys(a.words.states).length}，作文 ${a.ielts.writings.length}；备份 ${mb(a)}；前 90 天两边相同，后 90 天各学各的`);
  const times = [];
  for (let i = 0; i < 7; i++) {
    const t = performance.now();
    const r = mergeBackup(a, b);
    times.push(performance.now() - t);
    if (!i) console.log(`合并后刷题 ${r.data.progress.attempts.length} 条，${mb(r.data)}`);
  }
  const perModule = MODULE_KEYS.map((k) => {
    const t = performance.now();
    mergeModule(k, a[k], b[k]);
    return [k, performance.now() - t];
  }).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, ms]) => `${k} ${ms.toFixed(0)} ms`);
  console.log(`合并耗时：首次 ${times[0].toFixed(0)} ms，中位 ${times.slice().sort((x, y) => x - y)[3].toFixed(0)} ms；最慢的模块：${perModule.join('、')}`);
}

// ---------- 主流程 ----------
if (process.argv.includes('--perf')) {
  perf();
} else {
  let failed = 0;
  for (const t of tests) {
    const start = performance.now();
    try {
      t.fn();
      console.log(`✓ ${t.name}（${Math.round(performance.now() - start)} ms）`);
    } catch (e) {
      failed++;
      console.log(`✗ ${t.name}\n    ${String(e.stack || e.message).split('\n').slice(0, 40).join('\n    ')}`);
    }
  }
  console.log(`\n共 ${tests.length} 项：通过 ${tests.length - failed}，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

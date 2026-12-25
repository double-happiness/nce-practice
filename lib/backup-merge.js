'use strict';
// 把备份里的学习记录合并进当前档案（纯函数：不读写文件、不取当前时间、不改动传入的对象）。
// 规则和取舍见 docs/design/ios-standalone-app-20261216.md §10.2；接口在 routes/backup.js，测试在 scripts/test-backup-merge.js。
//
// 学习记录的规则都满足三条，改规则时不能破坏：
//   - 不丢：两边的每条记录合并后都在（各模块原有的条数上限除外，超出时留最新的）；
//   - 同一份备份合并几次，结果都和一次相同，次数不翻倍；
//   - 和方向无关：A 合并 B 的备份、B 合并 A 的备份，结果一样。平局一律按内容比较决定，不看谁是「当前」。
// 例外是设置类数据（学习计划、雅思备考设置、界面位置）：没有修改时间，判断不了哪边更新，
// 保留当前设备的，当前设备没有的才用备份里的。
//
// 统计（perQuestion、wrong、perStep）用合并后的明细重算，计数函数和线上写入是同一个（lib/study-rules.js）。
const { normKey } = require('./dict');
const { tallyQuestion, tallyStep, lastReviewAt } = require('./study-rules');
const activity = require('./activity');
const { MAX_TESTS } = require('./vocabtest');
const ielts = require('./ielts');
const listening = require('./ielts-listening');
const reading = require('./ielts-reading');
const mockLib = require('./ielts-mock');
const external = require('./ielts-external');
const knowledge = require('./ielts-knowledge');

// ---------------- 通用工具 ----------------

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const num = (v) => (Number.isFinite(v) ? v : -Infinity); // 缺失或非法的数字和谁比都算更小
const count = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const objectOr = (v) => (isPlainObject(v) ? v : {});
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 内容相同就得到相同的字符串：对象的键排序后再序列化 */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) || 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const parts = [];
  for (const k of Object.keys(v).sort()) {
    if (v[k] !== undefined) parts.push(`${JSON.stringify(k)}:${canonical(v[k])}`);
  }
  return `{${parts.join(',')}}`;
}

const sortedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();

/** 二选一：依次比较 ranks（返回数字，大的优先），都相同再比内容。结果和参数顺序无关 */
function choose(x, y, ranks, contentOf = canonical) {
  if (x === y) return x;
  for (const rank of ranks) {
    const d = rank(y) - rank(x); // 两边都是 -Infinity 时是 NaN，视为平局
    if (d) return d > 0 ? y : x;
  }
  return contentOf(x) <= contentOf(y) ? x : y;
}

/**
 * 同一个键两边都有时合成一条：整条取 ranks 更高的一边，累计值（max）取较大的，起始时间（min）取较早的。
 * 累计值取较大而不是相加：分不清两边各自从哪一份开始累计，相加会让重复合并的次数翻倍。
 */
function mergeEntry(x, y, { ranks, max = [], min = [] }) {
  const separate = new Set([...max, ...min]);
  const rest = (v) => canonical(Object.fromEntries(Object.entries(v).filter(([k]) => !separate.has(k))));
  const out = { ...choose(x, y, ranks, rest) };
  const valid = (f) => [x[f], y[f]].filter(Number.isFinite);
  for (const f of max) out[f] = Math.max(0, ...valid(f));
  for (const f of min) {
    if (valid(f).length) out[f] = Math.min(...valid(f));
    else delete out[f];
  }
  return out;
}

/** 按键合并两个对象。只在一边的键也过一遍 mergeValue（和自己合），坏掉的计数这样才会得到同样的修正 */
function mergeMap(cur, inc, mergeValue) {
  const entries = [];
  let added = 0;
  let updated = 0;
  for (const k of sortedKeys(cur, inc)) {
    const isNew = !hasOwn(cur, k);
    const x = isNew ? inc[k] : cur[k];
    const v = mergeValue(x, hasOwn(inc, k) ? inc[k] : x, k);
    if (isNew) added++;
    else if (v !== x && canonical(v) !== canonical(x)) updated++;
    entries.push([k, v]);
  }
  // fromEntries 定义的是自有属性，备份里名为 __proto__ 的键也不会改到原型
  return { value: Object.fromEntries(entries), added, updated };
}

/**
 * 合并两个有先后顺序、已去重的键列表，各自的相对顺序都保留；两边顺序冲突时按字典序。
 * 收藏词和已学课程没有时间戳，只有数组顺序。
 */
function mergeOrder(a, b) {
  const inA = new Set(a);
  const inB = new Set(b);
  const taken = new Set();
  const out = [];
  let i = 0;
  let j = 0;
  for (;;) {
    while (i < a.length && taken.has(a[i])) i++;
    while (j < b.length && taken.has(b[j])) j++;
    if (i >= a.length && j >= b.length) return out;
    const x = a[i];
    const y = b[j];
    let next;
    if (i >= a.length) next = y;
    else if (j >= b.length) next = x;
    else {
      // 另一边也有、但还没轮到的先等着，否则会打乱另一边的顺序
      const xReady = x === y || !inB.has(x);
      const yReady = x === y || !inA.has(y);
      if (xReady !== yReady) next = xReady ? x : y;
      else next = x <= y ? x : y;
    }
    taken.add(next);
    out.push(next);
  }
}

// ---------------- 记录列表 ----------------

const part = (name, r) => ({ name, added: r.added || 0, updated: r.updated || 0, trimmed: r.trimmed || 0 });
const keepLast = (max) => (list) => (list.length > max ? list.slice(-max) : list);

function countKeys(items) {
  const m = new Map();
  for (const x of items) m.set(x.key, (m.get(x.key) || 0) + 1);
  return m;
}

// items 里超出 other 已有份数的那些
function beyond(items, other) {
  const left = countKeys(other);
  return items.filter((x) => {
    const n = left.get(x.key) || 0;
    if (n) left.set(x.key, n - 1);
    return !n;
  });
}

// 同一毫秒的两组记录合成一组。内容完全相同的记录按「份数取较大」算，不能简单去重：
// 理解训练一次提交 5 题会写下 5 条 { ts, correct, source } 完全相同的活动记录，它们是 5 条不同的练习。
// 组内保留原来的先后（一次交卷的多道题）：错题本的重算依赖它。同一批记录在两边顺序相同，取更全的那份即可；
// 只有两台设备恰好在同一毫秒各写了不同的记录时才按内容排。
function mergeSameTime(a, b, extraA, extraB) {
  if (extraA.length && extraB.length) return a.concat(extraB).sort((x, y) => compareText(x.key, y.key));
  if (extraA.length) return a;
  if (extraB.length) return b;
  const text = (list) => list.map((x) => x.key).join('\n');
  return text(a) <= text(b) ? a : b;
}

/**
 * 合并没有 id 的记录，按 ts 从早到晚排列。同一条记录从一台设备迁到另一台时内容逐字相同，用整条内容认；
 * 内容里带毫秒时间戳，两台设备各自产生的记录不会碰巧相同。
 * onlyCur / onlyInc：只有一边有的记录，重算统计时用。
 */
function mergeLog(cur, inc, max = Infinity) {
  const wrap = (list) => list.map((r) => ({ key: canonical(r), r }));
  const byTime = (items) => {
    const m = new Map();
    for (const x of items) {
      const ts = num(x.r.ts);
      if (m.has(ts)) m.get(ts).push(x);
      else m.set(ts, [x]);
    }
    return m;
  };
  const a = wrap(cur);
  const groupsA = byTime(a);
  const groupsB = byTime(wrap(inc));
  const times = [...new Set([...groupsA.keys(), ...groupsB.keys()])].sort((x, y) => x - y);
  let all = [];
  const onlyCur = [];
  const onlyInc = [];
  for (const t of times) {
    const ga = groupsA.get(t) || [];
    const gb = groupsB.get(t) || [];
    const extraA = beyond(ga, gb);
    const extraB = beyond(gb, ga);
    for (const x of extraA) onlyCur.push(x.r);
    for (const x of extraB) onlyInc.push(x.r);
    for (const x of mergeSameTime(ga, gb, extraA, extraB)) all.push(x);
  }
  all = keepLast(max)(all);
  const counts = { added: beyond(all, a).length, updated: 0, trimmed: beyond(a, all).length };
  return { list: all.map((x) => x.r), ...counts, onlyCur, onlyInc };
}

const recordKey = (r) => (typeof r.id === 'string' && r.id ? `id:${r.id}` : `content:${canonical(r)}`);

/**
 * 合并带 id（UUID）的记录：同 id 是同一条，内容不同时按 ranks 选一份；按 tsOf 从早到晚排列后交给 finish 限量、收尾。
 */
function mergeById(cur, inc, { ranks = [], tsOf = (r) => r.ts, finish }) {
  const index = (list) => {
    const m = new Map();
    for (const r of list) {
      const k = recordKey(r);
      m.set(k, m.has(k) ? choose(m.get(k), r, ranks) : r);
    }
    return m;
  };
  const a = index(cur);
  const all = new Map(a);
  for (const [k, r] of index(inc)) all.set(k, all.has(k) ? choose(all.get(k), r, ranks) : r);
  const rows = [...all].sort((x, y) => num(tsOf(x[1])) - num(tsOf(y[1])) || compareText(x[0], y[0]));
  const list = finish(rows.map((x) => x[1]));
  let added = 0;
  let updated = 0;
  for (const r of list) {
    const old = a.get(recordKey(r));
    if (!old) added++;
    else if (r !== old && canonical(r) !== canonical(old)) updated++;
  }
  return { list, added, updated, trimmed: a.size - (list.length - added) };
}

// ---------------- 由明细重算的统计 ----------------

const emptyTallies = (field) => ({ [field]: Object.create(null), wrong: Object.create(null) });

function replay(db, attempts, tally) {
  for (const a of attempts) if (a.id != null) tally(db, a);
  return db;
}

/**
 * 重算 { seen, correct } 计数（field 是 perQuestion 或 perStep）和错题本。
 *
 * 存的数可能比明细多（明细被截断过，或者来自更早的版本）。每一边先算出「存的数 − 明细能解释的数」，
 * 取两边较大的作为起点，再把合并后的明细逐条记上去，所以统计不会比任何一边少；
 * 合并后的结果再合并一次，多出来的部分还是同一个数，不会越加越多。
 * 明细能解释的数 = 自己的明细 + 另一边独有、又不晚于自己最早一条的明细：截断总是从最早的开始，
 * 那些多半就是自己截断掉的，不这样扣掉会算两遍。
 * （现在刷题和句型转换的明细都不设上限，正常数据里没有这种差额。）
 */
function rebuildTallies(a, b, log, field, tally) {
  const db = emptyTallies(field);
  for (const [side, others] of [[a, log.onlyInc], [b, log.onlyCur]]) {
    const oldest = side.attempts.reduce((t, x) => Math.min(t, num(x.ts)), Infinity);
    const known = others.filter((x) => num(x.ts) <= oldest).concat(side.attempts);
    const own = replay(emptyTallies(field), known, tally)[field];
    for (const [k, stored] of Object.entries(side[field])) {
      const seen = count(stored.seen) - (own[k] ? own[k].seen : 0);
      const correct = count(stored.correct) - (own[k] ? own[k].correct : 0);
      if (seen <= 0 && correct <= 0) continue;
      const base = db[field][k] || { seen: 0, correct: 0 };
      db[field][k] = { seen: Math.max(base.seen, seen), correct: Math.max(base.correct, correct) };
    }
    // 错题本同理：明细里答对过的题，是否还在错题本由重放决定；从没答对过的，补上明细之外的答错次数
    const solved = new Set(known.filter((x) => x.correct).map((x) => String(x.id)));
    const wrongs = new Map();
    for (const x of known) if (!x.correct) wrongs.set(String(x.id), (wrongs.get(String(x.id)) || 0) + 1);
    for (const [id, n] of Object.entries(side.wrong || {})) {
      const extra = (count(n) || 1) - (wrongs.get(id) || 0);
      if (!solved.has(id) && extra > 0) db.wrong[id] = Math.max(db.wrong[id] || 0, extra);
    }
  }
  replay(db, log.list, tally);
  const tallies = Object.entries(db[field])
    .filter(([, t]) => t.seen > 0)
    .map(([k, t]) => [k, { seen: t.seen, correct: Math.min(t.correct, t.seen) }]);
  tallies.sort((x, y) => compareText(x[0], y[0]));
  const wrong = Object.entries(db.wrong).sort((x, y) => compareText(x[0], y[0]));
  return { tallies: Object.fromEntries(tallies), wrong: Object.fromEntries(wrong) };
}

// ---------------- 各模块 ----------------
// 每个函数返回 { value, parts, kept? }；kept 列出两边不同、保留了当前设备的设置。
// 没列到的字段（将来的版本加的）两边都有时留当前的。

function mergeProgress(cur, inc) {
  const log = mergeLog(cur.attempts, inc.attempts);
  const { tallies, wrong } = rebuildTallies(cur, inc, log, 'perQuestion', tallyQuestion);
  return {
    value: { ...inc, ...cur, attempts: log.list, wrong, perQuestion: tallies },
    parts: [part('attempts', log)],
  };
}

function mergeTransforms(cur, inc) {
  const log = mergeLog(cur.attempts, inc.attempts);
  const { tallies } = rebuildTallies(cur, inc, log, 'perStep', tallyStep);
  return { value: { ...inc, ...cur, attempts: log.list, perStep: tallies }, parts: [part('attempts', log)] };
}

// 复习进度以最近一次复习的那边为准，而不是 reps 大的：在另一台上刚答错、被打回第 0 档时，
// reps 大的那边反而是旧进度。没复习过的（只是加入了队列）排在复习过的后面，和线上「已在队列里就不重复加」一致。
const SRS_SPEC = {
  ranks: [
    (it) => {
      const t = lastReviewAt(it);
      return t === null ? -Infinity : t;
    },
    (it) => -(Number.isFinite(it.dueAt) ? it.dueAt : Infinity), // 同一时刻：先到期的，多复习一次没有坏处
  ],
  max: ['reps', 'lapses'],
  min: ['addedAt'],
};

function mergeSrs(cur, inc) {
  const items = mergeMap(cur.items, inc.items, (x, y) => mergeEntry(x, y, SRS_SPEC));
  return { value: { ...inc, ...cur, items: items.value }, parts: [part('items', items)] };
}

// 掌握程度以最近一次操作的那边为准；默写对错次数是累计值
const WORD_SPEC = { ranks: [(s) => num(s.ts), (s) => num(s.level)], max: ['correct', 'wrong'] };

function mergeWords(cur, inc) {
  const tsOf = (side, k) => (hasOwn(side.states, k) ? num(side.states[k].ts) : -Infinity);
  const states = mergeMap(cur.states, inc.states, (x, y) => mergeEntry(x, y, WORD_SPEC));
  // 词条资料（释义、例句）自己没有时间，跟着同一个词最近一次操作的那边走
  const extras = mergeMap(cur.extras, inc.extras, (x, y, k) => {
    const d = tsOf(inc, k) - tsOf(cur, k);
    if (d) return d > 0 ? y : x;
    return choose(x, y, []);
  });
  return { value: { ...inc, ...cur, states: states.value, extras: extras.value }, parts: [part('states', states)] };
}

function mergeVocab(cur, inc) {
  // 和 routes/vocab.js 的 dedupeStars 一致：同一个词只留先出现的，没有词的丢掉
  const index = (stars) => {
    const m = new Map();
    for (const s of stars) {
      const k = normKey(s.word);
      if (k && !m.has(k)) m.set(k, s);
    }
    return m;
  };
  const a = index(cur.stars);
  const b = index(inc.stars);
  const richer = [(s) => canonical(s).length];
  let added = 0;
  const stars = mergeOrder([...a.keys()], [...b.keys()]).map((k) => {
    if (!a.has(k)) {
      added++;
      return b.get(k);
    }
    return b.has(k) ? choose(a.get(k), b.get(k), richer) : a.get(k);
  });
  return { value: { ...inc, ...cur, stars }, parts: [part('stars', { added })] };
}

// 完成次数只有一个总数、没有明细：两边各自完成的轮次分不开，取较大值（可能少算，不会多算）
const COMPLETED_SPEC = { ranks: [(c) => num(c.ts), (c) => num(c.last)], max: ['count', 'best'] };

function mergeDialogues(cur, inc) {
  const log = mergeLog(cur.attempts, inc.attempts);
  const completed = mergeMap(cur.completed, inc.completed, (x, y) => mergeEntry(x, y, COMPLETED_SPEC));
  return {
    value: { ...inc, ...cur, attempts: log.list, completed: completed.value },
    parts: [part('attempts', log), part('completed', completed)],
  };
}

const mergeListModule = (field, max) => (cur, inc) => {
  const log = mergeLog(cur[field], inc[field], max);
  return { value: { ...inc, ...cur, [field]: log.list }, parts: [part(field, log)] };
};

// 闯关：两边的记录按 id 取并集，每条的 wrong、review 跟着整条走，不跨记录合并。
// 完成、最好成绩、哪句还算错过都由读取方按 ts 从早到晚现算，这里只要保证记录齐全、顺序固定（ts 相同按 id）。
// 同 id 内容不同正常不会出现；真遇到时优先留有 wrong 的，否则错句会丢。
function mergePath(cur, inc) {
  const finish = (list) => list; // 不设上限：截断会让已完成的关变回未完成
  const runs = mergeById(cur.runs, inc.runs, { ranks: [(r) => (Array.isArray(r.wrong) ? 1 : 0)], finish });
  const placements = mergeById(cur.placements, inc.placements, { finish });
  return {
    value: { ...inc, ...cur, runs: runs.list, placements: placements.list },
    parts: [part('runs', runs), part('placements', placements)],
  };
}

// 设置类：保留当前的，当前没有的用备份里的
function mergeSettings(cur, inc) {
  const value = { ...inc };
  for (const [k, v] of Object.entries(cur)) if (v != null || value[k] == null) value[k] = v;
  const filled = Object.keys(inc).filter((k) => inc[k] != null && cur[k] == null).length;
  const differs = Object.keys(inc).some((k) => inc[k] != null && cur[k] != null && canonical(inc[k]) !== canonical(cur[k]));
  return { value, filled, differs };
}

function mergePlan(cur, inc) {
  const r = mergeSettings(cur, inc);
  return { value: r.value, parts: [part('settings', { updated: r.filled })], kept: r.differs ? ['settings'] : [] };
}

// 听写成绩里的 date 是 toLocaleString('zh-CN') 的文本，如 2026/12/17 14:03:22；换成可比较的数，认不出的算最旧
function localTextTime(v) {
  const m = /^(\d{4})\D(\d{1,2})\D(\d{1,2})\D+(\d{1,2}):(\d{2}):(\d{2})/.exec(String(objectOr(v).date || ''));
  return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : -Infinity;
}

// 界面状态逐个键判断。学习成果跟着人走：已学、已掌握、打卡、听写最好成绩和最近成绩。
// 其余是「上次看到哪」和各种选中项，属于设备，按设置处理：
// 最近学习课、听写断点、对话书签、单词子页、查词典的册别与搜索历史、新手引导。
function mergeUi(cur, inc) {
  const value = mergeSettings(cur, inc).value;
  const parts = [];

  for (const [key, name] of [['nce-viewed-lessons', 'viewed'], ['nce-mastered-lessons', 'mastered']]) {
    if (!Array.isArray(cur[key]) && !Array.isArray(inc[key])) continue;
    const unique = (v) => [...new Set(Array.isArray(v) ? v.map(String) : [])];
    const a = unique(cur[key]);
    value[key] = mergeOrder(a, unique(inc[key]));
    parts.push(part(name, { added: value[key].length - a.length }));
  }

  const CHECKIN = 'nce-checkin-lessons';
  if (isPlainObject(cur[CHECKIN]) || isPlainObject(inc[CHECKIN])) {
    // 同一课两边都打过卡：留较早的日期
    const r = mergeMap(objectOr(cur[CHECKIN]), objectOr(inc[CHECKIN]), (x, y) => (String(x) <= String(y) ? x : y));
    value[CHECKIN] = r.value;
    parts.push(part('checkins', r));
  }

  const best = [cur['dct-best'], inc['dct-best']].filter(Number.isFinite);
  if (best.length) value['dct-best'] = Math.max(...best);
  if (isPlainObject(cur['dct-last']) && isPlainObject(inc['dct-last'])) {
    value['dct-last'] = choose(cur['dct-last'], inc['dct-last'], [localTextTime]);
  }
  const changed = (k) => canonical(value[k]) !== canonical(cur[k]);
  parts.push(part('dictation', { updated: changed('dct-best') || changed('dct-last') ? 1 : 0 }));

  // 听写断点按课补齐，同一课以当前设备为准
  if (isPlainObject(cur['dct-pos']) && isPlainObject(inc['dct-pos'])) value['dct-pos'] = { ...inc['dct-pos'], ...cur['dct-pos'] };
  return { value, parts };
}

// ---- 雅思 ----

const doneSections = (m) => mockLib.SECTIONS.filter((k) => m.sections[k].state === 'done').length;

/**
 * 进行中的模考最多留一套，其余记为放弃：接口和页面都按「最多一套」设计，多出来的没法单独继续或放弃。
 * 留做完部分多的，一样多时留最近还在做的。放弃只改状态，做完的部分和作答都还在。
 * 放弃时间用那套自己的最后更新时间，不取当前时间：两台设备各合并一次、同一份备份合并几次，结果才会一样。
 */
function keepOneActive(mocks) {
  const active = mocks.filter((m) => m.status === 'in-progress');
  if (active.length < 2) return mocks;
  const kept = active.reduce((x, y) => choose(x, y, [doneSections, (m) => m.updatedAt]));
  return mocks.map((m) => {
    if (m.status !== 'in-progress' || m === kept) return m;
    const closed = { ...m };
    mockLib.abandonMock(closed, m.updatedAt);
    return closed;
  });
}

// 单条过校验：不直接清洗整个列表，是因为清洗函数会顺手按数组位置截断，要等合并、排好序之后再限量
const validBy = (sanitize) => (raw) => (Array.isArray(raw) ? raw.filter((r) => sanitize([r]).length === 1) : []);

const IELTS_LISTS = {
  writings: {
    valid: (raw) => ielts.validRecords('writings', raw),
    // 作文提交后只有 AI 批改会改它：有批改的优先，都有时取较新的
    ranks: [(r) => (isPlainObject(r.ai) ? 1 : 0), (r) => num(objectOr(r.ai).ts)],
    finish: keepLast(ielts.MAX_RECORDS),
  },
  speakings: { valid: (raw) => ielts.validRecords('speakings', raw), finish: keepLast(ielts.MAX_RECORDS) },
  listenings: { valid: listening.sanitizeListenings, finish: keepLast(listening.MAX_LISTENINGS) },
  readings: { valid: validBy(reading.sanitizeReadings), finish: keepLast(reading.MAX_READINGS) },
  mocks: {
    valid: validBy(mockLib.sanitizeMocks),
    // 同一套模考在两边进度不同，整套取一份：出了分的优先，再看做完的部分多少，再看更新时间。
    // 不按部分拼：各部分是按顺序做的，拼出来的状态和总分对不上。没取的那份里做完的部分，
    // 成绩和作文仍在听力、阅读、写作、口语各自的记录里。
    // 都一样时取放弃的：上次合并时放弃的那套，再遇到备份里的旧状态不会又变回进行中。
    ranks: [(m) => (m.status === 'finished' ? 1 : 0), doneSections, (m) => m.updatedAt, (m) => (m.status === 'abandoned' ? 1 : 0)],
    tsOf: (m) => m.createdAt,
    finish: (list) => keepOneActive(mockLib.sanitizeMocks(list)),
  },
  externalTests: { valid: validBy(external.sanitizeExternalTests), finish: external.sanitizeExternalTests },
};

// 外部任务打勾 { 日期: [任务] }：每天取并集。400 天以前的由 lib/ielts.js 读取时清理，这里不管
function mergeManualDone(cur, inc) {
  const keysOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
  const entries = [];
  let added = 0;
  for (const date of sortedKeys(cur, inc)) {
    if (!ielts.isValidDateKey(date)) continue;
    const a = new Set(keysOf(cur[date]));
    const all = [...new Set([...a, ...keysOf(inc[date])])].sort();
    if (all.length) entries.push([date, all]);
    added += all.length - a.size;
  }
  return { value: Object.fromEntries(entries), added };
}

// 知识库每篇 { readAt, best, total, attempts }：没有整条的更新时间，逐个字段合
function mergeKnowledge(x, y) {
  const reads = [x.readAt, y.readAt].filter(Number.isFinite);
  const ratio = (e) => (e.total ? e.best / e.total : -Infinity);
  const top = choose(x, y, [ratio, (e) => num(e.total)]);
  return {
    readAt: reads.length ? Math.min(...reads) : null, // 记的是第一次读完的时间
    best: top.best,
    total: top.total,
    attempts: Math.max(x.attempts, y.attempts),
  };
}

// AI 批改的每日次数 { 日期: n }：取较大值
function mergeDailyMax(cur, inc) {
  return mergeMap(cur, inc, (x, y) => Math.max(count(x), count(y))).value;
}

const prepStarted = (p) => isPlainObject(p) && (p.active === true || typeof p.startDate === 'string');

function mergeIelts(cur, inc) {
  const value = { ...inc, ...cur };
  const parts = [];
  const kept = [];
  const either = (k) => cur[k] !== undefined || inc[k] !== undefined;

  for (const [field, spec] of Object.entries(IELTS_LISTS)) {
    if (!either(field)) continue;
    const sides = [spec.valid(cur[field]), spec.valid(inc[field])];
    const r = mergeById(...sides, spec);
    value[field] = r.list;
    const p = part(field, r);
    if (field === 'mocks') {
      // closed：两边各有一套没做完、因为合并才放弃的套数，预览里要说明
      const already = new Set(sides.flat().filter((m) => m.status === 'abandoned').map((m) => m.id));
      p.closed = r.list.filter((m) => m.status === 'abandoned' && !already.has(m.id)).length;
    }
    parts.push(p);
  }
  if (either('vocabChecks')) {
    const valid = (raw) => ielts.validRecords('vocabChecks', raw);
    const r = mergeLog(valid(cur.vocabChecks), valid(inc.vocabChecks), ielts.MAX_VOCAB_CHECKS);
    value.vocabChecks = r.list;
    parts.push(part('vocabChecks', r));
  }
  if (either('knowledge')) {
    const clean = knowledge.sanitizeKnowledgeProgress;
    const r = mergeMap(clean(cur.knowledge), clean(inc.knowledge), mergeKnowledge);
    value.knowledge = r.value;
    parts.push(part('knowledge', r));
  }
  if (either('manualDone')) {
    const r = mergeManualDone(objectOr(cur.manualDone), objectOr(inc.manualDone));
    value.manualDone = r.value;
    parts.push(part('manualDone', r));
  }
  if (either('aiUsage')) value.aiUsage = mergeDailyMax(objectOr(cur.aiUsage), objectOr(inc.aiUsage));

  // 备考设置（考试日期、目标分、开始日）当一个整体：当前设备从没开启过备考才用备份里的
  if (!prepStarted(cur.profile) && prepStarted(inc.profile)) {
    value.profile = inc.profile;
    parts.push(part('settings', { updated: 1 }));
  } else if (prepStarted(cur.profile) && prepStarted(inc.profile) && canonical(cur.profile) !== canonical(inc.profile)) {
    kept.push('settings');
  }
  return { value, parts, kept };
}

// ---------------- 入口 ----------------

const mergeTests = mergeListModule('tests', MAX_TESTS);

// 键与 routes/backup.js 的 KEYS 一致；empty 是读取方认的空数据，也用来补缺的字段
const MODULES = {
  progress: { empty: { attempts: [], wrong: {}, perQuestion: {} }, merge: mergeProgress },
  srs: { empty: { items: {} }, merge: mergeSrs },
  vocab: { empty: { stars: [] }, merge: mergeVocab },
  plan: { empty: {}, merge: mergePlan },
  words: { empty: { states: {}, extras: {} }, merge: mergeWords },
  transforms: { empty: { attempts: [], perStep: {} }, merge: mergeTransforms },
  ui: { empty: {}, merge: mergeUi },
  activity: { empty: { log: [] }, merge: mergeListModule('log', activity.MAX) },
  'listen-vocab': { empty: { tests: [] }, merge: mergeTests },
  'read-vocab': { empty: { tests: [] }, merge: mergeTests },
  'global-vocab': { empty: { tests: [] }, merge: mergeTests },
  dialogues: { empty: { attempts: [], completed: {} }, merge: mergeDialogues },
  ielts: { empty: {}, merge: mergeIelts },
  exams: { empty: { exams: [] }, merge: mergeListModule('exams') },
  path: { empty: { runs: [], placements: [] }, merge: mergePath },
};

/**
 * 合并一个模块。current、incoming 都要先过 routes/backup.js 的结构校验；当前档案没有这个文件时 current 传 undefined。
 * @returns {{ key, value, changed, added, updated, trimmed, parts, kept }}
 *   value 合并后的整份数据；changed 为 false 时不用写文件。
 *   added / updated / trimmed：新增、更新、因条数上限挤掉的当前记录，是 parts 各项之和。
 */
function mergeModule(key, current, incoming) {
  const mod = MODULES[key];
  if (!mod) throw new Error(`没有这个模块的合并规则：${key}`);
  const cur = { ...mod.empty, ...objectOr(current) };
  const { value, parts, kept = [] } = mod.merge(cur, { ...mod.empty, ...objectOr(incoming) });
  const sum = (f) => parts.reduce((n, p) => n + p[f], 0);
  const totals = { added: sum('added'), updated: sum('updated'), trimmed: sum('trimmed') };
  const changed = totals.added + totals.updated + totals.trimmed > 0 || canonical(value) !== canonical(cur);
  return { key, value, changed, ...totals, parts, kept };
}

/**
 * 合并整份备份：incoming 里有的模块才处理。
 * @param {object} current  { 键: 数据 }，缺的键视为没有数据
 * @param {object} incoming 备份文件的 data
 * @returns {{ data: object, modules: object[] }} data 是合并后的 { 键: 数据 }；modules 是各模块的统计（不含数据）
 */
function mergeBackup(current, incoming) {
  const data = { ...current };
  const modules = [];
  for (const key of Object.keys(MODULES)) {
    if (!hasOwn(incoming, key)) continue;
    const { value, ...stats } = mergeModule(key, current[key], incoming[key]);
    data[key] = value;
    modules.push(stats);
  }
  return { data, modules };
}

module.exports = { mergeModule, mergeBackup, MODULE_KEYS: Object.keys(MODULES) };

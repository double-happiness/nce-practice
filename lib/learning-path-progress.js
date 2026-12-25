'use strict';
// 闯关进度：path.json 只存记录，完成、星级、当前位置、旧句复习题全部由记录现算；错词写进单词复习。
// 设计见 docs/design/learning-path-20261225.md §4.8、§6.6～§7.4、§9。

const profile = require('./profile');
const { readJSON, writeJSONAtomic } = require('./store');
const { recordTime } = require('./client-ts');
const { isValidClientId } = require('./client-dedupe');
const { normKey } = require('./dict');
const { findEntry } = require('./wordlookup');
const wordSrs = require('./word-srs');
const content = require('./learning-path');
const { LESSON_REF_RE, STORY_ID_RE, GRAMMAR_ID_RE, SENTENCE_ID_RE } = require('./learning-path-rules');

const FILE = 'path.json';
const MAX_ANSWERS = 60;
const MAX_REVIEW_QUESTIONS = 2;
const MAX_REVIEW_WORDS = 8;
const MAX_DURATION_SEC = 24 * 3600;
const PRACTICE_BELOW = 85; // 核心单元首次正确率（%）低于它，巩固单元才排进主线；自定的经验值
const PLACEMENT_PASS = 3; // 一轮 4 题答对几道算会

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);

// ---------- 读写记录 ----------

// 时间相同时按 id 排，两台设备合并后算出来的结果一样
function byTime(a, b) {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const numberOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
const strings = (value) => list(value).filter((item) => typeof item === 'string');

function loadRaw() {
  const raw = readJSON(profile.file(FILE), null);
  const base = isObject(raw) ? raw : {};
  return { ...base, runs: list(base.runs), placements: list(base.placements) };
}

// 只用于计算的规整副本，按时间排序；字段缺失或类型不对时补默认值，不丢整条记录
function normalize(raw) {
  const common = (item) => ({
    ...item,
    id: String(item.id),
    ts: numberOr(item.ts, 0),
    correct: numberOr(item.correct, 0),
    total: numberOr(item.total, 0),
  });
  return {
    runs: raw.runs
      .filter((run) => isObject(run) && typeof run.ref === 'string')
      .map((run) => ({
        ...common(run),
        wrong: strings(run.wrong),
        review: strings(run.review),
        answered: Array.isArray(run.answered) ? strings(run.answered) : null,
      }))
      .sort(byTime),
    placements: raw.placements
      .filter(isObject)
      .map((item) => ({ ...common(item), skipped: strings(item.skipped) }))
      .sort(byTime),
  };
}

const load = () => normalize(loadRaw());

/**
 * 要写入时用：结构不对就抛异常，不写文件。loadRaw 会把坏的 runs 当成空数组，照着写回去旧数据就没了。
 * 缺少字段是正常的，当成还没有记录
 */
function loadForWrite() {
  const raw = readJSON(profile.file(FILE), {});
  if (!isObject(raw)) throw new Error(`${FILE} 格式不对，没有写入`);
  const base = { runs: [], placements: [], ...raw };
  for (const key of ['runs', 'placements']) {
    if (!Array.isArray(base[key])) throw new Error(`${FILE} 的 ${key} 不是数组，没有写入`);
  }
  return base;
}

function append(key, record) {
  const raw = loadForWrite();
  raw[key] = [...raw[key], record];
  writeJSONAtomic(profile.file(FILE), raw);
}

/** 每条记录展开成 total 次练习，供每日目标和连续天数统计（routes/plan.js、routes/badges.js） */
function collectAttempts() {
  const raw = loadRaw();
  const out = [];
  for (const item of [...raw.runs, ...raw.placements]) {
    if (!isObject(item) || !Number.isFinite(item.ts)) continue;
    const total = Math.min(numberOr(item.total, 0), MAX_ANSWERS);
    for (let i = 0; i < total; i++) out.push({ ts: item.ts, correct: i < item.correct, source: 'path' });
  }
  return out;
}

// ---------- 状态推导 ----------

const accuracyOf = ({ correct, total }) => (total > 0 ? Math.round((correct / total) * 100) : 0);
const starsOf = (accuracy) => (accuracy >= 90 ? 3 : accuracy >= 70 ? 2 : 1);
const isNormalLesson = (ref) => LESSON_REF_RE.test(ref) && !ref.endsWith('.ch');
const unitIdOf = (ref) => ref.slice(0, ref.indexOf('.'));

// ref → { plays, best, first }；runs 已按时间排序，第一条就是首次成绩
function summarizeRuns(runs) {
  const map = new Map();
  for (const run of runs) {
    const best = accuracyOf(run);
    const entry = map.get(run.ref);
    if (!entry) map.set(run.ref, { plays: 1, best, first: run });
    else {
      entry.plays++;
      entry.best = Math.max(entry.best, best);
    }
  }
  return map;
}

function practiceNeeded(unit, results, isDone) {
  if (!unit.practiceOf.length || !unit.practiceOf.every(isDone)) return false;
  let correct = 0;
  let total = 0;
  for (const id of unit.practiceOf) {
    for (const ref of content.getUnit(id).lessonRefs) {
      correct += results.get(ref).first.correct;
      total += results.get(ref).first.total;
    }
  }
  return correct * 100 < PRACTICE_BELOW * total;
}

/** 由记录推出每个单元的状态和当前位置；内容里没有的 id 一律忽略 */
function deriveState(db) {
  const { units, unitMap, sectionMap } = content.getCatalog();
  const results = summarizeRuns(db.runs);
  const doneLessons = new Map(units.map((unit) => [unit.id, unit.lessonRefs.filter((ref) => results.has(ref)).length]));
  const isDone = (id) => unitMap.has(id) && doneLessons.get(id) === unitMap.get(id).lessonRefs.length;

  const placement = db.placements[db.placements.length - 1] || null;
  const placedSection = placement && sectionMap.get(placement.sectionId);
  // 以最近一次定级的起点为界，之前的都算跳过，后来补进来的单元也一样；重测到更低处时，起点之后的重新要学
  const startIndex = placementStart(placement, placedSection, unitMap);
  const skipped = new Set(units.slice(0, startIndex).map((unit) => unit.id));
  const onceSkipped = new Set(db.placements.flatMap((item) => item.skipped));

  const onMainline = (unit) =>
    unit.kind === 'core' ||
    (doneLessons.get(unit.id) > 0 && !isDone(unit.id)) ||
    practiceNeeded(unit, results, isDone);
  const mainline = new Set(units.filter(onMainline).map((unit) => unit.id));

  const anchor = findAnchor(db, placement, placedSection, startIndex, unitMap);
  let current = null;
  if (anchor && !isDone(anchor.id) && mainline.has(anchor.id)) current = anchor;
  else {
    const start = anchor ? anchor.index : 0;
    const rotated = [...units.slice(start), ...units.slice(0, start)];
    current = rotated.find((unit) => !isDone(unit.id) && !skipped.has(unit.id) && mainline.has(unit.id)) || null;
  }

  const status = new Map();
  for (const unit of units) {
    let value = 'locked';
    if (isDone(unit.id)) value = 'done';
    else if (unit === current) value = 'current';
    else if (skipped.has(unit.id)) value = 'skipped';
    else if (!mainline.has(unit.id)) value = 'optional';
    // 已经开始做的、以前跳过的单元，不会因为当前位置回到前面而重新锁上
    else if (!current || unit.index < current.index || doneLessons.get(unit.id) > 0 || onceSkipped.has(unit.id)) value = 'open';
    status.set(unit.id, value);
  }
  return { results, doneLessons, status, current, placement };
}

// 定级起点在路径里的位置。全部通过或阶段已不存在时，取当时跳过的最后一个单元之后
function placementStart(placement, placedSection, unitMap) {
  if (!placement) return 0;
  if (placedSection) return placedSection.units[0].index;
  return Math.max(-1, ...placement.skipped.filter((id) => unitMap.has(id)).map((id) => unitMap.get(id).index)) + 1;
}

// 最近一次普通关所在的单元；定级更晚时用定级结果阶段的第一个单元。没有锚点时返回 null，从头找。
// 定级起点之前的单元不算：回头补一关跳过的，主线不该跟着退回去
function findAnchor(db, placement, placedSection, startIndex, unitMap) {
  const onPath = (run) => {
    const unit = isNormalLesson(run.ref) && unitMap.get(unitIdOf(run.ref));
    return !!unit && unit.index >= startIndex;
  };
  const lastRun = db.runs.filter(onPath).pop();
  if (placement && (!lastRun || placement.ts >= lastRun.ts)) {
    if (placedSection) return placedSection.units[0];
    if (placement.sectionId === null) return null; // 全部通过：没跳过的都从头找
  }
  return lastRun ? unitMap.get(unitIdOf(lastRun.ref)) : null;
}

const firstUndone = (unit, results) => unit.lessonRefs.find((ref) => !results.has(ref));

function currentView(state) {
  const unit = state.current;
  if (!unit) return null;
  const ref = firstUndone(unit, state.results);
  return { ref, unitId: unit.id, unitTitle: unit.title, title: content.lessonTitle(ref) };
}

// ---------- 地图和单元 ----------

function unitView(unit, state) {
  const { results } = state;
  return {
    id: unit.id,
    no: unit.no,
    kind: unit.kind,
    title: unit.title,
    status: state.status.get(unit.id),
    doneLessons: state.doneLessons.get(unit.id),
    lessons: unit.lessonRefs.length,
    stars: unit.lessonRefs.reduce((sum, ref) => sum + (results.has(ref) ? starsOf(results.get(ref).best) : 0), 0),
    challengeDone: unit.challengeRef !== null && results.has(unit.challengeRef),
    storiesDone: unit.stories.filter((story) => results.has(story.id)).length,
    stories: unit.stories.length,
  };
}

const sectionUnits = (section, state) => ({ id: section.id, units: section.units.map((unit) => unitView(unit, state)) });

function sectionStatus(section, state) {
  const all = section.units.map((unit) => state.status.get(unit.id));
  if (all.includes('current')) return 'current';
  const required = all.filter((status) => status !== 'optional'); // 可选没做的不影响阶段完成
  if (!required.length) return 'open';
  if (required.every((status) => status === 'done')) return 'done';
  return required.some((status) => status !== 'locked') ? 'open' : 'locked';
}

const doneCount = (units, state) => units.filter((unit) => state.status.get(unit.id) === 'done').length;

function overview() {
  const { sections, units, stats } = content.getCatalog();
  const state = deriveState(load());
  const currentSection = state.current ? state.current.section : sections[sections.length - 1];
  const { placement } = state;
  return {
    sections: sections.map((section) => ({
      id: section.id,
      cefr: section.cefr,
      levelTitle: section.levelTitle,
      title: section.title,
      goal: section.goal,
      units: section.units.length,
      doneUnits: doneCount(section.units, state),
      status: sectionStatus(section, state),
    })),
    currentSection: currentSection ? sectionUnits(currentSection, state) : null,
    current: currentView(state),
    placement: {
      available: content.placementAvailable(),
      taken: placement !== null,
      lastAt: placement ? placement.ts : null,
      sectionId: placement ? placement.sectionId || null : null,
    },
    totals: {
      units: units.length,
      doneUnits: doneCount(units, state),
      lessons: units.reduce((sum, unit) => sum + unit.lessonRefs.length, 0),
      doneLessons: units.reduce((sum, unit) => sum + state.doneLessons.get(unit.id), 0),
      words: numberOr(stats.words, 0),
      phrases: numberOr(stats.phrases, 0),
    },
  };
}

function sectionDetail(id) {
  const section = content.getSection(id);
  return section ? sectionUnits(section, deriveState(load())) : null;
}

const storyId = (unit, number) => {
  const story = unit.stories.find((item) => item.id === `${unit.id}.st${number}`);
  return story ? story.id : null;
};

function unitNodes(unit, state) {
  const { results } = state;
  const status = state.status.get(unit.id);
  const allOpen = status === 'skipped' || status === 'optional';
  const reachable = allOpen || status !== 'locked';
  const currentRef = status === 'current' ? firstUndone(unit, results) : null;
  const nodeStatus = (ref, prerequisite) => {
    if (results.has(ref)) return 'done';
    if (ref === currentRef) return 'current';
    if (allOpen) return 'open';
    return reachable && (!prerequisite || results.has(prerequisite)) ? 'open' : 'locked';
  };
  const scored = (type, ref, prerequisite) => {
    const result = results.get(ref);
    return {
      type,
      ref,
      title: content.lessonTitle(ref),
      status: nodeStatus(ref, prerequisite),
      stars: result ? starsOf(result.best) : 0,
      best: result ? result.best : null,
      plays: result ? result.plays : 0,
    };
  };
  const nodes = [];
  unit.lessonRefs.forEach((ref, i) => {
    nodes.push(scored('lesson', ref, unit.lessonRefs[i - 1]));
    // 故事 1 在第 2 关后，故事 2 在第 4 关后
    const id = i % 2 === 1 ? storyId(unit, (i + 1) / 2) : null;
    if (!id) return;
    const story = unit.stories.find((item) => item.id === id);
    nodes.push({
      type: 'story',
      ref: id,
      title: story.title,
      titleCn: story.titleCn,
      status: nodeStatus(id, ref),
      plays: results.has(id) ? results.get(id).plays : 0,
    });
  });
  if (unit.challengeRef) nodes.push(scored('challenge', unit.challengeRef, unit.lessonRefs[unit.lessonRefs.length - 1]));
  return nodes;
}

function unitDetail(id) {
  const unit = content.getUnit(id);
  const file = unit && content.loadUnit(id);
  if (!file) return null;
  const state = deriveState(load());
  return {
    id,
    no: unit.no,
    kind: unit.kind,
    practiceOf: unit.practiceOf,
    title: unit.title,
    cefr: unit.cefr,
    status: state.status.get(id),
    grammar: file.grammar,
    nodes: unitNodes(unit, state),
    grammarPoints: content
      .grammarUnits(unit)
      .flatMap((source) => source.grammar)
      .map((point) => ({ id: point.id, title: point.title, done: state.results.has(point.id) })),
  };
}

// ---------- 旧句复习题 ----------

const lessonOf = (sentenceId) => sentenceId.slice(0, sentenceId.lastIndexOf('.'));

/** 题目 id → [句子 id, 题型]；不是句子题时返回 null */
function parseSentenceQuestion(id) {
  const colon = id.indexOf(':');
  const sentenceId = id.slice(0, colon);
  return colon > 0 && SENTENCE_ID_RE.test(sentenceId) ? [sentenceId, id.slice(colon + 1)] : null;
}

// 从早到晚走一遍记录，得到每句最后一次练的情况。全部只看 id，不打开内容文件
function summarizePractice(runs) {
  const wrong = new Map(); // 关卡 → 句子 → { ts, kind, order }：最后一次是答错的；order 是第几条记录
  const lessons = new Map(); // 关卡 → 最后一次做的时间
  const challenges = new Map(); // 单元 → 每次挑战的 { ts, order, total, answered }
  const reviewed = new Map(); // 句子 → 最后一次作为复习题出现的时间
  for (const [order, run] of runs.entries()) {
    if (!LESSON_REF_RE.test(run.ref)) continue;
    if (isNormalLesson(run.ref)) {
      lessons.set(run.ref, run.ts);
      wrong.delete(run.ref); // 整关重做过，仍然错的在下面重新记
    } else {
      const unitId = unitIdOf(run.ref);
      if (!challenges.has(unitId)) challenges.set(unitId, []);
      challenges.get(unitId).push({ ts: run.ts, order, total: run.total, answered: run.answered });
    }
    for (const id of run.review) {
      const parsed = parseSentenceQuestion(id);
      if (!parsed) continue;
      reviewed.set(parsed[0], run.ts);
      if (wrong.has(lessonOf(parsed[0]))) wrong.get(lessonOf(parsed[0])).delete(parsed[0]);
    }
    for (const id of run.wrong) {
      const parsed = parseSentenceQuestion(id);
      if (!parsed) continue;
      const lesson = lessonOf(parsed[0]);
      if (!wrong.has(lesson)) wrong.set(lesson, new Map());
      wrong.get(lesson).set(parsed[0], { ts: run.ts, kind: parsed[1], order });
    }
  }
  return { wrong, lessons, challenges, reviewed };
}

// 句子 id 去掉单元部分：greetings-intro.l2.s01 → l2.s01
const inUnit = (sentenceId) => sentenceId.slice(sentenceId.indexOf('.') + 1);

/**
 * 最近一次在挑战关里练到这句的记录，没有时为 undefined。
 * 只交了一部分的记录带 answered，按它算；没有这个字段的旧记录，题数不够整关时不知道缺哪几道，一律当成没练到
 */
function lastChallenge(practice, sentenceId, kinds) {
  const size = [...kinds.values()].filter(Boolean).length;
  return (practice.challenges.get(unitIdOf(sentenceId)) || [])
    .filter(({ total, answered }) => (answered ? answered.includes(inUnit(sentenceId)) : !!kinds.get(sentenceId) && total >= size))
    .pop();
}

/**
 * 给一关选最多 2 道旧句复习题：[{ sentenceId, kind }]。
 * 先选最后一次答错的（错得早的在前），再选最久没练的；两道尽量来自不同单元。
 * 不随机：记录不变时每次选出的相同
 */
function selectReviews(runs, ownUnitId) {
  const usable = (ref) => unitIdOf(ref) !== ownUnitId && content.getUnit(unitIdOf(ref)) !== null;
  const practice = summarizePractice(runs);
  const lessons = [...practice.lessons].filter(([ref]) => usable(ref)).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  if (!lessons.length) return [];

  const wrong = [...practice.wrong]
    .filter(([ref]) => usable(ref))
    .flatMap(([, items]) => [...items].map(([sentenceId, item]) => ({ sentenceId, ...item })))
    .sort((a, b) => a.ts - b.ts || (a.sentenceId < b.sentenceId ? -1 : 1));

  const picked = [];
  const takenUnits = () => picked.map((item) => unitIdOf(item.sentenceId));
  const isPicked = (sentenceId) => picked.some((item) => item.sentenceId === sentenceId);
  while (picked.length < MAX_REVIEW_QUESTIONS) {
    const next =
      findWrong(wrong, practice, takenUnits(), isPicked) ||
      findWrong(wrong, practice, [], isPicked) ||
      findOldest(lessons, practice, takenUnits(), isPicked) ||
      findOldest(lessons, practice, [], isPicked);
    if (!next) break;
    picked.push(next);
  }
  return picked;
}

function findWrong(wrong, practice, excludedUnits, isPicked) {
  for (const { sentenceId, kind, order } of wrong) {
    if (excludedUnits.includes(unitIdOf(sentenceId)) || isPicked(sentenceId)) continue;
    const unitId = unitIdOf(sentenceId);
    const kinds = content.challengeKinds(unitId);
    if (!kinds || !kinds.has(sentenceId)) continue; // 句子已被换掉
    const challenge = lastChallenge(practice, sentenceId, kinds);
    if (challenge && challenge.order > order) continue; // 之后在挑战关里答对了
    const unit = content.tryLoadUnit(unitId);
    if (unit) return { sentenceId, kind: content.playableKind(unit.sentenceMap.get(sentenceId), kind) };
  }
  return null;
}

// 从最久没做的关开始找最久没练的句子。一关里的句子不会比这关本身更久没练，
// 所以后面的关都比已找到的句子新时就可以停
function findOldest(lessons, practice, excludedUnits, isPicked) {
  let best = null;
  for (const [ref, lessonTs] of lessons) {
    if (best && lessonTs >= best.ts) break;
    const unitId = unitIdOf(ref);
    if (excludedUnits.includes(unitId)) continue;
    const kinds = content.challengeKinds(unitId) || new Map();
    for (const sentenceId of kinds.keys()) {
      if (lessonOf(sentenceId) !== ref || isPicked(sentenceId)) continue;
      const challenge = lastChallenge(practice, sentenceId, kinds);
      const ts = Math.max(lessonTs, challenge ? challenge.ts : 0, practice.reviewed.get(sentenceId) || 0);
      if (!best || ts < best.ts) best = { ts, sentenceId };
    }
  }
  const unit = best && content.tryLoadUnit(unitIdOf(best.sentenceId));
  if (!unit) return null;
  const sentence = unit.sentenceMap.get(best.sentenceId);
  return { sentenceId: sentence.id, kind: content.playableKind(sentence, list(sentence.extraTiles).length ? 'build' : sentence.use) };
}

function lessonDetail(ref) {
  const lesson = content.findLesson(ref);
  if (!lesson) return null;
  return content.buildLesson(ref, lesson.level === null ? [] : selectReviews(load().runs, lesson.unit.id));
}

// ---------- 错词进入单词复习 ----------

function mergeReviewWords(words) {
  const out = new Map();
  for (const word of words) {
    const key = normKey(word.word);
    if (out.has(key) || out.size >= MAX_REVIEW_WORDS) continue;
    const entry = findEntry(key);
    const cn = word.cn || (entry && entry.cn) || '';
    if (cn) out.set(key, { ...word, key, cn, inDictionary: !!entry });
  }
  return [...out.values()];
}

// 重复执行结果不变：后面的步骤失败后重试同一条提交是安全的
function saveReviewWords(words) {
  if (!words.length) return;
  const now = Date.now();
  const raw = readJSON(profile.file('words.json'), {});
  const db = isObject(raw) ? raw : {};
  if (!isObject(db.states)) db.states = {};
  if (!isObject(db.extras)) db.extras = {};
  let changed = false;
  for (const { key, word, pos, cn, inDictionary } of words) {
    const state = hasOwn(db.states, key) && isObject(db.states[key]) ? db.states[key] : { level: 0, correct: 0, wrong: 0, ts: 0 };
    if (!(state.level >= 1)) {
      db.states[key] = { ...state, level: 1, ts: now };
      changed = true;
    }
    if (!inDictionary) {
      db.extras[key] = { word, phon: '', pos, cn, eg: '', lessonTitle: '', bandLabel: '', source: 'path' };
      changed = true;
    }
  }
  if (changed) writeJSONAtomic(profile.file('words.json'), db);
  addWordsToSrs(words, now);
}

function addWordsToSrs(words, now) {
  const raw = readJSON(profile.file('srs.json'), {});
  const db = isObject(raw) ? raw : {};
  if (!isObject(db.items)) db.items = {};
  let added = false;
  for (const { key } of words) {
    const id = wordSrs.wordKey(key);
    if (hasOwn(db.items, id) || !wordSrs.resolve(id)) continue;
    db.items[id] = { step: 0, dueAt: now, reps: 0, lapses: 0, addedAt: now };
    added = true;
  }
  if (added) writeJSONAtomic(profile.file('srs.json'), db);
}

// ---------- 提交 ----------

const fail = (status, error) => ({ status, body: { error } });
const ok = (body) => ({ status: 200, body });

function newId() {
  const random = () => Math.random().toString(36).slice(2, 12);
  return `p${Date.now().toString(36)}${random()}${random()}`;
}

function durationOf(value) {
  return Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 0), MAX_DURATION_SEC) : 0;
}

// 去掉格式不对的和同一题的第二次作答；只算首次作答，数量有上限
function cleanAnswers(answers) {
  const seen = new Set();
  return answers.slice(0, MAX_ANSWERS).filter((answer) => {
    if (!isObject(answer) || typeof answer.id !== 'string' || seen.has(answer.id)) return false;
    seen.add(answer.id);
    return true;
  });
}

// 本关的题按关卡内容接受；普通关另外最多接受 2 道其他单元的句子题，算作复习题
function gradeLesson(lesson, answers) {
  const graded = [];
  const review = [];
  const words = [];
  for (const answer of answers) {
    const question = content.resolveQuestion(answer.id);
    if (!question) continue;
    if (!acceptsQuestion(lesson, question)) {
      const foreign = lesson.level !== null && question.type === 'sentence' && question.unitId !== lesson.unit.id;
      if (!foreign || review.length >= MAX_REVIEW_QUESTIONS) continue;
      review.push(answer.id);
    }
    const correct = content.gradeQuestion(question, answer);
    graded.push({ id: answer.id, correct });
    if (!correct) words.push(...content.wordsToReview(question, answer));
  }
  return { graded, review, words };
}

// 挑战关没交全时，返回答过的句子（不带单元 id，省空间）；交全了返回 null，不用存
function partialChallenge(unitId, graded) {
  const answered = new Set(graded.map(({ id }) => parseSentenceQuestion(id)[0]));
  const complete = [...content.challengeKinds(unitId)].every(([sentenceId, kind]) => !kind || answered.has(sentenceId));
  return complete ? null : [...answered].map(inUnit);
}

function acceptsQuestion(lesson, question) {
  if (lesson.level !== null) return question.lessonRef === lesson.ref && question.kind !== 'type_en';
  return question.unitId === lesson.unit.id && question.type === 'sentence' && ['dictation', 'type_en'].includes(question.kind);
}

function gradeAuthored(questions, answers) {
  const byId = new Map(questions.map((question) => [question.id, question]));
  const graded = answers
    .filter((answer) => byId.has(answer.id))
    .map((answer) => ({ id: answer.id, correct: content.gradeAuthored(byId.get(answer.id), answer.response) }));
  return { graded, review: [], words: [] };
}

/** POST /api/path/submit 的处理：{ status, body } */
function submit(input) {
  const body = isObject(input) ? input : {};
  const { ref } = body;
  if (typeof ref !== 'string' || !ref) return fail(400, '缺少 ref');
  if (!Array.isArray(body.answers)) return fail(400, 'answers 必须是数组');

  loadForWrite(); // 记录存不进去时尽早报错，别先改了单词复习
  const clientId = isValidClientId(body.clientId) ? body.clientId : null;
  const saved = clientId && load().runs.find((run) => run.id === clientId);
  if (saved) return ok(runResponse(saved, true)); // 用存下的结果回答，不重判

  const lesson = content.findLesson(ref);
  const questions = lesson ? null : content.authoredQuestions(ref);
  if (!lesson && !questions) return fail(404, `关卡不存在：${ref.slice(0, 80)}`);

  const answers = cleanAnswers(body.answers);
  const { graded, review, words } = lesson ? gradeLesson(lesson, answers) : gradeAuthored(questions, answers);
  if (!graded.length) return fail(400, '没有可识别的作答');

  const reviewWords = mergeReviewWords(words);
  const run = {
    id: clientId || newId(),
    ts: recordTime(body.clientTs),
    ref,
    correct: graded.filter((item) => item.correct).length,
    total: graded.length,
    durationSec: durationOf(body.durationSec),
    wrong: graded.filter((item) => !item.correct).map((item) => item.id),
    review,
  };
  // 配对题错了哪几个词从 wrong 里看不出来，存下来重复提交时才能返回相同的响应
  if (reviewWords.length) run.reviewWords = reviewWords.map(({ word, cn }) => ({ word, cn }));
  const answered = lesson && lesson.level === null ? partialChallenge(lesson.unit.id, graded) : null;
  if (answered) run.answered = answered;

  saveReviewWords(reviewWords);
  append('runs', run); // 最后写：前面失败时没有这条记录，重试会重新来一遍
  return ok(runResponse(run, false));
}

// 只看到这条记录为止的历史，重复提交时算出来的 firstTime、next 和第一次相同
function runResponse(run, duplicate) {
  const all = load();
  const db = {
    runs: all.runs.filter((item) => item.ts <= run.ts),
    placements: all.placements.filter((item) => item.ts <= run.ts),
  };
  const scored = LESSON_REF_RE.test(run.ref);
  const accuracy = accuracyOf(run);
  return {
    ok: true,
    duplicate,
    ref: run.ref,
    correct: run.correct,
    total: run.total,
    accuracy,
    stars: scored ? starsOf(accuracy) : 0,
    firstTime: !db.runs.some((item) => item.ref === run.ref && item.id !== run.id && byTime(item, run) < 0),
    wrong: run.wrong,
    review: { correct: run.review.filter((id) => !run.wrong.includes(id)).length, total: run.review.length },
    reviewWords: list(run.reviewWords),
    next: nextStep(run.ref, deriveState(db)),
  };
}

const lessonStep = (ref) => ({ type: 'lesson', ref, title: content.lessonTitle(ref) });

function nextStep(ref, state) {
  if (GRAMMAR_ID_RE.test(ref) || ref.endsWith('.ch')) return null;
  const unit = content.getUnit(unitIdOf(ref));
  if (!unit) return null;
  const story = STORY_ID_RE.exec(ref);
  const level = story ? Number(story[2]) * 2 : Number(ref.slice(-1));
  const storyRef = !story && level % 2 === 0 ? storyId(unit, level / 2) : null;
  if (storyRef) return { type: 'story', ref: storyRef, title: unit.stories.find((item) => item.id === storyRef).title };
  if (unit.lessonRefs[level]) return lessonStep(unit.lessonRefs[level]);
  const undone = firstUndone(unit, state.results); // 没按顺序做时，单元里可能还有没做的关
  if (undone) return lessonStep(undone);
  const current = currentView(state);
  return current && lessonStep(current.ref);
}

// ---------- 定级 ----------

/** 按每轮结果定出起点阶段；全部通过时返回 null */
function placeSection(rounds) {
  const { sections } = content.getCatalog();
  const indexes = (passed) => rounds.filter((round) => round.passed === passed).map((round) => content.getSection(round.sectionId).index);
  const afterPassed = Math.max(-1, ...indexes(true)) + 1;
  const firstFailed = Math.min(Infinity, ...indexes(false));
  return sections[Math.min(afterPassed, firstFailed)] || null;
}

function gradeRounds(rounds) {
  const out = new Map();
  let left = MAX_ANSWERS;
  for (const round of rounds) {
    if (out.has(round.sectionId) || left <= 0) continue;
    const answers = cleanAnswers(list(round.answers).slice(0, left));
    left -= answers.length;
    const { graded } = gradeAuthored(content.placementQuestions(round.sectionId), answers);
    if (!graded.length) continue;
    const correct = graded.filter((item) => item.correct).length;
    out.set(round.sectionId, { sectionId: round.sectionId, correct, total: graded.length, passed: correct >= PLACEMENT_PASS });
  }
  return [...out.values()];
}

/** POST /api/path/placement/submit 的处理：{ status, body } */
function submitPlacement(input) {
  const body = isObject(input) ? input : {};
  loadForWrite();
  const clientId = isValidClientId(body.clientId) ? body.clientId : null;
  const saved = clientId && load().placements.find((item) => item.id === clientId);
  if (saved) return ok(placementResponse(saved, [], true));

  if (!Array.isArray(body.rounds) || !body.rounds.length) return fail(400, 'rounds 不能为空');
  for (const round of body.rounds) {
    const id = isObject(round) ? round.sectionId : undefined;
    if (!content.getSection(id)) return fail(400, `阶段不存在：${String(id).slice(0, 80)}`);
  }
  const rounds = gradeRounds(body.rounds);
  if (!rounds.length) return fail(400, '没有可识别的作答');

  const section = placeSection(rounds);
  const { units } = content.getCatalog();
  const record = {
    id: clientId || newId(),
    ts: recordTime(body.clientTs),
    sectionId: section ? section.id : null,
    skipped: units.slice(0, section ? section.units[0].index : units.length).map((unit) => unit.id),
    correct: rounds.reduce((sum, round) => sum + round.correct, 0),
    total: rounds.reduce((sum, round) => sum + round.total, 0),
  };
  append('placements', record);
  return ok(placementResponse(record, rounds, false));
}

function placementResponse(record, rounds, duplicate) {
  const section = content.getSection(record.sectionId);
  return {
    ok: true,
    duplicate,
    section: section ? { id: section.id, cefr: section.cefr, title: section.title } : null,
    skippedUnits: record.skipped.length,
    correct: record.correct,
    total: record.total,
    rounds,
    current: currentView(deriveState(load())),
  };
}

module.exports = {
  load,
  collectAttempts,
  overview,
  sectionDetail,
  unitDetail,
  lessonDetail,
  submit,
  submitPlacement,
};

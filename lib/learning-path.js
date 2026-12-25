'use strict';
// 闯关内容：按需加载 data/path/、按固定题序出题、按题目 id 还原并判分、来源和录音下发。
// 只管内容，不读学习记录；进度和状态推导在 lib/learning-path-progress.js。
// 设计见 docs/design/learning-path-20261225.md §4～§6。

const fs = require('fs');
const path = require('path');
const { normKey } = require('./dict');
const { matchSentence } = require('../public/js/answer-match.js');
const {
  LEVEL_TITLES,
  UNIT_ID_RE,
  LESSON_REF_RE,
  STORY_ID_RE,
  GRAMMAR_ID_RE,
  SENTENCE_ID_RE,
  splitSentences,
  LICENSES,
} = require('./learning-path-rules');

const DEFAULT_DIR = path.join(__dirname, '..', 'data', 'path');
const MAX_CACHED_UNITS = 20;
const MAX_RESPONSE_LENGTH = 500;

const LESSON_NAMES = ['认识新词', '掌握句型', '听力', '综合运用'];
// 由认出到自己写；普通关按这个顺序排题
const SENTENCE_KINDS = ['choose_cn', 'listen', 'cloze', 'order', 'build', 'dictation', 'type_en'];
const CHALLENGE_KINDS = ['dictation', 'type_en'];
const CHALLENGE_PER_KIND = 6;
const MATCH_MIN = 4;
const MATCH_MAX = 6;
const LISTEN_WORDS = 2;
const DISTRACTORS = 3;

const PLACEMENT_LEVELS = ['a1', 'a2', 'b1', 'b2'];
const PLACEMENT_PER_ROUND = 4;
const PLACEMENT_MAX_POINTS = 24;
const PLACEMENT_START = 0.35;

const AUDIO_FILE_RE = /^(by|by-sa|nc|nc-nd|synth)\/[A-Za-z0-9][A-Za-z0-9._-]*\.mp3$/;

const list = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const objects = (value) => list(value).filter(isObject);
const isId = (value) => typeof value === 'string' && UNIT_ID_RE.test(value);

function shuffle(items) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 打乱词块；碰巧还是正确顺序时把第一个不同的词换到最前，免得直接给出答案
function shuffleTiles(tiles, correct = tiles) {
  const out = shuffle(tiles);
  if (out.length !== correct.length || out.some((tile, i) => tile !== correct[i])) return out;
  const other = out.findIndex((tile) => tile !== out[0]);
  if (other > 0) [out[0], out[other]] = [out[other], out[0]];
  return out;
}

// ---------- 加载和缓存 ----------

let catalogCache = null;
let sourcesCache = null;
let sourcesError = ''; // 上次读 sources.json 的错误，用来避免重复记日志
const placementCache = new Map(); // 等级 → 定级题
const unitCache = new Map(); // 最近用过的在末尾
const challengeCache = new Map(); // 单元 → challengeKinds 的结果。每句只占一项，不设上限

function reload() {
  catalogCache = null;
  sourcesCache = null;
  sourcesError = '';
  placementCache.clear();
  unitCache.clear();
  challengeCache.clear();
}

/**
 * 读一个内容文件；field 是它必须有的数组字段。文件不存在返回 null，读不出来或格式不对抛异常。
 * 不用 store.readJSON：那是给学习记录用的，会吞掉错误，每次解析失败还会在旁边留一份副本。
 * NCE_PATH_DIR 可换掉内容目录，测试用
 */
function readOptional(name, field) {
  const dir = process.env.NCE_PATH_DIR ? path.resolve(process.env.NCE_PATH_DIR) : DEFAULT_DIR;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`内容文件 ${name} 读不出来：${e.code || e.message}`);
  }
  if (!isObject(value) || !Array.isArray(value[field])) throw new Error(`内容文件 ${name} 格式不对：缺少 ${field}`);
  return value;
}

// 目录里登记了的文件必须在。当成「没有这个 id」会返回 400、404，离线队列就把这次练习丢掉了
function readRequired(name, field) {
  const value = readOptional(name, field);
  if (!value) throw new Error(`内容文件 ${name} 不存在`);
  return value;
}

/**
 * 已上线内容的索引：{ sections, units, unitMap, sectionMap, stats, sources }。
 * 还没有 catalog.json 时全部为空，且不缓存，文件出现后马上能用
 */
function getCatalog() {
  if (catalogCache) return catalogCache;
  const raw = readOptional('catalog.json', 'sections');
  const catalog = indexCatalog(raw || {});
  if (raw) catalogCache = catalog;
  return catalog;
}

function indexCatalog(raw) {
  const units = [];
  const unitMap = new Map();
  const sections = [];
  for (const rawSection of objects(raw.sections)) {
    if (!isId(rawSection.id)) continue;
    const section = {
      id: rawSection.id,
      cefr: rawSection.cefr,
      levelTitle: rawSection.levelTitle || LEVEL_TITLES[rawSection.cefr] || '',
      title: rawSection.title || '',
      goal: rawSection.goal || '',
      index: sections.length,
      units: [],
    };
    for (const rawUnit of objects(rawSection.units)) {
      if (!isId(rawUnit.id) || unitMap.has(rawUnit.id)) continue;
      const unit = indexUnit(rawUnit, section, units.length);
      units.push(unit);
      unitMap.set(unit.id, unit);
      section.units.push(unit);
    }
    if (section.units.length) sections.push(section);
  }
  return {
    sections,
    sectionMap: new Map(sections.map((section) => [section.id, section])),
    units,
    unitMap,
    stats: isObject(raw.stats) ? raw.stats : {},
    sources: objects(raw.sources),
  };
}

function indexUnit(raw, section, index) {
  const lessons = Number.isInteger(raw.lessons) ? Math.min(Math.max(raw.lessons, 1), LESSON_NAMES.length) : LESSON_NAMES.length;
  return {
    id: raw.id,
    index,
    no: index + 1,
    kind: raw.kind === 'practice' ? 'practice' : 'core',
    practiceOf: list(raw.practiceOf),
    title: raw.title || '',
    cefr: section.cefr,
    section,
    lessonRefs: Array.from({ length: lessons }, (_, i) => `${raw.id}.l${i + 1}`),
    challengeRef: raw.challenge ? `${raw.id}.ch` : null,
    grammar: objects(raw.grammar),
    stories: objects(raw.stories),
    reviewWords: new Set(list(raw.reviewWords).map(normKey)),
    reviewPhrases: new Set(list(raw.reviewPhrases).map(normKey)),
    external: Number(raw.external) || 0,
  };
}

const getUnit = (id) => getCatalog().unitMap.get(id) || null;
const getSection = (id) => getCatalog().sectionMap.get(id) || null;

/**
 * 单元文件内容；目录里没有这个单元时返回 null，有但读不出来时抛异常。
 * 只接受目录里有的单元，所以 id 不能用来读别的文件
 */
function loadUnit(id) {
  if (!getUnit(id)) return null;
  if (unitCache.has(id)) {
    const cached = unitCache.get(id);
    unitCache.delete(id);
    unitCache.set(id, cached);
    return cached;
  }
  const raw = readRequired(`unit-${id}.json`, 'sentences');
  const sentences = objects(raw.sentences)
    .filter((sentence) => SENTENCE_ID_RE.test(sentence.id) && typeof sentence.en === 'string')
    .map((sentence) => ({ ...sentence, lessonRef: sentence.id.slice(0, sentence.id.lastIndexOf('.')) }))
    .sort((a, b) => sentenceOrder(a.id) - sentenceOrder(b.id));
  const unit = {
    id,
    grammar: list(raw.grammar),
    words: objects(raw.words),
    phrases: objects(raw.phrases),
    sentences,
    sentenceMap: new Map(sentences.map((sentence) => [sentence.id, sentence])),
    wordMap: new Map(objects(raw.words).map((word) => [normKey(word.word), word])),
  };
  unitCache.set(id, unit);
  if (unitCache.size > MAX_CACHED_UNITS) unitCache.delete(unitCache.keys().next().value);
  return unit;
}

/** 同 loadUnit，但读不出来时记日志并返回 null：选旧句复习时用，一个旧单元坏了不该让别的关打不开 */
function tryLoadUnit(id) {
  try {
    return loadUnit(id);
  } catch (e) {
    console.error(`[path] 选复习题时跳过单元 ${id}：${e.message}`);
    return null;
  }
}

function sentenceOrder(id) {
  const [, , level, number] = SENTENCE_ID_RE.exec(id);
  return Number(level) * 1000 + Number(number);
}

function getSentence(id) {
  const match = SENTENCE_ID_RE.exec(id);
  const unit = match && loadUnit(match[1]);
  return (unit && unit.sentenceMap.get(id)) || null;
}

/** 来源登记和停用的录音分组；读不出来时返回 null，不缓存 */
function getSources() {
  if (sourcesCache) return sourcesCache;
  let raw;
  try {
    raw = readRequired('sources.json', 'disabledAudio');
  } catch (e) {
    // 一关里每条录音都会查一次，同样的错误只记一次
    if (e.message !== sourcesError) console.error(`[path] ${e.message}；暂不下发录音，改用 TTS`);
    sourcesError = e.message;
    return null;
  }
  sourcesError = '';
  sourcesCache = {
    registered: new Map(objects(raw.sources).map((source) => [source.id, source])),
    disabledAudio: new Set(raw.disabledAudio),
  };
  return sourcesCache;
}

// ---------- 录音和两句的条目 ----------

const audioDir = (file) => (AUDIO_FILE_RE.exec(typeof file === 'string' ? file : '') || [])[1] || null;

/** 可以下发的录音：去掉已停用的分组，保持优先顺序。不知道停用了哪些时，一条都不下发 */
function enabledAudio(audio) {
  const items = objects(audio);
  const sources = items.length ? getSources() : null;
  if (!sources) return [];
  return items.filter((item) => {
    const dir = audioDir(item.file);
    return dir && !sources.disabledAudio.has(dir);
  });
}

// 没有录音时不带 audio 字段，页面据此改用 TTS
function audioField(audio) {
  const items = enabledAudio(audio).map((item) => ({
    url: `/audio/path/${item.file}`,
    gain: Number.isFinite(item.gain) ? item.gain : 0,
  }));
  return items.length ? { audio: items } : {};
}

const displayText = (text) => splitSentences(text).join('\n');

// stem 的换行位置跟着 en 走：空在第二句句首时，单看 stem 认不出那里是一句的开头
function displayStem(stem, answer, en) {
  const blank = stem.indexOf('___');
  const shown = displayText(en);
  if (stem.replace('___', () => answer) !== en || shown.length !== en.length) return displayText(stem);
  return `${shown.slice(0, blank)}___${shown.slice(blank + answer.length)}`;
}

// ---------- 句子题 ----------

const hasCloze = (sentence) => {
  const cloze = sentence.cloze;
  return isObject(cloze) && typeof cloze.stem === 'string' && typeof cloze.answer === 'string';
};

function canPlay(sentence, kind) {
  if (kind === 'cloze') return hasCloze(sentence);
  if (kind === 'order') return list(sentence.tiles).length > 1;
  if (kind === 'build') return list(sentence.tiles).length > 1 && list(sentence.extraTiles).length > 0;
  // 两句连在一起的太长，不出要逐字输入的题
  if (kind === 'dictation' || kind === 'type_en') return splitSentences(sentence.en).length === 1;
  return kind === 'choose_cn' || kind === 'listen';
}

/** 这句能出的题型：优先用想要的，字段不够时换成更简单的 */
function playableKind(sentence, kind) {
  return [kind, 'order', 'choose_cn'].find((candidate) => canPlay(sentence, candidate));
}

/**
 * 单元里每句在挑战关里出成什么题：句子 id → 题型，不进挑战关的为 null；读不出来时返回 null。
 * 选复习题要查很多单元，远超过 MAX_CACHED_UNITS，所以结果单独缓存，不用反复打开单元文件
 */
function challengeKinds(unitId) {
  if (!challengeCache.has(unitId)) {
    const unit = tryLoadUnit(unitId);
    if (!unit) return null;
    const kinds = new Map(unit.sentences.map((sentence) => [sentence.id, null]));
    for (const { sentence, kind } of challengeItems(unit)) kinds.set(sentence.id, kind);
    challengeCache.set(unitId, kinds);
  }
  return challengeCache.get(unitId);
}

const acceptedAnswers = (sentence) => [sentence.en, ...list(sentence.altEn)];

// 候选按优先级分组传入，组内随机
function pickDistinct(groups, used, count) {
  const seen = new Set(used);
  const out = [];
  for (const text of groups.flatMap(shuffle)) {
    if (out.length >= count) break;
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function sentenceOptions(unit, sentence) {
  const pool = unit.sentences.filter(
    (other) =>
      other.id !== sentence.id && !list(sentence.avoid).includes(other.id) && !list(other.avoid).includes(sentence.id),
  );
  const same = pool.filter((other) => other.lessonRef === sentence.lessonRef).map((other) => other.cn);
  const rest = pool.filter((other) => other.lessonRef !== sentence.lessonRef).map((other) => other.cn);
  return shuffle([sentence.cn, ...pickDistinct([same, rest], [sentence.cn], DISTRACTORS)]);
}

function sentenceQuestion(unit, sentence, kind) {
  const en = displayText(sentence.en);
  const count = splitSentences(sentence.en).length;
  const question = { id: `${sentence.id}:${kind}`, kind };
  if (count > 1) question.sentences = count;
  Object.assign(question, audioField(sentence.audio));
  const tiles = list(sentence.tiles);
  switch (kind) {
    case 'cloze': {
      const { stem, answer, distractors } = sentence.cloze;
      return {
        ...question,
        stem: displayStem(stem, answer, sentence.en),
        cn: sentence.cn,
        options: shuffle([answer, ...list(distractors)]),
        answer,
        en,
      };
    }
    case 'order':
      return { ...question, cn: sentence.cn, tiles: shuffleTiles(tiles), answers: acceptedAnswers(sentence), en };
    case 'build':
      return {
        ...question,
        cn: sentence.cn,
        tiles: shuffleTiles([...tiles, ...sentence.extraTiles]),
        answers: acceptedAnswers(sentence),
        en,
      };
    case 'choose_cn':
      return { ...question, en, options: sentenceOptions(unit, sentence), answer: sentence.cn };
    case 'listen':
      return {
        ...question,
        unitType: 'sentence',
        speak: sentence.en,
        en,
        options: sentenceOptions(unit, sentence),
        answer: sentence.cn,
      };
    case 'dictation':
      return {
        ...question,
        speak: sentence.en,
        en,
        cn: sentence.cn,
        answers: [sentence.en],
        tiles: shuffleTiles(tiles),
      };
    case 'type_en':
      return { ...question, cn: sentence.cn, answers: acceptedAnswers(sentence), en };
    default:
      throw new Error(`未知的句子题型：${kind}`);
  }
}

// ---------- 词汇题 ----------

// 本关的排前面，新学的先于复习的；不够时由调用方从后面取其他关的
function vocabularyPool(items, level, textOf, reviewed) {
  const rank = (item) => (item.level === level ? 0 : 2) + (reviewed.has(normKey(textOf(item))) ? 1 : 0);
  return items
    .filter((item) => normKey(textOf(item)) && item.cn)
    .map((item) => ({ item, rank: rank(item) }))
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.item);
}

function matchQuestion(id, pool, level, textOf) {
  const pairs = [];
  const usedCn = new Set();
  const usedKeys = new Set();
  for (const item of pool) {
    const enough = item.level === level ? MATCH_MAX : MATCH_MIN;
    if (pairs.length >= enough) break;
    const key = normKey(textOf(item));
    if (usedCn.has(item.cn) || usedKeys.has(key)) continue; // 中文相同会有两种配法
    usedCn.add(item.cn);
    usedKeys.add(key);
    pairs.push({ key, en: textOf(item), cn: item.cn });
  }
  return pairs.length > 1 ? { id, kind: 'match', pairs } : null;
}

function wordListenQuestion(ref, word, unit) {
  const level = word.level;
  const same = unit.words.filter((other) => other.level === level).map((other) => other.cn);
  const rest = unit.words.filter((other) => other.level !== level).map((other) => other.cn);
  return {
    id: `${ref}:listen:${normKey(word.word)}`,
    kind: 'listen',
    unitType: 'word',
    speak: word.word,
    en: word.word,
    options: shuffle([word.cn, ...pickDistinct([same, rest], [word.cn], DISTRACTORS)]),
    answer: word.cn,
  };
}

function vocabularyQuestions(ref, level, entry, unit) {
  const wordOf = (word) => word.word;
  const phraseOf = (phrase) => phrase.en;
  const words = vocabularyPool(unit.words, level, wordOf, entry.reviewWords);
  const phrases = vocabularyPool(unit.phrases, level, phraseOf, entry.reviewPhrases);
  const wordMatch = matchQuestion(`${ref}:match:w`, words, level, wordOf);
  const matched = new Set(wordMatch ? wordMatch.pairs.map((pair) => pair.key) : []);
  // 听单词优先考本关里配对题没用到的词，让更多词被练到
  const own = words.filter((word) => word.level === level);
  const listen = [
    ...own.filter((word) => !matched.has(normKey(word.word))),
    ...own.filter((word) => matched.has(normKey(word.word))),
    ...words.filter((word) => word.level !== level),
  ].slice(0, LISTEN_WORDS);
  return {
    wordMatch,
    listen: listen.map((word) => wordListenQuestion(ref, word, unit)),
    phraseMatch: matchQuestion(`${ref}:match:p`, phrases, level, phraseOf),
  };
}

// ---------- 组一关 ----------

/** 关卡 id → { ref, unit, level }；挑战关 level 为 null；不存在时返回 null */
function findLesson(ref) {
  const match = typeof ref === 'string' ? LESSON_REF_RE.exec(ref) : null;
  const unit = match && getUnit(match[1]);
  if (!unit) return null;
  if (match[2] === 'ch') return unit.challengeRef ? { ref, unit, level: null } : null;
  return unit.lessonRefs.includes(ref) ? { ref, unit, level: Number(match[2].slice(1)) } : null;
}

function lessonTitle(ref) {
  const [, , node] = LESSON_REF_RE.exec(ref);
  if (node === 'ch') return '挑战';
  const level = Number(node.slice(1));
  return `第 ${level} 关 · ${LESSON_NAMES[level - 1]}`;
}

function reviewQuestion({ sentenceId, kind }) {
  const sentence = getSentence(sentenceId);
  if (!sentence) return null;
  const unit = loadUnit(SENTENCE_ID_RE.exec(sentenceId)[1]);
  return { ...sentenceQuestion(unit, sentence, playableKind(sentence, kind)), review: true, unitId: unit.id };
}

function normalQuestions(ref, level, entry, unit, reviews) {
  const own = unit.sentences
    .filter((sentence) => sentence.lessonRef === ref)
    .map((sentence) => sentenceQuestion(unit, sentence, playableKind(sentence, sentence.use)));
  // sort 是稳定的：同题型里复习题在前，本关句子按编号
  const questions = [...reviews.map(reviewQuestion).filter(Boolean), ...own].sort(
    (a, b) => SENTENCE_KINDS.indexOf(a.kind) - SENTENCE_KINDS.indexOf(b.kind),
  );
  const { wordMatch, listen, phraseMatch } = vocabularyQuestions(ref, level, entry, unit);
  if (wordMatch) questions.unshift(wordMatch);
  if (listen[0]) questions.splice(3, 0, listen[0]); // 第 4 题
  if (listen[1]) questions.splice(8, 0, listen[1]); // 第 9 题
  if (phraseMatch) questions.splice(11, 0, phraseMatch); // 第 12 题
  return questions;
}

// 挑战关实际出的题：[{ sentence, kind }]
function challengeItems(unit) {
  return CHALLENGE_KINDS.flatMap((kind) =>
    unit.sentences
      .filter((sentence) => sentence.ch === kind && canPlay(sentence, kind))
      .slice(0, CHALLENGE_PER_KIND)
      .map((sentence) => ({ sentence, kind })),
  );
}

// 新学的在前，复习的在后
function cardItems(items, level, reviewed, textOf, pick) {
  const own = items
    .filter((item) => item.level === level)
    .map((item) => ({ ...pick(item), isNew: !reviewed.has(normKey(textOf(item))) }));
  return [...own.filter((item) => item.isNew), ...own.filter((item) => !item.isNew)];
}

/**
 * 一关的完整内容；关卡不存在时返回 null。
 * reviews：[{ sentenceId, kind }]，由进度模块按学习记录选好；挑战关不加复习题
 */
function buildLesson(ref, reviews = []) {
  const lesson = findLesson(ref);
  const unit = lesson && loadUnit(lesson.unit.id);
  if (!unit) return null;
  const { level, unit: entry } = lesson;
  const challenge = level === null;
  return {
    ref,
    kind: challenge ? 'challenge' : 'lesson',
    unitId: entry.id,
    unitTitle: entry.title,
    title: lessonTitle(ref),
    cefr: entry.cefr,
    grammarCard: level === 1 ? unit.grammar : [],
    words: challenge
      ? []
      : cardItems(unit.words, level, entry.reviewWords, (w) => w.word, ({ word, pos, cn }) => ({ word, pos, cn })),
    phrases: challenge
      ? []
      : cardItems(unit.phrases, level, entry.reviewPhrases, (p) => p.en, ({ en, cn }) => ({ en, cn })),
    questions: challenge
      ? challengeItems(unit).map(({ sentence, kind }) => sentenceQuestion(unit, sentence, kind))
      : normalQuestions(ref, level, entry, unit, reviews),
  };
}

// ---------- 按题目 id 还原和判分 ----------

/**
 * 还原句子题、单词题、配对题：{ id, kind, type, unitId, lessonRef, sentence | word }。
 * 内容里找不到时返回 null
 */
function resolveQuestion(id) {
  const colon = typeof id === 'string' ? id.indexOf(':') : -1;
  if (colon < 0) return null;
  const base = id.slice(0, colon);
  const rest = id.slice(colon + 1);

  if (SENTENCE_KINDS.includes(rest)) {
    const sentence = getSentence(base);
    if (!sentence || (rest === 'cloze' && !hasCloze(sentence))) return null;
    const unitId = SENTENCE_ID_RE.exec(base)[1];
    return { id, kind: rest, type: 'sentence', unitId, lessonRef: sentence.lessonRef, sentence };
  }

  const lesson = findLesson(base);
  const unit = lesson && lesson.level !== null && loadUnit(lesson.unit.id);
  if (!unit) return null;
  const common = { id, unitId: unit.id, lessonRef: base };
  if (rest === 'match:w') return unit.words.length ? { ...common, kind: 'match', type: 'words' } : null;
  if (rest === 'match:p') return unit.phrases.length ? { ...common, kind: 'match', type: 'phrases' } : null;
  const word = rest.startsWith('listen:') ? unit.wordMap.get(rest.slice('listen:'.length)) : null;
  return word ? { ...common, kind: 'listen', type: 'word', word } : null;
}

const clipResponse = (value) => (typeof value === 'string' ? value.slice(0, MAX_RESPONSE_LENGTH) : '');

/** 配对题里配错过的 key；作答格式不对时返回 null */
function matchWrongKeys(response) {
  if (!isObject(response) || !Array.isArray(response.wrong)) return null;
  return response.wrong.filter((key) => typeof key === 'string').slice(0, MATCH_MAX);
}

function gradeQuestion(question, answer) {
  if (question.kind === 'match') {
    return !!matchWrongKeys(answer.response) && answer.response.wrong.length === 0;
  }
  const response = clipResponse(answer.response);
  if (question.type === 'word') return response === question.word.cn;
  const { sentence } = question;
  switch (question.kind) {
    case 'cloze':
      return response === sentence.cloze.answer;
    case 'choose_cn':
    case 'listen':
      return response === sentence.cn;
    case 'dictation':
      return matchSentence(response, [sentence.en]);
    case 'type_en':
      return answer.override === true || matchSentence(response, acceptedAnswers(sentence), { contractions: true });
    default:
      return matchSentence(response, acceptedAnswers(sentence));
  }
}

/** 答错这道题后要复习的单词：[{ word, pos, cn }]；词不在本单元时 cn 为空，由调用方查词库 */
function wordsToReview(question, answer) {
  if (question.type === 'phrases') return [];
  const unit = loadUnit(question.unitId);
  let keys = [];
  if (question.type === 'word') keys = [question.word.word];
  else if (question.type === 'words') keys = matchWrongKeys(answer.response) || [];
  else keys = list(question.sentence.reviewWords);
  const out = [];
  for (const key of keys) {
    const word = unit.wordMap.get(normKey(key));
    if (word) {
      if (word.srs === true) out.push({ word: word.word, pos: word.pos || '', cn: word.cn || '' });
    } else if (question.type === 'sentence' && normKey(key)) {
      out.push({ word: String(key).trim(), pos: '', cn: '' });
    }
  }
  return out;
}

/** 故事理解题、语法小题、定级题：选择类逐字相同，拼句类用整句判分 */
function gradeAuthored(question, response) {
  const text = clipResponse(response);
  return question.kind === 'order' ? matchSentence(text, list(question.answers)) : text === question.answer;
}

// ---------- 语法和故事 ----------

function loadGrammarPoints(unitId) {
  const unit = getUnit(unitId);
  if (!unit) return [];
  const name = `grammar-${unitId}.json`;
  const raw = unit.grammar.length ? readRequired(name, 'points') : readOptional(name, 'points');
  return raw ? objects(raw.points) : [];
}

// 巩固单元没有自己的语法，用它指向的核心单元的
const grammarUnits = (unit) => (unit.kind === 'practice' ? unit.practiceOf.map(getUnit).filter(Boolean) : [unit]);

/** 巩固单元返回各核心单元的要点；没有语法时返回 null */
function buildGrammar(unitId) {
  const unit = getUnit(unitId);
  if (!unit) return null;
  const points = grammarUnits(unit)
    .flatMap((source) => loadGrammarPoints(source.id))
    .map((point) => ({
      ...point,
      quiz: objects(point.quiz).map((quiz) => ({ ...quiz, kind: 'cloze', options: shuffle(list(quiz.options)) })),
    }));
  return points.length ? { unit: unit.id, unitTitle: unit.title, points } : null;
}

function loadStory(id) {
  const match = typeof id === 'string' ? STORY_ID_RE.exec(id) : null;
  const unit = match && getUnit(match[1]);
  if (!unit || !unit.stories.some((story) => story.id === id)) return null;
  return readRequired(`story-${match[1]}-${match[2]}.json`, 'checks');
}

function storyCheck(check, lines) {
  if (check.kind === 'order') return { ...check, tiles: shuffleTiles(list(check.tiles), String(list(check.answers)[0]).split(' ')) };
  const out = { ...check, options: shuffle(list(check.options)) };
  if (check.kind === 'listen') out.speak = (lines[check.afterLine - 1] || {}).en || '';
  return out;
}

function buildStory(id) {
  const story = loadStory(id);
  if (!story) return null;
  const { format, source, ...rest } = story;
  const lines = objects(story.lines);
  return {
    ...rest,
    lines: lines.map(({ audio, ...line }) => ({ ...line, ...audioField(audio) })),
    checks: objects(story.checks).map((check) => storyCheck(check, lines)),
  };
}

/** 故事或语法要点的全部小题；ref 不存在时返回 null */
function authoredQuestions(ref) {
  if (STORY_ID_RE.test(ref)) {
    const story = loadStory(ref);
    return story && objects(story.checks);
  }
  const match = GRAMMAR_ID_RE.exec(ref);
  const point = match && loadGrammarPoints(match[1]).find((item) => item.id === ref);
  return point ? objects(point.quiz).map((quiz) => ({ ...quiz, kind: 'cloze' })) : null;
}

// ---------- 来源 ----------

// 只下发 https 链接，页面会直接放进 href
const safeUrl = (url) => (typeof url === 'string' && url.startsWith('https://') ? url : null);

function licenseSummary(item) {
  const known = LICENSES[item.id] || {};
  return { id: item.id, name: known.name || item.id, url: known.url || null, part: item.part, items: item.items };
}

function sourcesOverview() {
  const catalog = getCatalog();
  const sources = catalog.sources.length ? getSources() : null;
  // 有内容却读不出来源登记时报错，不展示缺了说明的署名
  if (!sources && catalog.sources.length) throw new Error('来源登记 sources.json 读不出来');
  const { registered, disabledAudio } = sources || { registered: new Map(), disabledAudio: new Set() };
  const isDisabled = (item) => item.part === 'audio' && disabledAudio.has((LICENSES[item.id] || {}).dir);
  return {
    sources: catalog.sources.map((source) => {
      const info = registered.get(source.from) || {};
      return {
        id: source.from,
        name: info.name || source.from,
        url: safeUrl(info.url),
        notice: info.notice || '',
        items: source.items,
        licenses: objects(source.licenses).filter((item) => !isDisabled(item)).map(licenseSummary),
      };
    }),
    units: catalog.units
      .filter((unit) => unit.external > 0)
      .map((unit) => ({ id: unit.id, title: unit.title, external: unit.external })),
  };
}

function credit(text, from, part) {
  return {
    text,
    from,
    author: part.author || null,
    license: part.license || null,
    url: safeUrl(part.url),
    changes: list(part.changes),
  };
}

function externalAudio(audio) {
  return enabledAudio(audio)
    .filter((item) => item.from && item.from !== 'original')
    .map((item) => ({ from: item.from, author: item.author || null, license: item.license || null, url: safeUrl(item.url) }));
}

// 没有任何外部内容时返回 null
function creditItem(ref, texts, source, audio) {
  const from = isObject(source) && source.from ? source.from : 'original';
  const external = from !== 'original';
  if (!external && !audio.length) return null;
  return {
    ref,
    en: credit(texts.en, from, (external && source.en) || {}),
    cn: external && isObject(source.cn) ? credit(texts.cn, from, source.cn) : null,
    audio,
  };
}

/** 一个单元的外部内容逐条署名；单元不存在时返回 null */
function unitCredits(unitId) {
  const entry = getUnit(unitId);
  const unit = entry && loadUnit(unitId);
  if (!unit) return null;
  const items = unit.sentences.map((s) => creditItem(s.id, s, s.source, externalAudio(s.audio)));
  for (const { id } of entry.stories) {
    const story = loadStory(id);
    if (!story) continue;
    const audio = objects(story.lines).flatMap((line) => externalAudio(line.audio));
    items.push(creditItem(id, { en: story.title, cn: story.titleCn }, story.source, audio));
  }
  return { unit: unitId, items: items.filter(Boolean) };
}

// ---------- 定级题 ----------

// 一个等级的定级题；这个等级还没有出题时返回 null，不缓存
function loadPlacement(cefr) {
  const key = String(cefr).toLowerCase();
  if (!placementCache.has(key)) {
    const raw = PLACEMENT_LEVELS.includes(key) ? readOptional(`placement-${key}.json`, 'questions') : null;
    if (!raw) return null;
    placementCache.set(key, objects(raw.questions));
  }
  return placementCache.get(key);
}

// 阶段 → 定级题；一道题属于哪个阶段看它的单元现在排在哪里，和它写在哪个文件里无关
function placementBySection() {
  const bySection = new Map();
  for (const question of PLACEMENT_LEVELS.flatMap((level) => loadPlacement(level) || [])) {
    const unit = getUnit(question.unit);
    if (!unit) continue;
    if (!bySection.has(unit.section.id)) bySection.set(unit.section.id, []);
    bySection.get(unit.section.id).push(question);
  }
  return bySection;
}

/** 定级点：题目够 4 道的阶段，最多 24 个；更多时均匀取，首尾一定在内 */
function placementPoints(questions) {
  const all = getCatalog().sections.filter((section) => (questions.get(section.id) || []).length >= PLACEMENT_PER_ROUND);
  if (all.length <= PLACEMENT_MAX_POINTS) return all;
  const step = (all.length - 1) / (PLACEMENT_MAX_POINTS - 1);
  return Array.from({ length: PLACEMENT_MAX_POINTS }, (_, i) => all[Math.round(i * step)]);
}

/** 地图上要不要显示定级入口；定级题读不出来时记日志、当作不可用，不影响地图 */
function placementAvailable() {
  try {
    return placementPoints(placementBySection()).length >= 2;
  } catch (e) {
    console.error(`[path] 定级测试暂不可用：${e.message}`);
    return false;
  }
}

function pickPlacementQuestions(pool) {
  const shuffled = shuffle(pool);
  const ofKind = (kind, count) => shuffled.filter((question) => question.kind === kind).slice(0, count);
  const picked = [...ofKind('cloze', 2), ...ofKind('listen', 1), ...ofKind('order', 1)];
  const rest = shuffled.filter((question) => !picked.includes(question));
  return [...picked, ...rest].slice(0, PLACEMENT_PER_ROUND).map((question) =>
    question.kind === 'order'
      ? { ...question, tiles: shuffleTiles(list(question.tiles), String(list(question.answers)[0]).split(' ')) }
      : { ...question, options: shuffle(list(question.options)) },
  );
}

/** 一次定级测试的题；定级点不足 2 个时返回 null */
function buildPlacement() {
  const pools = placementBySection();
  const points = placementPoints(pools);
  if (points.length < 2) return null;
  const startIndex = Math.floor(points.length * PLACEMENT_START);
  // 第一轮之后剩下较长的一侧，每轮减半，直到没有定级点
  let rounds = 1;
  for (let left = Math.max(startIndex, points.length - 1 - startIndex); left > 0; left = Math.floor(left / 2)) rounds++;
  return {
    rounds,
    startIndex,
    sections: points.map(({ id, cefr, title }) => ({
      id,
      cefr,
      title,
      questions: pickPlacementQuestions(pools.get(id)),
    })),
  };
}

/** 一个阶段的定级题，判分用。能提交说明出过题，这时题目文件不在就是内容缺失，不能当成没有这道题 */
function placementQuestions(sectionId) {
  const questions = placementBySection().get(sectionId);
  if (questions) return questions;
  const { cefr } = getSection(sectionId);
  if (!loadPlacement(cefr)) throw new Error(`定级题文件不存在：${cefr}`);
  return [];
}

module.exports = {
  reload,
  getCatalog,
  getUnit,
  getSection,
  loadUnit,
  tryLoadUnit,
  getSentence,
  playableKind,
  challengeKinds,
  findLesson,
  lessonTitle,
  buildLesson,
  resolveQuestion,
  gradeQuestion,
  wordsToReview,
  gradeAuthored,
  grammarUnits,
  loadGrammarPoints,
  buildGrammar,
  buildStory,
  authoredQuestions,
  sourcesOverview,
  unitCredits,
  placementAvailable,
  buildPlacement,
  placementQuestions,
};

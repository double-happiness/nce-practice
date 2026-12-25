'use strict';
// 闯关内容：总大纲 → index.json，草稿 → 正式文件，重算 avoid 和 catalog.json（设计 §4.9）
// 用法：
//   npm run build:path -- --syllabus docs/design/learning-path-syllabus.json   生成 index.json
//   npm run build:path -- --drafts <草稿目录> [--only 01,02] [--force]           转换草稿
//   npm run build:path                                                         只重算 avoid 和 catalog.json
// 已存在的文件默认跳过并列出，加 --force 才覆盖（会丢掉人工修改）。不联网，不下载录音。
// 草稿有任何错误时一个文件都不写。

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { writeJSONAtomic } = require('../lib/store');
const { normKey } = require('../lib/dict');
const { normalizeSentence } = require('../public/js/answer-match.js');
const { CEFR_LEVELS, LEVEL_TITLES, LICENSES, UNIT_ID_RE, splitSentences } = require('../lib/learning-path-rules');
const derive = require('../lib/learning-path-derive');
const { checkIndex, USE_QUOTA, CHALLENGE_QUOTA } = require('../lib/learning-path-validate');

const { arr, isObject, FORMAT, formsOf, tokensOf, isReviewable } = derive;
const REPO = path.join(__dirname, '..');
const DEFAULT_SYLLABUS = path.join(REPO, 'docs', 'design', 'learning-path-syllabus.json');
const DEFAULT_DIR = process.env.NCE_PATH_DIR || path.join(REPO, 'data', 'path');

// 首批 10 个单元的 id 已定，大纲改版也必须沿用（设计 §4.2）
const FIRST_UNITS = [
  'greetings-intro', 'family-people', 'everyday-objects', 'daily-routine', 'food-shopping',
  'home-directions', 'happening-now', 'past-experiences', 'plans-weather', 'compare-advice',
];
const LEVELS = [1, 2, 3, 4];
const DICTATION_MAX_WORDS = { A1: 8, A2: 10, B1: 14, B2: 14 };
const MIN_TILES = 3;
const MAX_TILES = 12;
// 听写可以有的大写词：星期、月份、OK 之类。其他大写词当人名地名
const DICTATION_CAPITALS = new Set((
  'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august '
  + 'september october november december ok tv'
).split(' '));

class DraftError extends Error {}

function readDraft(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new DraftError(`${path.basename(file)}: 读取失败：${e.message}`);
  }
}

// ---------- 总大纲 ----------
/** 检查总大纲必填字段，缺任何一项都报错，不猜。返回错误数组 */
function checkSyllabus(syllabus) {
  const errors = [];
  const sections = new Map(arr(syllabus.sections).map((section) => [section.id, section]));
  if (!sections.size) errors.push('大纲缺少 sections');
  for (const section of sections.values()) {
    for (const field of ['id', 'title', 'goal']) if (!section[field]) errors.push(`大纲阶段 ${section.id}: 缺少 ${field}`);
    if (!CEFR_LEVELS.includes(section.cefr)) errors.push(`大纲阶段 ${section.id}: cefr 非法（${section.cefr}）`);
  }
  const orders = new Map();
  for (const unit of arr(syllabus.units)) {
    const where = `大纲单元 ${unit.id}`;
    for (const field of ['id', 'section', 'cefr', 'title', 'kind']) if (!unit[field]) errors.push(`${where}: 缺少 ${field}`);
    if (!Number.isFinite(unit.order)) errors.push(`${where}: 缺少 order`);
    else if (orders.has(unit.order)) errors.push(`${where}: order 和 ${orders.get(unit.order)} 相同（${unit.order}）`);
    else orders.set(unit.order, unit.id);
    if (unit.kind === 'practice' && !arr(unit.practiceOf).length) errors.push(`${where}: 巩固单元缺少 practiceOf`);
    const section = sections.get(unit.section);
    if (unit.section && !section) errors.push(`${where}: 阶段不存在（${unit.section}）`);
    else if (section && section.cefr !== unit.cefr) errors.push(`${where}: cefr 是 ${unit.cefr}，所在阶段是 ${section.cefr}`);
  }
  const byId = new Map(arr(syllabus.units).map((unit) => [unit.id, unit]));
  FIRST_UNITS.forEach((id, i) => {
    const unit = byId.get(id);
    if (!unit) errors.push(`大纲缺少首批单元 ${id}`);
    else if (Number(unit.draftUnit) !== i + 1) errors.push(`大纲单元 ${id}: draftUnit 应为 ${i + 1}（现在是 ${unit.draftUnit}）`);
  });
  return errors;
}

function buildIndex(syllabus, retired) {
  const units = [...arr(syllabus.units)].sort((a, b) => a.order - b.order);
  return {
    format: FORMAT,
    levels: CEFR_LEVELS.map((cefr) => ({
      cefr,
      title: LEVEL_TITLES[cefr],
      sections: arr(syllabus.sections).filter((section) => section.cefr === cefr).map(({ id, title, goal }) => ({
        id,
        title,
        goal,
        units: units.filter((unit) => unit.section === id).map((unit) => ({
          id: unit.id,
          kind: unit.kind,
          ...(unit.kind === 'practice' ? { practiceOf: unit.practiceOf } : {}),
          ...derive.sceneOf(unit),
        })),
      })).filter((section) => section.units.length),
    })).filter((level) => level.sections.length),
    retired: arr(retired),
  };
}

// 阶段按大纲里的先后排；如果和单元的 order 对不上，路径顺序会和大纲编号不同，要让人知道
function syllabusOrderWarnings(syllabus, index) {
  const order = new Map(arr(syllabus.units).map((unit) => [unit.id, unit.order]));
  const units = derive.flattenIndex(index);
  return units.filter((unit, i) => i > 0 && order.get(unit.id) < order.get(units[i - 1].id))
    .map((unit) => `大纲单元 ${unit.id} 的 order（${order.get(unit.id)}）比排在它前面的 ${units[unit.order - 1].id} 小：阶段先后和 order 对不上，现在按阶段先后排`);
}

// ---------- 分词 ----------
const EDGE_START = /^[.,!?;:"“”()[\]…—–]+/;
const EDGE_END = /[.,!?;:"“”()[\]…—–]+$/;

/** 按空格切成词块，去掉首尾标点；撇号、词内连字符、称谓和 a.m. 这类缩写的句点保留 */
function toTiles(text) {
  return String(text).split(/\s+/).map((raw) => {
    const word = raw.replace(EDGE_START, '');
    const abbreviation = /^(?:(?:Mr|Mrs|Ms|Dr)\.|(?:[A-Za-z]\.){2,})/.exec(word);
    if (abbreviation && !/[A-Za-z0-9]/.test(word.slice(abbreviation[0].length))) return abbreviation[0];
    const trimmed = word.replace(EDGE_END, '');
    // 单引号：开头的去掉；结尾的只在成对出现时去掉，parents' 这类所有格保留
    if (/^['‘]/.test(trimmed)) return trimmed.replace(/^['‘]/, '').replace(/['’]$/, '');
    return trimmed;
  }).filter(Boolean);
}

/** 句中（不在句首、引号后、冒号后）出现过的词：小写的和大写的各一份，用来判断句首词能不能转小写 */
function collectMidWords(texts) {
  const lower = new Set();
  const upper = new Set();
  for (const text of texts) {
    for (const part of splitSentences(text)) {
      part.split(/\s+/).forEach((raw, i, all) => {
        if (i === 0 || /^["“'‘]/.test(raw) || /[:"“]$/.test(all[i - 1])) return;
        for (const tile of toTiles(raw)) (/^[A-Z]/.test(tile) ? upper : lower).add(wordStem(tile));
      });
    }
  }
  return { lower, upper };
}
// Don't → do，It's → it，Tom's → tom
const wordStem = (tile) => tile.toLowerCase().replace(/’/g, "'").replace(/n't$/, '').replace(/'.*$/, '');

function lowerFirst(tile, midWords, lexicon) {
  if (!/^[A-Z]/.test(tile) || /^(I|I['’].*|(?:Mr|Mrs|Ms|Dr)\.?|(?:[A-Z]\.)+|[A-Z]{2,})$/.test(tile)) return tile;
  const stem = wordStem(tile);
  const known = midWords.lower.has(stem)
    // 词库里有小写形式，但句中只见过大写的，是和普通词同形的人名（Rose、Mark）
    || (!midWords.upper.has(stem) && (lexicon.lower.has(stem) || /^(won|can|shan|let)$/.test(stem)));
  return known ? tile[0].toLowerCase() + tile.slice(1) : tile;
}

/** 单元句子的词块：每句句首的词能转小写就转，避免泄露第一个词 */
function sentenceTiles(en, midWords, lexicon) {
  return splitSentences(en).flatMap((part) => {
    const [first, ...rest] = toTiles(part);
    return first === undefined ? [] : [lowerFirst(first, midWords, lexicon), ...rest];
  });
}

// ---------- 句子 ----------
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function makeCloze(en, blank, where, errors) {
  const answer = String(blank.answer || '');
  // 撇号和连字符算词的一部分：Tom's、don't、well-known 都是一个词
  const matches = answer ? [...en.matchAll(new RegExp(`(?<![\\p{L}\\p{N}'’-])${escapeRegExp(answer)}(?![\\p{L}\\p{N}-]|['’]\\p{L})`, 'gu'))] : [];
  if (matches.length !== 1) {
    errors.push(`${where} 的填空答案 ${JSON.stringify(answer)} 在句中出现 ${matches.length} 次，必须恰好一次：${en}`);
    return undefined;
  }
  const at = matches[0].index;
  return { stem: `${en.slice(0, at)}___${en.slice(at + answer.length)}`, answer, distractors: arr(blank.distractors) };
}

/** CC BY 2.0 FR → CC-BY-2.0-FR */
const normalizeLicense = (license) => (license == null ? license : String(license).trim().replace(/\s+/g, '-'));

const withoutEmpty = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));

function convertSourcePart(id, author, license, url, changes, original) {
  return {
    ...withoutEmpty({ id: id == null ? undefined : String(id), author, license: normalizeLicense(license), url }),
    changes: arr(changes),
    ...(original != null && arr(changes).length ? { original } : {}),
  };
}

/** 正式格式原样保留；候选句文件的字段（enId、cnAuthor……）转成两位作者的 source；都没有就是自编 */
function convertSource(item) {
  const candidate = item.enId != null ? item : isObject(item.source) && item.source.enId != null ? item.source : null;
  if (candidate) {
    const c = candidate;
    return {
      from: c.from || 'tatoeba',
      en: convertSourcePart(c.enId, c.enAuthor, c.license, c.sourceUrl, c.enChanges, c.enOriginal),
      cn: c.cnId == null ? null : convertSourcePart(c.cnId, c.cnAuthor, c.license, c.cnSourceUrl, c.cnChanges, c.cnOriginal),
    };
  }
  if (item.source == null) return { from: 'original' };
  if (!isObject(item.source)) return item.source; // 留给校验报错
  const source = { ...item.source };
  for (const side of ['en', 'cn']) {
    if (isObject(source[side])) source[side] = { ...source[side], ...(source[side].id == null ? {} : { id: String(source[side].id) }), license: normalizeLicense(source[side].license) };
  }
  return source;
}

/** 录音：正式格式原样保留；候选句的 audio 补上文件路径和原句。sha256、gain 要等下载后人工填 */
function convertAudio(item) {
  if (item.audio == null) return undefined;
  const text = item.enOriginal || (isObject(item.source) && (item.source.enOriginal || (item.source.en && item.source.en.original))) || item.en;
  const list = (Array.isArray(item.audio) ? item.audio : [item.audio]).map((audio) => {
    if (!isObject(audio) || audio.kind) return isObject(audio) ? { ...audio, license: normalizeLicense(audio.license) } : audio;
    const license = normalizeLicense(audio.license);
    const known = Object.prototype.hasOwnProperty.call(LICENSES, license) ? LICENSES[license] : null;
    const from = audio.from || 'tatoeba';
    return withoutEmpty({
      kind: 'human',
      file: audio.file || (known ? `${known.dir}/${from}-${audio.id}.mp3` : undefined),
      text: audio.text || text,
      from,
      id: audio.id == null ? undefined : String(audio.id),
      author: audio.author,
      license,
      url: audio.url || audio.attributionUrl,
      sha256: audio.sha256,
      gain: audio.gain,
    });
  });
  return list.length ? list : undefined;
}

// ---------- 单词和短语 ----------
const PLACEHOLDERS = new Set(["one's", "someone's", 'sb', 'sth', 'someone', 'something']);

/** 短语里的词按顺序连着出现（允许 have → has 这类变化） */
function hasPhrase(en, phrase) {
  const parts = normalizeSentence(phrase).split(' ').filter(Boolean);
  return [normalizeSentence(en), normalizeSentence(en, { contractions: true })].some((text) => {
    const tokens = text.split(' ');
    return tokens.some((_, start) => parts.every((part, i) => {
      const token = tokens[start + i];
      return token !== undefined && (PLACEHOLDERS.has(part) || token === part || formsOf(part, 'v./n.').has(token));
    }));
  });
}

function usesWord(sentence, word) {
  const isPhrase = /\s/.test(word.word.trim());
  if (arr(sentence.target).some((target) => normKey(target) === normKey(word.word))) return true;
  if (isPhrase) return hasPhrase(sentence.en, word.word);
  const forms = formsOf(word.word, word.pos);
  return [...tokensOf(sentence.en)].some((token) => forms.has(token));
}

/** 每个词放进第一个用到它的关；哪关都没用到的，最后放进词最少的关 */
function assignLevels(items, isUsed, sentences) {
  const levels = items.map((item) => LEVELS.find((level) => sentences.some((s) => s.level === level && isUsed(s, item))));
  const count = new Map(LEVELS.map((level) => [level, levels.filter((value) => value === level).length]));
  return levels.map((level) => {
    if (level) return level;
    const fewest = LEVELS.reduce((best, current) => (count.get(current) < count.get(best) ? current : best));
    count.set(fewest, count.get(fewest) + 1);
    return fewest;
  });
}

/** 答错时加入复习的单词：先对本单元的词，再查词库；短语和虚词跳过 */
function findReviewWords(target, words, lexicon) {
  const result = new Map();
  for (const text of arr(target)) {
    const key = normKey(text);
    if (!key || /\s/.test(key)) continue;
    const token = normalizeSentence(text);
    const own = words.find((word) => normKey(word.word) === key) || words.find((word) => formsOf(word.word, word.pos).has(token));
    if (own) {
      if (own.srs) result.set(normKey(own.word), own.word);
      continue;
    }
    const entry = lexicon.byKey.get(key) || lexicon.byForm.get(token);
    if (entry && isReviewable(entry.word, entry.pos) && !derive.FUNCTION_WORDS.has(token)) result.set(entry.key, entry.word);
  }
  return [...result.values()];
}

// ---------- 题型分配 ----------
function canDictate(sentence, cefr) {
  if (splitSentences(sentence.en).length > 1 || /\d/.test(sentence.en)) return false;
  if (sentence.tiles.length > DICTATION_MAX_WORDS[cefr]) return false;
  return !sentence.tiles.some((tile) => /^[A-Z]/.test(tile) && !/^I(['’]|$)/.test(tile) && !DICTATION_CAPITALS.has(wordStem(tile)));
}

/** 按 §4.8 的表给一关的句子分配 use；凑不满的用 choose_cn 补。返回没配齐的说明 */
function assignUses(sentences, level, cefr) {
  const quota = USE_QUOTA[level];
  const pending = new Set(sentences);
  const inRange = (s) => s.tiles.length >= MIN_TILES && s.tiles.length <= MAX_TILES;
  const rank = (...flags) => flags.reduce((sum, flag) => sum * 2 + (flag ? 1 : 0), 0);
  const missing = [];
  // [题型, 能不能出, 优先级（小的先选，相同按原顺序）]。优先用掉出不了别的题的句子，给后面的题型留余地
  const steps = [
    ['dictation', (s) => canDictate(s, cefr), (s) => rank(!arr(s.audio).length, !!s.cloze, !!s.extraTiles)],
    ['build', (s) => inRange(s) && !!s.extraTiles, (s) => rank(!!s.cloze)],
    ['order', inRange, (s) => rank(!!s.cloze, !!s.extraTiles)],
    ['cloze', (s) => !!s.cloze, () => 0],
    ['listen', () => true, (s) => rank(!arr(s.audio).length)],
    ['choose_cn', () => true, () => 0],
  ];
  for (const [use, isFit, priority] of steps) {
    const need = quota[use] || 0;
    const chosen = [...pending].filter(isFit).sort((a, b) => priority(a) - priority(b)).slice(0, need);
    chosen.forEach((s) => { s.use = use; pending.delete(s); });
    if (chosen.length < need) missing.push(`${use} ${chosen.length}/${need}`);
  }
  pending.forEach((s) => { s.use = 'choose_cn'; });
  return missing;
}

/** 挑战关：听写挑最长的合格句；整句输入优先有 altEn 的，各关轮流取。返回没配齐的说明 */
function assignChallenge(sentences, cefr) {
  const candidates = sentences.filter((s) => s.level > 1 && splitSentences(s.en).length === 1);
  const dictation = candidates.filter((s) => canDictate(s, cefr))
    .sort((a, b) => b.tiles.length - a.tiles.length).slice(0, CHALLENGE_QUOTA);
  dictation.forEach((s) => { s.ch = 'dictation'; });
  const seen = new Map();
  const typed = candidates.filter((s) => !s.ch).map((s) => {
    const key = `${s.level}|${s.altEn.length > 0}`;
    const turn = seen.get(key) || 0;
    seen.set(key, turn + 1);
    return { s, turn };
  }).sort((a, b) => (b.s.altEn.length > 0) - (a.s.altEn.length > 0) || a.turn - b.turn || a.s.level - b.s.level).slice(0, CHALLENGE_QUOTA);
  typed.forEach(({ s }) => { s.ch = 'type_en'; });
  return [['dictation', dictation.length], ['type_en', typed.length]]
    .filter(([, count]) => count < CHALLENGE_QUOTA).map(([kind, count]) => `${kind} ${count}/${CHALLENGE_QUOTA}`);
}

// ---------- 单元 ----------
function convertUnit(draft, id, info, file, env) {
  const { errors, warnings, midWords, lexicon } = env;
  if (draft.cefr !== info.cefr) errors.push(`${file}: cefr 是 ${draft.cefr}，大纲里是 ${info.cefr}`);
  const drafts = arr(draft.sentences);
  const counters = new Map();
  const altCn = {};
  const words = arr(draft.words).map((word) => ({ ...word, srs: isReviewable(word.word, word.pos) }));
  const sentences = drafts.map((s, i) => {
    const where = `${file} 第 ${i + 1} 句`;
    if (!LEVELS.includes(s.level) || typeof s.en !== 'string' || !s.en.trim()) {
      errors.push(`${where}: level 必须是 1–4，en 不能为空`);
      return null;
    }
    const en = s.en.trim();
    const no = (counters.get(s.level) || 0) + 1;
    counters.set(s.level, no);
    const sid = `${id}.l${s.level}.s${String(no).padStart(2, '0')}`;
    if (arr(s.altCn).length) altCn[sid] = s.altCn;
    const tiles = sentenceTiles(en, midWords, lexicon);
    const used = new Set(tiles.map((tile) => normalizeSentence(tile)));
    // 正确词块的句首已转小写，干扰词块还留着大写的话一眼就能排除
    const extraTiles = arr(s.extraTiles).map((tile) => lowerFirst(tile, midWords, lexicon)).filter((tile) => {
      const key = normalizeSentence(tile);
      if (!used.has(key)) {
        used.add(key);
        return true;
      }
      warnings.push(`${where}: 干扰词块 ${tile} 和已有词块重复，已去掉：${en}`);
      return false;
    });
    const cloze = s.blank ? makeCloze(en, s.blank, where, errors) : undefined;
    const audio = convertAudio({ ...s, en });
    return {
      id: sid,
      level: s.level,
      use: null,
      ch: null,
      en,
      cn: s.cn,
      altEn: arr(s.altEn),
      avoid: [],
      target: arr(s.target),
      reviewWords: findReviewWords(s.target, words, lexicon),
      tiles,
      ...(extraTiles.length ? { extraTiles } : {}),
      ...(cloze ? { cloze } : {}),
      source: convertSource(s),
      ...(audio ? { audio } : {}),
    };
  }).filter(Boolean);

  for (const level of LEVELS) {
    const missing = assignUses(sentences.filter((s) => s.level === level), level, info.cefr);
    if (missing.length) warnings.push(`${file}: 第 ${level} 关题型没配齐（${missing.join('，')}），改用 choose_cn`);
  }
  const missing = assignChallenge(sentences, info.cefr);
  if (missing.length) warnings.push(`${file}: 挑战关题型没配齐（${missing.join('，')}）`);

  const wordLevels = assignLevels(words, usesWord, sentences);
  const phrases = arr(draft.phrases);
  const phraseLevels = assignLevels(phrases, (s, phrase) => arr(s.target).some((t) => normKey(t) === normKey(phrase.en)) || hasPhrase(s.en, phrase.en), sentences);
  const unit = {
    format: FORMAT,
    id,
    title: draft.title,
    cefr: draft.cefr,
    grammar: arr(draft.grammar),
    words: words.map(({ word, pos, cn, srs }, i) => ({ word, pos, cn, level: wordLevels[i], srs })),
    phrases: phrases.map(({ en, cn }, i) => ({ en, cn, level: phraseLevels[i] })),
    // 按关排好，关内保持草稿顺序
    sentences: LEVELS.flatMap((level) => sentences.filter((s) => s.level === level)),
  };
  const alt = { format: FORMAT, unit: id, altCn };
  applyAvoid(unit, alt);
  return { unit, alt };
}

function applyAvoid(unit, alt) {
  const avoid = derive.computeAvoid(unit, alt);
  for (const sentence of arr(unit.sentences)) sentence.avoid = avoid.get(sentence.id);
}

// ---------- 语法、故事、定级 ----------
/** 题干末尾全角括号里的中文是提示，拆出来：只显示、不朗读 */
function splitPrompt(prompt) {
  const match = /^(.*?)\s*（([^（）]*[\u4e00-\u9fff][^（）]*)）\s*$/s.exec(String(prompt || ''));
  return match ? { stem: match[1], cn: match[2] } : { stem: String(prompt || ''), cn: '' };
}

function convertGrammar(draft, id, file, env) {
  return {
    format: FORMAT,
    unit: id,
    points: arr(draft.points).map((point, i) => {
      const no = /(?:-|\.)g(\d)$/.exec(point.id || '');
      if (!no || Number(no[1]) !== i + 1) env.errors.push(`${file}: 第 ${i + 1} 个要点的 id 应以 g${i + 1} 结尾（${point.id}）`);
      const { quiz, id: _, ...rest } = point;
      const pointId = `${id}.g${i + 1}`;
      const { related, ...body } = rest;
      return {
        id: pointId,
        ...body,
        quiz: arr(quiz).map((q, j) => ({ id: `${pointId}.q${j + 1}`, ...splitPrompt(q.prompt), options: q.options, answer: q.answer, explain: q.why })),
        related: arr(related),
      };
    }),
  };
}

/** 拼句答案所在的行：只看已经显示的行，从刚显示的那行往前找 */
function findAnswerLine(lines, answer, afterLine) {
  const target = normalizeSentence(answer);
  for (let i = Math.min(afterLine, lines.length); i >= 1; i--) {
    const { en } = lines[i - 1];
    if (` ${normalizeSentence(en)} `.includes(` ${target} `)) return i;
  }
  return undefined;
}

function convertStory(draft, id, no, file, env) {
  const storyId = `${id}.st${no}`;
  const lines = arr(draft.lines).map((line) => {
    const { audio: _, ...rest } = line;
    const audio = convertAudio(line);
    return { ...rest, ...(audio ? { audio } : {}) };
  });
  const checks = arr(draft.checks).map((check, i) => {
    const head = { id: `${storyId}.c${i + 1}`, afterLine: check.afterLine, kind: check.type, prompt: check.prompt };
    if (check.type === 'order') {
      const hideLine = findAnswerLine(lines, check.answer, check.afterLine);
      // 词块逐字保留：故事拼句没有中文提示，要靠大写和标点保证语序唯一
      return { ...head, tiles: check.options, answers: [check.answer], ...(hideLine ? { hideLine } : {}), explain: check.why };
    }
    if (check.type !== 'choice' && check.type !== 'listen') env.errors.push(`${file}: 第 ${i + 1} 题的 type 非法（${check.type}）`);
    return { ...head, options: check.options, answer: check.answer, ...(check.type === 'listen' ? { hideLine: check.afterLine } : {}), explain: check.why };
  });
  return {
    format: FORMAT,
    id: storyId,
    unit: id,
    title: draft.title,
    titleCn: draft.titleCn,
    source: convertSource(draft),
    characters: arr(draft.characters),
    lines,
    checks,
    keywords: arr(draft.keywords),
  };
}

function convertPlacementQuestion(q, id, env) {
  const no = /^pl[-.].+[-.](\d+)$/.exec(q.id || '');
  if (!no) env.errors.push(`placement.json: 题目 id 不合规则（${q.id}）`);
  const head = { id: `pl.${id}.${no ? no[1] : '?'}`, unit: id };
  const tail = { skill: q.skill, explain: q.why };
  if (q.type === 'choice') return { ...head, kind: 'cloze', stem: q.en, cn: q.cn, options: q.options, answer: q.answer, ...tail };
  if (q.type === 'listen') return { ...head, kind: 'listen', speak: q.en, options: q.options, answer: q.answer, ...tail };
  if (q.type === 'order') return { ...head, kind: 'order', cn: q.cn, tiles: q.options, answers: [q.answer], ...tail };
  env.errors.push(`placement.json: ${q.id} 的 type 非法（${q.type}）`);
  return null;
}

/** 定级题：placement.json 加上 placement-fix-*.json（完整题目数组，按 id 替换） */
function readPlacementDraft(draftDir, errors) {
  const file = path.join(draftDir, 'placement.json');
  if (!fs.existsSync(file)) return [];
  const listOf = (value) => (Array.isArray(value) ? value : arr(value && value.questions));
  const questions = listOf(readDraft(file));
  const position = new Map(questions.map((q, i) => [q.id, i]));
  const fixedBy = new Map();
  for (const name of fs.readdirSync(draftDir).filter((n) => /^placement-fix-.+\.json$/.test(n)).sort()) {
    for (const q of listOf(readDraft(path.join(draftDir, name)))) {
      if (!position.has(q.id)) errors.push(`${name}: placement.json 里没有这道题（${q.id}）`);
      else if (fixedBy.has(q.id)) errors.push(`${name}: ${q.id} 在 ${fixedBy.get(q.id)} 里已经修过`);
      else questions[position.get(q.id)] = q;
      fixedBy.set(q.id, name);
    }
  }
  return questions;
}

// ---------- 主流程 ----------
/** 列出草稿：{ kind, key, no, file, draft } */
function listDrafts(draftDir) {
  const drafts = [];
  for (const name of fs.readdirSync(draftDir).sort()) {
    const match = /^(unit|grammar)-(.+)\.json$/.exec(name) || /^(story)-(.+)-([12])\.json$/.exec(name);
    if (match) drafts.push({ kind: match[1], key: match[2], no: Number(match[3]), file: name, draft: readDraft(path.join(draftDir, name)) });
  }
  return drafts;
}

function createUnitResolver(syllabus, index) {
  const byDraftNo = new Map(arr(syllabus && syllabus.units).filter((unit) => unit.draftUnit != null).map((unit) => [Number(unit.draftUnit), unit.id]));
  const units = new Map(derive.flattenIndex(index).map((unit) => [unit.id, unit]));
  return (value) => {
    const id = /^\d+$/.test(String(value)) ? byDraftNo.get(Number(value)) : value;
    return id && units.has(id) ? units.get(id) : null;
  };
}

// 句中出现过的词要看全部草稿，和 --only 选了哪些无关，否则分批转换的结果会不一样
function collectDraftTexts(drafts, questions) {
  return [
    ...drafts.flatMap(({ kind, draft }) => {
      if (kind === 'unit') return arr(draft.sentences).map((s) => s.en);
      if (kind === 'story') return arr(draft.lines).map((line) => line.en);
      return arr(draft.points).flatMap((point) => arr(point.examples).map((example) => example.en));
    }),
    ...questions.map((q) => (q.type === 'order' ? q.answer : q.en)),
  ].filter(Boolean);
}

/**
 * 转换草稿，不写文件。返回 { outputs: [[文件名, 内容]], placement: Map(cefr → 题目), errors, warnings }。
 * alt 和 unit 成对写入，所以放在同一项里。
 */
function convertDrafts({ draftDir, syllabus, index, only }) {
  const env = { errors: [], warnings: [], midWords: null, lexicon: derive.getLexicon() };
  const drafts = listDrafts(draftDir);
  const questions = readPlacementDraft(draftDir, env.errors);
  env.midWords = collectMidWords(collectDraftTexts(drafts, questions));
  const resolve = createUnitResolver(syllabus, index);
  const selected = only && new Set(only.map((key) => {
    const info = resolve(key);
    if (!info) env.errors.push(`--only 里的单元找不到（${key}）`);
    return info && info.id;
  }));
  const outputs = [];
  for (const { kind, key, no, file, draft } of drafts) {
    const info = resolve(key);
    if (!info) {
      env.errors.push(`${file}: 找不到对应的单元，请检查大纲的 draftUnit 和 index.json`);
      continue;
    }
    if (selected && !selected.has(info.id)) continue;
    const owner = resolve(draft.unit);
    if (!owner || owner.id !== info.id) {
      env.errors.push(`${file}: 里面的 unit（${draft.unit}）和文件名不一致`);
      continue;
    }
    if (kind === 'unit') {
      const { unit, alt } = convertUnit(draft, info.id, info, file, env);
      outputs.push([[`unit-${info.id}.json`, unit], [`alt-${info.id}.json`, alt]]);
    } else if (kind === 'grammar') outputs.push([[`grammar-${info.id}.json`, convertGrammar(draft, info.id, file, env)]]);
    else outputs.push([[`story-${info.id}-${no}.json`, convertStory(draft, info.id, no, file, env)]]);
  }
  const placement = new Map();
  for (const q of questions) {
    const info = resolve(q.unit);
    if (!info) env.errors.push(`placement.json: ${q.id} 找不到对应的单元（${q.unit}）`);
    if (!info || (selected && !selected.has(info.id))) continue;
    const converted = convertPlacementQuestion(q, info.id, env);
    if (!placement.has(info.cefr)) placement.set(info.cefr, []);
    if (converted) placement.get(info.cefr).push(converted);
  }
  return { outputs, placement, errors: env.errors, warnings: env.warnings };
}

/** 内容没变就不写，重复运行不会改动文件 */
function writeIfChanged(dir, name, value, report) {
  const file = path.join(dir, name);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === JSON.stringify(value, null, 2)) return;
  writeJSONAtomic(file, value);
  report.written.push(name);
}

/** 新文件才写；已存在的跳过，force 时覆盖。group 里的文件一起写或一起跳过 */
function writeGroup(dir, group, force, report) {
  const existing = group.filter(([name]) => fs.existsSync(path.join(dir, name)));
  if (existing.length && !force) {
    report.skipped.push(...group.map(([name]) => name));
    return;
  }
  for (const [name, value] of group) writeIfChanged(dir, name, value, report);
}

// 定级文件一个等级一份，后续批次要往里加：按单元补充，已有题目的单元不动
function writePlacement(dir, placement, index, force, report) {
  const order = new Map(derive.flattenIndex(index).map((unit) => [unit.id, unit.order]));
  for (const [cefr, questions] of placement) {
    const name = `placement-${cefr.toLowerCase()}.json`;
    const file = path.join(dir, name);
    const current = fs.existsSync(file) ? arr(readDraft(file).questions) : [];
    const incoming = new Set(questions.map((q) => q.unit));
    const existing = new Set(current.map((q) => q.unit));
    const kept = force ? current.filter((q) => !incoming.has(q.unit)) : current;
    const added = force ? questions : questions.filter((q) => !existing.has(q.unit));
    if (added.length < questions.length) report.skipped.push(`${name}（${[...incoming].filter((id) => existing.has(id)).join('、')}）`);
    if (!added.length) continue;
    // sort 是稳定的：同单元内保持原来的题目顺序
    const merged = [...kept, ...added].sort((a, b) => (order.get(a.unit) ?? Infinity) - (order.get(b.unit) ?? Infinity));
    writeIfChanged(dir, name, { format: FORMAT, cefr, questions: merged }, report);
  }
}

const catalogIds = (catalog) => arr(catalog && catalog.sections).flatMap((section) => [
  section.id,
  ...arr(section.units).flatMap((unit) => [unit.id, ...arr(unit.grammar).map((g) => g.id), ...arr(unit.stories).map((s) => s.id)]),
]);

/** 上线过的 id 不能悄悄消失：学习记录靠它对应。下线的单元要写进 retired，它下面的 id 随之下线 */
function findVanishedIds(previous, next, retired) {
  const present = new Set(catalogIds(next));
  const gone = new Set(arr(retired));
  return catalogIds(previous).filter((id) => !present.has(id) && !gone.has(id) && !gone.has(id.split('.')[0]));
}

// 换大纲时先查，免得覆盖了 index.json 才发现少了上线过的单元
function findDroppedUnits(catalog, index) {
  const units = derive.flattenIndex(index);
  const present = new Set([...units.map((unit) => unit.id), ...units.map((unit) => unit.section.id), ...index.retired]);
  return arr(catalog.sections).flatMap((section) => [section.id, ...arr(section.units).map((unit) => unit.id)])
    .filter((id) => !present.has(id)).map((id) => `${id} 上线过，新大纲里没有。确实要下线的先写进 index.json 的 retired`);
}

/** 重算每个单元的 avoid 和 catalog.json */
function rebuildDerived(dir, report) {
  const content = derive.loadContent(dir);
  if (!content || !content.index) throw new DraftError('还没有 index.json，请先用 --syllabus 生成');
  if (content.problems.length) throw new DraftError(content.problems.join('\n'));
  const catalog = derive.buildCatalog(content);
  const vanished = findVanishedIds(content.catalog, catalog, content.index.retired);
  if (vanished.length) throw new DraftError(`这些 id 上线过，现在找不到了：${vanished.join('、')}。确实要下线的写进 index.json 的 retired`);
  for (const [id, unit] of content.unit) {
    applyAvoid(unit, content.alt.get(id));
    writeIfChanged(dir, `unit-${id}.json`, unit, report);
  }
  writeIfChanged(dir, 'catalog.json', catalog, report);
  return catalog;
}

const DEFAULT_SOURCES = {
  format: FORMAT,
  sources: [
    { id: 'original', name: '本项目自编', url: null, notice: '' },
    { id: 'tatoeba', name: 'Tatoeba', url: 'https://tatoeba.org', notice: '部分例句来自 Tatoeba，按 CC BY 2.0 FR 使用；部分中文译文经繁简转换和标点调整。' },
  ],
  disabledAudio: [],
};

/**
 * 执行一次生成。options: { dir, syllabusFile, draftDir, only, force }
 * 返回 { written, skipped, warnings, catalog }；有错误时抛 DraftError，不写任何内容文件。
 */
function run({ dir = DEFAULT_DIR, syllabusFile, draftDir, only, force = false } = {}) {
  const report = { written: [], skipped: [], warnings: [], catalog: null };
  const indexFile = path.join(dir, 'index.json');
  const readSyllabus = (file) => {
    const syllabus = readDraft(file);
    const errors = checkSyllabus(syllabus);
    if (errors.length) throw new DraftError(errors.join('\n'));
    return syllabus;
  };
  let syllabus = null;
  let index = fs.existsSync(indexFile) ? readDraft(indexFile) : null;
  const writes = [];
  if (syllabusFile) {
    syllabus = readSyllabus(syllabusFile);
    if (index && !force) report.skipped.push('index.json');
    else {
      index = buildIndex(syllabus, index && index.retired);
      const errors = [];
      checkIndex(index, errors);
      const catalogFile = path.join(dir, 'catalog.json');
      if (fs.existsSync(catalogFile)) errors.push(...findDroppedUnits(readDraft(catalogFile), index));
      if (errors.length) throw new DraftError(errors.join('\n'));
      report.warnings.push(...syllabusOrderWarnings(syllabus, index));
      writes.push(() => writeIfChanged(dir, 'index.json', index, report));
    }
  }
  if (!index) throw new DraftError('还没有 index.json，请先用 --syllabus 生成');
  if (draftDir) {
    if (!syllabus && fs.existsSync(DEFAULT_SYLLABUS)) syllabus = readSyllabus(DEFAULT_SYLLABUS);
    const result = convertDrafts({ draftDir, syllabus, index, only });
    if (result.errors.length) throw new DraftError(result.errors.join('\n'));
    report.warnings.push(...result.warnings);
    writes.push(() => result.outputs.forEach((group) => writeGroup(dir, group, force, report)));
    writes.push(() => writePlacement(dir, result.placement, index, force, report));
  }
  fs.mkdirSync(dir, { recursive: true });
  // 来源登记归内容负责人维护，没有时才放一份默认的
  if (!fs.existsSync(path.join(dir, 'sources.json'))) writes.push(() => writeIfChanged(dir, 'sources.json', DEFAULT_SOURCES, report));
  writes.forEach((write) => write());
  report.catalog = rebuildDerived(dir, report);
  return report;
}

function main() {
  const { values } = parseArgs({
    options: {
      syllabus: { type: 'string' },
      drafts: { type: 'string' },
      only: { type: 'string' },
      force: { type: 'boolean', default: false },
      dir: { type: 'string' },
    },
  });
  if (values.only && !values.drafts) throw new DraftError('--only 要和 --drafts 一起用');
  const report = run({
    dir: values.dir ? path.resolve(values.dir) : DEFAULT_DIR,
    syllabusFile: values.syllabus,
    draftDir: values.drafts,
    only: values.only && values.only.split(',').map((key) => key.trim()).filter(Boolean),
    force: values.force,
  });
  report.warnings.forEach((w) => console.warn(`⚠️  ${w}`));
  if (report.skipped.length) console.log(`已存在，跳过 ${report.skipped.length} 个（加 --force 覆盖，会丢掉人工修改）：\n  ${report.skipped.join('\n  ')}`);
  console.log(report.written.length ? `写入 ${report.written.length} 个文件：\n  ${report.written.join('\n  ')}` : '没有需要更新的文件');
  const { units, words, phrases, sentences } = report.catalog.stats;
  console.log(`\n已上线 ${units} 个单元，${words} 个单词，${phrases} 个短语，${sentences} 句。接着运行 npm run validate 和 npm run audit:path`);
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    if (!(e instanceof DraftError) && !String(e.code || '').startsWith('ERR_PARSE_ARGS')) throw e;
    console.error(e.message.split('\n').map((line) => `❌ ${line}`).join('\n'));
    process.exit(1);
  }
}

module.exports = { run, DraftError, checkSyllabus, buildIndex, toTiles, splitPrompt, FIRST_UNITS };

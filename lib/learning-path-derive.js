'use strict';
// 闯关内容的推导规则：读取内容目录、词形识别、avoid、catalog.json。
// 制作脚本（scripts/build-path-content.js）用它生成，校验（lib/learning-path-validate.js）用它重算比对，保证两边一致。
// 只读文件，不写文件，也不读学习档案。

const fs = require('fs');
const path = require('path');
const { normKey } = require('./dict');
const { getWordForms } = require('./word-forms');
const { normalizeSentence } = require('../public/js/answer-match.js');
const { LEVEL_TITLES } = require('./learning-path-rules');

const FORMAT = 1;
const UNIT_ID = '[a-z][a-z0-9-]{2,39}';
// 文件名 → 类型；story 的编号取最后一段，单元 id 自己以数字结尾时也不会认错
const FILE_PATTERNS = [
  [/^(index|catalog|sources)\.json$/, (m) => ({ type: m[1] })],
  [new RegExp(`^(unit|alt|grammar)-(${UNIT_ID})\\.json$`), (m) => ({ type: m[1], unit: m[2] })],
  [new RegExp(`^story-(${UNIT_ID})-([12])\\.json$`), (m) => ({ type: 'story', unit: m[1], no: Number(m[2]) })],
  [/^placement-(a1|a2|b1|b2)\.json$/, (m) => ({ type: 'placement', cefr: m[1].toUpperCase() })],
];

const arr = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/** 解析文件名，不符合规则返回 null */
function parseFileName(name) {
  for (const [re, toInfo] of FILE_PATTERNS) {
    const match = re.exec(name);
    if (match) return { name, ...toInfo(match) };
  }
  return null;
}

/** 目录下的文件名，跳过 .DS_Store 这类隐藏文件；目录不存在返回 null */
function listFiles(dir) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).filter((name) => !name.startsWith('.')).sort();
}

// 不用 store.readJSON：它遇到损坏的文件会在旁边另存一份，校验和打包时不能往内容目录里写东西
function readContentFile(dir, name) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    return isObject(value) ? { value } : { error: '内容必须是一个 JSON 对象' };
  } catch (e) {
    return { error: `读取失败：${e.message}` };
  }
}

/**
 * 读取内容目录。only 为类型列表时只读这些类型，其余只登记文件名。
 * 返回 { files, problems, index, catalog, sources, unit, alt, grammar, story, placement }，后五项是 Map。
 */
function loadContent(dir, only) {
  const names = listFiles(dir);
  if (!names) return null;
  const content = {
    dir, files: [], problems: [], index: null, catalog: null, sources: null,
    unit: new Map(), alt: new Map(), grammar: new Map(), story: new Map(), placement: new Map(),
  };
  for (const name of names) {
    const info = parseFileName(name);
    if (!info) {
      content.problems.push(`path/${name}: 文件名不符合规则`);
      continue;
    }
    content.files.push(info);
    if (only && !only.includes(info.type)) continue;
    const { value, error } = readContentFile(dir, name);
    if (error) {
      content.problems.push(`path/${name}: ${error}`);
      continue;
    }
    if (info.type === 'story') content.story.set(`${info.unit}.st${info.no}`, value);
    else if (info.type === 'placement') content.placement.set(info.cefr, value);
    else if (info.unit) content[info.type].set(info.unit, value);
    else content[info.type] = value;
  }
  return content;
}

/** 单元的场景说明（theme、canDo），供全局搜索按场景找单元；可选，没有就不带 */
function sceneOf(unit) {
  return Object.fromEntries(['theme', 'canDo'].filter((field) => unit[field] != null).map((field) => [field, unit[field]]));
}

/** index.json 摊平成按路径顺序排列的单元数组 */
function flattenIndex(index) {
  const units = [];
  for (const level of arr(index && index.levels)) {
    for (const section of arr(level && level.sections)) {
      for (const unit of arr(section && section.units)) {
        if (!isObject(unit)) continue;
        units.push({ id: unit.id, kind: unit.kind, practiceOf: arr(unit.practiceOf), scene: sceneOf(unit), cefr: level.cefr, section, order: units.length });
      }
    }
  }
  return units;
}

// ---------- 词形 ----------
const BE_FORMS = ['am', 'is', 'are', 'was', 'were', 'been', 'being'];
const AUXILIARIES = ['be', ...BE_FORMS, 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must'];
// 语篇里不算生词的虚词。词库的词性标注不全，这里列出常用的
const FUNCTION_WORDS = new Set([
  ...AUXILIARIES, 'do', 'does', 'did', 'have', 'has', 'had', 'not',
  ...'a an the this that these those some any no every each both all another other'.split(' '),
  ...'i you he she it we they me him her us them my your his its our their mine yours hers ours theirs'.split(' '),
  ...'myself yourself himself herself itself ourselves themselves who whom whose which what one'.split(' '),
  'how', 'why', 'where', 'there',
  ...'someone something anyone anything everyone everything nobody nothing somebody anybody everybody'.split(' '),
  ...'and or but so because if when while than as though although until unless since'.split(' '),
  ...'of to in on at by for with from about into onto over under up down out off near behind between'.split(' '),
  ...'after before during through across along around against without inside outside above below next beside past'.split(' '),
]);
const FUNCTION_POS = new Set(['pron', 'prep', 'conj', 'art', 'det', 'aux', 'modal']);

/** 错了要不要进单词复习：冠词、介词、代词、连词、限定词、be 动词、助动词不进 */
function isReviewable(word, pos) {
  if (AUXILIARIES.includes(normKey(word))) return false;
  const parts = String(pos || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return !parts.length || parts.some((part) => !FUNCTION_POS.has(part));
}

const formsCache = new Map();
/** 一个词的全部词形（小写，含自己）；pos 有多个时都算 */
function formsOf(word, pos) {
  const cacheKey = `${word}|${pos}`;
  if (formsCache.has(cacheKey)) return formsCache.get(cacheKey);
  const key = normalizeSentence(word);
  const forms = new Set([key]);
  if (key === 'be') BE_FORMS.forEach((form) => forms.add(form));
  for (const part of String(pos || '').split('/')) {
    for (const group of getWordForms(key, part)) {
      for (const item of group.items) for (const form of item.form.split('/')) forms.add(form.trim());
    }
  }
  formsCache.set(cacheKey, forms);
  return forms;
}

/** 句子里的词：缩写展开前后的都算（I'm 同时算 i'm、i、am），所有格另加去掉 's 的形式 */
function tokensOf(text) {
  const raw = normalizeSentence(text).split(' ');
  const expanded = normalizeSentence(text, { contractions: true }).split(' ');
  const tokens = new Set([...raw, ...expanded]);
  for (const token of raw) if (/'s?$/.test(token)) tokens.add(token.replace(/'s?$/, ''));
  tokens.delete('');
  return tokens;
}

let lexiconCache = null;
/**
 * 词库：教材词表 → 全局词库 → 雅思词汇，先出现的优先。
 * 不用 wordlookup.buildLookupDict()：它会读学习档案，打包校验时不允许。
 * 返回 { byKey: 词条 Map, byForm: 词形 → 词条 Map, lower: 能写成小写的词形集合 }
 */
function getLexicon() {
  if (lexiconCache) return lexiconCache;
  const { buildDict } = require('./dict');
  const { buildGlobalDict } = require('./globalvocab');
  const ielts = require('./ielts');
  const byKey = new Map();
  const byForm = new Map();
  const lower = new Set();
  for (const entry of [...buildDict(), ...buildGlobalDict(), ...ielts.getVocab()]) {
    const key = normKey(entry.word);
    if (!key) continue;
    const isLower = entry.word.trim() === key;
    if (isLower) lower.add(key);
    if (byKey.has(key)) continue;
    const item = { word: entry.word.trim(), key, pos: entry.pos || '' };
    byKey.set(key, item);
    for (const form of formsOf(entry.word, entry.pos)) {
      if (!byForm.has(form)) byForm.set(form, item);
      if (isLower) lower.add(form);
    }
  }
  lexiconCache = { byKey, byForm, lower };
  return lexiconCache;
}

// ---------- avoid ----------
// 中文只去掉标点和空格；「你累了。」和「你累了？」会算相同，宁可多避开
const cnKey = (text) => String(text || '').replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
const enKey = (text) => normalizeSentence(text, { contractions: true });

/** 同单元里 cn / altCn 或 en / altEn 有相同的句子互相避开。返回 Map：句子 id → 排好序的 id 数组 */
function computeAvoid(unit, alt) {
  const altCn = isObject(alt && alt.altCn) ? alt.altCn : {};
  const owners = new Map();
  const result = new Map();
  for (const sentence of arr(unit.sentences).filter(isObject)) {
    result.set(sentence.id, new Set());
    const keys = new Set([
      ...[sentence.cn, ...arr(altCn[sentence.id])].map((text) => `cn:${cnKey(text)}`),
      ...[sentence.en, ...arr(sentence.altEn)].map((text) => `en:${enKey(text)}`),
    ]);
    for (const key of keys) {
      if (key.length === 3) continue; // 空文本
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(sentence.id);
    }
  }
  for (const ids of owners.values()) {
    for (const a of ids) for (const b of ids) if (a !== b) result.get(a).add(b);
  }
  return new Map([...result].map(([id, set]) => [id, [...set].sort()]));
}

// ---------- catalog ----------
/** 按路径顺序给每个已上线单元标出复习的词和短语（前面的单元出现过） */
function findReviewItems(orderedUnits) {
  const seenWords = new Set();
  const seenPhrases = new Set();
  const split = (texts, seen) => {
    const review = texts.filter((text) => seen.has(normKey(text)));
    texts.forEach((text) => seen.add(normKey(text)));
    return review;
  };
  const byUnit = new Map(orderedUnits.map((unit) => [unit.id, {
    reviewWords: split(arr(unit.words).filter(isObject).map((w) => w.word), seenWords),
    reviewPhrases: split(arr(unit.phrases).filter(isObject).map((p) => p.en), seenPhrases),
  }]));
  return { byUnit, words: seenWords.size, phrases: seenPhrases.size };
}

const isExternal = (from) => !!from && from !== 'original';
const audioDirOf = (audio) => String((audio && audio.file) || '').split('/')[0];

// 来源统计：一个句子或一篇故事算一条。同一条里英文、中文用同一种授权只算一次；停用的录音不算
function createSourceStats(disabledAudio) {
  const disabled = new Set(arr(disabledAudio));
  const bySource = new Map();
  const entryOf = (from) => {
    if (!bySource.has(from)) bySource.set(from, { items: 0, licenses: new Map() });
    return bySource.get(from);
  };
  const addLicense = (from, part, id) => {
    const { licenses } = entryOf(from);
    const key = `${part}:${id}`;
    if (!licenses.has(key)) licenses.set(key, { id, part, items: 0 });
    licenses.get(key).items++;
  };
  return {
    /** 登记一条内容，返回它是否含外部内容 */
    add(source, audios) {
      const from = (source && source.from) || 'original';
      entryOf(from).items++;
      if (isExternal(from)) {
        const licenses = new Set([source.en, source.cn].filter(Boolean).map((part) => part.license));
        licenses.forEach((id) => addLicense(from, 'text', id));
      }
      const audioLicenses = new Set(arr(audios)
        .filter((audio) => isObject(audio) && isExternal(audio.from) && !disabled.has(audioDirOf(audio)))
        .map((audio) => `${audio.from}\n${audio.license}`));
      for (const key of audioLicenses) {
        const [audioFrom, id] = key.split('\n');
        addLicense(audioFrom, 'audio', id);
      }
      return isExternal(from) || audioLicenses.size > 0;
    },
    toJSON() {
      return [...bySource].sort(([a], [b]) => (b === 'original') - (a === 'original') || (a < b ? -1 : 1))
        .map(([from, { items, licenses }]) => ({
          from,
          items,
          // 文本在前，录音在后
          licenses: [...licenses.values()].sort((a, b) => (a.part === b.part ? (a.id < b.id ? -1 : 1) : a.part === 'text' ? -1 : 1)),
        }));
    },
  };
}

/** 由内容生成 catalog.json。只收有 unit 文件的单元，空阶段不收 */
function buildCatalog(content) {
  const online = flattenIndex(content.index).filter((item) => content.unit.has(item.id));
  const review = findReviewItems(online.map((item) => ({ ...content.unit.get(item.id), id: item.id })));
  const stats = createSourceStats(content.sources && content.sources.disabledAudio);
  const sections = [];
  let sentences = 0;
  let lastSection = null;
  for (const item of online) {
    if (item.section !== lastSection) {
      lastSection = item.section;
      const { id, title, goal } = item.section;
      sections.push({ id, cefr: item.cefr, levelTitle: LEVEL_TITLES[item.cefr], title, goal, units: [] });
    }
    const unit = content.unit.get(item.id);
    const list = arr(unit.sentences).filter(isObject);
    sentences += list.length;
    let external = 0;
    for (const sentence of list) if (stats.add(sentence.source, sentence.audio)) external++;
    const stories = [];
    for (const no of [1, 2]) {
      const story = content.story.get(`${item.id}.st${no}`);
      if (!story) continue;
      stories.push({ id: `${item.id}.st${no}`, title: story.title, titleCn: story.titleCn });
      if (stats.add(story.source, arr(story.lines).flatMap((line) => arr(line && line.audio)))) external++;
    }
    const grammar = content.grammar.get(item.id);
    sections[sections.length - 1].units.push({
      id: item.id,
      kind: item.kind,
      practiceOf: item.practiceOf,
      title: unit.title,
      ...item.scene,
      lessons: new Set(list.map((sentence) => sentence.level)).size,
      challenge: list.some((sentence) => !!sentence.ch),
      grammar: arr(grammar && grammar.points).filter(isObject).map((point) => ({ id: point.id, title: point.title })),
      stories,
      ...review.byUnit.get(item.id),
      external,
    });
  }
  const core = online.filter((item) => item.kind === 'core').length;
  return {
    format: FORMAT,
    stats: { units: online.length, core, practice: online.length - core, words: review.words, phrases: review.phrases, sentences },
    sections,
    sources: stats.toJSON(),
  };
}

module.exports = {
  FORMAT,
  FUNCTION_WORDS,
  arr,
  isObject,
  parseFileName,
  sceneOf,
  loadContent,
  flattenIndex,
  isReviewable,
  formsOf,
  tokensOf,
  getLexicon,
  enKey,
  computeAvoid,
  findReviewItems,
  audioDirOf,
  buildCatalog,
};

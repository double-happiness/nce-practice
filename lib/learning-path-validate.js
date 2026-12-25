'use strict';
// 闯关内容校验（设计 §4.11）。两档都返回 { errors, warnings }，消息以 path/<文件名> 开头。
// - validateLight：只读 index、catalog、sources 和文件名列表，服务启动时用。
// - validateFull：读全部文件，命令行和 iOS 打包时用。另返回 audioFiles（被引用的录音），
//   由 scripts/validate.js 检查文件是否存在：App 里没有录音目录的文件接口。
// 不能读学习档案：打包时 lib/profile.js 被替身挡住，一调用就报错。

const { normKey } = require('./dict');
const { normalizeSentence, US_TO_UK_SPELLING } = require('../public/js/answer-match.js');
const rules = require('./learning-path-rules');
const derive = require('./learning-path-derive');
const dedupe = require('./learning-path-dedupe');

const { arr, isObject, formsOf } = derive;
const { LICENSES, AUDIO_DIRS, CEFR_LEVELS, UNIT_ID_RE, splitSentences } = rules;

const USES = ['choose_cn', 'listen', 'cloze', 'order', 'build', 'dictation'];
const CHALLENGES = ['dictation', 'type_en'];
const USE_QUOTA = {
  1: { choose_cn: 3, cloze: 3, order: 4 },
  2: { choose_cn: 2, cloze: 3, order: 2, build: 3 },
  3: { listen: 3, cloze: 2, build: 2, dictation: 3 },
  4: { listen: 1, cloze: 2, build: 4, dictation: 3 },
};
const CHALLENGE_QUOTA = 6;
const LEVELS = [1, 2, 3, 4];
const MIN_LEVEL_SENTENCES = 8;
const MAX_NEW_WORDS = 8;
const MAX_UNKNOWN_RATIO = 0.1;
const MAX_WORDS = { A1: 10, A2: 14, B1: 18, B2: 22 };
const MIN_PLACEMENT = 8;
const MIN_DISTRACTORS = 3;
const MIN_PAIRS = 4;
const AUDIO_FILE_RE = /^(by|by-sa|nc|nc-nd|synth)\/[A-Za-z0-9][A-Za-z0-9._-]*\.mp3$/;
const REBUILD = '请运行 npm run build:path';

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTextList = (value) => Array.isArray(value) && value.every(isText);
const hasChinese = (text) => /[\u4e00-\u9fff]/.test(String(text || ''));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const duplicatesOf = (list) => [...new Set(list.filter((value, i) => list.indexOf(value) !== i))];

function requireTexts(object, fields, where, errors) {
  for (const field of fields) if (!isText(object[field])) errors.push(`${where}: 缺少 ${field}`);
}

/** 取出数组里的对象；混进别的东西时报错，后面的检查就不用再防 */
function objectsOf(list, where, errors) {
  const objects = arr(list).filter(isObject);
  if (objects.length !== arr(list).length) errors.push(`${where} 的每一项都必须是对象`);
  return objects;
}

// ---------- index / catalog / sources ----------
function checkIndex(index, errors) {
  const P = 'path/index.json';
  if (index.format !== derive.FORMAT) errors.push(`${P}: format 必须是 ${derive.FORMAT}`);
  if (!Array.isArray(index.levels)) errors.push(`${P}: 缺少 levels`);
  if (!isTextList(index.retired)) errors.push(`${P}: retired 必须是 id 数组`);
  const levels = arr(index.levels).filter(isObject);
  const cefrs = levels.map((level) => level.cefr);
  cefrs.forEach((cefr) => { if (!CEFR_LEVELS.includes(cefr)) errors.push(`${P}: 等级 cefr 非法（${cefr}）`); });
  duplicatesOf(cefrs).forEach((cefr) => errors.push(`${P}: 等级 ${cefr} 出现两次`));
  const sectionIds = [];
  for (const level of levels) {
    if (!isText(level.title)) errors.push(`${P}: 等级 ${level.cefr} 缺少 title`);
    for (const section of arr(level.sections)) {
      if (!isObject(section) || !UNIT_ID_RE.test(section.id || '')) {
        errors.push(`${P}: 阶段 id 不合规则（${section && section.id}）`);
        continue;
      }
      sectionIds.push(section.id);
      requireTexts(section, ['title', 'goal'], `${P}: 阶段 ${section.id}`, errors);
      if (!Array.isArray(section.units)) errors.push(`${P}: 阶段 ${section.id} 缺少 units`);
    }
  }
  duplicatesOf(sectionIds).forEach((id) => errors.push(`${P}: 阶段 ${id} 出现两次`));

  const units = derive.flattenIndex(index);
  const byId = new Map(units.map((unit) => [unit.id, unit]));
  duplicatesOf(units.map((unit) => unit.id)).forEach((id) => errors.push(`${P}: 单元 ${id} 出现两次`));
  const retired = new Set(arr(index.retired));
  for (const id of [...sectionIds, ...byId.keys()]) if (retired.has(id)) errors.push(`${P}: ${id} 已写进 retired，不能再使用`);
  for (const unit of units) {
    const where = `${P}: 单元 ${unit.id}`;
    if (!UNIT_ID_RE.test(unit.id || '')) errors.push(`${where} 的 id 不合规则`);
    if (unit.kind !== 'core' && unit.kind !== 'practice') errors.push(`${where} 的 kind 必须是 core 或 practice（${unit.kind}）`);
    for (const [field, value] of Object.entries(unit.scene)) if (typeof value !== 'string') errors.push(`${where} 的 ${field} 必须是文字`);
    if (unit.kind !== 'practice') continue;
    if (!unit.practiceOf.length) errors.push(`${where} 是巩固单元，practiceOf 不能为空`);
    for (const id of unit.practiceOf) {
      const target = byId.get(id);
      if (!target) errors.push(`${where} 的 practiceOf 指向不存在的单元（${id}）`);
      else if (target.kind !== 'core') errors.push(`${where} 的 practiceOf 指向非核心单元（${id}）`);
      else if (target.order > unit.order) errors.push(`${where} 的 practiceOf 指向排在后面的单元（${id}）`);
    }
  }
  return byId;
}

function checkSources(sources, errors) {
  const P = 'path/sources.json';
  if (sources.format !== derive.FORMAT) errors.push(`${P}: format 必须是 ${derive.FORMAT}`);
  const list = arr(sources.sources).filter(isObject);
  const ids = list.map((source) => source.id);
  if (!ids.includes('original')) errors.push(`${P}: 没有登记 original`);
  duplicatesOf(ids).forEach((id) => errors.push(`${P}: 来源 ${id} 出现两次`));
  for (const source of list) {
    const where = `${P}: 来源 ${source.id}`;
    requireTexts(source, ['id', 'name'], where, errors);
    if (typeof source.notice !== 'string') errors.push(`${where} 缺少 notice`);
    if (source.url !== null && !isHttps(source.url)) errors.push(`${where} 的 url 必须是 https:// 或 null`);
  }
  if (!Array.isArray(sources.disabledAudio)) errors.push(`${P}: disabledAudio 必须是数组`);
  for (const dir of arr(sources.disabledAudio)) if (!AUDIO_DIRS.includes(dir)) errors.push(`${P}: disabledAudio 里没有这个分组（${dir}）`);
  return new Set(ids);
}

// catalog 和 index、文件名列表比对，不打开单元文件
function checkCatalogOutline(content, errors) {
  const P = 'path/catalog.json';
  const { catalog } = content;
  if (catalog.format !== derive.FORMAT) errors.push(`${P}: format 必须是 ${derive.FORMAT}`);
  const unitFiles = new Set(content.files.filter((file) => file.type === 'unit').map((file) => file.unit));
  const storyFiles = new Set(content.files.filter((file) => file.type === 'story').map((file) => `${file.unit}.st${file.no}`));
  const outline = ({ id, kind, practiceOf, stories }, scene, section, cefr) => ({ section, cefr, id, kind, practiceOf: arr(practiceOf), scene, stories });
  const expected = derive.flattenIndex(content.index).filter((unit) => unitFiles.has(unit.id)).map((unit) => outline(
    { ...unit, stories: [1, 2].map((no) => `${unit.id}.st${no}`).filter((id) => storyFiles.has(id)) },
    unit.scene,
    unit.section.id,
    unit.cefr,
  ));
  const actual = arr(catalog.sections).filter(isObject).flatMap((section) => arr(section.units).filter(isObject).map((unit) => outline(
    { ...unit, stories: arr(unit.stories).map((story) => story && story.id) },
    derive.sceneOf(unit),
    section.id,
    section.cefr,
  )));
  if (!same(expected, actual)) errors.push(`${P}: 和 index.json 或现有文件对不上，${REBUILD}`);
}

/** 两档共用的部分。返回后续检查要用的登记信息；index 不能用时返回 null */
function checkOutline(content, errors, warnings) {
  errors.push(...content.problems);
  const has = (name) => content.files.some((file) => file.name === name);
  const sourceIds = content.sources ? checkSources(content.sources, errors) : new Set();
  if (!has('sources.json')) errors.push('path/sources.json: 文件不存在');
  if (!content.index) {
    if (!has('index.json')) errors.push('path/index.json: 文件不存在');
    return { units: null, sourceIds };
  }
  const units = checkIndex(content.index, errors);
  const unitFiles = new Set(content.files.filter((file) => file.type === 'unit').map((file) => file.unit));
  for (const file of content.files) {
    if (!file.unit) continue;
    if (!units.has(file.unit)) errors.push(`path/${file.name}: 单元 ${file.unit} 没有列进 index.json`);
    else if (!unitFiles.has(file.unit)) warnings.push(`path/${file.name}: 单元还没有 unit-${file.unit}.json，页面不会显示`);
  }
  if (content.catalog) checkCatalogOutline(content, errors);
  else if (!has('catalog.json') && unitFiles.size) errors.push(`path/catalog.json: 文件不存在，${REBUILD}`);
  return { units, sourceIds };
}

// 不写出目录的完整路径：这条警告会进打包报告，报告里不允许有本机路径
const missingDir = () => ({ errors: [], warnings: ['path: 闯关内容目录不存在，跳过校验'], audioFiles: [] });

function validateLight(dir) {
  const content = derive.loadContent(dir, ['index', 'catalog', 'sources']);
  if (!content) return missingDir();
  const errors = [];
  const warnings = [];
  checkOutline(content, errors, warnings);
  return { errors, warnings };
}

// ---------- 来源与录音 ----------
function isHttps(url) {
  return typeof url === 'string' && /^https:\/\/[^\s]+$/.test(url);
}

const licenseOf = (id) => (Object.prototype.hasOwnProperty.call(LICENSES, id) ? LICENSES[id] : null);

function checkSourcePart(part, name, where, errors) {
  const label = `${where} 的 source.${name}`;
  if (!isObject(part)) {
    errors.push(`${label} 必须是对象`);
    return;
  }
  requireTexts(part, ['id', 'author', 'license', 'url'], label, errors);
  if (isText(part.license)) {
    const license = licenseOf(part.license);
    if (!license) errors.push(`${label} 的授权不认识（${part.license}）`);
    else if (!license.text) errors.push(`${label} 的授权不能用于文本（${part.license}）`);
  }
  if (isText(part.url) && !isHttps(part.url)) errors.push(`${label} 的 url 必须以 https:// 开头`);
  if (!isTextList(part.changes)) errors.push(`${label} 的 changes 必须是数组，没改过写 []`);
  else if (part.changes.length && !isText(part.original)) errors.push(`${label} 有改动，必须在 original 里留原文`);
}

function checkSource(source, where, ctx) {
  const { errors } = ctx;
  if (!isObject(source) || !isText(source.from)) {
    errors.push(`${where} 没有 source`);
    return;
  }
  if (!ctx.sourceIds.has(source.from)) errors.push(`${where} 的来源没有在 sources.json 登记（${source.from}）`);
  if (source.from === 'original') return;
  if (!source.en) errors.push(`${where} 是外部内容，source 缺少 en`);
  else checkSourcePart(source.en, 'en', where, errors);
  if (source.cn === undefined) errors.push(`${where} 是外部内容，source 漏写 cn（译文自编时写 null）`);
  else if (source.cn !== null) checkSourcePart(source.cn, 'cn', where, errors);
}

function checkAudioList(list, text, source, where, ctx) {
  const { errors } = ctx;
  if (list === undefined) return;
  if (!Array.isArray(list)) {
    errors.push(`${where} 的 audio 必须是数组`);
    return;
  }
  list.forEach((audio, i) => {
    const label = `${where} 的 audio[${i}]`;
    if (!isObject(audio) || (audio.kind !== 'human' && audio.kind !== 'synth')) {
      errors.push(`${label} 的 kind 必须是 human 或 synth`);
      return;
    }
    const isHuman = audio.kind === 'human';
    const isOwn = audio.from === 'original';
    const license = licenseOf(audio.license);
    if (!isText(audio.license)) errors.push(`${label} 没有授权`);
    else if (audio.license === 'original') {
      if (isHuman && !isOwn) errors.push(`${label} 的 license 为 original，但不是合成录音或自己录的`);
    } else if (!license || !license.audio) errors.push(`${label} 的授权不认识（${audio.license}）`);

    if (isHuman) {
      // 自己录的没有网址
      requireTexts(audio, isOwn ? ['from', 'id', 'author', 'sha256'] : ['from', 'id', 'author', 'url', 'sha256'], label, errors);
      if (isText(audio.from) && !ctx.sourceIds.has(audio.from)) errors.push(`${label} 的来源没有在 sources.json 登记（${audio.from}）`);
      if (arr(source && source.en && source.en.changes).length) errors.push(`${label} 是真人录音，但英文改动过，不能再用原录音`);
    }
    if (audio.url != null && !isHttps(audio.url)) errors.push(`${label} 的 url 必须以 https:// 开头`);
    if (audio.gain != null && !Number.isFinite(audio.gain)) errors.push(`${label} 的 gain 必须是数字`);
    if (audio.text !== text) errors.push(`${label} 的 text 和句子不是逐字相同（${audio.text}）`);

    if (!AUDIO_FILE_RE.test(audio.file || '') || audio.file.includes('..')) {
      errors.push(`${label} 的 file 不合规则（${audio.file}），应为 <授权目录>/<文件名>.mp3`);
      return;
    }
    const folder = derive.audioDirOf(audio);
    const expected = isHuman ? (license ? license.dir : 'by') : 'synth';
    if (folder !== expected) errors.push(`${label} 的授权是 ${audio.license}，文件应放在 ${expected}/（现在是 ${audio.file}）`);
    ctx.audioFiles.push({ where: label, file: audio.file, kind: audio.kind, sha256: audio.sha256, disabled: ctx.disabledAudio.has(folder) });
  });
}

// ---------- 通用题目检查 ----------
function checkOptions(options, answer, where, errors) {
  if (!isTextList(options) || options.length < 3) {
    errors.push(`${where} 的选项少于 3 个`);
    return;
  }
  const repeated = duplicatesOf(options.map((option) => option.trim().toLowerCase()));
  if (repeated.length) errors.push(`${where} 的选项重复（${repeated.join('、')}）`);
  if (!options.includes(answer)) errors.push(`${where} 的答案不在选项里（${answer}）`);
}

function checkStem(stem, where, errors) {
  if (same(String(stem || '').match(/_{2,}/g), ['___'])) return true;
  errors.push(`${where} 的 stem 里必须恰好有一个 ___`);
  return false;
}

function warnSpelling(texts, where, warnings) {
  for (const text of texts) {
    for (const word of String(text || '').toLowerCase().match(/[a-z]+/g) || []) {
      if (Object.prototype.hasOwnProperty.call(US_TO_UK_SPELLING, word)) {
        warnings.push(`${where} 用了美式拼写 ${word}，应为 ${US_TO_UK_SPELLING[word]}`);
      }
    }
  }
}

function checkHeader(value, file, idField, id, ctx) {
  if (value.format !== derive.FORMAT) ctx.errors.push(`path/${file}: format 必须是 ${derive.FORMAT}`);
  if (value[idField] !== id) ctx.errors.push(`path/${file}: ${idField} 和文件名不一致（${value[idField]}）`);
}

// ---------- 单元 ----------
function checkVocabulary(unit, P, ctx) {
  const { errors, warnings } = ctx;
  const lexicon = derive.getLexicon();
  if (!Array.isArray(unit.words)) errors.push(`${P}: 缺少 words`);
  if (!Array.isArray(unit.phrases)) errors.push(`${P}: 缺少 phrases`);
  const words = objectsOf(unit.words, `${P}: words`, errors);
  const phrases = objectsOf(unit.phrases, `${P}: phrases`, errors);
  for (const word of words) {
    const where = `${P}: 单词 ${word.word}`;
    requireTexts(word, ['word', 'pos', 'cn'], where, errors);
    if (!LEVELS.includes(word.level)) errors.push(`${where} 的 level 必须是 1–4`);
    if (typeof word.srs !== 'boolean') errors.push(`${where} 的 srs 必须是 true / false`);
    if (isText(word.word) && !lexicon.byKey.has(normKey(word.word))) warnings.push(`${where} 不在词库里`);
    warnSpelling([word.word], where, warnings);
  }
  for (const phrase of phrases) {
    const where = `${P}: 短语 ${phrase.en}`;
    requireTexts(phrase, ['en', 'cn'], where, errors);
    if (!LEVELS.includes(phrase.level)) errors.push(`${where} 的 level 必须是 1–4`);
    warnSpelling([phrase.en], where, warnings);
  }
  duplicatesOf(words.map((word) => derive.enKey(word.word))).forEach((key) => errors.push(`${P}: 单词 ${key} 在本单元重复`));
  duplicatesOf(phrases.map((phrase) => derive.enKey(phrase.en))).forEach((key) => errors.push(`${P}: 短语 ${key} 在本单元重复`));
  // 配对题至少 4 对，中文相同的只能留一个；去重后不够 4 个就没法避开
  for (const [name, list] of [['单词', words], ['短语', phrases]]) {
    const distinct = new Set(list.map((item) => String(item.cn).trim())).size;
    if (distinct < MIN_PAIRS) errors.push(`${P}: 中文不同的${name}只有 ${distinct} 个，配对题至少要 ${MIN_PAIRS} 个`);
  }
}

function checkSentence(sentence, where, unit, ctx) {
  const { errors, warnings } = ctx;
  requireTexts(sentence, ['en', 'cn'], where, errors);
  if (!USES.includes(sentence.use)) errors.push(`${where} 的 use 非法（${sentence.use}）`);
  if (sentence.ch !== null && !CHALLENGES.includes(sentence.ch)) errors.push(`${where} 的 ch 必须是 dictation、type_en 或 null（${sentence.ch}）`);
  for (const field of ['altEn', 'avoid', 'reviewWords', 'target']) {
    if (!isTextList(sentence[field])) errors.push(`${where} 的 ${field} 必须是文字数组`);
  }
  if (!isTextList(sentence.tiles) || !sentence.tiles.length) errors.push(`${where} 缺少 tiles`);
  checkSource(sentence.source, where, ctx);
  checkAudioList(sentence.audio, sentence.en, sentence.source, where, ctx);
  if (!isText(sentence.en)) return;

  const parts = splitSentences(sentence.en);
  if (parts.length > 2) errors.push(`${where} 有 ${parts.length} 句话，最多两句：${sentence.en}`);
  if (parts.length > 1 && (sentence.use === 'dictation' || sentence.ch)) errors.push(`${where} 是两句话，不能出听写或整句输入`);
  const longest = Math.max(...parts.map((part) => part.split(/\s+/).length));
  const limit = MAX_WORDS[unit.cefr];
  if (longest > limit) warnings.push(`${where} 有 ${longest} 个词，${unit.cefr} 建议不超过 ${limit} 个：${sentence.en}`);
  warnSpelling([sentence.en], where, warnings);

  if (isTextList(sentence.tiles)) {
    if (normalizeSentence(sentence.tiles.join(' ')) !== normalizeSentence(sentence.en)) errors.push(`${where} 的词块拼起来和句子不一致（${sentence.tiles.join(' / ')}）`);
    if (sentence.extraTiles !== undefined && !isTextList(sentence.extraTiles)) errors.push(`${where} 的 extraTiles 必须是文字数组`);
    const correct = new Set(sentence.tiles.map((tile) => normalizeSentence(tile)));
    const clash = arr(sentence.extraTiles).filter((tile) => correct.has(normalizeSentence(tile)));
    if (clash.length) errors.push(`${where} 的干扰词块和正确词块重复（${clash.join('、')}）`);
  }
  if (sentence.cloze !== undefined) {
    const { stem, answer, distractors } = isObject(sentence.cloze) ? sentence.cloze : {};
    checkOptions([answer, ...arr(distractors)], answer, `${where} 的填空`, errors);
    if (checkStem(stem, `${where} 的填空`, errors) && stem.replace('___', () => answer) !== sentence.en) errors.push(`${where} 的填空填入答案后和 en 不一致`);
  }
  if (sentence.use === 'cloze' && !sentence.cloze) errors.push(`${where} 的 use 是 cloze，但没有 cloze`);
  if (sentence.use === 'build' && !arr(sentence.extraTiles).length) errors.push(`${where} 的 use 是 build，但没有 extraTiles`);
  if ((sentence.use === 'order' || sentence.use === 'build') && arr(sentence.tiles).length < 2) errors.push(`${where} 的 use 是 ${sentence.use}，但词块不足 2 个`);
}

function checkQuota(sentences, P, warnings) {
  for (const level of LEVELS) {
    const inLevel = sentences.filter((sentence) => sentence.level === level);
    const missing = Object.entries(USE_QUOTA[level])
      .map(([use, quota]) => [use, quota, inLevel.filter((sentence) => sentence.use === use).length])
      .filter(([, quota, count]) => count < quota)
      .map(([use, quota, count]) => `${use} ${count}/${quota}`);
    if (missing.length) warnings.push(`${P}: 第 ${level} 关题型没配齐（${missing.join('，')}）`);
  }
  for (const kind of CHALLENGES) {
    const count = sentences.filter((sentence) => sentence.ch === kind).length;
    if (count < CHALLENGE_QUOTA) warnings.push(`${P}: 挑战关题型没配齐（${kind} ${count}/${CHALLENGE_QUOTA}）`);
  }
}

function checkUnit(id, unit, info, content, ctx) {
  const P = `path/unit-${id}.json`;
  const { errors } = ctx;
  checkHeader(unit, `unit-${id}.json`, 'id', id, ctx);
  requireTexts(unit, ['title'], P, errors);
  if (!CEFR_LEVELS.includes(unit.cefr)) errors.push(`${P}: cefr 非法（${unit.cefr}）`);
  if (info && unit.cefr !== info.cefr) errors.push(`${P}: cefr 是 ${unit.cefr}，index.json 里是 ${info.cefr}`);
  if (!isTextList(unit.grammar) || !unit.grammar.length) errors.push(`${P}: 缺少 grammar`);
  checkVocabulary(unit, P, ctx);

  const sentences = objectsOf(unit.sentences, `${P}: sentences`, errors);
  const ids = sentences.map((sentence) => sentence.id);
  duplicatesOf(ids).forEach((sid) => errors.push(`${P}: 句子 id 重复（${sid}）`));
  for (const sentence of sentences) {
    const match = rules.SENTENCE_ID_RE.exec(sentence.id || '');
    if (!match || match[1] !== id || Number(match[2]) !== sentence.level) errors.push(`${P}: 句子 id 和单元、关卡不符（${sentence.id}）`);
    checkSentence(sentence, `${P}: ${sentence.id}`, unit, ctx);
  }
  for (const level of LEVELS) {
    const count = sentences.filter((sentence) => sentence.level === level).length;
    if (count < MIN_LEVEL_SENTENCES) errors.push(`${P}: 第 ${level} 关只有 ${count} 句，至少 ${MIN_LEVEL_SENTENCES} 句`);
  }
  checkQuota(sentences, P, ctx.warnings);

  const byCn = new Map();
  for (const sentence of sentences) {
    const cn = String(sentence.cn).trim();
    if (byCn.has(cn)) errors.push(`${P}: ${sentence.id} 和 ${byCn.get(cn)} 的中文相同：${cn}`);
    else byCn.set(cn, sentence.id);
  }
  for (const sentence of sentences) {
    const avoid = new Set(arr(sentence.avoid));
    const usable = new Set(sentences.filter((other) => other.id !== sentence.id && !avoid.has(other.id) && other.cn !== sentence.cn).map((other) => other.cn));
    if (usable.size < MIN_DISTRACTORS) errors.push(`${P}: ${sentence.id} 能用的干扰译文只有 ${usable.size} 个`);
  }
  const alt = content.alt.get(id);
  if (alt) {
    const known = new Set(ids);
    checkHeader(alt, `alt-${id}.json`, 'unit', id, ctx);
    if (!isObject(alt.altCn)) errors.push(`path/alt-${id}.json: 缺少 altCn`);
    for (const [sid, list] of Object.entries(isObject(alt.altCn) ? alt.altCn : {})) {
      if (!known.has(sid)) errors.push(`path/alt-${id}.json: 句子不存在（${sid}）`);
      if (!isTextList(list)) errors.push(`path/alt-${id}.json: ${sid} 必须是文字数组`);
    }
  }
  const expected = derive.computeAvoid(unit, alt);
  const stale = sentences.filter((sentence) => !same(expected.get(sentence.id), sentence.avoid)).map((sentence) => sentence.id);
  if (stale.length) errors.push(`${P}: avoid 和内容对不上（${stale.slice(0, 5).join('、')}${stale.length > 5 ? ` 等 ${stale.length} 句` : ''}），${REBUILD}`);
}

// ---------- 语法、故事、定级 ----------
function checkGrammar(id, grammar, ctx) {
  const file = `grammar-${id}.json`;
  const P = `path/${file}`;
  const { errors, warnings } = ctx;
  checkHeader(grammar, file, 'unit', id, ctx);
  const points = objectsOf(grammar.points, `${P}: points`, errors);
  if (!points.length) errors.push(`${P}: 缺少 points`);
  const ids = [];
  for (const point of points) {
    const where = `${P}: ${point.id}`;
    const match = rules.GRAMMAR_ID_RE.exec(point.id || '');
    if (!match || match[1] !== id) errors.push(`${where} 的 id 不合规则`);
    ids.push(point.id);
    requireTexts(point, ['title', 'explain', 'pattern'], where, errors);
    if (!arr(point.examples).length) errors.push(`${where} 没有例句`);
    arr(point.examples).forEach((example, i) => {
      if (!isObject(example)) errors.push(`${where} 的例句 ${i + 1} 必须是对象`);
      else {
        requireTexts(example, ['en', 'cn'], `${where} 的例句 ${i + 1}`, errors);
        warnSpelling([example.en], `${where} 的例句 ${i + 1}`, warnings);
      }
    });
    arr(point.mistakes).forEach((mistake, i) => requireTexts(isObject(mistake) ? mistake : {}, ['wrong', 'right', 'why'], `${where} 的常见错误 ${i + 1}`, errors));
    if (!Array.isArray(point.related)) errors.push(`${where} 缺少 related`);
    for (const tag of arr(point.related)) if (!ctx.grammarTags.has(tag)) errors.push(`${where} 的 related 不是已有的标签（${tag}）`);
    if (!arr(point.quiz).length) errors.push(`${where} 没有小题`);
    arr(point.quiz).forEach((quiz, i) => {
      if (!isObject(quiz)) {
        errors.push(`${where} 的小题 ${i + 1} 必须是对象`);
        return;
      }
      const label = `${P}: ${quiz.id || `${point.id} 小题 ${i + 1}`}`;
      if (!new RegExp(`^${point.id}\\.q\\d+$`).test(quiz.id || '')) errors.push(`${label} 的 id 不合规则`);
      ids.push(quiz.id);
      if (typeof quiz.cn !== 'string') errors.push(`${label} 的 cn 必须是文字，没有提示写空字符串`);
      requireTexts(quiz, ['explain'], label, errors);
      checkStem(quiz.stem, label, errors);
      if (hasChinese(quiz.stem)) errors.push(`${label} 的 stem 里有中文，括号提示没有拆到 cn`);
      checkOptions(quiz.options, quiz.answer, label, errors);
      warnSpelling([quiz.stem, ...arr(quiz.options)], label, warnings);
    });
  }
  duplicatesOf(ids).forEach((dup) => errors.push(`${P}: id 重复（${dup}）`));
}

// 逐字（含大小写、标点）把词块排成答案；词块可以是短语，所以逐个试
function canArrange(tiles, answer) {
  if (tiles.join(' ').length !== answer.length) return false;
  const failed = new Set();
  const search = (rest, left) => {
    if (!left.length) return rest === '';
    const state = `${rest.length}|${left.join('\n')}`;
    if (failed.has(state)) return false;
    const tried = new Set();
    for (let i = 0; i < left.length; i++) {
      const tile = left[i];
      if (tried.has(tile)) continue;
      tried.add(tile);
      const next = rest === tile ? '' : rest.startsWith(`${tile} `) ? rest.slice(tile.length + 1) : null;
      if (next !== null && search(next, [...left.slice(0, i), ...left.slice(i + 1)])) return true;
    }
    failed.add(state);
    return false;
  };
  return search(answer, tiles);
}

function checkStoryCheck(check, where, lines, ctx) {
  const { errors, warnings } = ctx;
  requireTexts(check, ['prompt', 'explain'], where, errors);
  const inRange = (value) => Number.isInteger(value) && value >= 1 && value <= lines.length;
  if (!inRange(check.afterLine)) errors.push(`${where} 的 afterLine 越界（${check.afterLine}）`);
  if (check.hideLine !== undefined && !inRange(check.hideLine)) errors.push(`${where} 的 hideLine 越界（${check.hideLine}）`);
  if (check.kind === 'choice' || check.kind === 'listen') checkOptions(check.options, check.answer, where, errors);
  if (check.kind === 'choice') warnSpelling(arr(check.options), where, warnings);
  if (check.kind === 'listen') {
    const line = lines[check.afterLine - 1];
    if (line && check.answer !== line.cn) errors.push(`${where} 的答案和第 ${check.afterLine} 行的中文不同（${check.answer}）`);
    if (check.hideLine === undefined) errors.push(`${where} 是听力题，没有设 hideLine`);
    else if (check.hideLine !== check.afterLine) errors.push(`${where} 是听力题，hideLine 应等于 afterLine`);
  } else if (check.kind === 'order') {
    if (!isTextList(check.tiles) || !isTextList(check.answers) || !check.answers.length) {
      errors.push(`${where} 缺少 tiles 或 answers`);
      return;
    }
    for (const answer of check.answers) {
      if (!canArrange(check.tiles, answer)) errors.push(`${where} 的词块不能逐字拼成答案（${answer}）`);
      if (!/^["'“‘]?[A-Z0-9]/.test(answer)) errors.push(`${where} 的第一个词块没有大写（${answer}）`);
      if (!/[.?!]["'”’]?$/.test(answer)) errors.push(`${where} 的最后一个词块没有句末标点（${answer}）`);
    }
  } else if (check.kind !== 'choice') errors.push(`${where} 的 kind 非法（${check.kind}）`);
}

function checkStory(id, story, ctx) {
  const [unit, no] = id.split('.st');
  const file = `story-${unit}-${no}.json`;
  const P = `path/${file}`;
  const { errors, warnings } = ctx;
  checkHeader(story, file, 'id', id, ctx);
  if (story.unit !== unit) errors.push(`${P}: unit 和文件名不一致（${story.unit}）`);
  requireTexts(story, ['title', 'titleCn'], P, errors);
  checkSource(story.source, `${P}: 故事`, ctx);
  const characters = arr(story.characters).filter(isObject);
  characters.forEach((character) => requireTexts(character, ['id', 'name'], `${P}: 角色 ${character.id}`, errors));
  const speakers = new Set(['narrator', ...characters.map((character) => character.id)]);
  const lines = arr(story.lines).map((line) => (isObject(line) ? line : {}));
  if (!lines.length) errors.push(`${P}: 缺少 lines`);
  lines.forEach((line, i) => {
    const where = `${P}: 第 ${i + 1} 行`;
    requireTexts(line, ['en', 'cn'], where, errors);
    if (!speakers.has(line.speaker)) errors.push(`${where} 的 speaker 不在角色表里（${line.speaker}）`);
    checkAudioList(line.audio, line.en, story.source, where, ctx);
    warnSpelling([line.en], where, warnings);
  });
  warnSpelling([story.title], `${P}: 标题`, warnings);
  const checks = objectsOf(story.checks, `${P}: checks`, errors);
  if (!checks.length) errors.push(`${P}: 缺少 checks`);
  let previous = 0;
  const ids = [];
  for (const check of checks) {
    const where = `${P}: ${check.id}`;
    if (!new RegExp(`^${id.replace('.', '\\.')}\\.c\\d+$`).test(check.id || '')) errors.push(`${where} 的 id 不合规则`);
    ids.push(check.id);
    checkStoryCheck(check, where, lines, ctx);
    if (check.afterLine <= previous) errors.push(`${where} 的 afterLine 没有递增（${check.afterLine}）`);
    previous = check.afterLine;
  }
  duplicatesOf(ids).forEach((dup) => errors.push(`${P}: id 重复（${dup}）`));
  if (!Array.isArray(story.keywords)) errors.push(`${P}: 缺少 keywords`);
  arr(story.keywords).forEach((keyword) => requireTexts(isObject(keyword) ? keyword : {}, ['word', 'cn'], `${P}: 重点词`, errors));
}

function checkPlacement(cefr, placement, units, ctx) {
  const file = `placement-${cefr.toLowerCase()}.json`;
  const P = `path/${file}`;
  const { errors, warnings } = ctx;
  checkHeader(placement, file, 'cefr', cefr, ctx);
  if (!Array.isArray(placement.questions)) errors.push(`${P}: 缺少 questions`);
  for (const q of objectsOf(placement.questions, `${P}: questions`, errors)) {
    const where = `${P}: ${q.id}`;
    const match = /^pl\.([a-z][a-z0-9-]{2,39})\.\d+$/.exec(q.id || '');
    if (!match || match[1] !== q.unit) errors.push(`${where} 的 id 不合规则或和 unit 不符（${q.unit}）`);
    if (ctx.placementIds.has(q.id)) errors.push(`${where} 的 id 重复`);
    ctx.placementIds.add(q.id);
    const info = units && units.get(q.unit);
    if (units && !info) errors.push(`${where} 的单元没有列进 index.json（${q.unit}）`);
    else if (info && info.cefr !== cefr) errors.push(`${where} 的单元是 ${info.cefr}，不该放在这个文件`);
    if (info) ctx.placementCount.set(info.section.id, (ctx.placementCount.get(info.section.id) || 0) + 1);
    requireTexts(q, ['skill', 'explain'], where, errors);
    if (q.kind === 'cloze') {
      requireTexts(q, ['cn'], where, errors);
      checkStem(q.stem, where, errors);
      checkOptions(q.options, q.answer, where, errors);
      warnSpelling([q.stem, ...arr(q.options)], where, warnings);
    } else if (q.kind === 'listen') {
      requireTexts(q, ['speak'], where, errors);
      checkOptions(q.options, q.answer, where, errors);
      warnSpelling([q.speak], where, warnings);
    } else if (q.kind === 'order') {
      requireTexts(q, ['cn'], where, errors);
      if (!isTextList(q.tiles) || !isTextList(q.answers) || !q.answers.length) errors.push(`${where} 缺少 tiles 或 answers`);
      else {
        const sorted = (text) => normalizeSentence(text).split(' ').sort().join(' ');
        for (const answer of q.answers) if (sorted(q.tiles.join(' ')) !== sorted(answer)) errors.push(`${where} 的词块和答案用词不一致（${answer}）`);
        warnSpelling(q.answers, where, warnings);
      }
    } else errors.push(`${where} 的 kind 非法（${q.kind}）`);
  }
}

// ---------- 学习进度相关的警告 ----------
// 故事里的人名地名：句中大写的词；句首大写的词看词库里有没有小写形式
function storyWords(story, lexicon) {
  const names = new Set(arr(story.characters).flatMap((character) => String(character.name || '').toLowerCase().match(/[a-z]+/g) || []));
  const words = [];
  for (const line of arr(story.lines).filter(isObject)) {
    for (const part of splitSentences(line.en)) {
      const tokens = part.match(/\p{L}+(?:['’-]\p{L}+)*/gu) || [];
      tokens.forEach((token, i) => {
        const word = normalizeSentence(token, { contractions: true }).split(' ')[0].replace(/'s?$/, '');
        if (!word || names.has(word) || derive.FUNCTION_WORDS.has(word)) return;
        const entry = lexicon.byForm.get(word);
        if (/^\p{Lu}/u.test(token) && (i > 0 || !lexicon.lower.has(word))) return;
        if (entry && derive.isReviewable(entry.word, entry.pos) === false) return;
        words.push(word);
      });
    }
  }
  return words;
}

function checkProgression(content, ctx) {
  const { warnings } = ctx;
  const online = derive.flattenIndex(content.index).filter((item) => content.unit.has(item.id));
  const lexicon = derive.getLexicon();
  const review = derive.findReviewItems(online.map((item) => ({ ...content.unit.get(item.id), id: item.id }))).byUnit;
  const learned = new Set();
  const onlineSections = new Map();
  online.forEach((item, position) => {
    const unit = content.unit.get(item.id);
    const P = `path/unit-${item.id}.json`;
    const words = arr(unit.words).filter(isObject);
    onlineSections.set(item.section.id, item.section);
    const known = new Set(review.get(item.id).reviewWords.map(normKey));
    for (const level of LEVELS) {
      const count = words.filter((word) => word.level === level && !known.has(normKey(word.word))).length;
      if (count > MAX_NEW_WORDS) warnings.push(`${P}: 第 ${level} 关新学单词 ${count} 个，建议不超过 ${MAX_NEW_WORDS} 个`);
    }
    for (const word of words) formsOf(word.word, word.pos).forEach((form) => learned.add(form));
    const stories = [1, 2].filter((no) => content.story.has(`${item.id}.st${no}`));
    if (item.kind === 'core') {
      if (stories.length < 2) warnings.push(`${P}: 核心单元只有 ${stories.length} 篇故事，应有 2 篇`);
      if (!content.files.some((file) => file.type === 'grammar' && file.unit === item.id)) ctx.errors.push(`${P}: 核心单元没有 grammar-${item.id}.json`);
    }
    if (position === 0) return; // 第一个单元之前没有学过的词
    for (const no of stories) {
      const used = storyWords(content.story.get(`${item.id}.st${no}`), lexicon);
      const unknown = used.filter((word) => !learned.has(word));
      if (used.length && unknown.length / used.length > MAX_UNKNOWN_RATIO) {
        const list = [...new Set(unknown)];
        warnings.push(`path/story-${item.id}-${no}.json: 没学过的词占 ${Math.round((100 * unknown.length) / used.length)}%（${list.slice(0, 8).join('、')}${list.length > 8 ? ` 等 ${list.length} 个` : ''}）`);
      }
    }
  });
  for (const section of onlineSections.values()) {
    const count = ctx.placementCount.get(section.id) || 0;
    if (count < MIN_PLACEMENT) warnings.push(`path: 阶段 ${section.id}（${section.title}）的定级题只有 ${count} 道，建议至少 ${MIN_PLACEMENT} 道`);
  }
}

// catalog 逐单元重算比对，指出是哪个单元变了
function checkCatalogContent(content, errors) {
  const expected = derive.buildCatalog(content);
  const { catalog } = content;
  if (same(expected, catalog)) return;
  const unitsOf = (value) => new Map(arr(value.sections).filter(isObject).flatMap((section) => arr(section.units)).filter(isObject).map((unit) => [unit.id, JSON.stringify(unit)]));
  const actualUnits = unitsOf(catalog);
  const changed = [...unitsOf(expected)].filter(([id, text]) => actualUnits.get(id) !== text).map(([id]) => id);
  const detail = changed.length ? `单元 ${changed.slice(0, 5).join('、')}${changed.length > 5 ? ` 等 ${changed.length} 个` : ''}` : '阶段或统计数字';
  errors.push(`path/catalog.json: ${detail}和内容对不上，${REBUILD}`);
}

function collectGrammarTags(data) {
  return new Set([...data.getQuestions(), ...data.getTransforms()].flatMap((item) => arr(item.grammar)));
}

function validateFull(dir) {
  const content = derive.loadContent(dir);
  if (!content) return missingDir();
  const data = require('./data');
  const ctx = {
    errors: [],
    warnings: [],
    audioFiles: [],
    sourceIds: null,
    disabledAudio: new Set(arr(content.sources && content.sources.disabledAudio)),
    grammarTags: collectGrammarTags(data),
    placementIds: new Set(),
    placementCount: new Map(),
  };
  const { units, sourceIds } = checkOutline(content, ctx.errors, ctx.warnings);
  ctx.sourceIds = sourceIds;

  for (const [id, unit] of content.unit) checkUnit(id, unit, units && units.get(id), content, ctx);
  for (const [id, grammar] of content.grammar) checkGrammar(id, grammar, ctx);
  for (const [id, story] of content.story) checkStory(id, story, ctx);
  for (const [cefr, placement] of content.placement) checkPlacement(cefr, placement, units, ctx);
  if (content.index) {
    checkProgression(content, ctx);
    if (content.catalog) checkCatalogContent(content, ctx.errors);
  }

  const items = dedupe.collectPathTexts(content);
  const reference = dedupe.findReferenceDuplicates(items, dedupe.collectReferences(data, dedupe.vocabExamples()));
  ctx.errors.push(...dedupe.findExactDuplicates(items), ...reference.errors, ...dedupe.findStoryDuplicates(content, data.getDialogues()));
  ctx.warnings.push(...reference.warnings);
  return { errors: ctx.errors, warnings: ctx.warnings, audioFiles: ctx.audioFiles };
}

module.exports = {
  validateLight,
  validateFull,
  checkIndex,
  USE_QUOTA,
  CHALLENGE_QUOTA,
};

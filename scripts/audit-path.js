'use strict';
// 闯关内容入库前的检查（设计 §4.11、§4.12）：查重、语法讲解照搬、录音哈希和体积。
// 用法：npm run audit:path [-- --dir <内容目录> --audio <录音目录>]
// 有错误时退出码为 1。只读，不改任何文件。字段和答案的校验在 npm run validate 里，这里不重复。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseArgs } = require('util');
const data = require('../lib/data');
const derive = require('../lib/learning-path-derive');
const dedupe = require('../lib/learning-path-dedupe');

const { arr, isObject } = derive;
const REPO = path.join(__dirname, '..');
const LFS_PREFIX = 'version https://git-lfs';
const MB = 1024 * 1024;
const MAX_HUMAN_BYTES = 500 * 1024;
const MAX_TOTAL_BYTES = 150 * MB;
const SHARED_CHARS = 12;

// ---------- 语法讲解和教材现有讲解 ----------
const chineseOnly = (text) => String(text || '').replace(/[^\u4e00-\u9fff]+/g, '');

function* grams(text) {
  for (let i = 0; i + SHARED_CHARS <= text.length; i++) yield text.slice(i, i + SHARED_CHARS);
}

/** 教材已有的讲解：课程语法点、题目解析、句型转换说明 */
function collectExplanations() {
  const list = [];
  for (const lesson of data.getLessons()) {
    for (const point of arr(lesson.grammar)) list.push([`第 ${lesson.book} 册第 ${lesson.lesson} 课语法「${point.point}」`, point.explain]);
  }
  for (const q of data.getQuestions()) list.push([`题库 ${q.id}`, q.explanation]);
  for (const t of data.getTransforms()) list.push([`句型转换 ${t.id}`, t.explanation]);
  return list;
}

function findCopiedExplanations(content) {
  const owners = new Map();
  for (const [unit, grammar] of content.grammar) {
    for (const point of arr(grammar.points).filter(isObject)) {
      for (const gram of grams(chineseOnly(point.explain))) {
        if (!owners.has(gram)) owners.set(gram, new Set());
        owners.get(gram).add(`path/grammar-${unit}.json: ${point.id}`);
      }
    }
  }
  const reported = new Map();
  if (!owners.size) return [];
  for (const [label, text] of collectExplanations()) {
    for (const gram of grams(chineseOnly(text))) {
      for (const point of owners.get(gram) || []) {
        if (!reported.has(point)) reported.set(point, `${point} 的讲解和${label}有连续 ${SHARED_CHARS} 个汉字相同：${gram}`);
      }
    }
  }
  return [...reported.values()];
}

// ---------- 录音 ----------
function listAudioFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.')).flatMap((entry) => (
    entry.isDirectory() ? listAudioFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
  ));
}

function collectAudioReferences(content) {
  const references = [];
  const add = (list, where) => arr(list).filter(isObject).forEach((audio) => references.push({ ...audio, where }));
  for (const [id, unit] of content.unit) arr(unit.sentences).filter(isObject).forEach((s) => add(s.audio, `path/unit-${id}.json: ${s.id}`));
  for (const [id, story] of content.story) {
    arr(story.lines).filter(isObject).forEach((line, i) => add(line.audio, `path/story-${id.replace('.st', '-')}.json: 第 ${i + 1} 行`));
  }
  return references;
}

function auditAudio(content, audioDir) {
  const errors = [];
  const warnings = [];
  const disabled = new Set(arr(content.sources && content.sources.disabledAudio));
  const files = new Map(listAudioFiles(audioDir).map((file) => [file, null]));
  let total = 0;
  for (const file of files.keys()) {
    const buffer = fs.readFileSync(path.join(audioDir, file));
    total += buffer.length;
    files.set(file, {
      size: buffer.length,
      isPointer: buffer.subarray(0, LFS_PREFIX.length).toString('latin1') === LFS_PREFIX,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    });
  }
  const used = new Set();
  const checked = new Set();
  for (const audio of collectAudioReferences(content)) {
    used.add(audio.file);
    const info = files.get(audio.file);
    if (!info) {
      if (!disabled.has(derive.audioDirOf(audio))) errors.push(`${audio.where} 的录音文件不存在（${audio.file}）`);
      continue;
    }
    if (info.isPointer) {
      if (!checked.has(audio.file)) errors.push(`${audio.where} 的录音是 Git LFS 指针，请先 git lfs pull（${audio.file}）`);
      checked.add(audio.file);
      continue;
    }
    if (!audio.sha256) warnings.push(`${audio.where} 的录音没有记 sha256，无法核对（${audio.file}）`);
    else if (String(audio.sha256).toLowerCase() !== info.sha256) errors.push(`${audio.where} 的录音和 sha256 不一致，文件被改动过或拿错了（${audio.file}）`);
    if (audio.kind === 'human' && info.size > MAX_HUMAN_BYTES && !checked.has(audio.file)) {
      warnings.push(`${audio.where} 的录音有 ${Math.round(info.size / 1024)} KB，超过 ${MAX_HUMAN_BYTES / 1024} KB（${audio.file}）`);
    }
    checked.add(audio.file);
  }
  for (const file of files.keys()) if (!used.has(file)) warnings.push(`audio/path/${file}: 没有被引用`);
  if (total > MAX_TOTAL_BYTES) warnings.push(`audio/path: 合计 ${Math.round(total / MB)} MB，超过预算 ${MAX_TOTAL_BYTES / MB} MB`);
  return { errors, warnings, files: files.size, bytes: total };
}

// ---------- 主流程 ----------
/** 返回 { errors, warnings, texts, audio, ms: { dedupe, audio } } */
function audit({ dir, audioDir }) {
  const content = derive.loadContent(dir);
  if (!content) return { errors: [`path: 内容目录不存在（${dir}）`], warnings: [], texts: 0, audio: { files: 0, bytes: 0 }, ms: { dedupe: 0, audio: 0 } };
  const start = performance.now();
  const items = dedupe.collectPathTexts(content);
  const references = dedupe.collectReferences(data, dedupe.vocabExamples());
  const exact = dedupe.findExactDuplicates(items);
  const reference = dedupe.findReferenceDuplicates(items, references);
  const near = dedupe.findNearDuplicates(items, references);
  const stories = dedupe.findStoryDuplicates(content, data.getDialogues());
  const copied = findCopiedExplanations(content);
  const middle = performance.now();
  const audio = auditAudio(content, audioDir);
  return {
    errors: [...content.problems, ...exact, ...reference.errors, ...stories, ...near.errors, ...audio.errors],
    warnings: [...reference.warnings, ...near.warnings, ...copied, ...audio.warnings],
    texts: items.length,
    audio,
    ms: { dedupe: Math.round(middle - start), audio: Math.round(performance.now() - middle) },
  };
}

if (require.main === module) {
  const { values } = parseArgs({ options: { dir: { type: 'string' }, audio: { type: 'string' } } });
  const result = audit({
    dir: path.resolve(values.dir || process.env.NCE_PATH_DIR || path.join(REPO, 'data', 'path')),
    audioDir: path.resolve(values.audio || path.join(REPO, 'public', 'audio', 'path')),
  });
  result.warnings.forEach((w) => console.warn(`⚠️  ${w}`));
  result.errors.forEach((e) => console.error(`❌ ${e}`));
  console.log(`\n检查完成：${result.texts} 句，${result.audio.files} 个录音（${(result.audio.bytes / MB).toFixed(1)} MB）；`
    + `${result.errors.length} 个错误，${result.warnings.length} 个警告；查重 ${result.ms.dedupe} 毫秒，录音 ${result.ms.audio} 毫秒`);
  process.exit(result.errors.length ? 1 : 0);
}

module.exports = { audit };

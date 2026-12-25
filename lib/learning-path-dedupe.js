'use strict';
// 闯关内容查重（设计 §4.12）：全部用哈希表比较，不做两两比较，耗时随内容量线性增长。
// 完整校验用「相同」检查；scripts/audit-path.js 再加「只差一个词」和语法讲解比较。

const { arr, isObject, enKey, flattenIndex } = require('./learning-path-derive');
const { splitSentences } = require('./learning-path-rules');

const MIN_EXACT_WORDS = 4; // 语法例句、故事行、定级题之间：短句（如 Yes, I am.）难免相同
const MIN_REFERENCE_WORDS = 5; // 和教材、题库、对话比较
const MIN_NEAR_WORDS = 6;
const MAX_NEAR_PER_UNIT = 4;
const MIN_SHARED_LINES = 3;

const countWords = (key) => (key ? key.split(' ').length : 0);
const fillBlank = (stem, answer) => String(stem || '').replace(/_{2,}/, () => String(answer || ''));

function placementText(question) {
  if (question.kind === 'listen') return question.speak;
  if (question.kind === 'order') return arr(question.answers)[0];
  return fillBlank(question.stem, question.answer);
}

/** 收集内容目录里参与查重的英文。单元句子在前、按路径顺序，其余在后 */
function collectPathTexts(content) {
  const items = [];
  const add = (group, unit, file, ref, text) => {
    const key = enKey(text);
    if (key) items.push({ group, unit, file, ref, text: String(text), key, words: countWords(key) });
  };
  const order = new Map(flattenIndex(content.index).map((unit) => [unit.id, unit.order]));
  const unitIds = [...content.unit.keys()].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  for (const id of unitIds) {
    for (const s of arr(content.unit.get(id).sentences).filter(isObject)) add('sentence', id, `unit-${id}.json`, s.id, s.en);
  }
  for (const [id, grammar] of content.grammar) {
    for (const point of arr(grammar.points).filter(isObject)) {
      arr(point.examples).filter(isObject).forEach((example, i) => add('grammar', id, `grammar-${id}.json`, `${point.id} 例句 ${i + 1}`, example.en));
    }
  }
  for (const [ref, story] of content.story) {
    const [unit, no] = ref.split('.st');
    arr(story.lines).filter(isObject).forEach((line, i) => add('story', unit, `story-${unit}-${no}.json`, `第 ${i + 1} 行`, line.en));
  }
  for (const [cefr, placement] of content.placement) {
    for (const q of arr(placement.questions).filter(isObject)) add('placement', q.unit, `placement-${cefr.toLowerCase()}.json`, q.id, placementText(q));
  }
  return items;
}

const describe = (item) => `${item.file} ${item.ref}`;

/** 路径内容之间的「相同」 */
function findExactDuplicates(items) {
  const errors = [];
  const firstSentence = new Map();
  const firstAny = new Map();
  for (const item of items) {
    const isSentence = item.group === 'sentence';
    let previous = isSentence ? firstSentence.get(item.key) : null;
    if (!previous && !isSentence && item.words >= MIN_EXACT_WORDS) previous = firstAny.get(item.key);
    if (previous) errors.push(`path/${item.file}: ${item.ref} 和 ${describe(previous)} 重复：${item.text}`);
    if (isSentence && !firstSentence.has(item.key)) firstSentence.set(item.key, item);
    if (!firstAny.has(item.key)) firstAny.set(item.key, item);
  }
  return errors;
}

// ---------- 和项目现有内容比较 ----------
const beforeChinese = (text) => String(text || '').split(/[\u3000-\u9fff]/)[0];

/**
 * 项目现有内容的英文句子：{ textbook, project }，都是 Map：统一格式后的句子 → 出处。
 * 只收达到比较长度的句子；整段和拆开的单句都收，路径里的句子无论长短都能对上。
 */
function collectReferences(data, vocabExamples) {
  const textbook = new Map();
  const project = new Map();
  const add = (map, text, label) => {
    const source = String(text || '');
    if (!/[A-Za-z]/.test(source)) return;
    for (const line of source.split(/[\n—]+/)) {
      const parts = splitSentences(line);
      for (const part of parts.length > 1 ? [line, ...parts] : parts) {
        const key = enKey(part);
        if (countWords(key) >= MIN_REFERENCE_WORDS && !map.has(key)) map.set(key, label);
      }
    }
  };
  for (const passage of data.getOfficialPassages()) {
    const label = `教材第 ${passage.book} 册第 ${passage.lesson} 课`;
    add(textbook, passage.en, label);
    // 按行切的原文常把一句断成两行，接起来再切一次
    add(textbook, String(passage.en || '').replace(/\s*\n\s*/g, ' '), label);
  }
  for (const lesson of data.getLessons()) {
    const label = `第 ${lesson.book} 册第 ${lesson.lesson} 课`;
    if (lesson.article) add(textbook, lesson.article.en, `${label}精读`);
    for (const word of arr(lesson.words)) add(project, beforeChinese(word.eg), `${label}单词例句 ${word.word}`);
    for (const point of arr(lesson.grammar)) for (const eg of arr(point.examples)) add(project, beforeChinese(eg), `${label}语法例句`);
  }
  for (const q of data.getQuestions()) add(project, fillBlank(q.stem, q.answer), `题库 ${q.id}`);
  for (const t of data.getTransforms()) {
    for (const step of arr(t.steps)) for (const answer of arr(step.answers)) add(project, answer, `句型转换 ${t.id}`);
  }
  for (const d of data.getDialogues()) for (const turn of arr(d.turns)) add(project, turn.en, `情景对话 ${d.id}`);
  for (const entry of vocabExamples) add(project, beforeChinese(entry.eg), `词库例句 ${entry.word}`);
  return { textbook, project };
}

/** 全局词库和雅思词汇的例句 */
function vocabExamples() {
  return [...require('./globalvocab').buildGlobalDict(), ...require('./ielts').getVocab()].filter((entry) => entry.eg);
}

function findReferenceDuplicates(items, references) {
  const errors = [];
  const warnings = [];
  for (const item of items) {
    const keys = [item.key, ...splitSentences(item.text).map(enKey)];
    const hit = (map) => keys.map((key) => map.get(key)).find(Boolean);
    const textbook = hit(references.textbook);
    if (textbook) {
      errors.push(`path/${item.file}: ${item.ref} 和${textbook}的课文相同：${item.text}`);
      continue;
    }
    const project = hit(references.project);
    if (project) warnings.push(`path/${item.file}: ${item.ref} 和现有内容（${project}）相同：${item.text}`);
  }
  return { errors, warnings };
}

/** 故事标题重复；故事和同一篇情景对话有 3 行以上相同 */
function findStoryDuplicates(content, dialogues) {
  const errors = [];
  const titles = new Map();
  const dialogueOfLine = new Map();
  for (const d of dialogues) {
    for (const title of [d.title, d.titleCn]) if (title) titles.set(titleKey(title), `情景对话 ${d.id}`);
    for (const key of new Set(arr(d.turns).map((turn) => enKey(turn.en)))) {
      if (!key) continue;
      if (!dialogueOfLine.has(key)) dialogueOfLine.set(key, []);
      dialogueOfLine.get(key).push(d.id);
    }
  }
  for (const [id, story] of content.story) {
    const [unit, no] = id.split('.st');
    const file = `story-${unit}-${no}.json`;
    for (const title of [story.title, story.titleCn]) {
      const key = titleKey(title);
      if (!key) continue;
      if (titles.has(key)) errors.push(`path/${file}: 标题和${titles.get(key)}重复：${title}`);
      else titles.set(key, ` ${file} `);
    }
    const shared = new Map();
    for (const key of new Set(arr(story.lines).filter(isObject).map((line) => enKey(line.en)))) {
      for (const dialogue of dialogueOfLine.get(key) || []) shared.set(dialogue, (shared.get(dialogue) || 0) + 1);
    }
    for (const [dialogue, count] of shared) {
      if (count >= MIN_SHARED_LINES) errors.push(`path/${file}: 和情景对话 ${dialogue} 有 ${count} 行相同`);
    }
  }
  return errors;
}
const titleKey = (title) => String(title || '').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();

// ---------- 只差一个词 ----------
/** 自己，加上依次去掉一个词的结果。两句有共同的结果就是只差一个词（换一个词，或多一个词） */
function nearKeys(key) {
  const words = key.split(' ');
  const keys = new Set([key]);
  for (let i = 0; i < words.length; i++) keys.add([...words.slice(0, i), ...words.slice(i + 1)].join(' '));
  return keys;
}

function findNearDuplicates(items, references) {
  const errors = [];
  const warnings = [];
  const long = items.filter((item) => item.words >= MIN_NEAR_WORDS);
  const owners = new Map();
  long.forEach((item, position) => {
    for (const key of nearKeys(item.key)) {
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(position);
    }
  });
  // 同一单元的句子之间不算：同单元本来就要反复练一个句型
  const comparable = (a, b) => a.key !== b.key && !(a.unit === b.unit && a.group === 'sentence' && b.group === 'sentence');
  const nearCount = new Map();
  long.forEach((item, position) => {
    let earlier = null;
    let sentenceNear = false;
    for (const key of nearKeys(item.key)) {
      for (const other of owners.get(key)) {
        if (other === position || !comparable(item, long[other])) continue;
        if (item.group === 'sentence' && long[other].group === 'sentence') sentenceNear = true;
        if (other < position && !earlier) earlier = long[other];
        if (earlier && sentenceNear) break;
        if (earlier && item.group !== 'sentence') break;
      }
    }
    // 每句只报一条，和排在前面的那句比
    if (earlier) warnings.push(`path/${item.file}: ${item.ref} 和 ${describe(earlier)} 只差一个词：${item.text} | ${earlier.text}`);
    if (sentenceNear) nearCount.set(item.unit, (nearCount.get(item.unit) || 0) + 1);
  });
  for (const [unit, count] of nearCount) {
    if (count > MAX_NEAR_PER_UNIT) errors.push(`path/unit-${unit}.json: 有 ${count} 句和其他单元的句子只差一个词，最多 ${MAX_NEAR_PER_UNIT} 句`);
  }

  const reported = new Set();
  for (const [reference, label] of references.textbook) {
    if (countWords(reference) < MIN_NEAR_WORDS) continue;
    for (const key of nearKeys(reference)) {
      for (const position of owners.get(key) || []) {
        const item = long[position];
        if (item.key === reference || reported.has(position)) continue;
        reported.add(position);
        warnings.push(`path/${item.file}: ${item.ref} 和${label}的课文只差一个词：${item.text}`);
      }
    }
  }
  return { errors, warnings };
}

module.exports = {
  collectPathTexts,
  findExactDuplicates,
  collectReferences,
  vocabExamples,
  findReferenceDuplicates,
  findStoryDuplicates,
  findNearDuplicates,
};

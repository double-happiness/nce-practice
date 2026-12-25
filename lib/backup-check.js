'use strict';
// 学习数据按模块（键）的清单和结构校验：备份导入（routes/backup.js）和两台设备同步（lib/sync-server.js、routes/sync.js）共用

// 需要备份的运行时文件（按档案隔离，都在 data/profiles/<id>/ 下，可能不存在）
// 注：课文原文(lesson-texts.json)是各档案共享的教材内容、随项目提交带走，不纳入按档案备份；
// client-ids.json 只是离线补传的去重缓存、不是学习数据，故意不备份。
// exams（阶段测验历次成绩）2026-12 补入，备份格式 version 仍为 1：旧备份没有这个键，导入时不会动 exams.json；
// 新备份导入到旧代码时多出的键会被跳过（导入只遍历 KEYS）。
// path（闯关记录）同理；新键一律加在末尾，写入顺序和写到一半失败时的提示都按这个顺序。
const KEYS = ['progress', 'srs', 'vocab', 'plan', 'words', 'transforms', 'ui', 'activity', 'listen-vocab', 'read-vocab', 'global-vocab', 'dialogues', 'ielts', 'exams', 'path'];

// ---- 导入前的结构校验 ----
// 每个备份键都应是普通对象（{attempts}/{stars}/{items}…）；再按下表检查各模块读取时直接依赖的字段。
// 不合格的整键跳过、保留现有文件：否则写回后 load() 拿到的不是预期结构，
// /grade、/progress、/stats、/plan 等会集体 TypeError → 500，只能手动 reset 才能恢复。
//
// 字段规则：
//   kind     'array' | 'object'（普通对象，不含数组和 null）
//   each     数组的每一项 / 对象的每个值要满足的条件（读取方直接 a.correct、pq.seen++、db.items[id].dueAt，
//            遇到 null 或基本类型会 TypeError）；不写则不查内容
//   required 读取方不兜底这个字段（缺了会抛错，或把整份数据当成空的、下次保存时覆盖掉），
//            缺失时补空默认值再写入。典型来源是导出时档案里还没有这个文件，readAll 用 {} 兜底。
// 未列出的字段原样保留（向前兼容）；表里没有的键（plan、ui）只要求是普通对象：
// routes/plan.js、routes/badges.js 只按需取个别标量并自带兜底，ui 的值由前端解读。
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const OBJECT_ITEM = { test: isPlainObject, desc: '对象' };
// routes/exam.js、routes/stats.js 按 ts 排序历次成绩
const EXAM_ITEM = { test: (x) => isPlainObject(x) && Number.isFinite(x.ts), desc: '带数值 ts 的对象' };
const arrayOfObjects = (extra) => ({ kind: 'array', each: OBJECT_ITEM, ...extra });
const mapOfObjects = (extra) => ({ kind: 'object', each: OBJECT_ITEM, ...extra });
const VOCAB_TEST_RULES = { tests: arrayOfObjects() }; // lib/vocabtest.js、routes/vocaboverview.js 读 t.book / t.ts

const FIELD_RULES = {
  // lib/progress.js 不兜底；routes/core.js 直接 p.attempts.push / .filter(a => a.correct)、
  // p.perQuestion[id].seen++、Object.values(p.perQuestion).filter(x => x.correct)、Object.keys(p.wrong)
  progress: {
    attempts: arrayOfObjects({ required: true }),
    wrong: { kind: 'object', required: true },
    perQuestion: mapOfObjects({ required: true }),
  },
  // routes/srs.js 读 db.items[id].dueAt；lib/ielts-srs.js 在 items 不是对象时抛错
  srs: { items: mapOfObjects({ required: true }) },
  // routes/vocab.js 对每项 normKey(s.word)
  vocab: { stars: arrayOfObjects() },
  // routes/words.js 缺 states 时连 extras 一起丢弃；ensureState 后直接 s.level++；lib/wordlookup.js 读 meta.word
  words: { states: mapOfObjects({ required: true }), extras: mapOfObjects() },
  // routes/transform.js 缺任一字段就整份当空；/stats/training 读 a.kind；perStep 的值 ps.seen++
  transforms: { attempts: arrayOfObjects({ required: true }), perStep: mapOfObjects({ required: true }) },
  // lib/activity.js 的 log 每项是 { ts, correct, source }
  activity: { log: arrayOfObjects() },
  'listen-vocab': VOCAB_TEST_RULES,
  'read-vocab': VOCAB_TEST_RULES,
  'global-vocab': VOCAB_TEST_RULES,
  // routes/dialogue.js 缺任一字段就整份当空；completed 为 null 时 db.completed[id] 抛错；/stats/training 读 a.id / a.correct
  dialogues: { attempts: arrayOfObjects({ required: true }), completed: mapOfObjects({ required: true }) },
  // lib/ielts.js loadUser 与各 sanitize* 会逐条过滤记录，这里只拦顶层类型不对的情况
  ielts: {
    profile: { kind: 'object' },
    writings: { kind: 'array' },
    speakings: { kind: 'array' },
    vocabChecks: { kind: 'array' },
    listenings: { kind: 'array' },
    readings: { kind: 'array' },
    mocks: { kind: 'array' },
    externalTests: { kind: 'array' },
    manualDone: { kind: 'object' },
    knowledge: { kind: 'object' },
  },
  // routes/exam.js、routes/stats.js 对 exams 做 slice().sort((a, b) => b.ts - a.ts)。
  // 没有 exams 字段的 {}（导出时档案里还没测过）照常写回，按覆盖语义清空历次成绩（读取方自带兜底）。
  exams: { exams: { kind: 'array', each: EXAM_ITEM } },
  // 闯关：完成、星级、错句都由 runs 现算。记录里的 wrong、review 不在这里查，读取方遇到不是数组的当作空数组
  path: { runs: arrayOfObjects({ required: true }), placements: arrayOfObjects({ required: true }) },
};

// 报错里带上出问题的下标或键名；键名来自用户文件，截短后再拼进提示
function itemLabel(isArray, k) {
  return isArray ? `[${k}]` : `[${JSON.stringify(String(k).slice(0, 40))}]`;
}

// 校验一个备份键：合格时返回 { value }（缺失的必需字段已补默认值），否则返回 { error: 原因 }
function checkKey(key, v) {
  if (!isPlainObject(v)) {
    const actual = v === null ? 'null' : Array.isArray(v) ? '数组' : typeof v;
    return { error: `${key} 应为对象，实际是 ${actual}` };
  }
  const value = { ...v };
  const rules = FIELD_RULES[key] || {};
  for (const [field, rule] of Object.entries(rules)) {
    const isArray = rule.kind === 'array';
    if (!Object.prototype.hasOwnProperty.call(v, field)) {
      if (rule.required) value[field] = isArray ? [] : {};
      continue;
    }
    const fv = v[field];
    if (isArray ? !Array.isArray(fv) : !isPlainObject(fv)) {
      return { error: `${key}.${field} 应为${isArray ? '数组' : '对象'}` };
    }
    if (!rule.each) continue;
    const entries = isArray ? fv.entries() : Object.entries(fv);
    for (const [k, item] of entries) {
      if (!rule.each.test(item)) return { error: `${key}.${field}${itemLabel(isArray, k)} 应为${rule.each.desc}` };
    }
  }
  return { value };
}

// 校验备份里的每个键，合格的放进 valid: [{ key, value }]，不合格的记下原因
function checkBackup(data) {
  const valid = [];
  const skipped = [];
  const skippedReasons = {};
  for (const k of KEYS) {
    if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
    const checked = checkKey(k, data[k]);
    if (checked.error) {
      skipped.push(k);
      skippedReasons[k] = checked.error;
      continue;
    }
    valid.push({ key: k, value: checked.value });
  }
  return { valid, skipped, skippedReasons };
}

module.exports = { KEYS, isPlainObject, checkKey, checkBackup };

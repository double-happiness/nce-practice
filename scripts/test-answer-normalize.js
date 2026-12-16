'use strict';
// normalizeAnswer 线性实现与原正则实现的一致性 + 性能回归：node scripts/test-answer-normalize.js（有失败时退出码 1）
// 原实现用 .replace(/[.?!。？！]+$/, '') 去句尾标点，在长串标点后跟非标点的输入上二次方回溯；
// 新实现（public/js/answer-match.js 的 stripTrailingPunct）必须对任何输入给出与原实现完全相同的结果。
// 只读 data/ 下的题库与对话做真实语料对比，不写任何文件。

const data = require('../lib/data');
const { normalizeAnswer } = require('../public/js/answer-match.js');

// 原实现（bc6c934 的 public/js/answer-match.js，逐字照搬；字符类用 \u 转义写明，避免不可见字符看不清）
function normalizeAnswerOriginal(s) {
  return String(s == null ? '' : s)
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[　 ]/g, ' ')
    .trim()
    .replace(/[.?!。？！]+$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

let passed = 0;
let failed = 0;
const failures = [];

function compare(label, input) {
  const want = normalizeAnswerOriginal(input);
  const got = normalizeAnswer(input);
  if (got === want) {
    passed++;
    return;
  }
  failed++;
  if (failures.length < 10) failures.push(`${label}: input=${JSON.stringify(input)} 期望 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`);
}

// ---------- 1. 边界 ----------
const EDGE = [
  undefined, null, '', ' ', '   ', '\t\n', '　', '　　', ' ', '﻿', ' ',
  0, 1, false, true, NaN, ['a', 'b!'], { toString: () => 'Hi!' },
  '.', '!', '?', '。', '？', '！', '...', '!?!?', '。？！.?!', '!!!!!!!!!!',
  'hello', 'Hello.', 'Hello!!!', 'Hello?!', 'Hello 。', 'Hello！', 'Hello？', '你好。', '你好！！',
  'hello !', 'hello ! ', ' hello ! ', 'hello . ', 'hello 　!', 'hello!　', 'hello　!　',
  'hello! ', 'hello ! !', 'a ! b !', '! hello', '!hello!', '.hello.', 'Mr. Smith.', 'U.S.A.',
  'It’s fine.', '“Quote”!', '‘single’?', 'donʼt.', "Isn't it?",
  'Hello, world;', 'Wait…', 'Hello!)', 'Hello!"', '"Hello!"', 'Hello!\n', 'Hello!\t', 'Hello\n!',
  'A  B   C!!', 'Mixed 中文 and English！', '中英 mixed。?', 'Ünïcödé Çàsé!', 'İstanbul.', 'ΣΊΣΥΦΟΣ!',
  'emoji 😀!', '😀', '!😀', '😀!', '\uD83D!', '!\uDE00', 'x！？。',
];
EDGE.forEach((s, i) => compare(`边界 #${i}`, s));

// ---------- 2. 随机串（固定种子，可复现）----------
let seed = 20261216;
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
const ALPHABET = [
  'a', 'B', 'z', 'Q', ' ', ' ', '\t', '\n', '\r', '　', ' ', '﻿', ' ',
  '.', '?', '!', '。', '？', '！', ',', ';', ':', '…', '-', "'", '"',
  '‘', '’', 'ʼ', '“', '”', '中', '文', 'İ', 'Σ', 'ß', '😀', '\uD83D', '\uDE00',
];
for (let i = 0; i < 20000; i++) {
  const len = Math.floor(rand() * 24);
  let s = '';
  for (let j = 0; j < len; j++) s += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  compare('随机', s);
}

// ---------- 3. 真实语料：全部对话台词（含 aliases、中文）+ 题库答案 ----------
for (const d of data.getDialogues()) {
  for (const t of d.turns) {
    const en = Array.isArray(t.en) ? t.en : [t.en];
    for (const s of [...en, ...(Array.isArray(t.aliases) ? t.aliases : []), t.cn]) {
      compare(`对话 ${d.id}`, s);
      if (typeof s === 'string') compare(`对话 ${d.id} +标点空格`, `  ${s} !!　`);
    }
  }
}
for (const q of data.getQuestions()) {
  for (const s of Array.isArray(q.answer) ? q.answer : [q.answer]) compare(`题库 ${q.id}`, s);
}

// ---------- 4. 性能：长串标点后跟非标点（原实现约 3 秒）----------
function timeIt(input) {
  const t0 = process.hrtime.bigint();
  normalizeAnswer(input);
  return Number(process.hrtime.bigint() - t0) / 1e6;
}
const PERF = [
  ['8 万个 ! 加 x', '!'.repeat(80000) + 'x'],
  ['8 万个 ! 加空格 x', '!'.repeat(80000) + ' x'],
  ['100 万个 ！ 加 x', '！'.repeat(1000000) + 'x'],
  ['100 万个 . 结尾', 'a' + '.'.repeat(1000000)],
];
for (const [label, input] of PERF) {
  const ms = timeIt(input);
  if (ms < 200) {
    passed++;
  } else {
    failed++;
    failures.push(`性能 ${label}: ${ms.toFixed(1)}ms（上限 200ms）`);
  }
}
compare('性能串结果一致', '!'.repeat(2000) + 'x');
compare('性能串结果一致', 'a' + '.'.repeat(2000));

for (const f of failures) console.error(`FAIL ${f}`);
console.log(`normalizeAnswer 一致性 / 性能测试：${passed} 通过，${failed} 失败`);
if (failed) process.exitCode = 1;

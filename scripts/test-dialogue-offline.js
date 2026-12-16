'use strict';
// 情景对话离线判分回归：node scripts/test-dialogue-offline.js（有失败时退出码 1）
// 1. 浏览器环境下 answer-match.js 挂到 window.NCEAnswerMatch，dialogue-offline.js 用它判分
// 2. 离线判分（离线包 gradeKeys + 共用规则）与服务端 isDialogueTurnCorrect 对全部学习者台词逐条一致

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const data = require('../lib/data');
const { isDialogueTurnCorrect, collectTurnAnswers } = require('../lib/dialogue-grade');
const offline = require('../public/js/dialogue-offline.js');

const ROOT = path.join(__dirname, '..');
let failed = 0;
let passed = 0;

function check(label, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL ${label}${detail ? '：' + detail : ''}`);
  }
}

// ---------- 1. 浏览器加载方式 ----------
(function browserGlobals() {
  const win = { console };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const f of ['public/js/answer-match.js', 'public/js/dialogue-offline.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  check('浏览器：window.NCEAnswerMatch 已挂载', !!(win.NCEAnswerMatch && win.NCEAnswerMatch.matchAnswers));
  check('浏览器：window.NCEDialogueOffline 已挂载', !!(win.NCEDialogueOffline && win.NCEDialogueOffline.matchAnswer));
  const m = win.NCEDialogueOffline.matchAnswer;
  check('浏览器：缩写展开判对', m('Thanks. That is all from me.', ["Thanks. That's all from me."]) === true);
  check('浏览器：Could I have ≈ Can I get', m('Could I have a coffee?', ['Can I get a coffee?']) === true);
  check('浏览器：I want ≈ I would like', m('I want a grande latte, please.', ["I'd like a grande latte, please."]) === true);
  check('浏览器：意思不同判错', m('For here, thanks.', ['To go, thanks.']) === false);
  check('浏览器：空输入判错', m('', ['To go, thanks.']) === false);
})();

// ---------- 2. 离线判分与服务端逐条一致 ----------
function probesFor(answer) {
  const a = String(answer);
  // 原句（含大小写 / 弯撇号）、缩写展开、情态动词替换、去逗号、少一个词、无关句
  return [
    a.toUpperCase().replace(/'/g, '’') + '!',
    a.replace(/\bI'm\b/g, 'I am').replace(/\bthat's\b/gi, 'that is').replace(/n't\b/g, ' not'),
    a.replace(/^Can I/, 'Could I').replace(/^Could you/, 'Can you').replace(/\bthanks\b/gi, 'thank you'),
    a.replace(/,/g, ''),
    a.split(' ').slice(0, -1).join(' '),
    'I have no idea',
  ];
}

(function consistency() {
  const bundle = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/dialogue-bundle.json'), 'utf8'));
  const dlgMap = data.getDLGMAP();
  let turns = 0;
  let probes = 0;
  let staleKeys = 0;
  let mismatch = 0;
  for (const [id, keys] of Object.entries(bundle.gradeKeys || {})) {
    const d = dlgMap.get(id);
    if (!d) {
      staleKeys++;
      continue;
    }
    for (const [turnStr, answers] of Object.entries(keys)) {
      const t = d.turns[Number(turnStr)];
      if (!t || JSON.stringify(collectTurnAnswers(t)) !== JSON.stringify(answers)) {
        staleKeys++; // 离线包比题库旧：判分键不同，不比较（提示重建离线包）
        continue;
      }
      turns++;
      for (const ans of answers) {
        for (const p of probesFor(ans)) {
          probes++;
          const server = isDialogueTurnCorrect(t, p);
          const local = offline.matchAnswer(p, answers);
          if (server !== local) {
            mismatch++;
            if (mismatch <= 10) console.error(`  不一致 ${id}#${turnStr} 「${p}」 服务端=${server} 离线=${local}`);
          }
        }
      }
    }
  }
  check(`离线与服务端判分一致（${turns} 条台词、${probes} 个探测输入）`, mismatch === 0, `${mismatch} 处不一致`);
  check('离线包覆盖了学习者台词', turns > 1000, `只比较了 ${turns} 条`);
  if (staleKeys) console.warn(`提示：离线包有 ${staleKeys} 条判分键与题库不同，请运行 npm run build:offline-dialogues`);
})();

console.log(`\n情景对话离线判分测试：${passed} 通过，${failed} 失败`);
if (failed) process.exitCode = 1;

'use strict';
// 情景对话「朗读整段」完整台本回归：node scripts/test-dialogue-script.js（有失败时退出码 1）
// 1. GET /api/dialogue/:id/script 返回全部轮次 role / en / cn（含学习者英文），不存在 404，
//    与 /dialogue/stats、/dialogue/:id 互不截走；/dialogue/:id 仍隐藏学习者英文
// 2. 离线包取台本（dialogue-offline.js getScript）与服务端 dialogueScript 对全部对话逐条一致
// 隔离：进程内只挂载 routes/dialogue.js，并把 lib/profile 的 file() 指到系统临时目录，
// 不读写 data/profiles 下任何真实学习数据；结束后删除临时目录。

require('./isolate-profiles'); // 须在加载 lib/ 之前
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const profile = require('../lib/profile');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-dialogue-script-'));
profile.file = (name) => path.join(TMP, name);

const data = require('../lib/data');
const { LEARNER_ROLE, dialogueScript, publicDialogue } = require('../lib/dialogue-public');
const { collectTurnAnswers } = require('../lib/dialogue-grade');
const router = require('../routes/dialogue');
const offline = require('../public/js/dialogue-offline.js');

const BUNDLE_FILE = path.join(__dirname, '..', 'public', 'data', 'dialogue-bundle.json');

const DLG = 'dlg-it-01';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let base = '';
async function call(method, url) {
  const r = await fetch(base + url, { method });
  return { status: r.status, body: await r.json() };
}

test('script 返回全部轮次，学习者台词带英文原文', async () => {
  const src = data.getDLGMAP().get(DLG);
  const r = await call('GET', `/api/dialogue/${DLG}/script`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.id, DLG);
  assert.deepStrictEqual(r.body.roles, src.roles);
  assert.strictEqual(r.body.turns.length, src.turns.length);
  r.body.turns.forEach((t, i) => {
    assert.strictEqual(t.index, i);
    assert.strictEqual(t.role, src.turns[i].role);
    assert.strictEqual(t.en, src.turns[i].en, `第 ${i} 轮英文`);
    assert.strictEqual(t.cn, src.turns[i].cn, `第 ${i} 轮中文`);
    assert.strictEqual(t.practice, src.turns[i].role === LEARNER_ROLE);
  });
  assert.ok(r.body.turns.some((t) => t.practice && t.en), '至少有一句学习者台词带英文');
});

test('script：不存在的对话 404 JSON', async () => {
  const r = await call('GET', '/api/dialogue/no-such-dialogue/script');
  assert.strictEqual(r.status, 404);
  assert.strictEqual(typeof r.body.error, 'string');
});

test('script 不截走 /dialogue/stats 与 /dialogue/:id；:id 仍隐藏学习者英文', async () => {
  const stats = await call('GET', '/api/dialogue/stats');
  assert.strictEqual(stats.status, 200);
  assert.strictEqual(typeof stats.body.total, 'number');
  const pub = await call('GET', `/api/dialogue/${DLG}`);
  assert.strictEqual(pub.status, 200);
  assert.ok(pub.body.turns.length > 0);
  pub.body.turns.forEach((t) => {
    if (t.practice) assert.strictEqual(t.en, undefined, '练习接口不应下发学习者英文');
  });
  // stats 当成对话 id 时走 script 路由：没有叫 stats 的对话，应 404 而不是返回统计
  const statsAsId = await call('GET', '/api/dialogue/stats/script');
  assert.strictEqual(statsAsId.status, 404);
});

test('script：全部对话都能取到，每句学习者台词都有英文', async () => {
  let missing = 0;
  for (const d of data.getDialogues()) {
    const r = await call('GET', `/api/dialogue/${encodeURIComponent(d.id)}/script`);
    assert.strictEqual(r.status, 200, d.id);
    missing += r.body.turns.filter((t) => !t.en).length;
  }
  assert.strictEqual(missing, 0, `${missing} 句台词缺英文`);
});

// dialogue-offline.js 在浏览器里 fetch('/data/dialogue-bundle.json')；Node 里把这个相对地址指到本地文件
function stubBundleFetch() {
  const realFetch = global.fetch;
  global.fetch = (url, init) => {
    if (url === '/data/dialogue-bundle.json') {
      const text = fs.readFileSync(BUNDLE_FILE, 'utf8');
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(text)) });
    }
    return realFetch(url, init);
  };
}

// 离线包比题库旧（另行导入了新场景、改过台词）时不比较，只提示重建离线包
function bundleIsStale(bundle, d) {
  const all = data.getDialogues();
  if (JSON.stringify(bundle.details[d.id]) !== JSON.stringify(publicDialogue(d, all))) return true;
  const keys = (bundle.gradeKeys && bundle.gradeKeys[d.id]) || {};
  return d.turns.some((t, i) => t.role === LEARNER_ROLE && JSON.stringify(keys[String(i)]) !== JSON.stringify(collectTurnAnswers(t)));
}

test('离线取台本：与服务端完整台本逐条一致（学习者英文从判分键补齐）', async () => {
  const bundle = JSON.parse(fs.readFileSync(BUNDLE_FILE, 'utf8'));
  let compared = 0;
  let stale = 0;
  let learnerTurns = 0;
  for (const d of data.getDialogues()) {
    if (!bundle.details[d.id]) {
      stale++;
      continue;
    }
    const off = await offline.getScript(d.id);
    assert.strictEqual(off.offline, true);
    const { offline: _flag, ...offScript } = off;
    const server = dialogueScript(d);
    if (JSON.stringify(offScript) !== JSON.stringify(server)) {
      if (bundleIsStale(bundle, d)) {
        stale++;
        continue;
      }
      assert.deepStrictEqual(offScript, server, `${d.id} 离线台本与服务端不一致`);
    }
    compared++;
    learnerTurns += offScript.turns.filter((t) => t.practice && t.en).length;
  }
  assert.ok(compared > 1000, `只比较了 ${compared} 篇`);
  assert.ok(learnerTurns > 3000, `离线台本里带英文的学习者台词只有 ${learnerTurns} 句`);
  if (stale) console.warn(`提示：离线包有 ${stale} 篇对话与题库不同，未比较，请运行 npm run build:offline-dialogues`);
  await assert.rejects(offline.getScript('no-such-dialogue'), /对话不存在/);
});

(async () => {
  stubBundleFetch();
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let pass = 0;
  let fail = 0;
  try {
    for (const t of tests) {
      try {
        await t.fn();
        pass++;
        console.log(`ok ${t.name}`);
      } catch (e) {
        fail++;
        console.error(`FAIL ${t.name}\n  ${e.message}`);
      }
    }
  } finally {
    server.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(`\n情景对话完整台本测试：${pass} 通过，${fail} 失败`);
  if (fail) process.exitCode = 1;
})();

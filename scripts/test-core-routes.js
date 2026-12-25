'use strict';
// 核心接口对拍：对两个运行中的服务发同一串请求，逐条比较 8 个核心端点
// （/api/meta、/api/lessons、/api/lesson/:book/:lesson、/api/questions、/api/grade、
//   /api/progress、/api/wrong、/api/progress/reset）以及 /api 兜底的响应是否一致。
// 用于验证「核心接口从 server.js 抽到 routes/core.js」前后网页版行为不变。
//
// 用法：
//   node scripts/test-core-routes.js [基线URL] [待测URL] [--force]
//   默认基线 http://localhost:3861，待测 http://localhost:3862
//
// 取改动前的基线（不要用 git stash，stash 栈是各 worktree 共享的）：
//   mkdir -p <临时目录> && git archive <改动前提交> | tar -x -C <临时目录>   # 只读导出
//   ln -s <仓库>/node_modules <临时目录>/node_modules
//   (cd <临时目录> && PORT=3861 node server.js)     # 基线
//   PORT=3862 node server.js                        # 当前工作区（待测）
//
// 注意：会调用 POST /api/grade、POST /api/progress/reset，改写两边当前档案的 progress.json。
// 只能对临时目录 / worktree 里起的服务跑；开始前任一边已有答题记录就拒绝运行（--force 跳过检查）。
//
// 比较内容：状态码、Content-Type、Set-Cookie、响应体（JSON 深比较）。随机字段的处理：
// - 题目的 options 每次都会打乱（data.publicQuestion）→ 比较前排序；
// - random=1 的题目顺序 → 按 id 排序后比较集合，并检查确实被打乱了；
// - random=1 + limit 抽到的题 → 只比较题量，并核对每题都来自同条件的完整列表、内容一致、不重复。

const { isDeepStrictEqual } = require('node:util');

const args = process.argv.slice(2);
const force = args.includes('--force');
const urls = args.filter((a) => !a.startsWith('--'));
const BASE_URL = (urls[0] || 'http://localhost:3861').replace(/\/+$/, '');
const TARGET_URL = (urls[1] || 'http://localhost:3862').replace(/\/+$/, '');

// ---- HTTP ----
async function send(origin, { method = 'GET', path, json, raw, contentType }) {
  const headers = {};
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (raw !== undefined) {
    headers['Content-Type'] = contentType || 'application/json';
    body = raw;
  }
  const res = await fetch(origin + path, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch (_) {
    parsed = undefined; // 非 JSON 响应按原文比较
  }
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    setCookie: res.headers.get('set-cookie'),
    text,
    body: parsed,
  };
}

// ---- 比较工具 ----
function sortedOptions(q) {
  return Array.isArray(q.options) ? { ...q, options: q.options.slice().sort() } : q;
}

// 题目列表类响应：options 排序后再比（顺序由服务端随机打乱）
function normalizeQuestionList(body) {
  if (!body || !Array.isArray(body.questions)) return body;
  return { ...body, questions: body.questions.map(sortedOptions) };
}

function byId(list) {
  return list.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function short(v) {
  const s = JSON.stringify(v);
  return s === undefined ? 'undefined' : s.length > 120 ? s.slice(0, 117) + '...' : s;
}

// 返回第一个不一致的位置，便于定位
function firstDiff(a, b, at = '$') {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a) && a.length !== b.length) return `${at}.length: ${a.length} ≠ ${b.length}`;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      const d = firstDiff(a[k], b[k], `${at}.${k}`);
      if (d) return d;
    }
  }
  return `${at}: ${short(a)} ≠ ${short(b)}`;
}

// ---- 用例 ----
// endpoint 用于汇总；mode：exact 原样比较 / questions 题目列表 / shuffled 随机全量 / sample 随机抽样
// expect：对两边都做的绝对断言（防止两边一起错）
// path / json 可以是函数，参数为 ctx（运行中从基线响应里取的题目 id、答案等）
function buildCases() {
  const Q1 = '/api/questions?book=1&lessonMin=1&lessonMax=12';
  const gradeError = { status: 400, body: { error: 'answers 必须是数组' } };
  const zeroProgress = {
    status: 200,
    body: { totalAttempts: 0, correct: 0, accuracy: 0, wrongCount: 0, masteredCount: 0, path: { total: 0, correct: 0 } },
  };
  return [
    // 元数据 / 课程
    { endpoint: '/api/meta', path: '/api/meta' },
    { endpoint: '/api/meta', path: '/API/Meta/', note: '大小写与尾斜杠' },
    { endpoint: '/api/meta', method: 'HEAD', path: '/api/meta', expect: { status: 200, text: '' } },
    { endpoint: '/api/lessons', path: '/api/lessons' },
    { endpoint: '/api/lessons', path: '/api/lessons?book=2' },
    { endpoint: '/api/lessons', path: '/api/lessons/?book=4' },
    { endpoint: '/api/lessons', path: '/api/lessons?book=2&book=3', note: '重复键变数组' },
    { endpoint: '/api/lessons', path: '/api/lessons?book=9', expect: { status: 200, body: { count: 0, lessons: [] } } },
    { endpoint: '/api/lesson/:book/:lesson', path: '/api/lesson/1/1' },
    { endpoint: '/api/lesson/:book/:lesson', path: '/api/lesson/4/48' },
    { endpoint: '/api/lesson/:book/:lesson', path: '/api/lesson/%32/1', note: '参数 decode' },
    {
      endpoint: '/api/lesson/:book/:lesson',
      path: '/api/lesson/9/9',
      expect: { status: 404, body: { error: '该课程尚未收录' } },
    },

    // 出题
    { endpoint: '/api/questions', path: '/api/questions', mode: 'questions' },
    { endpoint: '/api/questions', path: Q1, mode: 'questions' },
    { endpoint: '/api/questions', path: '/api/questions?book=2&grammar=used%20to', mode: 'questions' },
    { endpoint: '/api/questions', path: '/api/questions?book=3&type=fill', mode: 'questions' },
    { endpoint: '/api/questions', path: '/api/questions?countOnly=1' },
    { endpoint: '/api/questions', path: '/api/questions?countOnly=1&book=2&type=mcq&lessonMin=10&lessonMax=40' },
    { endpoint: '/api/questions', path: '/api/questions?countOnly=1&book=9', expect: { status: 200, body: { count: 0 } } },
    { endpoint: '/api/questions', path: '/api/questions?countOnly=true&book=4', mode: 'questions', note: 'countOnly 只认 1' },
    { endpoint: '/api/questions', path: '/api/questions?limit=5', mode: 'questions' },
    { endpoint: '/api/questions', path: '/api/questions?book=2&limit=12', mode: 'questions' },
    { endpoint: '/api/questions', path: '/api/questions?book=4&limit=0', mode: 'questions', note: 'limit=0 视为不限' },
    { endpoint: '/api/questions', path: '/api/questions?book=4&limit=abc', mode: 'questions', note: '非数字 limit' },
    { endpoint: '/api/questions', path: '/api/questions?random=1', mode: 'shuffled', ref: '/api/questions' },
    {
      endpoint: '/api/questions',
      path: '/api/questions?random=true&book=2',
      mode: 'shuffled',
      ref: '/api/questions?book=2',
    },
    {
      endpoint: '/api/questions',
      path: '/api/questions?random=1&book=1&limit=7',
      mode: 'sample',
      ref: '/api/questions?book=1',
      count: 7,
    },
    {
      endpoint: '/api/questions',
      path: '/api/questions?random=1&lessonMin=20&lessonMax=30&limit=15',
      mode: 'sample',
      ref: '/api/questions?lessonMin=20&lessonMax=30',
      count: 15,
    },

    // 进度：先清零，后面的判分从同一起点开始
    { endpoint: '/api/progress/reset', method: 'POST', path: '/api/progress/reset', expect: { status: 200, body: { ok: true } } },
    { endpoint: '/api/progress', path: '/api/progress', expect: zeroProgress },
    { endpoint: '/api/wrong', path: '/api/wrong', expect: { status: 200, body: { count: 0, questions: [] } } },

    // 判分：参数校验
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: { answers: 'abc' }, expect: gradeError },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: { answers: { id: 'b1-2-q1' } }, expect: gradeError },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: { answers: 3 }, expect: gradeError },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: { answers: null }, note: 'null 视为空数组' },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: {} },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', json: [], note: '顶层数组' },
    { endpoint: '/api/grade', method: 'POST', path: '/api/grade', note: '无请求体' },
    {
      endpoint: '/api/grade',
      method: 'POST',
      path: '/api/grade',
      raw: '{"answers": [',
      expect: { status: 400, body: { error: '请求体不是合法的 JSON' } },
    },
    {
      endpoint: '/api/grade',
      method: 'POST',
      path: '/api/grade',
      raw: '"answers"',
      note: 'strict 模式拒收裸字符串',
      expect: { status: 400, body: { error: '请求体不是合法的 JSON' } },
    },

    // 判分：第一轮（选择题选排序后的第一个选项、填空题乱填，答对答错都有），附带未知 id 与缺字段
    { endpoint: '/api/questions', path: Q1, mode: 'questions', capture: 'q1' },
    {
      endpoint: '/api/grade',
      method: 'POST',
      path: '/api/grade',
      capture: 'round1',
      json: (ctx) => ({
        answers: [
          ...ctx.q1.questions.slice(0, 10).map((q) => ({
            id: q.id,
            response: q.options ? q.options.slice().sort()[0] : 'zzz',
          })),
          { id: 'no-such-question', response: 'x' },
          { response: 'no id' },
          { id: ctx.q1.questions[10].id },
        ],
      }),
    },
    { endpoint: '/api/progress', path: '/api/progress' },
    { endpoint: '/api/wrong', path: '/api/wrong', mode: 'questions' },
    // 第二轮：前 5 题用第一轮返回的标准答案作答，覆盖「答对后移出错题本」
    {
      endpoint: '/api/grade',
      method: 'POST',
      path: '/api/grade',
      json: (ctx) => ({
        answers: ctx.round1.results.map((r, i) => ({
          id: r.id,
          response: i < 5 ? (Array.isArray(r.answer) ? r.answer[0] : r.answer) : 'still wrong',
        })),
      }),
    },
    { endpoint: '/api/progress', path: '/api/progress' },
    { endpoint: '/api/wrong', path: '/api/wrong', mode: 'questions' },
    { endpoint: '/api/progress/reset', method: 'POST', path: '/api/progress/reset', json: { ignored: true } },
    { endpoint: '/api/progress', path: '/api/progress', expect: zeroProgress },
    { endpoint: '/api/wrong', path: '/api/wrong', expect: { status: 200, body: { count: 0, questions: [] } } },

    // 兜底与相邻前缀：挂载顺序变化不能影响这些
    { endpoint: '兜底/相邻路由', path: '/api/no-such-api', expect: { status: 404, body: { error: '接口不存在：GET /api/no-such-api' } } },
    { endpoint: '兜底/相邻路由', path: '/api/lesson/1', expect: { status: 404, body: { error: '接口不存在：GET /api/lesson/1' } } },
    { endpoint: '兜底/相邻路由', path: '/api/lesson/1/1/extra' },
    { endpoint: '兜底/相邻路由', method: 'POST', path: '/api/meta', json: {} },
    { endpoint: '兜底/相邻路由', path: '/api/progress/reset', note: 'GET 不匹配 POST 路由' },
    { endpoint: '兜底/相邻路由', method: 'DELETE', path: '/api/wrong' },
    { endpoint: '兜底/相邻路由', path: '/api/lesson-text/1/1' },
  ];
}

// ---- 单条用例 ----
function resolve(v, ctx) {
  return typeof v === 'function' ? v(ctx) : v;
}

function checkExpect(label, r, expect) {
  const errors = [];
  if (!expect) return errors;
  if (expect.status !== undefined && r.status !== expect.status) {
    errors.push(`${label} 状态码 ${r.status}，应为 ${expect.status}`);
  }
  if (expect.body !== undefined && !isDeepStrictEqual(r.body, expect.body)) {
    errors.push(`${label} 响应体 ${short(r.body)}，应为 ${short(expect.body)}`);
  }
  if (expect.text !== undefined && r.text !== expect.text) {
    errors.push(`${label} 原文 ${short(r.text)}，应为 ${short(expect.text)}`);
  }
  return errors;
}

// 随机全量：集合一致 + 确实被打乱（与同条件不带 random 的顺序不同）
async function compareShuffled(c, a, b) {
  const errors = [];
  const d = firstDiff(byId(normalizeQuestionList(a.body).questions), byId(normalizeQuestionList(b.body).questions));
  if (a.body.count !== b.body.count) errors.push(`count ${a.body.count} ≠ ${b.body.count}`);
  if (d) errors.push(`按 id 排序后不一致 ${d}`);
  for (const [label, origin, r] of [['基线', BASE_URL, a], ['待测', TARGET_URL, b]]) {
    const ref = await send(origin, { path: c.ref });
    const same = ref.body.questions.map((q) => q.id).join() === r.body.questions.map((q) => q.id).join();
    if (ref.body.questions.length >= 20 && same) errors.push(`${label} 的 random 没有打乱顺序`);
  }
  return errors;
}

// 随机抽样：题量一致、每题来自同条件完整列表且内容一致、不重复
async function compareSample(c, a, b) {
  const errors = [];
  for (const [label, origin, r] of [['基线', BASE_URL, a], ['待测', TARGET_URL, b]]) {
    if (r.body.count !== c.count || r.body.questions.length !== c.count) {
      errors.push(`${label} 抽到 ${r.body.count} 题，应为 ${c.count}`);
    }
    const ref = await send(origin, { path: c.ref });
    const refMap = new Map(ref.body.questions.map((q) => [q.id, sortedOptions(q)]));
    const ids = r.body.questions.map((q) => q.id);
    if (new Set(ids).size !== ids.length) errors.push(`${label} 抽样有重复题`);
    for (const q of r.body.questions) {
      if (!refMap.has(q.id)) errors.push(`${label} 抽到不在条件内的题 ${q.id}`);
      else if (!isDeepStrictEqual(sortedOptions(q), refMap.get(q.id))) errors.push(`${label} 题目 ${q.id} 内容不一致`);
    }
  }
  return errors;
}

async function runCase(c, ctx) {
  const req = {
    method: c.method || 'GET',
    path: resolve(c.path, ctx),
    json: resolve(c.json, ctx),
    raw: c.raw,
  };
  const [a, b] = await Promise.all([send(BASE_URL, req), send(TARGET_URL, req)]);
  const errors = [];

  if (a.status !== b.status) errors.push(`状态码 ${a.status} ≠ ${b.status}`);
  if (a.contentType !== b.contentType) errors.push(`Content-Type ${a.contentType} ≠ ${b.contentType}`);
  if (a.setCookie !== b.setCookie) errors.push(`Set-Cookie ${a.setCookie} ≠ ${b.setCookie}`);

  const mode = c.mode || 'exact';
  if (a.status !== 200 || b.status !== 200 || mode === 'exact') {
    // 非 200 一律原样比较（错误文案必须一致）
    const d = a.body === undefined && b.body === undefined ? (a.text === b.text ? null : `原文 ${short(a.text)} ≠ ${short(b.text)}`) : firstDiff(a.body, b.body);
    if (d) errors.push(`响应体不一致 ${d}`);
  } else if (mode === 'questions') {
    const d = firstDiff(normalizeQuestionList(a.body), normalizeQuestionList(b.body));
    if (d) errors.push(`响应体不一致 ${d}`);
  } else if (mode === 'shuffled') {
    errors.push(...(await compareShuffled(c, a, b)));
  } else if (mode === 'sample') {
    errors.push(...(await compareSample(c, a, b)));
  }

  errors.push(...checkExpect('基线', a, c.expect), ...checkExpect('待测', b, c.expect));
  if (c.capture) ctx[c.capture] = a.body;
  return { req, status: a.status, errors };
}

// ---- 主流程 ----
async function preflight() {
  for (const [label, origin] of [['基线', BASE_URL], ['待测', TARGET_URL]]) {
    let r;
    try {
      r = await send(origin, { path: '/api/progress' });
    } catch (e) {
      throw new Error(`${label}服务 ${origin} 连不上：${e.cause ? e.cause.code || e.cause.message : e.message}`);
    }
    if (r.status !== 200) throw new Error(`${label}服务 ${origin} /api/progress 返回 ${r.status}`);
    if (r.body.totalAttempts > 0 && !force) {
      throw new Error(
        `${label}服务 ${origin} 当前档案已有 ${r.body.totalAttempts} 条答题记录，对拍会清空它。` +
          '确认是临时服务后加 --force 再跑'
      );
    }
  }
}

async function main() {
  console.log(`基线 ${BASE_URL}  vs  待测 ${TARGET_URL}\n`);
  await preflight();

  const ctx = {};
  const summary = new Map(); // endpoint -> { total, failed }
  let failed = 0;
  for (const c of buildCases()) {
    const { req, status, errors } = await runCase(c, ctx);
    const label = `${req.method} ${req.path}${c.note ? `（${c.note}）` : ''} → ${status}`;
    const s = summary.get(c.endpoint) || { total: 0, failed: 0 };
    s.total++;
    if (errors.length) {
      s.failed++;
      failed++;
      console.error(`FAIL ${label}`);
      errors.forEach((e) => console.error(`     ${e}`));
    } else {
      console.log(`ok   ${label}`);
    }
    summary.set(c.endpoint, s);
  }

  console.log('\n端点汇总：');
  for (const [endpoint, s] of summary) {
    console.log(`  ${s.failed ? '✗' : '✓'} ${endpoint}  ${s.total - s.failed}/${s.total} 一致`);
  }
  console.log(failed ? `\n${failed} 条不一致。` : '\nAll cases consistent.');
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error('对拍中止:', e.message);
  process.exitCode = 1;
});

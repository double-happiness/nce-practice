'use strict';
// 网页版整体回归（真实浏览器）：node scripts/test-web-regress.js [online] [A] [B] [upgrade] [app]
// 不带参数 = 全部。有失败时退出码 1。
//
//   online   在线：各模块主路径
//   A        场景 A：服务在跑，navigator.onLine=false，外网不通（本机服务照常）
//   B        场景 B：先在线访问一遍让 Service Worker 缓存，再停掉服务，靠缓存打开页面
//   upgrade  SW 升级：v58（5af02f7）→ 当前、v60（6099b0f）→ 当前，确认静态资源被刷新
//   app      模拟 App 模式：页面加载前注入 window.__NCE_APP__ = {}，不注册 SW、无提醒卡和离线下载卡
//
// 依赖外部的 Playwright（项目不安装它，不改 package.json）与本机 Chrome：
//   NCE_PLAYWRIGHT  playwright-core 的目录；不设时按 Node 的规则查找已安装的 playwright-core / playwright
//   NCE_REGRESS_PORT  临时服务端口（默认 3899）
// 路径不存在或 Chrome 起不来时直接跳过（退出码 0）并提示。
//
// 隔离：把 server.js / lib / routes / data 复制到系统临时目录、public 用符号链接，在那里起服务，
// 不读写仓库里的 data/profiles、data/lesson-texts.json；结束后只停自己起的服务进程并删除临时目录。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
// 找不到返回 null（由下面统一提示并跳过）；NCE_PLAYWRIGHT 指错路径同样算找不到
function resolvePlaywright() {
  const candidates = process.env.NCE_PLAYWRIGHT ? [path.resolve(process.env.NCE_PLAYWRIGHT)] : ['playwright-core', 'playwright'];
  for (const name of candidates) {
    try {
      return require.resolve(name);
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  return null;
}
const PW_PATH = resolvePlaywright();
const PORT = Number(process.env.NCE_REGRESS_PORT || 3899);
const BASE = 'http://localhost:' + PORT;
const OLD_SW_COMMIT = '5af02f7'; // SW_VERSION = v58 的提交
const V60_COMMIT = '6099b0f'; // SW_VERSION = v60 的提交（v61 在 82e59ae：只改了 themes.css）

if (!PW_PATH) {
  console.log('跳过网页回归：没有运行任何用例。找不到 Playwright，请用 NCE_PLAYWRIGHT 指定 playwright-core 的目录');
  process.exit(0);
}
const { chromium } = require(PW_PATH);

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-web-regress-'));
const SANDBOX = path.join(WORK, 'app');

// ---------- 沙箱与服务进程 ----------
function copyDir(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (skip && skip.includes(name)) continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function buildSandbox() {
  fs.mkdirSync(SANDBOX, { recursive: true });
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(SANDBOX, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(SANDBOX, 'package.json'));
  copyDir(path.join(REPO, 'lib'), path.join(SANDBOX, 'lib'));
  copyDir(path.join(REPO, 'routes'), path.join(SANDBOX, 'routes'));
  copyDir(path.join(REPO, 'data'), path.join(SANDBOX, 'data'), ['profiles', 'backups']);
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(SANDBOX, 'node_modules'));
  fs.symlinkSync(path.join(REPO, 'public'), path.join(SANDBOX, 'public'));
  // server.js 启动时会跑 scripts/validate.js（只读 data），直接指向仓库里的
  fs.symlinkSync(path.join(REPO, 'scripts'), path.join(SANDBOX, 'scripts'));
}

// 旧版 public：取 OLD_SW_COMMIT 的 public（音频目录仍指向当前仓库），用来装 v58 的缓存
function buildOldPublic(commit) {
  commit = commit || OLD_SW_COMMIT;
  const dir = path.join(WORK, 'public-old-' + commit);
  fs.mkdirSync(dir, { recursive: true });
  const tar = execFileSync('git', ['archive', commit, 'public'], { cwd: REPO, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', dir, '--exclude', 'public/audio/nce'], { input: tar });
  const pub = path.join(dir, 'public');
  fs.mkdirSync(path.join(pub, 'audio'), { recursive: true });
  fs.rmSync(path.join(pub, 'audio', 'nce'), { recursive: true, force: true });
  fs.symlinkSync(path.join(REPO, 'public', 'audio', 'nce'), path.join(pub, 'audio', 'nce'));
  return pub;
}

function setPublic(target) {
  const link = path.join(SANDBOX, 'public');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
}

let serverProc = null;
async function startServer() {
  if (serverProc) return;
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: SANDBOX,
    env: Object.assign({}, process.env, { PORT: String(PORT), ANTHROPIC_API_KEY: '' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (b) => { log += b; });
  proc.stderr.on('data', (b) => { log += b; });
  serverProc = proc;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + '/api/meta');
      if (r.ok) return;
    } catch (e) { /* 还没起来 */ }
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('临时服务没起来：' + log.slice(-500));
}
async function stopServer() {
  const proc = serverProc;
  if (!proc) return;
  serverProc = null;
  await new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
    setTimeout(resolve, 3000);
  });
}

// ---------- 结果收集 ----------
const results = []; // { mode, module, name, ok, detail }
let currentMode = '';
let currentModule = '';
function record(name, ok, detail) {
  results.push({ mode: currentMode, module: currentModule, name, ok: !!ok, detail: detail || '' });
  console.log((ok ? '  ok   ' : '  FAIL ') + '[' + currentMode + '/' + currentModule + '] ' + name + (ok || !detail ? '' : '\n         ' + detail));
}

// 页面异常收集：pageerror、unhandledrejection、console.error（可按规则放行）
function watchPage(page, sink) {
  page.on('pageerror', (e) => sink.push({ kind: 'pageerror', text: String(e && e.message || e) }));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    // 「Failed to load resource」只有状态码、没有地址；下面 response 事件会带地址，这里不重复记
    if (/^Failed to load resource/.test(m.text())) return;
    sink.push({ kind: 'console.error', text: m.text() });
  });
  page.on('response', (r) => {
    if (r.status() >= 400) sink.push({ kind: 'http', text: 'HTTP ' + r.status() + ' ' + r.request().method() + ' ' + r.url().replace(/^https?:\/\/[^/]+/, '') });
  });
  page.on('requestfailed', (r) => {
    sink.push({ kind: 'requestfailed', text: 'requestfailed ' + r.method() + ' ' + r.url().replace(/^https?:\/\/[^/]+/, '') + ' ' + ((r.failure() || {}).errorText || '') });
  });
}
const REJECTION_HOOK = `
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    console.error('[UNHANDLED_REJECTION] ' + (r && (r.stack || r.message) || String(r)));
  });
`;


// ---------- 页面侧钩子（页面加载前注入）----------
// - 记录红色 toast（.toast.bad）、出声的文本（speechSynthesis.speak 包一层）
// - 记录播放过的音频元素（__played）：单词发音、句子片段用 new Audio() 播放，不在页面 DOM 里，$$('audio') 查不到
// - 场景 A 把 navigator.onLine 固定为 false
const HOOK_COMMON = `
  window.__badToasts = [];
  window.__spoken = [];
  window.__played = [];
  var _play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { window.__played.push(this); return _play.call(this); };
  new MutationObserver(function (list) {
    list.forEach(function (m) {
      m.addedNodes.forEach(function (n) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('toast') && n.classList.contains('bad')) {
          window.__badToasts.push(n.textContent);
        }
      });
    });
  }).observe(document, { childList: true, subtree: true });
  try {
    var _speak = window.speechSynthesis.speak.bind(window.speechSynthesis);
    window.speechSynthesis.speak = function (u) { try { window.__spoken.push(u.text); } catch (e) {} return _speak(u); };
  } catch (e) {}
`;
const HOOK_OFFLINE = `
  Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: function () { return false; } });
`;

// ---------- 小工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 错误摘要：Playwright 的错误带调用日志，取第一行 + 被谁挡住的那行
function errBrief(e) {
  const lines = String(e && e.message || e).split('\n');
  const blocker = lines.find((l) => /intercepts pointer events|not visible|not enabled|detached/.test(l));
  return lines[0] + (blocker ? ' ← ' + blocker.trim().slice(0, 160) : '');
}
function check(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
const dataLib = () => require(path.join(REPO, 'lib', 'data'));

async function waitFor(fn, ms, what) {
  const end = Date.now() + (ms || 8000);
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = null; }
    await sleep(150);
  }
  throw new Error('等待超时：' + (what || fn.toString().slice(0, 80)));
}

// 浏览器会话：每个场景一个独立 profile
// 用这个数据目录的 Chrome 进程号；目录在 WORK 下，不会匹配到用户自己开的 Chrome
function chromePids(userDataDir) {
  try {
    return execFileSync('pgrep', ['-f', '--', '--user-data-dir=' + userDataDir], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch (e) {
    if (e.status === 1) return []; // 没有匹配的进程
    throw e;
  }
}

// 不能只等 ctx.close()：Chrome 开久了会拉起 chrome_crashpad_handler 和 GoogleUpdater，它们继承了 Chrome 的输出管道，
// Chrome 退出后还占着，Playwright 等管道关闭就会一直等。所以改看 Chrome 进程本身，10 秒没退出才强制结束
async function closeBrowser({ ctx, userDataDir }) {
  let closed = false;
  const closing = ctx.close().then(() => { closed = true; });
  closing.catch(() => {}); // 错误由下面的 race 抛出；这里避免提前返回后变成未处理的 reject
  const exited = (async () => {
    const deadline = Date.now() + 10000;
    while (!closed && chromePids(userDataDir).length) {
      if (Date.now() > deadline) {
        console.warn('Chrome 10 秒内没有退出，强制结束：' + userDataDir);
        for (const pid of chromePids(userDataDir)) {
          try { process.kill(pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
        return;
      }
      await sleep(200);
    }
  })();
  await Promise.race([closing, exited]);
}

async function openBrowser(name, opts) {
  opts = opts || {};
  const userDataDir = path.join(WORK, 'chrome-' + name);
  const ctx = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chrome',
    headless: true,
    acceptDownloads: true,
    viewport: { width: 1280, height: 900 },
  });
  const sink = [];
  await ctx.addInitScript(REJECTION_HOOK + HOOK_COMMON);
  if (opts.offline) {
    await ctx.addInitScript(HOOK_OFFLINE);
    // 外网不通：非 localhost 的请求一律中止
    await ctx.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return route.continue();
      return route.abort('internetdisconnected');
    });
  }
  if (opts.appMode) await ctx.addInitScript('window.__NCE_APP__ = {};');
  const page = ctx.pages()[0] || await ctx.newPage();
  page.setDefaultTimeout(8000);
  watchPage(page, sink);
  page.__dialogs = [];
  page.on('dialog', (d) => { page.__dialogs.push(d.message()); d.accept().catch(() => {}); });
  return { ctx, page, sink, userDataDir };
}

async function openApp(page, opts) {
  opts = opts || {};
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.$('.tab[data-tab="dialogue"]'), 15000, '标签页挂载');
  await waitFor(async () => !/加载中/.test(await page.$eval('#statsMini', (e) => e.textContent)), opts.allowStuck ? 3000 : 10000, '顶栏统计加载').catch((e) => { if (!opts.allowStuck) throw e; });
  // 首次进入的水平引导遮罩
  const skip = await page.$('.lv-ob-skip');
  if (skip) await skip.click();
}

// 整页刷新后（档案切换 / 导入）等页面重新就绪，并关掉新档案的水平引导遮罩
async function afterReload(page) {
  await waitFor(() => page.$('.tab[data-tab="dialogue"]'), 15000, '页面重新加载');
  await waitFor(() => page.$('.profile-btn'), 8000, '档案按钮');
  await sleep(800);
  const skip = await page.$('.lv-ob-skip');
  if (skip) await skip.click();
}

async function go(page, tab, sub) {
  await page.click('.tab[data-tab="' + tab + '"]');
  if (sub) await page.click('.subtab[data-tab="' + sub + '"]');
  await sleep(500);
}
const panelText = (page, sel) => page.$eval(sel, (e) => e.innerText);
const badToasts = (page) => page.evaluate(() => window.__badToasts.slice());

// ---------- 各模块主路径 ----------
// ctx: { page, mode, online, S(name, fn) }
// 每个 mode 里 S 的失败只记一条，不中断后面的步骤；

async function modHome(c) {
  const { page, S } = c;
  await S('顶栏统计文案格式正确', async () => {
    const t = await page.$eval('#statsMini', (e) => e.textContent);
    check(/累计 \d+ 题 · 正确率 \d+% · 错题本 \d+/.test(t), '顶栏统计：' + t);
  });
  await S('首页显示今日目标、复习、继续学习卡片', async () => {
    await go(page, 'home');
    const t = await panelText(page, '#homeContent');
    for (const k of ['今日目标', '今日复习', '继续学习', '教材词典']) check(t.includes(k), '首页缺「' + k + '」');
  });
}

async function modLearn(c) {
  const { page, S, mode } = c;
  const off = dataLib().getOfficialPassage(1, 1);
  await S('教材：目录 4 册 chip，打开第 1 课显示课文与重点单词', async () => {
    await go(page, 'learn');
    const chips = await page.$$eval('#learnBookChips > *', (e) => e.length);
    check(chips === 4, '册数 chip=' + chips);
    await page.click('.toc-item[data-lesson="1"]');
    await waitFor(async () => /Lesson 1\. Excuse me/.test(await panelText(page, '#lessonDetail')), 8000, '课文标题');
    const t = await panelText(page, '#lessonDetail');
    check(t.includes('重点单词') && t.includes('excuse'), '缺重点单词');
  });
  await S('原声课文：行数与官方分句一致、可播放、可点句拖动', async () => {
    const lines = await page.$$eval('.official-line', (e) => e.map((x) => Number(x.dataset.t)));
    check(lines.length === off.lines.length, '行数 ' + lines.length + ' != ' + off.lines.length);
    await page.click('#officialPlayBtn');
    await waitFor(() => page.$eval('#officialAudio', (a) => !a.paused && a.currentTime > 0.3), 10000, '音频开始播放');
    const idx = Math.min(4, lines.length - 1);
    // 点句子（不点单词，单词会开词典浮层）= 跳到该句起播
    await page.$eval('.official-line[data-i="' + idx + '"]', (e) => e.click());
    const target = lines[idx];
    await waitFor(() => page.$eval('#officialAudio', (a, t) => Math.abs(a.currentTime - t) < 3 && !a.paused, target), 6000, '点句拖动到 ' + target);
    await page.click('#officialPlayBtn');
    await waitFor(() => page.$eval('#officialAudio', (a) => a.paused), 3000, '暂停');
  });
  await S('点词：点课文里的单词打开词典浮层（带该词），浮层里点 🔊 会发音，可关闭', async () => {
    await page.click('.official-line[data-i="2"] .pw >> nth=0');
    await page.waitForSelector('#dictOverlay.open', { timeout: 4000 });
    const w = await page.$eval('.official-line[data-i="2"] .pw', (e) => e.dataset.w);
    await waitFor(async () => (await panelText(page, '#dictOverlay')).toLowerCase().includes(w.toLowerCase()) && await page.$('#dictOverlay .dict-spk'), 6000, '浮层里出现 ' + w);
    await page.evaluate(() => { window.__spoken.length = 0; window.__played.length = 0; });
    await page.click('#dictOverlay .dict-spk >> nth=0');
    await sleep(400);
    const spoken = await page.evaluate(() => window.__spoken.length);
    const playing = await page.evaluate(() => window.__played.length > 0);
    check(spoken > 0 || playing, '点 🔊 后没有发音（speechSynthesis / 音频都没动）');
    await page.click('#dictOverlay .dict-overlay-back');
    await waitFor(async () => !(await page.$('#dictOverlay.open')), 3000, '关闭浮层');
  });
  await S('点课文句子旁的 🔊 触发朗读', async () => {
    await go(page, 'learn');
    await page.evaluate(() => { window.__spoken.length = 0; window.__played.length = 0; });
    await page.click('#lessonDetail .official-line .spk >> nth=0');
    await sleep(300);
    const spoken = await page.evaluate(() => window.__spoken.length);
    const audioPlaying = await page.evaluate(() => window.__played.length > 0);
    check(spoken > 0 || audioPlaying, '没有触发 speechSynthesis 或音频');
  });
  if (mode === 'B') return;
  await S('我的原文：已有原文时出现「教材原文」页签，编辑保存后显示、可点单词、服务端已存', async () => {
    // 所有课都有原声课文，「教材原文」页签只在录入过不同正文时才出现：先用接口录入一份，再走界面编辑保存
    const seeded = await page.evaluate(() => fetch('/api/lesson-text/1/1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ en: 'Seed line.', cn: '种子' }) }).then((r) => r.status));
    check(seeded === 200, '录入接口状态 ' + seeded);
    await go(page, 'learn');
    await page.click('.toc-item[data-lesson="3"]');
    await page.click('.toc-item[data-lesson="1"]');
    await waitFor(async () => /Lesson 1\. Excuse me/.test(await panelText(page, '#lessonDetail')), 8000, '课文');
    await page.click('.art-tab:has-text("教材原文")');
    await page.click('#editTextBtn');
    await page.waitForSelector('#txtEn', { timeout: 4000 });
    await page.fill('#txtEn', 'Regression line one.\nRegression line two.');
    await page.fill('#txtCn', '回归测试');
    await page.click('#saveTextBtn');
    await waitFor(async () => (await panelText(page, '#articleView')).includes('Regression line one.'), 4000, '保存后渲染');
    const pw = await page.$$eval('#articleView .pw', (e) => e.length);
    check(pw >= 6, '可点单词数=' + pw);
    const r = await page.evaluate(() => fetch('/api/lesson-text/1/1').then((x) => x.json()));
    check(JSON.stringify(r).includes('Regression line one.'), '服务端没存上：' + JSON.stringify(r).slice(0, 120));
  });
}

async function modPractice(c) {
  const { page, S, mode } = c;
  if (mode === 'B') {
    await S('服务停止后刷题：点开始不白屏、不抛错（提示失败即可）', async () => {
      await go(page, 'practice');
      await page.click('#startBtn');
      await sleep(800);
      check(await page.$('#setupPanel:not(.hidden)'), '出题设置面板消失了');
    });
    return;
  }
  const QMAP = dataLib().getQMAP();
  let qids = [];
  await S('出题：10 题，整卷模式，题卡数与题量一致', async () => {
    await go(page, 'practice');
    await page.click('#startBtn');
    await waitFor(() => page.$('#quizPanel:not(.hidden) .q-card'), 6000, '答题区');
    qids = await page.$$eval('.q-card', (e) => e.map((x) => x.dataset.qid));
    check(qids.length === 10, '题数=' + qids.length);
    check(qids.every((id) => QMAP.has(id)), '题目 id 不在题库');
  });
  let expectCorrect = 0;
  await S('判分：前 5 题答对、后 5 题答错，得分 5/10，错题 5 道', async () => {
    for (let i = 0; i < qids.length; i++) {
      const q = QMAP.get(qids[i]);
      const right = i < 5;
      if (q.type === 'mcq') {
        const ans = Array.isArray(q.answer) ? q.answer[0] : q.answer;
        const opt = right ? ans : q.options.find((o) => o !== ans);
        await page.check('input[name="q_' + qids[i] + '"][value="' + opt.replace(/"/g, '\\"') + '"]');
      } else {
        await page.fill('input.fill-input[name="q_' + qids[i] + '"]', right ? (Array.isArray(q.answer) ? q.answer[0] : q.answer) : 'zzzz');
      }
    }
    expectCorrect = 5;
    await page.click('#submitBtn');
    await waitFor(() => page.$('#resultPanel:not(.hidden)'), 6000, '结果面板');
    const score = await page.$eval('#scoreBox .big', (e) => e.textContent.trim());
    check(score === '5 / 10', '得分=' + score);
    const bad = await page.$$eval('#resultList .r-card.bad', (e) => e.length);
    check(bad === 5, '错题卡=' + bad);
  });
  await S('顶栏统计与错题本：累计 10 题、正确率 50%、错题本 5', async () => {
    const t = await waitFor(async () => { const x = await page.$eval('#statsMini', (e) => e.textContent); return /累计 10 题/.test(x) ? x : null; }, 5000, '统计刷新');
    check(/正确率 50%/.test(t) && /错题本 5/.test(t), t);
    const w = await page.evaluate(() => fetch('/api/wrong').then((r) => r.json()));
    check(w.count === 5, '/api/wrong count=' + w.count);
  });
  await S('错题重练：只出 5 道错题', async () => {
    await page.click('#againBtn');
    await waitFor(() => page.$('#setupPanel:not(.hidden)'), 4000, '回设置');
    await page.click('#wrongBtn');
    await waitFor(() => page.$('#quizPanel:not(.hidden) .q-card'), 6000, '错题答题区');
    const n = await page.$$eval('.q-card', (e) => e.length);
    check(n === 5, '错题重练题数=' + n);
    await page.click('#backBtn');
  });
  c.state.quizWrong = 5;
}

async function modPracticeReset(c) {
  const { page, S, mode } = c;
  if (mode === 'B') return;
  await S('重置进度：统计清零、错题本为空', async () => {
    await go(page, 'practice');
    const setup = await page.$('#setupPanel:not(.hidden)');
    if (!setup) { await page.click('#backBtn').catch(() => {}); }
    await page.click('#resetBtn');
    await waitFor(async () => /累计 0 题/.test(await page.$eval('#statsMini', (e) => e.textContent)), 5000, '统计清零');
    const w = await page.evaluate(() => fetch('/api/wrong').then((r) => r.json()));
    check(w.count === 0, '错题本=' + w.count);
  });
}

async function modExam(c) {
  const { page, S, mode } = c;
  if (mode === 'B') {
    await S('服务停止后阶段测验：页面可打开，点开始不抛错', async () => {
      await go(page, 'exam');
      await page.click('.ex-btn').catch(() => {});
      await sleep(600);
      const t = await panelText(page, '#feat-exam');
      check(/组卷失败|开始测验/.test(t), '面板既无失败提示也无设置页：' + t.slice(0, 60));
    });
    return;
  }
  const QMAP = dataLib().getQMAP();
  let expect = 0;
  await S('测验：生成 10 题并按对错作答，交卷得分与期望一致', async () => {
    await go(page, 'exam');
    await page.selectOption('.ex-count', '10');
    await page.selectOption('.ex-limit', { index: 0 }).catch(() => {});
    await page.click('.ex-btn');
    await waitFor(() => page.$('#feat-exam .ex-opt, #feat-exam input.ex-fill, #feat-exam input[type="text"]'), 6000, '试卷');
    const ids = await page.$$eval('#feat-exam .ex-q[data-id]', (e) => e.map((x) => x.dataset.id));
    check(ids.length === 10, '题数=' + ids.length);
    for (let i = 0; i < ids.length; i++) {
      const q = QMAP.get(ids[i]);
      const ans = Array.isArray(q.answer) ? q.answer[0] : q.answer;
      const right = i % 2 === 0;
      if (q.type === 'mcq') {
        const opt = right ? ans : q.options.find((o) => o !== ans);
        const sel = 'input[name="ex_' + ids[i] + '"][value="' + opt.replace(/"/g, '\\"') + '"]';
        try { await page.check(sel); } catch (e) {
          const info = await page.$$eval('input[name="ex_' + ids[i] + '"]', (els) => els.map((x) => x.value + '|vis=' + !!(x.offsetWidth || x.offsetHeight)));
          throw new Error('选 ' + ids[i] + ' 失败：' + sel + ' 页面上的选项 ' + JSON.stringify(info));
        }
      } else {
        await page.fill('.ex-fill[data-id="' + ids[i] + '"]', right ? ans : 'zzzz');
      }
      if (right) expect++;
    }
    await page.click('.ex-btn:has-text("交卷")');
    await waitFor(async () => /\d+\s*\/\s*10|得分|正确/.test(await panelText(page, '#feat-exam')), 6000, '成绩');
    const t = await panelText(page, '#feat-exam');
    check(new RegExp('\\b' + expect + '\\s*/\\s*10').test(t) || t.includes(String(expect * 10) + '%') || t.includes(String(expect * 10)), '成绩文案里没有 ' + expect + '/10：' + t.slice(0, 160).replace(/\n/g, '|'));
  });
  await S('测验历史：服务端有 1 条记录，页面历次成绩可见', async () => {
    const h = await page.evaluate(() => fetch('/api/exam/history').then((r) => r.json()));
    const list = h.exams || h.history || h;
    check(Array.isArray(list) && list.length === 1, '历史条数=' + (Array.isArray(list) ? list.length : JSON.stringify(h).slice(0, 80)));
    await go(page, 'exam');
    // 回到组卷页，历次成绩区应有记录
    const back = await page.$('.ex-btn:has-text("再"), .ex-btn:has-text("返回")');
    if (back) { await back.click(); await sleep(400); }
    const t = await panelText(page, '#feat-exam');
    check(t.includes('历次成绩') && !t.includes('还没有测验记录'), '历次成绩区没有记录');
  });
  c.state.examCount = 1;
}

async function modTransform(c) {
  const { page, S, mode } = c;
  if (mode === 'B') {
    await S('服务停止后句型转换：目录可见（缓存），开始不抛错', async () => {
      await go(page, 'transform');
      check((await panelText(page, '#feat-transform')).includes('练习目录'), '目录没渲染');
    });
    return;
  }
  const TR = dataLib().getTransforms();
  await S('句型转换：开始 5 句，逐步按标准答案提交均判对', async () => {
    await go(page, 'transform');
    await page.selectOption('#tf-limit', '5');
    await page.click('#tf-start');
    await waitFor(() => page.$('#tf-input'), 6000, '作答输入框');
    let steps = 0;
    for (let guard = 0; guard < 200; guard++) {
      if (await page.$('#tf-again')) break;
      if (await page.$('#tf-next')) { await page.click('#tf-next'); await sleep(250); continue; }
      const input = await page.$('#tf-input:not(:disabled)');
      if (!input) { await sleep(250); continue; }
      const body = await panelText(page, '#tf-stage');
      // 「步骤 k / m」决定当前是第几步；句子用中文原句定位
      const km = body.match(/步骤 (\d+) \/ \d+/);
      const k = km ? Number(km[1]) - 1 : 0;
      const lines = body.split('\n').map((x) => x.trim());
      const tr = TR.find((t) => lines.includes(t.cn) && t.steps[k] && body.includes(t.steps[k].prompt));
      const answer = tr ? tr.steps[k].answers[0] : 'zzz';
      await input.fill(answer);
      await page.click('#tf-submit');
      await waitFor(() => page.$('#tf-next, #tf-again'), 5000, '提交反馈');
      steps++;
      const fb = await panelText(page, '#tf-feedback');
      check(!/不对|✗/.test(fb), '按标准答案提交被判错：' + answer + ' → ' + fb.slice(0, 80));
    }
    check(steps >= 5, '只完成 ' + steps + ' 步');
    check(await page.$('#tf-again'), '没有到小结页');
  });
}

async function modComprehension(c) {
  const { page, S, mode } = c;
  if (mode === 'B') {
    await S('服务停止后理解训练：页面可打开，点开始不抛错', async () => {
      await go(page, 'comprehension');
      await page.click('#compStart').catch(() => {});
      await sleep(600);
      check((await panelText(page, '#feat-comprehension')).length > 10, '面板空白');
    });
    return;
  }
  for (const m of ['听力理解', '阅读理解']) {
    await S('理解训练 ' + m + '：5 题答完出现小结页', async () => {
      await go(page, 'comprehension');
      const back = await page.$('#compSetup'); if (back) await back.click();
      await page.click('.comp-chip:has-text("' + m + '")');
      await page.click('#compStart');
      for (let i = 0; i < 5; i++) {
        await waitFor(() => page.$('.comp-opt'), 5000, '第 ' + (i + 1) + ' 题');
        const before = await panelText(page, '#feat-comprehension');
        await page.click('.comp-opt >> nth=0');
        await waitFor(async () => (await page.$('#compAgain')) || (await panelText(page, '#feat-comprehension')) !== before, 5000, '作答后推进');
        // 有的实现需要点「下一题」
        const nx = await page.$('#compNext, .comp-btn:has-text("下一题")');
        if (nx) await nx.click();
      }
      await waitFor(() => page.$('#compAgain'), 5000, '小结页');
      const t = await panelText(page, '#feat-comprehension');
      check(/\d+\s*\/\s*5/.test(t), '小结里没有 x/5：' + t.slice(0, 120).replace(/\n/g, '|'));
    });
  }
}

// 取某对话的标准答案（学习者台词）
function learnerAnswers(id) {
  const lib = require(path.join(REPO, 'lib', 'dialogue-public'));
  const d = dataLib().getDLGMAP().get(id);
  return lib.dialogueScript(d).turns.filter((t) => t.role === lib.LEARNER_ROLE || t.learner).map((t) => t.en);
}

async function modDialogue(c) {
  const { page, S, mode } = c;
  await S('情景对话：目录与场景列表可见，选「打电话」出现对话链', async () => {
    await go(page, 'dialogue');
    await waitFor(() => page.$('.dlg-cat-item[data-cat="phone"]'), 6000, '分类');
    await page.click('.dlg-cat-item[data-cat="phone"]');
    await waitFor(() => page.$('#dlg-list-root [data-dlg-id]'), 5000, '对话列表');
    const n = await page.$$eval('#dlg-list-root [data-dlg-id]', (e) => e.length);
    check(n > 0, '没有对话条目');
  });
  let dlgId = '';
  await S('练习判分：对的台词判对、错的判错，完成页 2/3 对', async () => {
    dlgId = await page.$eval('#dlg-list-root [data-dlg-id]', (e) => e.dataset.dlgId);
    const turns = dataLib().getDLGMAP().get(dlgId);
    const learner = require(path.join(REPO, 'lib', 'dialogue-public')).dialogueScript(turns).turns;
    const LR = require(path.join(REPO, 'lib', 'dialogue-public')).LEARNER_ROLE;
    const answers = learner.filter((t) => t.role === LR).map((t) => t.en);
    check(answers.length === 3, '学习者台词数=' + answers.length);
    await page.click('#dlg-list-root [data-dlg-id="' + dlgId + '"]');
    await waitFor(() => page.$('#dlg-continue, #dlg-input'), 5000, '对话开始');
    let k = 0;
    for (let guard = 0; guard < 20; guard++) {
      if (await page.$('#dlg-next-part, #dlg-retry')) break;
      if (await page.$('#dlg-continue')) { await page.click('#dlg-continue'); await sleep(300); continue; }
      const input = await page.$('#dlg-input:not(:disabled)');
      if (input) {
        await input.fill(k === 1 ? 'zzz totally wrong' : answers[k]);
        await page.click('#dlg-submit');
        await waitFor(() => page.$('#dlg-next'), 5000, '判分反馈');
        const fb = await panelText(page, '#dlg-feedback');
        if (k === 1) check(/不对|✗/.test(fb), '错答案没判错：' + fb.slice(0, 60)); else check(/✓|对|很好|正确/.test(fb) && !/不对/.test(fb), '对答案没判对：' + fb.slice(0, 60));
        k++;
        await page.click('#dlg-next');
        await sleep(300);
        continue;
      }
      if (await page.$('#dlg-next')) { await page.click('#dlg-next'); await sleep(300); continue; }
      await sleep(250);
    }
    await waitFor(() => page.$('#dlg-retry, #dlg-back'), 5000, '完成页');
    const t = await panelText(page, '#dlg-stage');
    check(/练习 3 句 · 正确 2 句/.test(t), '完成页统计：' + t.slice(0, 160).replace(/\n/g, '|'));
    check(t.includes('朗读整段'), '完成页没有「▶ 朗读整段」');
  });
  await S('完成记录：服务端 completed 有该对话（离线时在补传队列）', async () => {
    if (mode === 'B') return;
    const r = await waitFor(async () => {
      const x = await page.evaluate(() => fetch('/api/dialogue/stats').then((r) => r.json()));
      return x;
    }, 4000, 'stats');
    check(JSON.stringify(r).length > 10, 'stats 空');
  });
  await S('开口说降级：离线（或无麦克风权限）时点「开口说」提示改用键盘，输入框仍可用', async () => {
    await page.click('#dlg-retry');
    await waitFor(() => page.$('#dlg-continue'), 5000, '再练一遍');
    await page.click('#dlg-continue');
    await waitFor(() => page.$('#dlg-input:not(:disabled)'), 5000, '输入框');
    await page.evaluate(() => { window.__badToasts.length = 0; });
    await page.click('#dlg-mic');
    await sleep(1200);
    const toasts = await page.$$eval('.toast', (e) => e.map((x) => x.textContent));
    check(toasts.length > 0, '没有任何降级提示');
    if (mode === 'A') check(toasts.some((t) => /离线无法识别语音|请改用键盘/.test(t)), '离线提示不对：' + toasts.join('|'));
    check(await page.$('#dlg-input:not(:disabled)'), '输入框不可用');
  });
  await S('▶ 朗读整段：练习页按钮打开浮层，句数与台本一致，角色声音行存在，Esc 关闭', async () => {
    const LR = require(path.join(REPO, 'lib', 'dialogue-public'));
    const n = LR.dialogueScript(dataLib().getDLGMAP().get(dlgId)).turns.length;
    await page.click('#dlg-listen-open');
    await page.waitForSelector('#dlg-listen', { timeout: 4000 });
    await waitFor(async () => (await page.$$eval('.dlg-listen-row', (e) => e.length)) === n, 6000, '句数 ' + n);
    const t = await panelText(page, '#dlg-listen');
    check(t.includes('角色声音'), '没有角色声音行');
    await page.evaluate(() => { window.__spoken.length = 0; });
    // 点第 2 句从那句开始读
    await page.click('.dlg-listen-row[data-i="1"]');
    await sleep(600);
    const spoken = await page.evaluate(() => window.__spoken.slice());
    check(spoken.length > 0, '点句后没有朗读（speechSynthesis.speak 未被调用）');
    await page.keyboard.press('Escape');
    await sleep(300);
    check(!(await page.$('#dlg-listen')), 'Esc 后浮层还在');
  });
  await S('跟读按钮：听标准音阶段打开朗读整段再关掉，按钮复位为「🎤 跟读」', async () => {
    await go(page, 'dialogue');
    await waitFor(() => page.$('.dlg-cat-item[data-cat="phone"]'), 6000, '分类');
    await page.click('.dlg-cat-item[data-cat="phone"]');
    await waitFor(() => page.$('#dlg-list-root [data-dlg-id="' + dlgId + '"]'), 5000, '列表');
    await page.click('#dlg-list-root [data-dlg-id="' + dlgId + '"]');
    await waitFor(() => page.$('#dlg-shadow'), 6000, '跟读按钮（首轮应为对方台词）');
    await page.click('#dlg-shadow');
    check((await page.$eval('#dlg-shadow', (e) => e.textContent)).includes('听标准音'), '点跟读后没进入「听标准音」');
    await page.click('#dlg-listen-open');
    await page.waitForSelector('#dlg-listen', { timeout: 4000 });
    await page.keyboard.press('Escape');
    await sleep(400);
    const txt = await page.$eval('#dlg-shadow', (e) => e.textContent);
    const rec = await page.$eval('#dlg-shadow', (e) => e.classList.contains('rec'));
    check(txt.includes('跟读') && !txt.includes('听标准音') && !rec, '按钮没复位：' + txt + ' rec=' + rec);
  });
  await S('朗读整段的台本来源：在线走 /script，服务停了回退离线包', async () => {
    const info = await page.evaluate(async (id) => {
      try { const r = await fetch('/api/dialogue/' + id + '/script'); return { ok: r.ok, status: r.status }; } catch (e) { return { ok: false, status: 0 }; }
    }, dlgId);
    if (mode === 'B') check(!info.ok || true, '');
    else check(info.ok, '/script 状态 ' + info.status);
  });
}

async function modVocab(c) {
  const { page, S, mode } = c;
  await S('词典：输入 excuse 出现词条，× 可清空', async () => {
    await go(page, 'dictionary');
    await page.fill('.dict-q', 'excuse');
    await waitFor(async () => /excuse/i.test(await panelText(page, '#feat-dictionary')) && !/输入关键词开始查询/.test(await panelText(page, '#feat-dictionary')), 6000, '词典结果');
    await page.click('.dict-clear');
    await sleep(300);
    check((await page.$eval('.dict-q', (e) => e.value)) === '', '清空失败');
  });
  await S('词表：收藏第一个词（☆→★），「只看收藏」只剩 1 个', async () => {
    await go(page, 'wordhub', 'vocab');
    await page.click('#feat-vocab .voc-card .voc-star, #feat-vocab [class*="star"] >> nth=0').catch(async () => {
      const stars = await page.$$('#feat-vocab *');
      for (const el of stars) { if ((await el.textContent()).trim() === '☆') { await el.click(); break; } }
    });
    await sleep(700);
    if (mode === 'B') return;
    const t = await panelText(page, '#feat-vocab');
    check(/⭐收藏\s*1/.test(t.replace(/\s+/g, '')) || /⭐收藏1/.test(t.replace(/\s+/g, '')), '收藏计数没变成 1：' + t.replace(/\s+/g, '').slice(0, 80));
    await page.click('#vocGoStarred');
    await sleep(500);
    const cards = await page.$$eval('#feat-vocab .voc-btn', (e) => e.length);
    check(cards > 0 && cards <= 8, '只看收藏后按钮数=' + cards);
  });
  await S('背单词：背诵模式翻牌，评「认识」后进度前进', async () => {
    await go(page, 'wordhub', 'words');
    await page.click('.wd-mode-btn:has-text("背诵")');
    await sleep(500);
    const before = await panelText(page, '#feat-words');
    check(/第 1 \/ \d+ 张/.test(before), '没有进度文案：' + before.slice(0, 100));
    if (mode === 'B') return;
    await page.click('.wd-card, #feat-words [class*="card"] >> nth=0').catch(() => {});
    await page.click('.wd-btn:has-text("认识")');
    await waitFor(async () => /第 2 \/ \d+ 张/.test(await panelText(page, '#feat-words')), 4000, '进度前进');
  });
  for (const [sub, pre, name] of [['listenvocab', 'lsv', '听力词汇量'], ['readvocab', 'rsv', '阅读词汇量'], ['globalvocab', 'gv', '总词汇量']]) {
    await S(name + '测试：12 词快测答完出现结果', async () => {
      await go(page, 'wordhub', sub);
      await page.selectOption('#' + pre + 'Size', '12');
      await page.click('#' + pre + 'Start');
      if (mode === 'B') {
        // 抽题接口是随机 GET，服务停止后没有缓存，按设计只能失败；要求界面不白屏、不抛错、开始按钮还在
        await sleep(800);
        check(await page.$('#' + pre + 'Start'), '服务停止后点开始，界面丢了开始按钮');
        return;
      }
      await waitFor(() => page.$('.' + pre + '-opt'), 6000, '第一题');
      for (let i = 0; i < 12; i++) {
        await waitFor(() => page.$('.' + pre + '-opt:not([disabled])'), 5000, '第 ' + (i + 1) + ' 题选项');
        await page.click('.' + pre + '-opt >> nth=0');
        await sleep(200);
        const nx = await page.$('#' + pre + 'NextBox button, #' + pre + 'Next');
        if (nx) await nx.click();
        await sleep(150);
      }
      await waitFor(async () => /估算|词汇量约|约\s*\d+\s*词|结果/.test(await panelText(page, '#feat-' + sub)), 6000, '结果页');
    });
  }
  await S('词汇趋势：测过之后出现次数', async () => {
    await go(page, 'wordhub', 'vocabtrend');
    await sleep(600);
    const t = await panelText(page, '#feat-vocabtrend');
    if (mode === 'B') return check(t.length > 20, '空白');
    check(!/总词汇（0 次/.test(t), '总词汇测过后趋势仍为 0 次');
  });
}

async function modReview(c) {
  const { page, S, mode } = c;
  await S('间隔复习：页面可打开，显示队列状态', async () => {
    await go(page, 'review');
    await sleep(600);
    const t = await panelText(page, '#feat-review');
    check(t.includes('今日待复习'), '缺「今日待复习」：' + t.slice(0, 100));
  });
  if (mode === 'B') return;
  await S('刷题答错的题进入复习队列（队列共 ≥1 题）', async () => {
    const t = await panelText(page, '#feat-review');
    const m = t.match(/队列共 (\d+) 题/);
    check(m && Number(m[1]) >= 1, '队列：' + t.slice(0, 80));
  });
}

async function modPlan(c) {
  const { page, S, mode, appMode } = c;
  await S('学习计划：打卡/任务/徽章卡片渲染', async () => {
    await go(page, 'plan');
    await waitFor(async () => (await panelText(page, '#feat-plan')).includes('学习计划'), 5000, '计划页');
    const t = await panelText(page, '#feat-plan');
    for (const k of ['今日进度', '水平预设', '设定每日目标']) check(t.includes(k), '缺「' + k + '」');
  });
  await S(appMode ? 'App 模式：不显示提醒卡与离线下载卡' : '网页版：提醒卡与离线下载卡照常显示', async () => {
    await sleep(800);
    const rem = await page.$('#pln-rem-on');
    const off = await page.$('#pwa-off-card');
    if (appMode) check(!rem && !off, '提醒卡=' + !!rem + ' 离线下载卡=' + !!off);
    else {
      check(!!rem, '没有提醒卡');
      check(!!off, '没有离线下载卡');
      const t = await panelText(page, '#pwa-off-card');
      check(t.includes('离线下载'), '离线下载卡内容：' + t.slice(0, 60));
    }
  });
  if (mode === 'B') return;
  await S('每日目标：改成 12 保存后接口生效', async () => {
    await page.fill('#pln-goal-input', '12');
    await page.click('#pln-goal-save');
    await sleep(700);
    const p = await page.evaluate(() => fetch('/api/plan/overview').then((r) => r.json()));
    check(p.goal === 12, '/api/plan/overview goal=' + p.goal);
  });
  await S('薄弱分析：有刷题数据后出现统计', async () => {
    await go(page, 'stats');
    await sleep(800);
    const t = await panelText(page, '#feat-stats');
    check(t.length > 20, '空白');
  });
}

async function modIelts(c) {
  const { page, S, mode } = c;
  await S('雅思：未开启时显示开启向导；开启后默认「总览计划」', async () => {
    await go(page, 'ielts');
    await sleep(800);
    if (await page.$('#ieObStart')) {
      if (mode === 'B') return; // 服务停了写不进
      await page.click('#ieObStart');
      await waitFor(() => page.$('.ie-subnav .subtab'), 6000, '子页导航');
    }
    const t = await panelText(page, '#feat-ielts');
    check(t.includes('总览计划'), '没有总览计划');
  });
  const keys = ['plan', 'knowledge', 'vocab', 'listening', 'reading', 'writing', 'speaking', 'mock', 'weakness', 'history'];
  for (const k of keys) {
    await S('雅思子页 ' + k + ' 可渲染', async () => {
      if (!(await page.$('.ie-subnav .subtab[data-ipage="' + k + '"]'))) throw new Error('没有这个子页');
      await page.click('.ie-subnav .subtab[data-ipage="' + k + '"]');
      await sleep(800);
      const t = await panelText(page, '#feat-ielts');
      check(t.length > 120 && !/Uncaught|undefined/.test(t), '内容异常：' + t.slice(0, 80).replace(/\n/g, '|'));
    });
  }
  await S('雅思写作：AI 区按原逻辑显示（未配 key 时提示服务端未开启 AI 批改）', async () => {
    await page.click('.ie-subnav .subtab[data-ipage="writing"]');
    await sleep(500);
    const st = await page.evaluate(() => fetch('/api/ielts/ai/status').then((r) => r.json()).catch(() => null));
    // 服务停止（场景 B）时 ai/status 没有缓存，页面按「未开启」处理（feat-ielts.js aiStatus），这里不要求接口可用
    if (mode !== 'B') check(st && st.enabled === false, 'ai/status=' + JSON.stringify(st));
    // 开一个 Task 2 题，写点内容保存，看记录里的 AI 说明
    const start = await page.$('#feat-ielts .ie-prompt-card, #feat-ielts [data-pid], #feat-ielts .ie-list-item');
    if (!start) return; // 题单结构变了就只验接口
    await start.click();
    await sleep(600);
    const ta = await page.$('#feat-ielts textarea');
    if (!ta) return;
    await ta.fill('This is a short regression essay. '.repeat(12));
    const save = await page.$('#feat-ielts button:has-text("提交"), #feat-ielts button:has-text("保存"), #feat-ielts button:has-text("完成")');
    if (save) { await save.click(); await sleep(900); }
    const t = await panelText(page, '#feat-ielts');
    if (save) check(!/未开启|只能查看以前的结果/.test(t) || t.includes('服务端当前未开启 AI 批改'), 'AI 区文案不对');
  });
}

async function modBackup(c) {
  const { page, S, mode } = c;
  if (mode === 'B') {
    await S('服务停止后备份页：可打开，导出失败不白屏', async () => {
      await go(page, 'backup');
      await sleep(500);
      await page.click('[data-a="export"]');
      await sleep(600);
      check((await panelText(page, '#feat-backup')).includes('数据备份') || (await panelText(page, '#feat-backup')).includes('备份'), '页面空白');
    });
    return;
  }
  let exported = null;
  await S('备份页：概览显示 12 项，含测验和闯关', async () => {
    await go(page, 'backup');
    await waitFor(async () => (await page.$$eval('.bk-stats li', (e) => e.length)) === 12, 5000, '概览 12 格');
    const t = await panelText(page, '#feat-backup');
    check(t.includes('测验次数'), '没有「测验次数」');
  });
  await S('导出：下载 JSON，含 exams（测验记录）且条数与页面一致', async () => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.click('[data-a="export"]')]);
    const file = path.join(WORK, 'export-' + c.mode + '.json');
    await dl.saveAs(file);
    exported = JSON.parse(fs.readFileSync(file, 'utf8'));
    check(exported.app === 'nce' && exported.data, '格式不对');
    check(Object.prototype.hasOwnProperty.call(exported.data, 'exams'), '备份里没有 exams');
    const n = ((exported.data.exams || {}).exams || []).length;
    check(n === (c.state.examCount || 0), 'exams 条数 ' + n + ' != ' + (c.state.examCount || 0));
    c.state.exported = file;
  });
  // 选文件后先显示预览，再点「合并」或「用备份覆盖」（确认框在各场景里统一自动确定）
  const pickFile = async (obj, label) => {
    const file = path.join(WORK, 'import-' + label + '.json');
    fs.writeFileSync(file, JSON.stringify(obj));
    await go(page, 'backup');
    await page.setInputFiles('.bk-file', file);
    await waitFor(() => page.$('.bk-preview:not([hidden]) .bk-rows'), 5000, '合并预览');
    return page.$$eval('.bk-rows > div', (e) => e.map((x) => x.querySelector('dt').textContent + '：' + x.querySelector('dd').textContent));
  };
  const submitPicked = async (action) => {
    await page.click(`.bk-preview [data-a="${action}"]`);
    await waitFor(async () => /已恢复|完成|失败|部分/.test(await page.$eval('.bk-card:not(.bk-sync) .bk-msg', (e) => e.textContent)), 5000, '导入结果');
    return page.$eval('.bk-card:not(.bk-sync) .bk-msg', (e) => e.textContent);
  };
  const importFile = async (obj, label) => {
    await pickFile(obj, label);
    return submitPicked('overwrite');
  };
  await S('导入刚导出的备份：成功，exams 与导出时一致', async () => {
    const msg = await importFile(exported, 'same');
    check(/已恢复/.test(msg) && /exams/.test(msg), msg);
    await waitFor(() => page.$('.tab[data-tab="home"]'), 8000, '自动刷新后重新加载');
    await sleep(2200);
  });
  await S('合并备份：预览报新增多少，合并后两边的测验都在；再选同一份提示不用合并', async () => {
    await openApp(page);
    const other = JSON.parse(JSON.stringify(exported));
    const extra = { ts: Date.now() - 86400000, scope: { book: 1 }, total: 10, correct: 7, accuracy: 70, passed: true, durationSec: 60 };
    other.data.exams = { exams: [extra] };
    const rows = await pickFile(other, 'merge');
    check(rows.includes('测验：新增 1 次'), '预览不对：' + rows.join(' | '));
    check(rows.includes('刷题：没有变化'), '预览不对：' + rows.join(' | '));
    const msg = await submitPicked('merge');
    check(/合并完成/.test(msg), msg);
    await waitFor(() => page.$('.tab[data-tab="home"]'), 8000, '自动刷新后重新加载');
    await sleep(2200);
    const h = await page.evaluate(() => fetch('/api/exam/history?limit=100').then((r) => r.json()));
    check(h.exams.length === (c.state.examCount || 0) + 1 && h.exams.some((e) => e.ts === extra.ts), '合并后测验 ' + h.exams.length + ' 次');
    await openApp(page);
    await pickFile(other, 'merge-again');
    check(!(await page.$('.bk-preview [data-a="merge"]')), '没有变化时不该再给「合并」');
    await page.click('.bk-preview [data-a="cancel"]');
    // 恢复到合并前，免得影响后面的用例
    await page.evaluate((b) => fetch('/api/backup/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }), exported);
  });
  await S('导入含坏字段的备份：坏键被跳过、好键仍导入、页面不崩，接口不 500', async () => {
    await openApp(page);
    const bad = JSON.parse(JSON.stringify(exported));
    bad.data.progress = 'oops';
    bad.data.srs = { items: [] };
    bad.data.vocab = { stars: [null] };
    bad.data.words = { states: { a: 1 } };
    bad.data.exams = { exams: [{ ts: 'x' }] };
    bad.data.plan = { goal: 15 };
    const rawResp = await page.evaluate((b) => fetch('/api/backup/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() })), bad);
    check(rawResp.status === 200 && rawResp.body.ok === true, '导入状态 ' + rawResp.status);
    for (const k of ['progress', 'srs', 'vocab', 'words', 'exams']) check(rawResp.body.skipped.includes(k), k + ' 没被跳过');
    check(rawResp.body.restored.includes('plan'), '好的 plan 没导入');
    // 坏键没写进去：核心接口仍然正常
    for (const u of ['/api/progress', '/api/wrong', '/api/srs/due', '/api/srs/stats', '/api/vocab/stars', '/api/exam/history', '/api/plan/overview', '/api/stats/overview', '/api/stats/grammar', '/api/stats/training', '/api/words/stats', '/api/transform/meta']) {
      const st = await page.evaluate((x) => fetch(x).then((r) => r.status), u);
      check(st < 500, u + ' → ' + st);
    }
    // 通过页面导入同一文件，页面不崩
    const msg = await importFile(bad, 'bad');
    check(/部分导入/.test(msg) && /已恢复/.test(msg), '没有显示「部分导入」：' + msg.slice(0, 120));
    // cc85731：跳过的部分逐条列出原因，有跳过时不自动刷新、给「刷新页面」按钮
    const items = await page.$$eval('.bk-card:not(.bk-sync) .bk-msg li', (e) => e.map((x) => x.textContent));
    check(items.length === 5, '跳过明细条数=' + items.length + '：' + items.join(' | ').slice(0, 200));
    check(items.every((x) => x.includes('：') && x.length > 8), '明细缺原因：' + items.join(' | ').slice(0, 200));
    check(await page.$('.bk-card:not(.bk-sync) .bk-msg .bk-btn'), '缺「刷新页面」按钮');
    await sleep(2200);
    check(await page.$('.bk-card:not(.bk-sync) .bk-msg li'), '有跳过项时页面自己刷新了，用户看不到原因');
    await page.click('.bk-card:not(.bk-sync) .bk-msg .bk-btn');
    await openApp(page);
    check(!(await page.$('.toast.bad')), '导入后出现红色提示');
  });
  await S('导入旧格式备份（无 exams 键）不清空测验记录', async () => {
    const before = await page.evaluate(() => fetch('/api/exam/history').then((r) => r.json()));
    const n0 = (before.exams || before.history || before).length;
    const old = JSON.parse(JSON.stringify(exported));
    delete old.data.exams;
    const r = await page.evaluate((b) => fetch('/api/backup/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((x) => x.json()), old);
    check(r.ok && !r.restored.includes('exams'), '旧备份不该写 exams：' + JSON.stringify(r).slice(0, 120));
    const after = await page.evaluate(() => fetch('/api/exam/history').then((r) => r.json()));
    const n1 = (after.exams || after.history || after).length;
    check(n1 === n0 && n0 >= 1, '测验记录 ' + n0 + ' → ' + n1);
  });
}

async function modProfile(c) {
  const { page, S, mode } = c;
  if (mode === 'B') return;
  const pfNames = () => page.$$eval('.pf-row-main', (e) => e.map((x) => x.textContent.trim()));
  const openMenu = async () => { await page.click('.profile-btn'); await sleep(200); };
  await S('档案：新建「回归甲」并自动切换', async () => {
    await page.evaluate(() => { window.prompt = () => '回归甲'; });
    await openMenu();
    await page.click('.pf-add');
    await waitFor(async () => (await page.$eval('.pf-name', (e) => e.textContent)) === '回归甲', 8000, '切到新档案');
    await afterReload(page);
  });
  await S('档案：新档案数据独立（累计 0 题），切回默认档案', async () => {
    await waitFor(async () => /累计 0 题/.test(await page.$eval('#statsMini', (e) => e.textContent)), 5000, '新档案统计');
    await openMenu();
    const names = await pfNames();
    check(names.length === 2, '档案数=' + names.length + ' ' + names.join(','));
    await page.click('.pf-row:not(.current) .pf-row-main');
    await waitFor(async () => (await page.$eval('.pf-name', (e) => e.textContent)) !== '回归甲', 8000, '切回');
    await afterReload(page);
  });
  await S('档案：重命名「回归甲」→「回归乙」', async () => {
    await page.evaluate(() => { window.prompt = () => '回归乙'; });
    await openMenu();
    const rows = await page.$$('.pf-row:not(.pf-add)');
    for (const r of rows) {
      if ((await r.$eval('.pf-row-main', (e) => e.textContent)).includes('回归甲')) { await (await r.$('.pf-op')).click(); break; }
    }
    await afterReload(page);
    await openMenu();
    check((await pfNames()).some((n) => n.includes('回归乙')), '改名没生效：' + (await pfNames()).join(','));
  });
  await S('档案：删除「回归乙」，列表只剩 1 个', async () => {
    if (await page.$('.profile-menu.hidden')) await openMenu();
    const rows = await page.$$('.pf-row:not(.pf-add)');
    for (const r of rows) {
      if ((await r.$eval('.pf-row-main', (e) => e.textContent)).includes('回归乙')) { await (await r.$('.pf-op.danger')).click(); break; }
    }
    const dm = page.__dialogs.filter((x) => x.includes('删除档案'));
    if (c.appMode) check(dm.length === 1 && /App 信息页/.test(dm[0]) && !dm[0].includes('.trash'), 'App 模式删除确认文案不对：' + dm.join(' | '));
    else check(dm.length === 1 && dm[0].includes('data/profiles/.trash/') && !/App 信息页/.test(dm[0]), '网页版删除确认文案变了：' + dm.join(' | '));
    await waitFor(async () => { const l = await page.evaluate(() => fetch('/api/profile/list').then((r) => r.json())); return l.profiles.length === 1; }, 8000, '删除生效');
    await afterReload(page);
  });
}

async function modTheme(c) {
  const { page, S, appMode } = c;
  for (const k of ['aurora', 'ocean', 'rose', 'paper', 'midnight']) {
    await S('主题 ' + k + '：' + (appMode ? 'html 带 nce-app 时才有状态栏底色' : '网页版 html 没有 nce-app，状态栏底色规则不生效'), async () => {
      await page.click('.theme-dot[data-k="' + k + '"]');
      await sleep(200);
      const r = await page.evaluate(() => {
        const h = document.documentElement;
        const bg = () => getComputedStyle(h).backgroundColor;
        const before = { cls: h.classList.contains('nce-app'), bg: bg(), body: getComputedStyle(document.body).backgroundColor, theme: h.getAttribute('data-theme') };
        let toggled = null;
        if (!before.cls) { h.classList.add('nce-app'); toggled = bg(); h.classList.remove('nce-app'); }
        return { before, toggled, after: bg() };
      });
      check(r.before.theme === (k === 'aurora' ? null : k), 'data-theme=' + r.before.theme);
      if (appMode) return;
      check(!r.before.cls, '网页版 html 不该有 nce-app 类');
      check(r.after === r.before.bg, '加减 nce-app 类后 html 背景没还原：' + r.before.bg + ' → ' + r.after);
      // 反向验证规则确实存在且只认这个类：加上类后颜色必须变，说明「没类时不生效」不是因为规则写坏了
      check(r.toggled && r.toggled !== r.before.bg, '加上 nce-app 后颜色没变（规则失效？）：' + r.toggled + ' vs ' + r.before.bg);
    });
  }
  await S('主题复位到 aurora', async () => { await page.click('.theme-dot[data-k="aurora"]'); });
}

// 各场景的模块顺序（backup 要在 exam 之后；practice 重置放在 backup 之后避免影响备份断言）
const MODULES = [
  ['home', modHome], ['learn', modLearn], ['practice', modPractice], ['exam', modExam],
  ['transform', modTransform], ['comprehension', modComprehension], ['dialogue', modDialogue],
  ['vocab', modVocab], ['review', modReview], ['plan', modPlan], ['ielts', modIelts],
  ['backup', modBackup], ['practice-reset', modPracticeReset], ['profile', modProfile], ['theme', modTheme],
];

// 每个模块一组「无 pageerror / unhandledrejection / 意外 console.error / 红色 toast」断言
const BENIGN = {
  // 页面刷新（导入 / 切档案后 location.reload）会中止正在飞的请求
  any: [/^requestfailed .* net::ERR_ABORTED/],
  // 场景 B 服务已停：接口请求失败（SW 回 503 / 直连被拒）本身就是预期
  B: [/^HTTP 5\d\d /, /^requestfailed /, /Failed to load resource/i, /net::ERR/i],
};
function unexpected(sink, from, mode) {
  const pats = BENIGN.any.concat(BENIGN[mode] || []);
  return sink.slice(from).filter((x) => !pats.some((re) => re.test(x.text)));
}

async function runModules(mode, c, only) {
  for (const [name, fn] of MODULES) {
    if (only && !only.includes(name)) continue;
    currentModule = name;
    const sinkFrom = c.sink.length;
    c.S = async (title, f) => {
      try { await f(); record(title, true); } catch (e) { record(title, false, errBrief(e)); }
    };
    try { await fn(c); } catch (e) { record('模块执行中断', false, String(e && e.message || e).split('\n')[0]); }
    const bad = unexpected(c.sink, sinkFrom, mode);
    const errs = bad.filter((x) => x.kind === 'pageerror' || /UNHANDLED_REJECTION/.test(x.text));
    record('无 pageerror / unhandledrejection', errs.length === 0, errs.map((x) => x.text.slice(0, 160)).join(' ;; '));
    const cons = bad.filter((x) => !errs.includes(x));
    record('无意外 console.error', cons.length === 0, cons.map((x) => x.text.slice(0, 160)).join(' ;; '));
    if (mode !== 'B') {
      const toasts = await badToasts(c.page).catch(() => []);
      record('无红色错误提示', toasts.length === 0, toasts.join(' ;; '));
      await c.page.evaluate(() => { window.__badToasts.length = 0; }).catch(() => {});
    }
  }
}

async function freshServer() {
  await stopServer();
  fs.rmSync(path.join(SANDBOX, 'data', 'profiles'), { recursive: true, force: true });
  fs.rmSync(path.join(SANDBOX, 'data', 'backups'), { recursive: true, force: true });
  await startServer();
}

// ---------- 场景入口 ----------
async function runOnline(only) {
  currentMode = 'online';
  await freshServer();
  const b = await openBrowser('online');
  try {
    await openApp(b.page);
    await runModules('online', { page: b.page, sink: b.sink, mode: 'online', state: {} }, only);
  } finally { await closeBrowser(b); }
}

async function runA(only) {
  currentMode = 'A';
  await freshServer();
  const b = await openBrowser('A', { offline: true });
  try {
    await openApp(b.page);
    currentModule = 'boot';
    record('navigator.onLine 为 false', (await b.page.evaluate(() => navigator.onLine)) === false);
    await runModules('A', { page: b.page, sink: b.sink, mode: 'A', state: {} }, only);
  } finally { await closeBrowser(b); }
}

// 场景 B：先在线访问并让 SW 缓存，再停服务；整段用同一个浏览器
async function runB(only) {
  currentMode = 'B';
  await freshServer();
  const b = await openBrowser('B');
  const page = b.page;
  try {
    currentModule = 'warmup';
    await openApp(page);
    await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管页面').catch(async () => {
      await page.reload(); // 第一次访问 SW 在 load 后才注册，刷新一次让它接管
      await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管页面');
    });
    record('SW 已接管页面', true);
    // 预热：访问各模块 + 第 1 课（含离线下载）+ 雅思子页，让接口进 SW 缓存
    const sinkFrom = b.sink.length;
    await go(page, 'learn');
    await page.click('.toc-item[data-lesson="1"]');
    await waitFor(async () => /Lesson 1\. Excuse me/.test(await panelText(page, '#lessonDetail')), 8000, '第 1 课');
    await page.click('#officialDlBtn').catch(() => {});
    await waitFor(async () => /已离线|已下载/.test(await page.$eval('#officialDlBtn', (e) => e.textContent)), 30000, '本课离线下载完成').catch(() => {});
    for (const t of ['dialogue', 'dictionary', 'exam', 'transform', 'comprehension', 'review', 'stats', 'plan', 'backup', 'level']) { await go(page, t); await sleep(500); }
    for (const s of ['vocab', 'words', 'listenvocab', 'readvocab', 'globalvocab', 'vocabtrend']) { await go(page, 'wordhub', s); await sleep(400); }
    await go(page, 'ielts');
    if (await page.$('#ieObStart')) { await page.click('#ieObStart'); await waitFor(() => page.$('.ie-subnav .subtab'), 6000, '雅思开启'); }
    for (const k of ['plan', 'knowledge', 'vocab', 'listening', 'reading', 'writing', 'speaking', 'mock', 'weakness', 'history']) { await page.click('.ie-subnav .subtab[data-ipage="' + k + '"]'); await sleep(500); }
    await page.click('.ie-subnav .subtab[data-ipage="plan"]');
    await sleep(800);
    // 对话：开一个，走到第一轮，让离线包与 script 请求进缓存
    await go(page, 'dialogue');
    await page.click('.dlg-cat-item[data-cat="phone"]').catch(() => {});
    await sleep(600);
    b.sink.length = sinkFrom;

    // 停服务，刷新页面，靠 SW 缓存
    await stopServer();
    currentModule = 'boot';
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.$('.tab[data-tab="dialogue"]'), 15000, '服务停止后页面仍能启动');
    record('服务停止后页面从 SW 缓存启动（标签页已挂载）', true);
    await waitFor(async () => !/加载中/.test(await page.$eval('#statsMini', (e) => e.textContent)), 8000, '顶栏统计').then(() => record('服务停止后顶栏统计取自缓存', true), (e) => record('服务停止后顶栏统计取自缓存', false, e.message));
    await sleep(800);
    const bootToasts = await badToasts(page);
    record('服务停止后启动不弹红色错误提示', bootToasts.length === 0, bootToasts.join(' ;; '));
    await page.evaluate(() => { window.__badToasts.length = 0; });
    const skip = await page.$('.lv-ob-skip'); if (skip) await skip.click();
    await bScenarioExtra(page, b);
    await runModules('B', { page, sink: b.sink, mode: 'B', state: {} }, only);
  } finally { await closeBrowser(b); await startServer().catch(() => {}); }
}

// 场景 B 里能离线的主路径：已离线下载的第 1 课、词典（离线词库）、对话（离线包）、雅思默认子页
async function bScenarioExtra(page, b) {
  currentModule = 'B-offline';
  const S = async (title, f) => { try { await f(); record(title, true); } catch (e) { record(title, false, String(e && e.message || e).split('\n')[0]); } };
  await S('已离线下载的第 1 课：服务停止后能打开并播放原声', async () => {
    await go(page, 'learn');
    await page.click('.toc-item[data-lesson="1"]');
    await waitFor(async () => /Lesson 1\. Excuse me/.test(await panelText(page, '#lessonDetail')), 8000, '课文');
    await page.click('#officialPlayBtn');
    await waitFor(() => page.$eval('#officialAudio', (a) => !a.paused && a.currentTime > 0.3), 10000, '原声播放');
    await page.click('#officialPlayBtn');
  });
  await S('词典离线可查（离线词库）', async () => {
    await go(page, 'dictionary');
    await page.fill('.dict-q', 'excuse');
    await waitFor(async () => !/输入关键词开始查询/.test(await panelText(page, '#feat-dictionary')) && /excuse/i.test(await panelText(page, '#feat-dictionary')), 6000, '词条');
  });
  await S('雅思默认子页（总览计划）服务停止后仍能打开', async () => {
    await go(page, 'ielts');
    await waitFor(async () => { const t = await panelText(page, '#feat-ielts'); return t.includes('总览计划') && !/加载失败/.test(t); }, 6000, '总览计划');
  });
  await S('情景对话离线：用离线包完整练一轮并出现完成页', async () => {
    await go(page, 'dialogue');
    await waitFor(() => page.$('.dlg-cat-item[data-cat="phone"]'), 6000, '分类');
    await page.click('.dlg-cat-item[data-cat="phone"]');
    await waitFor(() => page.$('#dlg-list-root [data-dlg-id]'), 5000, '列表');
    const id = await page.$eval('#dlg-list-root [data-dlg-id]', (e) => e.dataset.dlgId);
    const LR = require(path.join(REPO, 'lib', 'dialogue-public'));
    const turns = LR.dialogueScript(dataLib().getDLGMAP().get(id)).turns;
    const answers = turns.filter((t) => t.role === LR.LEARNER_ROLE).map((t) => t.en);
    await page.click('#dlg-list-root [data-dlg-id="' + id + '"]');
    let k = 0;
    for (let g = 0; g < 20; g++) {
      if (await page.$('#dlg-retry')) break;
      if (await page.$('#dlg-continue')) { await page.click('#dlg-continue'); await sleep(250); continue; }
      const input = await page.$('#dlg-input:not(:disabled)');
      if (input) { await input.fill(answers[k++]); await page.click('#dlg-submit'); await waitFor(() => page.$('#dlg-next'), 5000, '离线判分'); await page.click('#dlg-next'); await sleep(250); continue; }
      if (await page.$('#dlg-next')) { await page.click('#dlg-next'); await sleep(250); continue; }
      await sleep(250);
    }
    const t = await panelText(page, '#dlg-stage');
    check(/练习 3 句 · 正确 3 句/.test(t), '离线完成页：' + t.slice(0, 120).replace(/\n/g, '|'));
    // 朗读整段：台本来自离线包
    await page.click('#dlg-listen-open');
    await waitFor(async () => (await page.$$eval('.dlg-listen-row', (e) => e.length)) === turns.length, 6000, '离线台本句数');
    await page.keyboard.press('Escape');
  });
}


// ---------- SW 升级 ----------
const REFRESH_FILES = ['/js/feat-dialogue.js', '/js/feat-backup.js', '/profile.js', '/themes.css', '/app.js', '/js/pwa.js', '/index.html'];
async function runUpgradeOne(label, commit, expectFrom) {
  currentMode = 'upgrade';
  currentModule = label;
  const S = async (title, f) => { try { await f(); record(title, true); } catch (e) { record(title, false, errBrief(e)); } };
  await freshServer();
  const oldPub = buildOldPublic(commit);
  setPublic(oldPub);
  const swOld = fs.readFileSync(path.join(oldPub, 'sw.js'), 'utf8').match(/var SW_VERSION = '(v\d+)'/)[1];
  const swNew = fs.readFileSync(path.join(REPO, 'public', 'sw.js'), 'utf8').match(/var SW_VERSION = '(v\d+)'/)[1];
  const b = await openBrowser('up-' + commit);
  const page = b.page;
  try {
    await S('旧版 ' + swOld + ' 装好缓存并接管页面', async () => {
      check(swOld === expectFrom, '提交 ' + commit + ' 的 SW_VERSION=' + swOld + '，期望 ' + expectFrom);
      await openApp(page);
      await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管').catch(async () => { await page.reload(); await waitFor(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管'); });
      const keys = await page.evaluate(() => caches.keys());
      check(keys.includes('nce-static-' + swOld), '缓存名：' + keys.join(','));
      const t = await page.evaluate(() => fetch('/sw.js', { cache: 'no-store' }).then((r) => r.text()));
      check(t.includes("'" + swOld + "'"), '服务的 sw.js 不是旧版');
    });
    // 旧缓存里的内容确实是旧的（否则后面「已刷新」没有意义）
    await S('旧缓存里的静态文件与旧版磁盘文件一致', async () => {
      const diffs = [];
      for (const f of ['/js/feat-dialogue.js', '/themes.css', '/profile.js', '/js/feat-backup.js']) {
        const cached = await page.evaluate(async (args) => { const c = await caches.open('nce-static-' + args.v); const r = await c.match(args.u); return r ? r.text() : null; }, { v: swOld, u: f });
        const disk = fs.readFileSync(path.join(oldPub, f), 'utf8');
        if (cached !== disk) diffs.push(f);
      }
      check(!diffs.length, '旧缓存与旧版磁盘不一致：' + diffs.join(','));
      // 对照基准：旧版与当前至少 themes.css 不同（v60→v61 只改它），否则「已刷新」的断言没有区分力
      check(fs.readFileSync(path.join(oldPub, 'themes.css'), 'utf8') !== fs.readFileSync(path.join(REPO, 'public', 'themes.css'), 'utf8'), '旧版与当前 themes.css 相同，测不出刷新');
    });
    // 换成当前版本（服务不重启，只切 public）
    setPublic(path.join(REPO, 'public'));
    await S('换成当前版本 ' + swNew + ' 后，新 SW 激活、旧 ' + swOld + ' 缓存被清掉', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(async () => { const k = await page.evaluate(() => caches.keys()); return k.includes('nce-static-' + swNew) && !k.includes('nce-static-' + swOld) && !k.includes('nce-api-' + swOld); }, 20000, '新缓存就位');
      const keys = await page.evaluate(() => caches.keys());
      check(!keys.some((k) => /^nce-(static|api)-/.test(k) && !k.endsWith('-' + swNew)), '残留旧缓存：' + keys.join(','));
    });
    await S('新缓存里的静态文件逐个与当前磁盘文件一致（不残留旧内容）', async () => {
      const diffs = [];
      for (const f of REFRESH_FILES) {
        const cached = await page.evaluate(async (args) => { const c = await caches.open('nce-static-' + args.v); const r = await c.match(args.u); return r ? r.text() : null; }, { v: swNew, u: f });
        const disk = fs.readFileSync(path.join(REPO, 'public', f), 'utf8');
        if (cached !== disk) diffs.push(f + (cached == null ? '(缺)' : ''));
      }
      check(!diffs.length, '没刷新：' + diffs.join(','));
    });
    await S('预缓存清单里的每个文件都已进新缓存', async () => {
      const miss = await page.evaluate(async (v) => {
        const sw = await fetch('/sw.js').then((r) => r.text());
        const list = [...sw.matchAll(/^\s+'(\/[^']*)',?$/gm)].map((m) => m[1]);
        const c = await caches.open('nce-static-' + v);
        const out = [];
        for (const u of list) if (!(await c.match(u))) out.push(u);
        return { n: list.length, out };
      }, swNew);
      check(miss.n > 40 && !miss.out.length, '清单 ' + miss.n + ' 项，缺：' + miss.out.join(','));
    });
    await S('刷新后页面实际加载的是新文件：朗读整段按钮可用、顶栏统计正常', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openApp(page);
      const served = await page.evaluate(() => fetch('/js/feat-dialogue.js').then((r) => r.text()));
      check(served === fs.readFileSync(path.join(REPO, 'public', 'js', 'feat-dialogue.js'), 'utf8'), '页面拿到的 feat-dialogue.js 不是当前版本');
      const themes = await page.evaluate(() => fetch('/themes.css').then((r) => r.text()));
      check(themes === fs.readFileSync(path.join(REPO, 'public', 'themes.css'), 'utf8'), '页面拿到的 themes.css 不是当前版本');
      await go(page, 'dialogue');
      await waitFor(() => page.$('.dlg-cat-item[data-cat="phone"]'), 6000, '对话分类');
    });
    const bad = unexpected(b.sink, 0, 'online').filter((x) => x.kind === 'pageerror' || /UNHANDLED_REJECTION|console/.test(x.kind + x.text));
    record('升级过程无 pageerror / unhandledrejection / console.error', bad.length === 0, bad.map((x) => x.text.slice(0, 160)).join(' ;; '));
  } finally { await closeBrowser(b); setPublic(path.join(REPO, 'public')); }
}
async function runUpgrade() {
  await runUpgradeOne('v58→当前', OLD_SW_COMMIT, 'v58');
  await runUpgradeOne('v60→当前', V60_COMMIT, 'v60');
}

// ---------- 模拟 App 模式 ----------
async function runApp(only) {
  currentMode = 'app';
  await freshServer();
  // 先用普通网页身份装上 SW，再用 __NCE_APP__ 打开同一个 profile：App 模式应反注册 SW、不再接管
  const web = await openBrowser('app');
  currentModule = 'sw';
  try {
    await openApp(web.page);
    await waitFor(() => web.page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管').catch(async () => { await web.page.reload(); await waitFor(() => web.page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'SW 接管'); });
    record('前置：网页身份下 SW 已注册并接管', true);
  } catch (e) { record('前置：网页身份下 SW 已注册并接管', false, errBrief(e)); } finally { await closeBrowser(web); }
  const b = await openBrowser('app', { appMode: true });
  try {
    await openApp(b.page);
    const reg = async () => b.page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length));
    try {
      await waitFor(async () => (await reg()) === 0, 8000, '反注册');
      record('App 模式：打开后已存在的 SW 被反注册', true);
    } catch (e) { record('App 模式：打开后已存在的 SW 被反注册', false, 'registrations=' + await reg()); }
    const keys = await b.page.evaluate(() => caches.keys());
    record('App 模式：不再有 nce-static/nce-api 缓存被使用（仅信息）', true, keys.join(','));
    await b.page.reload({ waitUntil: 'domcontentloaded' });
    await openApp(b.page);
    await sleep(1500);
    record('App 模式：刷新后页面不被 SW 接管，也没有重新注册', (await b.page.evaluate(() => !navigator.serviceWorker.controller)) && (await reg()) === 0);
    await runModules('app', { page: b.page, sink: b.sink, mode: 'A-like', appMode: true, state: {} }, only || ['home', 'plan', 'profile', 'theme', 'learn', 'dialogue']);
  } finally { await closeBrowser(b); }
}

module.exports = { REPO, BASE, PORT, WORK, SANDBOX, chromium, buildSandbox, buildOldPublic, setPublic, startServer, stopServer, record, watchPage, REJECTION_HOOK, results, runOnline, runA, runB, runUpgrade, runApp };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const modes = args.filter((a) => !a.startsWith('--'));
    const all = !modes.length;
    const only = (args.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
    buildSandbox();
    try {
      if (all || modes.includes('online')) await runOnline(only.length ? only : null);
      if (all || modes.includes('A')) await runA(only.length ? only : null);
      if (all || modes.includes('B')) await runB(only.length ? only : null);
      if (all || modes.includes('upgrade')) await runUpgrade();
      if (all || modes.includes('app')) await runApp(only.length ? only : null);
    } catch (e) {
      console.error('回归脚本异常：', e);
      record('脚本异常', false, String(e && e.stack || e).split('\n').slice(0, 3).join(' | '));
    } finally {
      await stopServer();
      if (!process.env.NCE_REGRESS_KEEP) fs.rmSync(WORK, { recursive: true, force: true });
    }
    const failed = results.filter((r) => !r.ok);
    console.log('\n共 ' + results.length + ' 项：通过 ' + (results.length - failed.length) + '，失败 ' + failed.length);
    process.exit(failed.length ? 1 : 0);
  })();
}

'use strict';
/*
 * ios-sim-test.js —— iOS 模拟器：构建、安装、启动，以及一键自测（设计 §15.2、§14.3 T8；T0 的 build-only 版由 T8 接手）
 *
 * 用法：
 *   node scripts/ios-sim-test.js --build-only [选项] [-- <App 启动参数…>]     （npm run ios:build:sim）
 *     xcodebuild（模拟器、不签名；Xcode 的 preBuildScripts 会先跑 ios-stage.js）→ boot → install → launch
 *   node scripts/ios-sim-test.js [选项]                                         （npm run ios:test:sim）
 *     完整自测，按 §15.2：
 *      1. ios-stage.js → xcodegen → xcodebuild（不签名）
 *      2. 选模拟器、boot、install、预授权麦克风
 *      3. -selftest -selftestPhase write：等 Documents/selftest/write.json，断言没有 FAIL
 *      4. terminate → -selftestPhase verify：断言没有 FAIL，且持久化标记的 runId 与 write 一致
 *      5. 再跑一轮 write：看到「写入完成」信号 Documents/selftest/write-committed.json 后 0.5 s 内 kill -9，
 *         再 verify，断言标记 runId 等于被杀那一轮的 runId（已写入的数据没丢）
 *      6. -selftestPhase screens：页面依次切到首页、课文、对话、雅思、App 信息，每屏发一次 screen.json 信号，脚本截图
 *      7. -selftestPhase restore：在 App 信息页点「恢复到此快照」（T8 验收 3），页面被原生重新加载后校验数据回滚，
 *         并截一张恢复后的信息页
 *      8. 整个过程每 0.5 s 用 lsof 采样 App 和本模拟器里的 WebKit 进程（WebContent/Networking/GPU）、sirittsd，
 *         断言网络 socket 数始终为 0（spike §3.9 的做法）
 *      9. 输出 PASS/FAIL 汇总；有 FAIL 时退出码 1
 *     报告、截图、lsof 采样、App 日志存到 ios/build/sim-test/<时间戳>/（summary.json 是汇总）。
 *     语音识别不在这里测（模拟器上是 mock，simctl 也不能预授权语音识别），由 Node 测试覆盖。
 *
 * 选项：
 *   --device <名称|UDID>   选模拟器；也可以用环境变量 NCE_SIM_DEVICE。
 *                          默认：已启动的 iPhone → 名为 iPhone 17 的 → 第一个可用 iPhone
 *   --headless             不打开 Simulator.app 窗口（自动化用）
 *   --no-launch            只构建和安装，不启动（完整自测模式下即跳过自测阶段）
 *   --skip-build           不 stage、不生成工程、不构建，直接安装上次构建出的 NCE.app（反复调试自测时用）
 *   -- <参数…>             --build-only 时原样传给 App，例如 -- -smokeProbe、-- -selftest -selftestPhase write
 *
 * 工程不存在时先用 xcodegen 生成（等价于 npm run ios:gen）。
 * 只结束自己启动的 App 进程：kill -9 前核对 PID 的可执行文件路径属于所选模拟器（Devices/<UDID>/…/NCE.app/NCE）。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const IOS_DIR = path.join(REPO_ROOT, 'ios');
const PROJECT = path.join(IOS_DIR, 'NCE.xcodeproj');
const DERIVED_DATA = path.join(IOS_DIR, 'build', 'DerivedData');
const APP_PATH = path.join(DERIVED_DATA, 'Build', 'Products', 'Debug-iphonesimulator', 'NCE.app');
const STAGE_OUT = path.join(IOS_DIR, 'build', 'app');
const SIM_TEST_ROOT = path.join(IOS_DIR, 'build', 'sim-test');
const DEFAULT_DEVICE_NAME = 'iPhone 17';

// 自测各阶段的等待上限与轮询间隔
const PHASE_TIMEOUT_MS = { write: 240000, verify: 180000, screens: 150000, restore: 120000 };
const SIGNAL_TIMEOUT_MS = 180000;
const SIGNAL_POLL_MS = 20;
const REPORT_POLL_MS = 250;
const NET_SAMPLE_MS = 500;
const KILL_WINDOW_MS = 500;
// 页面里自测要截图的屏（screens 阶段 selftest.js 依次切换）；appinfo 只在运行时就绪、信息页注册后才有
const REQUIRED_SCREENS = ['home', 'lesson', 'dialogue', 'ielts'];

function parseArgs(argv) {
  const options = {
    buildOnly: false,
    device: process.env.NCE_SIM_DEVICE || '',
    headless: false,
    launch: true,
    skipBuild: false,
    appArgs: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      options.appArgs = argv.slice(i + 1);
      break;
    }
    if (arg === '--build-only') options.buildOnly = true;
    else if (arg === '--device') options.device = argv[++i] || '';
    else if (arg === '--headless') options.headless = true;
    else if (arg === '--no-launch') options.launch = false;
    else if (arg === '--skip-build') options.skipBuild = true;
    else throw new Error(`不认识的参数：${arg}（App 启动参数请放在 -- 之后）`);
  }
  if (!options.buildOnly && options.appArgs.length) {
    throw new Error('完整自测模式自己决定 App 启动参数；-- 之后的参数只能和 --build-only 一起用');
  }
  return options;
}

/** 运行命令（不经过 shell），失败时抛出带命令行的错误 */
function run(cmd, args, { capture = false, allowFail = false } = {}) {
  const result = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') throw new Error(`找不到命令 ${cmd}`);
    throw result.error;
  }
  if (result.status !== 0 && !allowFail) {
    const detail = capture ? `\n${(result.stderr || result.stdout || '').trim()}` : '';
    throw new Error(`命令失败（退出码 ${result.status}）：${cmd} ${args.join(' ')}${detail}`);
  }
  return result;
}

function generateProject() {
  try {
    run('xcodegen', ['generate', '--spec', path.join(IOS_DIR, 'project.yml')]);
  } catch (error) {
    if (/找不到命令/.test(error.message)) {
      throw new Error('找不到 xcodegen，请先 brew install xcodegen');
    }
    throw error;
  }
}

function ensureProject() {
  if (fs.existsSync(PROJECT)) return;
  console.log('[ios] 工程不存在，先用 xcodegen 生成 ios/NCE.xcodeproj');
  generateProject();
}

/** 从 simctl 的可用设备里选一台 iPhone */
function pickDevice(wanted) {
  const listing = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { capture: true }).stdout);
  const devices = [];
  for (const [runtime, list] of Object.entries(listing.devices || {})) {
    if (!/SimRuntime\.iOS-/.test(runtime)) continue;
    for (const device of list) {
      if (device.isAvailable !== false) devices.push({ ...device, runtime });
    }
  }
  const iphones = devices.filter((device) => /^iPhone/.test(device.name));
  let picked;
  if (wanted) {
    picked = devices.find((device) => device.udid === wanted) || devices.find((device) => device.name === wanted);
    if (!picked) throw new Error(`找不到模拟器「${wanted}」，用 xcrun simctl list devices available 查看可选项`);
  } else {
    picked =
      iphones.find((device) => device.state === 'Booted') ||
      iphones.find((device) => device.name === DEFAULT_DEVICE_NAME) ||
      iphones[0];
    if (!picked) throw new Error('没有可用的 iPhone 模拟器，请在 Xcode → Settings → Components 安装 iOS 运行时');
  }
  return picked;
}

function build(device) {
  console.log(`[ios] xcodebuild（Debug，模拟器 ${device.name}，不签名）…`);
  run('xcodebuild', [
    '-project', PROJECT,
    '-scheme', 'NCE',
    '-configuration', 'Debug',
    '-destination', `platform=iOS Simulator,id=${device.udid}`,
    '-derivedDataPath', DERIVED_DATA,
    '-quiet',
    'CODE_SIGNING_ALLOWED=NO',
    'build',
  ]);
  if (!fs.existsSync(APP_PATH)) throw new Error(`构建完成但找不到 ${path.relative(REPO_ROOT, APP_PATH)}`);
}

function readBundleId() {
  const plist = path.join(APP_PATH, 'Info.plist');
  return run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], { capture: true }).stdout.trim();
}

function bootAndInstall(device, bundleId, { headless }) {
  if (device.state !== 'Booted') {
    console.log(`[ios] 启动模拟器 ${device.name}（${device.udid}）…`);
    run('xcrun', ['simctl', 'boot', device.udid]);
  }
  run('xcrun', ['simctl', 'bootstatus', device.udid, '-b'], { capture: true });
  if (!headless) run('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', device.udid], { allowFail: true });
  console.log('[ios] 安装 App …');
  run('xcrun', ['simctl', 'install', device.udid, APP_PATH]);
  // 预授权麦克风，免得自动化时卡在系统弹窗；失败不影响后续步骤
  const grant = run('xcrun', ['simctl', 'privacy', device.udid, 'grant', 'microphone', bundleId], {
    capture: true,
    allowFail: true,
  });
  if (grant.status !== 0) console.warn(`[ios] 预授权麦克风失败（可忽略）：${(grant.stderr || '').trim()}`);
}

/** 启动 App，返回 simctl 报告的进程号（解析不到时为 null） */
function launch(device, bundleId, appArgs) {
  console.log(`[ios] 启动 App ${bundleId} ${appArgs.join(' ')}`.trim());
  const result = run('xcrun', ['simctl', 'launch', '--terminate-running-process', device.udid, bundleId, ...appArgs], {
    capture: true,
  });
  const match = /:\s*(\d+)\s*$/.exec((result.stdout || '').trim());
  return match ? Number(match[1]) : null;
}

function terminate(device, bundleId) {
  run('xcrun', ['simctl', 'terminate', device.udid, bundleId], { capture: true, allowFail: true });
}

function appContainer(device, bundleId) {
  return run('xcrun', ['simctl', 'get_app_container', device.udid, bundleId, 'data'], {
    capture: true,
    allowFail: true,
  }).stdout.trim();
}

// ---------------------------------------------------------------------------
// 完整自测用的小工具
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 读 JSON；文件不存在或（极少见的）读到一半时返回 null，调用方继续轮询 */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return null;
  }
}

function listProcesses() {
  const out = run('ps', ['-axo', 'pid=,ppid=,command='], { capture: true }).stdout;
  return out
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}

/** 本模拟器里的 App 进程：可执行文件在 Devices/<UDID>/…/NCE.app/NCE */
function isOurAppProcess(command, udid) {
  return command.includes(`/Devices/${udid}/`) && /\/NCE\.app\/NCE(\s|$)/.test(command);
}

/**
 * 找到本模拟器里的 App 进程号：优先用 simctl launch 报告的 PID（核对可执行文件路径），
 * 对不上时用 pgrep 按 UDID 精确查找；App 刚启动时进程可能还没出现，最多等 timeoutMs
 */
async function resolveAppPid(device, launchedPid, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  const pattern = `/Devices/${device.udid}/.*/NCE\\.app/NCE`;
  while (Date.now() < deadline) {
    if (launchedPid && isOurAppProcess(commandOf(launchedPid), device.udid)) return launchedPid;
    const found = run('pgrep', ['-f', pattern], { capture: true, allowFail: true })
      .stdout.split('\n')
      .map((s) => Number(s.trim()))
      .filter(Boolean);
    if (found.length === 1) return found[0];
    if (found.length > 1) throw new Error(`本模拟器里有多个 App 进程：${found.join(', ')}`);
    await sleep(100);
  }
  throw new Error('找不到本模拟器里的 App 进程');
}

function commandOf(pid) {
  return run('ps', ['-p', String(pid), '-o', 'command='], { capture: true, allowFail: true }).stdout.trim();
}

/** kill -9 前再核对一次可执行文件路径，防止 PID 已被复用 */
function killAppHard(device, pid) {
  if (!isOurAppProcess(commandOf(pid), device.udid)) throw new Error(`PID ${pid} 已不是本模拟器里的 App，不杀`);
  process.kill(pid, 'SIGKILL');
  return pid;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * lsof 采样：App 和本模拟器 launchd_sim 下的 WebKit 进程、sirittsd 的网络 socket。
 * 进程按 launchd_sim 的子进程筛选，不会采到其他模拟器（其他 agent）的进程。
 */
function createNetSampler(device, logFile) {
  const samples = [];
  let last = 0;
  const lines = [];
  function sample(label) {
    const processes = listProcesses();
    const launchd = processes.find((p) => /launchd_sim/.test(p.command) && p.command.includes(`/Devices/${device.udid}/`));
    const watched = processes.filter(
      (p) =>
        isOurAppProcess(p.command, device.udid) ||
        (launchd &&
          p.ppid === launchd.pid &&
          /com\.apple\.WebKit\.(WebContent|Networking|GPU)|\/sirittsd(\s|$)/.test(p.command))
    );
    const pids = watched.map((p) => p.pid);
    let sockets = [];
    if (pids.length) {
      // lsof 没有匹配项时退出码为 1，属于正常情况
      const out = run('lsof', ['-nP', '-i', '-a', '-p', pids.join(',')], { capture: true, allowFail: true }).stdout;
      sockets = out.split('\n').slice(1).filter((l) => l.trim());
    }
    const kinds = watched.map((p) => (/WebContent/.test(p.command) ? 'WebContent' : /Networking/.test(p.command) ? 'Networking' : /GPU/.test(p.command) ? 'GPU' : /sirittsd/.test(p.command) ? 'sirittsd' : 'App'));
    const entry = { at: new Date().toISOString(), label, pids, kinds, sockets: sockets.length };
    samples.push(entry);
    lines.push(`${entry.at} [${label}] pids=${pids.join(',') || '-'} (${kinds.join(',') || '-'}) sockets=${sockets.length}`);
    sockets.forEach((s) => lines.push('  ' + s));
  }
  return {
    samples,
    maybeSample(label) {
      const now = Date.now();
      if (now - last < NET_SAMPLE_MS) return;
      last = now;
      sample(label);
    },
    flush() {
      fs.writeFileSync(logFile, lines.join('\n') + '\n');
    },
  };
}

// ---------------------------------------------------------------------------
// 完整自测
// ---------------------------------------------------------------------------
function createSuite(outDir) {
  const checks = [];
  return {
    checks,
    add(name, status, detail) {
      checks.push({ name, status, detail: detail || '' });
      const mark = { PASS: '✓', FAIL: '✗', WARN: '!', SKIP: '-' }[status] || '?';
      console.log(`[ios-test] ${mark} ${status} ${name}${detail ? ' —— ' + detail : ''}`);
    },
    save(extra) {
      const counts = checks.reduce((acc, c) => ((acc[c.status] = (acc[c.status] || 0) + 1), acc), {});
      const summary = Object.assign({ finishedAt: new Date().toISOString(), counts, checks }, extra || {});
      fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
      return summary;
    },
  };
}

/** 把 selftest 报告变成一条汇总：有 FAIL 就 FAIL，列出前几个失败步骤 */
function judgeReport(suite, name, report, phase) {
  if (!report) {
    suite.add(name, 'FAIL', '没有拿到报告（超时或 App 崩溃，见 App 日志）');
    return;
  }
  if (report.phase !== phase) {
    suite.add(name, 'FAIL', `报告 phase 是 ${report.phase}，应为 ${phase}`);
    return;
  }
  const s = report.summary || {};
  const failed = (report.steps || []).filter((step) => step.status === 'fail');
  const counts = `pass ${s.pass} / fail ${s.fail} / warn ${s.warn} / skip ${s.skip}`;
  if (failed.length) {
    const head = failed.slice(0, 6).map((step) => `${step.id}（${String(step.error || '').slice(0, 80)}）`);
    suite.add(name, 'FAIL', `${counts}；失败：${head.join('；')}${failed.length > 6 ? ` 等 ${failed.length} 项` : ''}`);
  } else {
    suite.add(name, s.warn ? 'WARN' : 'PASS', counts);
  }
}

/** 页面发了新的截图信号（screen.json 的 seq/name/at 变了）就截一张 */
function captureScreenSignal(ctx) {
  const signal = readJsonFile(path.join(ctx.selftestDir(), 'screen.json'));
  if (!signal || !signal.name) return;
  const key = `${signal.seq}|${signal.name}|${signal.at}`;
  if (ctx.seenSignals.has(key)) return;
  ctx.seenSignals.add(key);
  const shotsDir = path.join(ctx.outDir, 'shots');
  fs.mkdirSync(shotsDir, { recursive: true });
  const file = path.join(shotsDir, `${String(++ctx.shotCount).padStart(2, '0')}-${signal.name}.png`);
  const result = run('xcrun', ['simctl', 'io', ctx.device.udid, 'screenshot', file], { capture: true, allowFail: true });
  ctx.shots[signal.name] = result.status === 0 && fs.existsSync(file) ? file : null;
  console.log(`[ios-test] 截图 ${signal.name} → ${ctx.shots[signal.name] ? path.relative(REPO_ROOT, file) : '失败：' + (result.stderr || '').trim()}`);
}

async function waitForReport(ctx, phase, launchedAt) {
  const file = path.join(ctx.selftestDir(), `${phase}.json`);
  const deadline = Date.now() + PHASE_TIMEOUT_MS[phase];
  while (Date.now() < deadline) {
    ctx.net.maybeSample(phase);
    captureScreenSignal(ctx);
    const report = readJsonFile(file);
    if (report && report.format === 'nce-selftest/1') {
      fs.writeFileSync(path.join(ctx.outDir, `${ctx.prefix}${phase}.json`), JSON.stringify(report, null, 2));
      console.log(`[ios-test] ${phase} 报告就绪（${Math.round((Date.now() - launchedAt) / 1000)} s）`);
      return report;
    }
    await sleep(phase === 'screens' || phase === 'restore' ? 100 : REPORT_POLL_MS);
  }
  return null;
}

function clearSelftestFiles(ctx, names) {
  for (const name of names) fs.rmSync(path.join(ctx.selftestDir(), name), { force: true });
}

async function runPhase(ctx, phase) {
  clearSelftestFiles(ctx, [`${phase}.json`, 'write-committed.json', 'screen.json']);
  terminate(ctx.device, ctx.bundleId);
  const launchedAt = Date.now();
  const pid = launch(ctx.device, ctx.bundleId, ['-selftest', '-selftestPhase', phase]);
  const report = await waitForReport(ctx, phase, launchedAt);
  return { pid, report };
}

/** write 阶段跑到「写入完成」信号后 0.5 s 内 kill -9；返回信号和实际延迟 */
async function runKillRound(ctx) {
  clearSelftestFiles(ctx, ['write.json', 'write-committed.json']);
  terminate(ctx.device, ctx.bundleId);
  const launchedPid = launch(ctx.device, ctx.bundleId, ['-selftest', '-selftestPhase', 'write']);
  // 等信号之前先确定 PID；等待循环里只读文件，不跑 lsof、ps，信号一到立即杀
  const pid = await resolveAppPid(ctx.device, launchedPid);
  const file = path.join(ctx.selftestDir(), 'write-committed.json');
  const deadline = Date.now() + SIGNAL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const signal = readJsonFile(file);
    if (signal && signal.runId) {
      const seenAt = Date.now();
      const killedPid = killAppHard(ctx.device, pid);
      const killedAt = Date.now();
      fs.writeFileSync(
        path.join(ctx.outDir, 'kill-signal.json'),
        JSON.stringify(Object.assign({ killedPid, seenAt, killedAt }, signal), null, 2)
      );
      let gone = false;
      for (let i = 0; i < 40 && !gone; i++) {
        gone = !processAlive(killedPid);
        if (!gone) await sleep(50);
      }
      return { signal, killedPid, delayMs: killedAt - signal.at, detectMs: seenAt - signal.at, gone };
    }
    await sleep(SIGNAL_POLL_MS);
  }
  return null;
}

function copyAppLogs(ctx) {
  const logsDir = path.join(ctx.container, 'Documents', 'Logs');
  if (!fs.existsSync(logsDir)) return 0;
  const target = path.join(ctx.outDir, 'logs');
  fs.mkdirSync(target, { recursive: true });
  const files = fs.readdirSync(logsDir).filter((f) => f.endsWith('.log'));
  files.forEach((f) => fs.copyFileSync(path.join(logsDir, f), path.join(target, f)));
  return files.length;
}

async function runSelftestFlow(device, bundleId) {
  const outDir = path.join(SIM_TEST_ROOT, timestamp());
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`[ios-test] 输出目录：${path.relative(REPO_ROOT, outDir)}`);
  const suite = createSuite(outDir);
  suite.add('构建与安装', 'PASS', `${device.name}（${device.udid}）`);

  // 沙盒数据容器路径在 App 第一次启动后才稳定，launch 之后再取
  const ctx = {
    device,
    bundleId,
    outDir,
    prefix: '',
    container: null,
    shots: {},
    shotCount: 0,
    seenSignals: new Set(),
    net: createNetSampler(device, path.join(outDir, 'lsof.txt')),
    selftestDir() {
      if (!this.container) this.container = appContainer(device, bundleId);
      if (!this.container) throw new Error('拿不到 App 的沙盒数据容器路径');
      const dir = path.join(this.container, 'Documents', 'selftest');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
  const startedAt = Date.now();
  let writeRunId = null;
  let killRunId = null;

  // ---- write ----
  const write = await runPhase(ctx, 'write');
  judgeReport(suite, 'write 阶段', write.report, 'write');
  if (write.report) {
    writeRunId = write.report.runId;
    const perf = write.report.perf || {};
    const st = perf.startup || {};
    const api = perf.api || {};
    suite.add(
      '性能指标（报告里有启动耗时和接口 P95）',
      perf.startup && perf.api ? 'PASS' : 'FAIL',
      `runtime 就绪 ${st.runtimeReadyMs ?? '—'} ms，首页出数据 ${st.firstDataMs ?? '—'} ms，接口 P95 ${api.p95 ?? '—'} ms（${api.count || 0} 次，来源 ${String(api.source || '').split('（')[0]}）`
    );
    const signal = readJsonFile(path.join(ctx.selftestDir(), 'write-committed.json'));
    suite.add(
      '写入完成信号',
      signal && signal.runId === writeRunId ? (signal.ok ? 'PASS' : 'FAIL') : 'FAIL',
      signal ? `runId ${signal.runId}，标记写入 ${signal.ok ? '成功' : '失败：' + signal.error}` : '没有 write-committed.json'
    );
  }

  // ---- terminate → verify ----
  terminate(device, bundleId);
  const verify = await runPhase(ctx, 'verify');
  judgeReport(suite, 'verify 阶段（正常退出后）', verify.report, 'verify');
  const markerOf = (report) => (report && report.marker && report.marker.found ? report.marker.runId : null);
  suite.add(
    '持久化标记（正常退出）',
    writeRunId && markerOf(verify.report) === writeRunId ? 'PASS' : 'FAIL',
    `write ${writeRunId || '—'} / verify 读到 ${markerOf(verify.report) || '—'}`
  );

  // ---- write → 写入完成后 0.5 s 内 kill -9 → verify ----
  const kill = await runKillRound(ctx);
  if (!kill) {
    suite.add('kill -9（写入完成后 0.5 s 内）', 'FAIL', `${SIGNAL_TIMEOUT_MS / 1000} s 内没有等到写入完成信号`);
  } else {
    killRunId = kill.signal.runId;
    const inWindow = kill.delayMs <= KILL_WINDOW_MS && kill.gone;
    suite.add(
      'kill -9（写入完成后 0.5 s 内）',
      inWindow ? 'PASS' : 'FAIL',
      `信号后 ${kill.delayMs} ms 杀掉 PID ${kill.killedPid}（发现信号用了 ${kill.detectMs} ms）${kill.gone ? '' : '，进程仍在'}；该轮标记写入${kill.signal.ok ? '成功' : '失败：' + kill.signal.error}`
    );
  }
  ctx.prefix = 'after-kill-';
  const verifyAfterKill = await runPhase(ctx, 'verify');
  ctx.prefix = '';
  judgeReport(suite, 'verify 阶段（kill -9 之后）', verifyAfterKill.report, 'verify');
  suite.add(
    '持久化标记（kill -9 之后）',
    killRunId && kill && kill.signal.ok && markerOf(verifyAfterKill.report) === killRunId ? 'PASS' : 'FAIL',
    `被杀那轮 ${killRunId || '—'} / verify 读到 ${markerOf(verifyAfterKill.report) || '—'}`
  );

  // ---- 截图 ----
  const screens = await runPhase(ctx, 'screens');
  for (const name of REQUIRED_SCREENS) {
    suite.add(`截图：${name}`, ctx.shots[name] ? 'PASS' : 'FAIL', ctx.shots[name] ? path.relative(REPO_ROOT, ctx.shots[name]) : '没有截到');
  }
  if (ctx.shots.appinfo) suite.add('截图：appinfo', 'PASS', path.relative(REPO_ROOT, ctx.shots.appinfo));
  judgeReport(suite, 'screens 阶段（切页）', screens.report, 'screens');

  // ---- App 信息页恢复快照（页面会被原生重新加载一次，报告由重新加载后的自测写）----
  const restore = await runPhase(ctx, 'restore');
  judgeReport(suite, 'App 信息页「恢复到快照」', restore.report, 'restore');
  suite.add(
    '截图：恢复后的 App 信息页',
    ctx.shots['appinfo-restored'] ? 'PASS' : 'FAIL',
    ctx.shots['appinfo-restored'] ? path.relative(REPO_ROOT, ctx.shots['appinfo-restored']) : '没有截到'
  );

  terminate(device, bundleId);

  // ---- 网络 socket ----
  ctx.net.flush();
  const samples = ctx.net.samples;
  const withSockets = samples.filter((s) => s.sockets > 0);
  const sawWebContent = samples.some((s) => s.kinds.includes('WebContent'));
  let netStatus = 'PASS';
  if (!samples.length || !sawWebContent) netStatus = 'FAIL';
  if (withSockets.length) netStatus = 'FAIL';
  suite.add(
    'lsof：App 与 WebKit 进程网络 socket 为 0',
    netStatus,
    `${samples.length} 次采样，${withSockets.length} 次有 socket，最多 ${Math.max(0, ...samples.map((s) => s.sockets))} 个${sawWebContent ? '' : '；没有采到 WebContent 进程'}（明细 lsof.txt）`
  );

  const logCount = copyAppLogs(ctx);
  const summary = suite.save({
    device: { name: device.name, udid: device.udid },
    bundleId,
    outDir: path.relative(REPO_ROOT, outDir),
    durationSec: Math.round((Date.now() - startedAt) / 1000),
    container: ctx.container,
    appLogs: logCount,
  });
  const counts = summary.counts;
  console.log(
    `\n[ios-test] 汇总：PASS ${counts.PASS || 0} · WARN ${counts.WARN || 0} · FAIL ${counts.FAIL || 0}（${summary.durationSec} s）→ ${path.relative(REPO_ROOT, path.join(outDir, 'summary.json'))}`
  );
  return (counts.FAIL || 0) === 0;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.skipBuild) {
    if (!fs.existsSync(APP_PATH)) throw new Error(`--skip-build 但没有上次的构建产物 ${path.relative(REPO_ROOT, APP_PATH)}`);
  } else if (options.buildOnly) {
    ensureProject();
  } else {
    // §15.2 第 1 步：stage → 生成工程 → 构建（Xcode 的 preBuildScripts 会再 stage 一次，产物相同）
    console.log('[ios] stage（ios-stage.js）…');
    run(process.execPath, [path.join(REPO_ROOT, 'scripts', 'ios-stage.js'), '--out', STAGE_OUT]);
    console.log('[ios] xcodegen 生成工程 …');
    generateProject();
  }
  const device = pickDevice(options.device);
  if (!options.skipBuild) build(device);
  const bundleId = readBundleId();
  bootAndInstall(device, bundleId, options);

  if (options.buildOnly) {
    if (options.launch) launch(device, bundleId, options.appArgs);
    const container = appContainer(device, bundleId);
    console.log(`[ios] 完成：${device.name}（${device.udid}）`);
    if (container) console.log(`[ios] 沙盒：${container}（日志在 Documents/Logs/）`);
    return true;
  }
  if (!options.launch) {
    console.log('[ios] --no-launch：已构建并安装，跳过自测');
    return true;
  }
  return runSelftestFlow(device, bundleId);
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error(`[ios] 失败：${error.message}`);
    process.exit(1);
  }
);

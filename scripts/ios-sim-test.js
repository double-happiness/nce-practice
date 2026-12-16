'use strict';
/*
 * ios-sim-test.js —— iOS 模拟器：构建、安装、启动（T0 的 build-only 版）；一键自测由 T8 接手（设计 §15.2）
 *
 * 用法：
 *   node scripts/ios-sim-test.js --build-only [选项] [-- <App 启动参数…>]     （npm run ios:build:sim）
 *     xcodebuild（模拟器、不签名；Xcode 的 preBuildScripts 会先跑 ios-stage.js）→ boot → install → launch
 *   node scripts/ios-sim-test.js [选项]                                         （npm run ios:test:sim）
 *     先完成上面全部步骤；自测流程（write/verify/kill -9/截图）由 T8 实现，当前打印「未实现（T8）」，退出码 0
 *
 * 选项：
 *   --device <名称|UDID>   选模拟器；也可以用环境变量 NCE_SIM_DEVICE。
 *                          默认：已启动的 iPhone → 名为 iPhone 17 的 → 第一个可用 iPhone
 *   --headless             不打开 Simulator.app 窗口（自动化用）
 *   --no-launch            只构建和安装，不启动
 *   -- <参数…>             原样传给 App，例如 -- -smokeProbe、-- -selftest -selftestPhase write
 *
 * 工程不存在时先用 xcodegen 生成（等价于 npm run ios:gen）。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const IOS_DIR = path.join(REPO_ROOT, 'ios');
const PROJECT = path.join(IOS_DIR, 'NCE.xcodeproj');
const DERIVED_DATA = path.join(IOS_DIR, 'build', 'DerivedData');
const APP_PATH = path.join(DERIVED_DATA, 'Build', 'Products', 'Debug-iphonesimulator', 'NCE.app');
const DEFAULT_DEVICE_NAME = 'iPhone 17';

function parseArgs(argv) {
  const options = { buildOnly: false, device: process.env.NCE_SIM_DEVICE || '', headless: false, launch: true, appArgs: [] };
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
    else throw new Error(`不认识的参数：${arg}（App 启动参数请放在 -- 之后）`);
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

function ensureProject() {
  if (fs.existsSync(PROJECT)) return;
  console.log('[ios] 工程不存在，先用 xcodegen 生成 ios/NCE.xcodeproj');
  try {
    run('xcodegen', ['generate', '--spec', path.join(IOS_DIR, 'project.yml')]);
  } catch (error) {
    if (/找不到命令/.test(error.message)) {
      throw new Error('找不到 xcodegen，请先 brew install xcodegen');
    }
    throw error;
  }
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

function launch(device, bundleId, appArgs) {
  console.log(`[ios] 启动 App ${bundleId} ${appArgs.join(' ')}`.trim());
  run('xcrun', ['simctl', 'launch', '--terminate-running-process', device.udid, bundleId, ...appArgs]);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  ensureProject();
  const device = pickDevice(options.device);
  build(device);
  const bundleId = readBundleId();
  bootAndInstall(device, bundleId, options);
  if (options.launch) launch(device, bundleId, options.appArgs);

  const container = run('xcrun', ['simctl', 'get_app_container', device.udid, bundleId, 'data'], {
    capture: true,
    allowFail: true,
  }).stdout.trim();
  console.log(`[ios] 完成：${device.name}（${device.udid}）`);
  if (container) console.log(`[ios] 沙盒：${container}（日志在 Documents/Logs/）`);

  if (!options.buildOnly) {
    console.log('[ios] 模拟器一键自测未实现（T8）：当前只完成了构建、安装和启动');
  }
}

try {
  main();
} catch (error) {
  console.error(`[ios] 失败：${error.message}`);
  process.exit(1);
}

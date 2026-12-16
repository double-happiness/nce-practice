'use strict';
/*
 * ios-stage.js —— iOS App 构建前的 stage（设计 §6.3）：
 *   数据校验、LFS 检查、隐私白名单、require 闭包与 Node API 静态扫描、生成 content.pack，
 *   拷贝 ios/runtime/*.js，生成 userscripts.json。纯 Node、零依赖，只装箱、不转换代码。
 *
 * 当前是 T0 版本：
 *   - 命令行只做「拷贝运行时 + 生成 userscripts.json」，让 App 壳能按顺序注入运行时；
 *   - buildPack() / stage() 只有导出签名，调用时抛 TODO(T3)。其余职责由 T3 实现。
 *
 * 用法：
 *   node scripts/ios-stage.js --out ios/build/app     （npm run ios:stage）
 *   Xcode 的 preBuildScripts 在 ios/ 目录下以 --out build/app 调用（见 ios/project.yml）
 */

const fs = require('fs');
const path = require('path');
const { writeJSONAtomic } = require('../lib/store');

const REPO_ROOT = path.join(__dirname, '..');
const RUNTIME_DIR = path.join(REPO_ROOT, 'ios', 'runtime');

// 注入顺序（§8.2）。always 组每次启动都注入；selftest 组只在 -selftest 启动时追加
const USERSCRIPTS = {
  always: [
    'runtime/bridge-client.js',
    'runtime/pack-format.js',
    'runtime/cjs-loader.js',
    'runtime/vfs.js',
    'runtime/node-shims.js',
    'runtime/mini-express.js',
    'runtime/local-api.js',
    'runtime/boot.js',
    'runtime/speech-polyfill.js',
    'runtime/app-panel.js',
  ],
  selftest: ['runtime/selftest.js'],
};

function todo(what) {
  const error = new Error(`TODO(T3)：${what} 尚未实现`);
  error.code = 'E_TODO';
  throw error;
}

/**
 * 生成 content.pack（§8.2），给 stage 和测试复用（§8.3）
 * @param {{repoRoot?: string, includeIeltsLocal?: boolean, validate?: boolean}} [options]
 * @returns {{manifest: object, buffer: Uint8Array, files: Map<string, string>, report: object}}
 */
function buildPack(options = {}) {
  return todo('ios-stage.buildPack');
}

/**
 * 完整 stage：buildPack + 写 content.pack / pack-report.json + 拷贝运行时 + userscripts.json
 * @param {{out: string, repoRoot?: string, includeIeltsLocal?: boolean, validate?: boolean}} options
 * @returns {object} report
 */
function stage(options) {
  return todo('ios-stage.stage');
}

/**
 * T0 的最小 stage：重建 <out>/runtime/，拷贝 ios/runtime/*.js，写 <out>/userscripts.json。
 * 清单里列出的文件缺一个就失败（Xcode 构建随之失败），避免装出注入不完整的 App。
 */
function stageRuntime({ out }) {
  const missing = [...USERSCRIPTS.always, ...USERSCRIPTS.selftest].filter(
    (rel) => !fs.existsSync(path.join(RUNTIME_DIR, path.basename(rel)))
  );
  if (missing.length) {
    throw new Error(`userscripts 清单里的文件不存在：${missing.join(', ')}（应在 ios/runtime/ 下）`);
  }

  const runtimeOut = path.join(out, 'runtime');
  fs.rmSync(runtimeOut, { recursive: true, force: true });
  fs.mkdirSync(runtimeOut, { recursive: true });
  const copied = fs
    .readdirSync(RUNTIME_DIR)
    .filter((name) => name.endsWith('.js'))
    .sort();
  for (const name of copied) {
    fs.copyFileSync(path.join(RUNTIME_DIR, name), path.join(runtimeOut, name));
  }
  writeJSONAtomic(path.join(out, 'userscripts.json'), USERSCRIPTS);
  return { runtimeFiles: copied, userscripts: USERSCRIPTS };
}

function parseArgs(argv) {
  const args = { out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') args.out = argv[++i];
    else throw new Error(`不认识的参数：${argv[i]}`);
  }
  if (!args.out) throw new Error('缺少 --out <目录>，例如 --out ios/build/app');
  return args;
}

function main() {
  const { out } = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(process.cwd(), out);
  fs.mkdirSync(outDir, { recursive: true });
  const result = stageRuntime({ out: outDir });
  console.log(`[ios-stage] 已拷贝 ${result.runtimeFiles.length} 个运行时脚本，写入 userscripts.json → ${outDir}`);
  console.log('[ios-stage] content.pack 尚未生成：数据校验与打包由 T3 实现');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[ios-stage] 失败：${error.message}`);
    process.exit(1);
  }
}

module.exports = { buildPack, stage, USERSCRIPTS };

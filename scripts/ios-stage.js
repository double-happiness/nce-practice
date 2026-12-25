'use strict';
/*
 * iOS App 的 stage 脚本：校验 + 生成 content.pack + 拷贝运行时
 * （依据 docs/design/ios-standalone-app-20261216.md §4.4、§6.2–6.4、§8.2、§8.3、§14.3 T3）
 *
 * 用法：
 *   npm run ios:stage                               即 --out ios/build/app
 *   node scripts/ios-stage.js                       不带 --out 时也输出到 ios/build/app/
 *   node scripts/ios-stage.js --out build/app       输出目录按当前工作目录解析（Xcode preBuildScripts 在 ios/ 下这样调用，见 ios/project.yml）
 *   node scripts/ios-stage.js --include-ielts-local 连同 data/ielts/local/ 私有资料一起打包（默认不打包，D11）
 *   node scripts/ios-stage.js --no-validate         跳过数据校验（只建议在本地快速迭代时用）
 *   退出码：0 成功；1 校验或检查失败（Xcode 构建随之失败）；2 参数错误
 *
 * 做的事（顺序即执行顺序，任何一步失败都不写产物）：
 *   0. 运行时清单：userscripts.json 里列出的 ios/runtime/*.js 缺一个就失败（沿用 T0 版 stageRuntime 的规则）。
 *   1. LFS 检查：public/audio/nce/*.mp3 和 public/audio/path/ 下各级的 *.mp3（闯关录音，目录可以不存在）
 *      不能是 Git LFS 指针文件，也不能是空文件。
 *   2. 数据校验：调用 scripts/validate.js 的 validate({ fullPath: true })（闯关内容做完整校验），有 errors 就失败，warnings 只打印。
 *   3. 隐私检查：data/ 下每个条目都必须落在白名单或黑名单里，没归类的直接失败；黑名单
 *      （profiles/、backups/、.env、旧版用户数据等）永远不读、不打包。打包后再按路径断言一次。
 *   4. 模块收集与静态扫描：routes/*.js、lib/*.js（排除只给脚本用的）和 public/js/answer-match.js；
 *      require 闭包必须完整；fs / path / crypto 的成员、process.<属性> 必须在 App shim 支持的范围内
 *      （范围取自 ios/runtime/node-shims.js 导出的 IMPLEMENTED）。
 *   5. 写出 content.pack（§8.2）、pack-report.json、userscripts.json（§8.2 的注入顺序原样写出），
 *      并把 ios/runtime/*.js 同步到 runtime/。
 *
 * 原声（552 MB）和真人发音（20 MB）不进 pack：public/ 整个目录由 Xcode 以 folder reference 打进 App（§6.4），
 * 这里只做检查和体积统计。
 *
 * 输出稳定：条目按路径排序；buildId = <git 短哈希>[+dirty].<内容哈希前 12 位>，不含时间戳，
 * 所以同一份输入重复运行得到逐字节相同的 content.pack 和 pack-report.json。
 *
 * 不写 data/：数据校验间接 require 的 lib/profile.js 加载时会 ensureInit()（建默认档案、迁移旧数据），
 * stage 校验时用替身挡住它（见 runValidate）。stage 也不读、不打包 data/profiles/。产物只写到 --out 目录。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const Module = require('node:module');
const packFormat = require('../ios/runtime/pack-format');
const { IMPLEMENTED: SHIM_IMPLEMENTED } = require('../ios/runtime/node-shims');
const { writeJSONAtomic } = require('../lib/store');

const DEFAULT_REPO_ROOT = path.join(__dirname, '..');

// ---------- 模块规则（§4.4） ----------
const MODULE_DIRS = ['routes', 'lib'];
const EXTRA_MODULES = ['public/js/answer-match.js']; // lib/grade.js、lib/answer-equiv.js 用相对路径 require 它
const EXCLUDED_MODULES = {
  'lib/word-pick.js': '只给 scripts 用（盘点 §3-D）；lib/data.js 里的可选 require 会被 try 吞掉',
  'lib/word-match.js': '只被 word-pick 用',
  'lib/nce-official-util.js': '只给 scripts/import-* 用',
  'lib/pronunc-util.js': '只给 scripts/fetch-pronunc.js 用',
  'lib/answer-variant.js': '只给 scripts/scan-dialogue-coverage.js 用',
  'lib/snapshot.js': '快照改由原生做（§5.5）',
  'lib/sync-server.js': '两台设备同步的电脑端，App 是手机端',
  'lib/lan-address.js': '电脑端和出包脚本用来取本机地址',
};
// App 的 node-shims / mini-express 提供的内置模块（§4.3）；Node 内置的那几个也接受 node: 前缀（与 cjs-loader 一致）
const SHIM_BUILTINS = new Set(['fs', 'path', 'crypto', 'express', '@anthropic-ai/sdk']);
const NODE_PREFIXABLE = new Set(['fs', 'path', 'crypto']);
// 允许解析不到的 require：必须包在 try 里（同一行出现 try），由原代码吞掉 MODULE_NOT_FOUND
const OPTIONAL_REQUIRES = { 'lib/data.js': ['./word-pick'] };
// 静态扫描的支持范围直接取自 ios/runtime/node-shims.js 的 IMPLEMENTED：shim 实现了什么就放行什么，两边不会不一致。
// fs、path、crypto 按「绑定到 require(模块) 的变量.成员」检查；process 是全局，按 process.<属性> 检查。
const SHIM_MEMBERS = Object.fromEntries([...NODE_PREFIXABLE].map((name) => [name, new Set(SHIM_IMPLEMENTED[name] || [])]));
const PROCESS_SUPPORTED = new Set(SHIM_IMPLEMENTED.process || []);
// shim 不提供的全局能力（§4.3：lib 和 routes 里目前都是 0 处）
const UNSUPPORTED_GLOBALS = [
  { re: /(^|[^.\w$])(Buffer|setImmediate|clearImmediate)\b/g, what: (m) => m[2] },
  { re: /(^|[^.\w$])require\s*\.\s*([A-Za-z_$][\w$]*)/g, what: (m) => `require.${m[2]}` },
];

// ---------- data/ 白名单与黑名单（§6.2；依据盘点 §4.1） ----------
const SHARD = { type: 'shard' }; // 目录下直接的 *.json 全部打包（与 lib 的 loadDir/loadShardDir 一致，不递归）
const FILE = { type: 'file' };
const never = (reason) => ({ type: 'never', reason });
const IELTS_SHARD_DIRS = ['vocab', 'writing', 'speaking', 'listening', 'reading', 'knowledge'];
const IELTS_LOCAL = { type: 'ieltsLocal' };
// 闯关内容（docs/design/learning-path-20261225.md §4.3）：文件名不符合规则的不归类，直接失败
const PATH_UNIT_ID = '[a-z][a-z0-9-]{2,39}';
const PATH_CONTENT = {
  type: 'dir',
  entries: { 'index.json': FILE, 'catalog.json': FILE, 'sources.json': FILE },
  patterns: [
    [new RegExp(`^(unit|grammar)-${PATH_UNIT_ID}\\.json$`), FILE],
    [new RegExp(`^story-${PATH_UNIT_ID}-[12]\\.json$`), FILE],
    [/^placement-(a1|a2|b1|b2)\.json$/, FILE],
    [/^alt-.+\.json$/, never('其他中文译法，只在制作和校验时用')],
  ],
};
// 档案迁移前存在 data/ 根下的旧版用户数据（lib/profile.js 的 USER_FILES，ensureInit 会把它们迁走）
const LEGACY_USER_FILES = ['progress.json', 'srs.json', 'plan.json', 'exams.json', 'vocab.json', 'words.json', 'ui.json', 'ielts.json'];

const DATA_LAYOUT = {
  type: 'dir',
  entries: {
    questions: SHARD,
    lessons: SHARD,
    articles: SHARD,
    transforms: SHARD,
    dialogues: SHARD,
    path: PATH_CONTENT,
    'questions.json': FILE,
    'lessons.json': FILE,
    'meta.json': FILE,
    'global-vocab.json': FILE,
    'global-vocab-eg.json': FILE,
    'word-enrich.json': FILE,
    'word-phrase-cn.json': never('短语译文源，只给 build-word-enrich 用，结果已写进 word-enrich.json'),
    'search-scenes.json': FILE, // 全局搜索的场景词表
    'lesson-texts.json': FILE, // D9：当用户数据，App 里编辑后由 overlay 遮住包内版本
    official: { type: 'dir', entries: { 'passages.json': FILE } },
    reference: {
      type: 'dir',
      entries: {
        'cambridge-grammar.json': FILE,
        'rd-english-cn': never('只给 scripts/import-rd-english.js 用（研发英语导入时的中文补充）'),
      },
      patterns: [[/^nce-vocab-b\d+\.json$/, never('只给 word-pick 用（脚本）')]],
    },
    ielts: {
      type: 'dir',
      entries: {
        ...Object.fromEntries(IELTS_SHARD_DIRS.map((name) => [name, SHARD])),
        'plan.json': FILE,
        'rubrics.json': FILE,
        local: IELTS_LOCAL,
      },
    },
    profiles: never('用户学习数据'),
    backups: never('学习数据快照'),
    'lesson-texts-cn': never('只给脚本用'),
    ...Object.fromEntries(LEGACY_USER_FILES.map((name) => [name, never('旧版用户数据（档案迁移前的路径）')])),
  },
  patterns: [
    [/^word-lexicon[\w-]*\.json$/, FILE],
    [/^word-enrich-manual[\w-]*\.json$/, never('人工增补源，只给构建脚本用')],
  ],
};
// 任何层级都适用的规则：先于上面的表匹配
const IGNORED_NAMES = new Set(['.DS_Store']);
const GLOBAL_PATTERNS = [
  [/^\.env/, never('环境变量 / 密钥文件')],
  [/\.tmp\.|\.corrupt\./, never('临时文件或损坏文件的备份')],
];
// 打包完成后的兜底断言：命中任何一条都说明规则出了问题，直接失败
const FORBIDDEN_PATH_RULES = [
  { re: /^data\/profiles(\/|$)/, why: '用户学习数据' },
  { re: /^data\/backups(\/|$)/, why: '学习数据快照' },
  { re: /(^|\/)\.env/, why: '密钥文件' },
  { re: /^data\/ielts\/local(\/|$)/, why: '私有资料（未加 --include-ielts-local）', unlessIeltsLocal: true },
  { re: /^data\/lesson-texts-cn\//, why: '脚本专用数据' },
  { re: /^data\/word-enrich-manual/, why: '脚本专用数据' },
  { re: /^data\/reference\/nce-vocab-b/, why: '脚本专用数据' },
  { re: /^data\/reference\/rd-english-cn\//, why: '脚本专用数据' },
  { re: /^data\/path\/alt-/, why: '脚本专用数据' },
  { re: new RegExp(`^data/(${LEGACY_USER_FILES.map((f) => f.replace('.', '\\.')).join('|')})$`), why: '旧版用户数据' },
  { re: /\.tmp\.|\.corrupt\./, why: '临时或损坏文件' },
];
const ALLOWED_PATH_RULES = [/^lib\/[^/]+\.js$/, /^routes\/[^/]+\.js$/, /^public\/js\/answer-match\.js$/, /^data\/.+\.json$/];

// ---------- 运行时脚本：注入顺序（§8.2 userscripts.json）。always 组每次启动都注入；selftest 组只在 -selftest 启动时追加 ----------
const USERSCRIPTS = {
  always: [
    'runtime/bridge-client.js', 'runtime/pack-format.js', 'runtime/cjs-loader.js', 'runtime/vfs.js',
    'runtime/node-shims.js', 'runtime/mini-express.js', 'runtime/local-api.js', 'runtime/boot.js',
    'runtime/speech-polyfill.js', 'runtime/app-panel.js', 'runtime/reminder.js', 'runtime/sync.js',
    'runtime/now-playing.js',
  ],
  selftest: ['runtime/selftest.js'],
};
const OUT_OWNED = new Set(['content.pack', 'pack-report.json', 'userscripts.json', 'runtime']);
const OUT_LEFTOVER = /^(content\.pack|pack-report\.json|userscripts\.json)\.tmp\.\d+(\.\d+)?$/;
const LFS_POINTER_PREFIX = 'version https://git-lfs';

// ---------- 小工具 ----------
function stageError(code, message, problems) {
  const error = new Error(problems && problems.length ? `${message}\n  - ${problems.join('\n  - ')}` : message);
  error.code = code;
  error.problems = problems || [];
  return error;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function sha1(bytes) {
  return crypto.createHash('sha1').update(bytes).digest('hex');
}
function toPosix(p) {
  return p.split(path.sep).join('/');
}
function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}
function sortedNames(dir) {
  return fs.readdirSync(dir).sort();
}
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}
function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

// ---------- 1. LFS 检查 ----------
// 闯关录音按授权分目录存放，逐级找出全部 *.mp3（相对仓库根的路径）；目录不存在时为空
function listPathAudio(repoRoot) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.name.endsWith('.mp3')) out.push(childRel);
    }
  };
  if (fs.existsSync(path.join(repoRoot, 'public', 'audio', 'path'))) walk('public/audio/path');
  return out.sort();
}

function checkLfs(repoRoot) {
  const dir = path.join(repoRoot, 'public', 'audio', 'nce');
  if (!fs.existsSync(dir)) throw stageError('E_STAGE_LFS', `找不到原声目录 public/audio/nce，App 会没有原声；先执行 git lfs install && git lfs pull`);
  const files = sortedNames(dir).filter((name) => name.endsWith('.mp3'));
  if (!files.length) throw stageError('E_STAGE_LFS', 'public/audio/nce 下没有任何 MP3；先执行 git lfs install && git lfs pull');
  const pathFiles = listPathAudio(repoRoot);
  const problems = [];
  const nce = { files: files.length, bytes: 0 };
  const pathAudio = { files: pathFiles.length, bytes: 0 };
  const head = Buffer.alloc(64);
  const targets = [...files.map((name) => [`public/audio/nce/${name}`, nce]), ...pathFiles.map((rel) => [rel, pathAudio])];
  for (const [rel, stat] of targets) {
    const abs = path.join(repoRoot, rel);
    const size = fs.statSync(abs).size;
    stat.bytes += size;
    if (size === 0) {
      problems.push(`${rel} 是空文件`);
      continue;
    }
    const fd = fs.openSync(abs, 'r');
    let read;
    try {
      read = fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (head.subarray(0, read).toString('latin1').startsWith(LFS_POINTER_PREFIX)) {
      problems.push(`${rel} 是 Git LFS 指针文件，不是音频`);
    }
  }
  if (problems.length) {
    const shown = problems.slice(0, 10);
    if (problems.length > shown.length) shown.push(`……共 ${problems.length} 个文件有问题`);
    throw stageError('E_STAGE_LFS', '原声或闯关录音检查失败：先执行 git lfs install && git lfs pull 拉取真实的 MP3', shown);
  }
  return { ...nce, pathAudio }; // files、bytes 只算课文原声
}

// public/ 体积统计（原声、发音走 folder reference，不进 pack）
function measurePublic(repoRoot) {
  const result = {
    audioNce: { files: 0, bytes: 0 },
    audioPronunc: { files: 0, bytes: 0 },
    other: { files: 0, bytes: 0 },
    total: { files: 0, bytes: 0 },
  };
  const publicDir = path.join(repoRoot, 'public');
  if (!fs.existsSync(publicDir)) return result;
  const walk = (abs, rel) => {
    for (const name of sortedNames(abs)) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(childAbs);
      if (stat.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      const bucket = childRel.startsWith('audio/nce/') ? result.audioNce
        : childRel.startsWith('audio/pronunc/') ? result.audioPronunc : result.other;
      bucket.files++;
      bucket.bytes += stat.size;
      result.total.files++;
      result.total.bytes += stat.size;
    }
  };
  walk(publicDir, '');
  return result;
}

// ---------- 2. 数据校验 ----------
// stage 不能写 data/。但 scripts/validate.js 经 lib/data.js → lib/wordlookup.js → lib/ielts.js 间接 require 了
// lib/profile.js，后者一加载就执行 ensureInit()：data/profiles/ 不存在时建默认档案，还会把 data/ 根下的旧版用户数据迁走。
// 校验只读内容分片、不调用档案的任何函数，所以先用一个替身占住 require.cache 里的 lib/profile.js，不让真模块加载；
// 校验结束后把这次新加载的模块（含替身）全部移出缓存，替身不会漏给之后的 require。lib/ 本身不改，网页版行为不变。

// 替身：取到的成员都是调用即抛错的函数。校验哪天真用上了档案，会在这里明确失败，而不是悄悄写 data/
function profileStub() {
  return new Proxy({}, {
    get(_, name) {
      if (typeof name !== 'string') return undefined;
      return () => {
        throw stageError('E_STAGE_VALIDATE', `数据校验期间调用了 lib/profile.${name}()：stage 不读写档案数据，请检查 scripts/validate.js 引入的模块`);
      };
    },
  });
}

function runValidate(repoRoot) {
  const validatePath = path.join(repoRoot, 'scripts', 'validate.js');
  if (!fs.existsSync(validatePath)) throw stageError('E_STAGE_VALIDATE', `找不到 ${toPosix(path.relative(repoRoot, validatePath))}，无法做数据校验`);
  const cachedBefore = new Set(Object.keys(require.cache));
  const profilePath = path.join(repoRoot, 'lib', 'profile.js');
  if (fs.existsSync(profilePath)) {
    // require.cache 的键是真实路径（Node 解析时会跟随符号链接，如 macOS 的 /var → /private/var）
    const key = fs.realpathSync(profilePath);
    // 同一进程里已经加载过真模块时 ensureInit 早已执行，替身也挡不住，照常校验
    if (!require.cache[key]) {
      const stub = new Module(key, module);
      stub.filename = key;
      stub.exports = profileStub();
      stub.loaded = true;
      require.cache[key] = stub;
    }
  }
  try {
    const { validate } = require(validatePath);
    const { errors, warnings } = validate({ fullPath: true });
    return { ran: true, errors, warnings };
  } finally {
    for (const key of Object.keys(require.cache)) if (!cachedBefore.has(key)) delete require.cache[key];
  }
}

// ---------- 3. 隐私检查：data/ 分类 ----------
function matchRule(rule, name, ctx) {
  if (IGNORED_NAMES.has(name)) return 'ignore';
  for (const [re, child] of GLOBAL_PATTERNS) if (re.test(name)) return child;
  if (rule.entries && Object.prototype.hasOwnProperty.call(rule.entries, name)) {
    const child = rule.entries[name];
    if (child.type !== 'ieltsLocal') return child;
    return ctx.includeIeltsLocal
      ? { type: 'dir', entries: Object.fromEntries(IELTS_SHARD_DIRS.map((kind) => [kind, SHARD])) }
      : never('雅思私有资料，默认不打包（--include-ielts-local 可打开，D11）');
  }
  for (const [re, child] of rule.patterns || []) if (re.test(name)) return child;
  return null;
}

function classifyDir(abs, rel, rule, ctx) {
  for (const name of sortedNames(abs)) {
    const childAbs = path.join(abs, name);
    const childRel = `${rel}/${name}`;
    const stat = fs.lstatSync(childAbs);
    const shownRel = stat.isDirectory() ? `${childRel}/` : childRel;
    const child = matchRule(rule, name, ctx);
    if (child === 'ignore') continue;
    if (stat.isSymbolicLink()) {
      ctx.problems.push(`${childRel}：data/ 下不允许符号链接（可能指向用户数据）`);
      continue;
    }
    if (!child) {
      ctx.problems.push(`${shownRel}：没有归类。请在 scripts/ios-stage.js 的 DATA_LAYOUT 里把它加进白名单（打包）或黑名单（永不打包）`);
      continue;
    }
    if (child.type === 'never') {
      ctx.excluded.push({ path: shownRel, reason: child.reason });
      continue;
    }
    if (child.type === 'file') {
      if (!stat.isFile()) ctx.problems.push(`${shownRel}：应为文件`);
      else ctx.include.push(childRel);
      continue;
    }
    if (!stat.isDirectory()) {
      ctx.problems.push(`${shownRel}：应为目录`);
      continue;
    }
    if (child.type === 'dir') classifyDir(childAbs, childRel, child, ctx);
    else classifyShardDir(childAbs, childRel, ctx);
  }
}

// 分片目录只收直接放在里面的 *.json；其余（子目录、非 JSON 文件）都要求先归类
function classifyShardDir(abs, rel, ctx) {
  for (const name of sortedNames(abs)) {
    const childAbs = path.join(abs, name);
    const childRel = `${rel}/${name}`;
    if (IGNORED_NAMES.has(name)) continue;
    const globalRule = GLOBAL_PATTERNS.find(([re]) => re.test(name));
    if (globalRule) {
      ctx.excluded.push({ path: childRel, reason: globalRule[1].reason });
      continue;
    }
    const stat = fs.lstatSync(childAbs);
    if (stat.isFile() && name.endsWith('.json')) ctx.include.push(childRel);
    else if (stat.isSymbolicLink()) ctx.problems.push(`${childRel}：data/ 下不允许符号链接（可能指向用户数据）`);
    else ctx.problems.push(`${childRel}${stat.isDirectory() ? '/' : ''}：分片目录里只能放 *.json 文件，请移走或在 DATA_LAYOUT 里归类`);
  }
}

function classifyData(repoRoot, includeIeltsLocal) {
  const ctx = { include: [], excluded: [], problems: [], includeIeltsLocal };
  const dataDir = path.join(repoRoot, 'data');
  if (!fs.existsSync(dataDir)) throw stageError('E_STAGE_PRIVACY', '找不到 data/ 目录');
  classifyDir(dataDir, 'data', DATA_LAYOUT, ctx);
  return ctx;
}

// ---------- 4. 模块收集与静态扫描 ----------
function collectModules(repoRoot) {
  const modules = [];
  const excluded = [];
  const problems = [];
  for (const dir of MODULE_DIRS) {
    const abs = path.join(repoRoot, dir);
    if (!fs.existsSync(abs)) {
      problems.push(`找不到 ${dir}/ 目录`);
      continue;
    }
    for (const name of sortedNames(abs)) {
      if (!name.endsWith('.js')) continue;
      const rel = `${dir}/${name}`;
      const stat = fs.lstatSync(path.join(abs, name));
      if (!stat.isFile()) {
        problems.push(`${rel}：不是普通文件（不支持符号链接或目录）`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(EXCLUDED_MODULES, rel)) excluded.push({ path: rel, reason: EXCLUDED_MODULES[rel] });
      else modules.push(rel);
    }
  }
  for (const rel of EXTRA_MODULES) {
    if (fs.existsSync(path.join(repoRoot, rel))) modules.push(rel);
    else problems.push(`找不到 ${rel}`);
  }
  return { modules, excluded, problems };
}

function resolveRequire(fromRel, spec, moduleSet) {
  if (spec.startsWith('node:')) return NODE_PREFIXABLE.has(spec.slice(5)) ? { builtin: spec.slice(5) } : null;
  if (SHIM_BUILTINS.has(spec)) return { builtin: spec };
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  if (base.startsWith('../')) return null;
  for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}/index.js`]) {
    if (moduleSet.has(candidate)) return { module: candidate };
  }
  return null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// fs / path / crypto：找出绑定到 require('<模块>')（含 node: 前缀）的变量名和解构出的名字，再检查 <变量>.<成员>
function scanBuiltinMembers(text, moduleName, supported, at, problems) {
  const check = (member, index) => {
    if (!supported.has(member)) problems.push(`${at(index)} ${moduleName}.${member} 不在 App 的 ${moduleName} shim 支持范围内（${[...supported].join('、')}）`);
  };
  const requireExpr = `require\\(\\s*['"](?:node:)?${escapeRegExp(moduleName)}['"]\\s*\\)`;
  const bindings = new Set();
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${requireExpr}`, 'g'))) bindings.add(m[1]);
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${requireExpr}`, 'g'))) {
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].trim();
      if (name) check(name, m.index);
    }
  }
  for (const m of text.matchAll(new RegExp(`${requireExpr}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g'))) check(m[1], m.index);
  for (const name of bindings) {
    const re = new RegExp(`(^|[^.\\w$])${escapeRegExp(name)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    for (const m of text.matchAll(re)) check(m[2], m.index);
  }
}

// 扫描一个模块：require 闭包、fs / path / crypto / process 用法、shim 不提供的全局能力。
// 不剥离注释：注释里写出的不支持用法也会让构建失败（宁可误报，不放过 R9）。
function scanModule(rel, text, moduleSet) {
  const problems = [];
  const optionalMissing = [];
  const lines = text.split('\n');
  const at = (index) => `${rel}:${lineOf(text, index)}`;

  const requireRe = /(^|[^.\w$])require\s*\(/g;
  let match;
  while ((match = requireRe.exec(text))) {
    const argStart = match.index + match[0].length;
    const literal = /^\s*(['"])([^'"\\\n]+)\1\s*\)/.exec(text.slice(argStart, argStart + 300));
    if (!literal) {
      problems.push(`${at(match.index)} require 的参数不是字符串字面量，无法静态检查`);
      continue;
    }
    const spec = literal[2];
    if (resolveRequire(rel, spec, moduleSet)) continue;
    const lineText = lines[lineOf(text, match.index) - 1] || '';
    const optional = (OPTIONAL_REQUIRES[rel] || []).includes(spec) && /\btry\b/.test(lineText);
    if (optional) optionalMissing.push(`${rel} → ${spec}`);
    else if (!spec.startsWith('./') && !spec.startsWith('../')) problems.push(`${at(match.index)} require('${spec}') 不在 App shim 支持的内置模块里（${[...SHIM_BUILTINS].join('、')}）`);
    else problems.push(`${at(match.index)} require('${spec}') 解析不到 pack 里的模块（被排除或不存在）`);
  }

  for (const [moduleName, supported] of Object.entries(SHIM_MEMBERS)) scanBuiltinMembers(text, moduleName, supported, at, problems);

  for (const m of text.matchAll(/(^|[^.\w$])process\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    if (!PROCESS_SUPPORTED.has(m[2])) problems.push(`${at(m.index)} process.${m[2]} 不在 App 的 process shim 支持范围内（${[...PROCESS_SUPPORTED].join('、')}）`);
  }
  for (const rule of UNSUPPORTED_GLOBALS) {
    for (const m of text.matchAll(rule.re)) problems.push(`${at(m.index)} ${rule.what(m)} 在 App 里没有 shim`);
  }
  return { problems, optionalMissing };
}

// ---------- 5. 生成 pack ----------
function readUtf8(repoRoot, rel, problems) {
  const bytes = fs.readFileSync(path.join(repoRoot, rel));
  try {
    return { bytes, text: strictUtf8.decode(bytes) };
  } catch (_) {
    problems.push(`${rel}：不是合法的 UTF-8 文本`);
    return null;
  }
}

function git(repoRoot, args) {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// <git 短哈希>[+dirty]，仓库不是 git 工作区（或 git 不可用）时返回 nogit
function gitLabel(repoRoot, paths) {
  try {
    const top = git(repoRoot, ['rev-parse', '--show-toplevel']);
    if (fs.realpathSync(top) !== fs.realpathSync(repoRoot)) return 'nogit';
    const head = git(repoRoot, ['rev-parse', '--short=7', 'HEAD']);
    const dirty = git(repoRoot, ['status', '--porcelain', '--untracked-files=all', '--', ...paths]) !== '';
    return dirty ? `${head}+dirty` : head;
  } catch (_) {
    return 'nogit';
  }
}

function categoryOf(relPath) {
  return path.posix.dirname(relPath);
}

function assertPackPaths(paths, includeIeltsLocal) {
  const problems = [];
  for (const p of paths) {
    for (const rule of FORBIDDEN_PATH_RULES) {
      if (rule.unlessIeltsLocal && includeIeltsLocal) continue;
      if (rule.re.test(p)) problems.push(`${p}：${rule.why}，不允许进 pack`);
    }
    if (!ALLOWED_PATH_RULES.some((re) => re.test(p))) problems.push(`${p}：不在允许打包的路径范围内`);
  }
  if (problems.length) throw stageError('E_STAGE_PRIVACY', '打包结果的安全断言失败（规则有漏洞，必须先修）', problems);
}

/**
 * 校验并生成 content.pack（不写文件）。
 * @param {{repoRoot?: string, includeIeltsLocal?: boolean, validate?: boolean, buildId?: string}} [options]
 *   buildId 只给测试固定用，正常构建不传
 * @returns {{manifest: object, buffer: Uint8Array, files: Map<string, string>, report: object}}
 */
function buildPack(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const includeIeltsLocal = !!options.includeIeltsLocal;

  // 2. 数据校验
  let validation = { ran: false, errors: [], warnings: [] };
  if (options.validate !== false) validation = runValidate(repoRoot);
  if (validation.errors.length) throw stageError('E_STAGE_VALIDATE', `数据校验有 ${validation.errors.length} 个错误（npm run validate 可复现）`, validation.errors);

  // 3、4. 隐私分类 + 模块扫描；问题一次性全部报出
  const data = classifyData(repoRoot, includeIeltsLocal);
  const modules = collectModules(repoRoot);
  const problems = [...data.problems, ...modules.problems];
  const moduleSet = new Set(modules.modules);
  const sources = [];
  const optionalMissing = [];
  for (const rel of modules.modules) {
    const source = readUtf8(repoRoot, rel, problems);
    if (!source) continue;
    const scan = scanModule(rel, source.text, moduleSet);
    problems.push(...scan.problems);
    optionalMissing.push(...scan.optionalMissing);
    sources.push({ path: rel, kind: 'module', ...source });
  }
  for (const rel of data.include) {
    const source = readUtf8(repoRoot, rel, problems);
    if (source) sources.push({ path: rel, kind: 'content', ...source });
  }
  if (problems.length) throw stageError('E_STAGE_CHECK', `stage 检查发现 ${problems.length} 个问题`, problems);

  sources.sort(byPath);
  assertPackPaths(sources.map((s) => s.path), includeIeltsLocal);

  // buildId：内容哈希代替时间戳，保证同输入同字节
  const contentHash = sha1(JSON.stringify(sources.map((s) => [s.path, s.kind, sha1(s.bytes)]))).slice(0, 12);
  const buildId = options.buildId || `${gitLabel(repoRoot, sources.map((s) => s.path))}.${contentHash}`;
  const excludedModules = modules.excluded.map((e) => e.path).sort();
  const buffer = packFormat.encode(
    sources.map(({ path: p, kind, text }) => ({ path: p, kind, text })),
    { kind: 'app', buildId, fresh: null, root: packFormat.DEFAULT_ROOT, excluded: excludedModules },
  );

  // 自检：解码回来逐条和源文件字节比对，保证 App 读到的就是仓库里的原字节
  const pack = packFormat.open(buffer);
  pack.verify();
  for (const source of sources) {
    if (!Buffer.from(pack.bytes(source.path)).equals(source.bytes)) {
      throw stageError('E_STAGE_SELFCHECK', `自检失败：${source.path} 打包后的字节与源文件不一致`);
    }
  }

  const files = new Map(sources.map((s) => [s.path, s.text]));
  const categories = new Map();
  for (const source of sources) {
    const name = categoryOf(source.path);
    const bucket = categories.get(name) || { name, files: 0, bytes: 0 };
    bucket.files++;
    bucket.bytes += source.bytes.length;
    categories.set(name, bucket);
  }
  const manifest = pack.manifest;
  const report = {
    format: 'nce-pack-report/1',
    buildId,
    pack: {
      file: 'content.pack',
      bytes: buffer.length,
      sha1: sha1(buffer),
      manifestBytes: buffer.length - manifest.stats.bytes - 12,
      payloadBytes: manifest.stats.bytes,
    },
    stats: { entries: sources.length, modules: manifest.stats.modules, contentFiles: manifest.stats.contentFiles },
    categories: [...categories.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    excluded: { modules: modules.excluded, data: data.excluded },
    optionalRequires: optionalMissing,
    // 走到这里说明 assertPackPaths 已通过：pack 里没有 data/profiles/、data/backups/、.env 等路径
    privacy: { checkedPaths: sources.length, forbiddenRules: FORBIDDEN_PATH_RULES.length, violations: 0 },
    validation: { ran: validation.ran, errors: validation.errors.length, warnings: validation.warnings },
    options: { includeIeltsLocal },
  };
  return { manifest, buffer, files, report };
}

// ---------- 输出目录 ----------
// 输出目录只能放 stage 自己的产物，防止 --out 指错把别的目录清掉
function prepareOutDir(out, repoRoot) {
  const relToRepo = path.relative(out, repoRoot);
  if (relToRepo === '' || (!relToRepo.startsWith('..') && !path.isAbsolute(relToRepo))) {
    throw stageError('E_STAGE_OUT', `输出目录 ${out} 是仓库根目录或它的上级，拒绝写入`);
  }
  if (!fs.existsSync(out)) {
    fs.mkdirSync(path.join(out, 'runtime'), { recursive: true });
    return;
  }
  if (!fs.statSync(out).isDirectory()) throw stageError('E_STAGE_OUT', `输出路径 ${out} 不是目录`);
  const unknown = [];
  const leftovers = [];
  for (const name of fs.readdirSync(out)) {
    if (IGNORED_NAMES.has(name) || OUT_OWNED.has(name)) continue;
    if (OUT_LEFTOVER.test(name)) leftovers.push(name);
    else unknown.push(name);
  }
  const runtimeDir = path.join(out, 'runtime');
  if (fs.existsSync(runtimeDir)) {
    if (!fs.statSync(runtimeDir).isDirectory()) unknown.push('runtime（不是目录）');
    else for (const name of fs.readdirSync(runtimeDir)) if (!name.endsWith('.js') && !IGNORED_NAMES.has(name)) unknown.push(`runtime/${name}`);
  }
  if (unknown.length) throw stageError('E_STAGE_OUT', `输出目录 ${out} 里有不是 stage 产物的文件，拒绝覆盖（请换一个空目录或手动清理）`, unknown);
  for (const name of leftovers) fs.unlinkSync(path.join(out, name)); // 上次中断留下的临时文件
  fs.mkdirSync(runtimeDir, { recursive: true });
}

function writeFileAtomic(file, bytes) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, file);
}

// 运行时脚本清单（沿用 T0 版 stageRuntime 的规则）：userscripts.json 里列出的文件缺一个就失败，
// 让 Xcode 构建随之失败，避免装出注入不完整的 App。在写任何产物之前检查。
function collectRuntime(repoRoot) {
  const srcDir = path.join(repoRoot, 'ios', 'runtime');
  const available = fs.existsSync(srcDir) ? sortedNames(srcDir).filter((name) => name.endsWith('.js')) : [];
  const present = new Set(available.map((name) => `runtime/${name}`));
  const listed = [...USERSCRIPTS.always, ...USERSCRIPTS.selftest];
  const missing = listed.filter((p) => !present.has(p));
  if (missing.length) throw stageError('E_STAGE_RUNTIME', 'userscripts.json 清单里的运行时脚本不存在（应在 ios/runtime/ 下）', missing);
  return {
    srcDir,
    available,
    copied: available.map((name) => `runtime/${name}`),
    notInjected: [...present].filter((p) => !listed.includes(p)),
  };
}

// 把 ios/runtime/*.js 同步到 <out>/runtime/（先删掉源目录里已经没有的旧脚本），注入清单按 §8.2 原样写出
function syncRuntime(runtime, out) {
  const destDir = path.join(out, 'runtime');
  for (const name of fs.readdirSync(destDir)) {
    if (name.endsWith('.js') && !runtime.available.includes(name)) fs.unlinkSync(path.join(destDir, name));
  }
  for (const name of runtime.available) fs.copyFileSync(path.join(runtime.srcDir, name), path.join(destDir, name));
  writeJSONAtomic(path.join(out, 'userscripts.json'), USERSCRIPTS);
}

/**
 * 完整 stage：运行时清单检查 → LFS 检查 → buildPack → 写出 <out>/{content.pack, pack-report.json, userscripts.json, runtime/}。
 * 任何检查失败都在写产物之前抛出。
 * @param {{out?: string, checkLfs?: boolean, repoRoot?: string, includeIeltsLocal?: boolean, validate?: boolean, buildId?: string}} [options]
 *   out 默认 <repoRoot>/ios/build/app；checkLfs 默认 true
 * @returns {object} report（同 pack-report.json）
 */
function stage(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const out = path.resolve(options.out || path.join(repoRoot, 'ios', 'build', 'app'));
  prepareOutDir(out, repoRoot);
  const runtime = collectRuntime(repoRoot);
  const lfs = options.checkLfs === false ? { skipped: true } : checkLfs(repoRoot);
  const publicStats = measurePublic(repoRoot);
  const built = buildPack({ ...options, repoRoot });

  syncRuntime(runtime, out);
  writeFileAtomic(path.join(out, 'content.pack'), built.buffer);
  const report = {
    ...built.report,
    lfs,
    public: publicStats,
    runtime: { copied: runtime.copied, notInjected: runtime.notInjected },
  };
  writeJSONAtomic(path.join(out, 'pack-report.json'), report);
  return report;
}

// ---------- 命令行 ----------
const USAGE = `用法：node scripts/ios-stage.js [--out <目录>] [--include-ielts-local] [--no-validate]
  --out <目录>            输出目录（按当前工作目录解析），默认 ios/build/app
  --include-ielts-local   连同 data/ielts/local/ 私有资料一起打包（默认不打包）
  --no-validate           跳过数据校验
  -h, --help              显示本说明`;

function printSummary(report, out, repoRoot) {
  const log = (line) => console.log(`[ios-stage] ${line}`);
  const v = report.validation;
  log(v.ran ? `数据校验：0 个错误，${v.warnings.length} 个警告` : '数据校验：已跳过（--no-validate）');
  for (const warning of v.warnings) console.warn(`[ios-stage]   警告：${warning}`);
  if (report.lfs.skipped) log('原声检查：已跳过');
  else {
    const { files, bytes, pathAudio } = report.lfs;
    log(`原声检查：${files} 个 MP3 都是真实音频（${formatBytes(bytes)}）`);
    log(`闯关录音检查：${pathAudio.files ? `${pathAudio.files} 个 MP3 都是真实音频（${formatBytes(pathAudio.bytes)}）` : '没有录音'}`);
  }
  log(`隐私检查：通过；排除 ${report.excluded.data.length} 项 data 条目（${report.excluded.data.map((e) => e.path).join('、') || '无'}）`);
  log(`模块扫描：${report.stats.modules} 个模块，require 闭包完整；排除 ${report.excluded.modules.length} 个只给脚本用的模块；可选缺失 ${report.optionalRequires.join('、') || '无'}`);
  log(`content.pack：${report.stats.entries} 个条目（模块 ${report.stats.modules} / 内容 ${report.stats.contentFiles}），${formatBytes(report.pack.bytes)}，sha1 ${report.pack.sha1.slice(0, 12)}，buildId ${report.buildId}`);
  log('体积统计：');
  const moduleBytes = report.categories.filter((c) => !c.name.startsWith('data')).reduce((sum, c) => sum + c.bytes, 0);
  const contentBytes = report.categories.filter((c) => c.name.startsWith('data')).reduce((sum, c) => sum + c.bytes, 0);
  const p = report.public;
  const rows = [
    ['pack：代码（lib、routes、answer-match）', moduleBytes],
    ['pack：内容分片（data/）', contentBytes],
    [`public/audio/nce 原声 ${p.audioNce.files} 个（folder reference，不进 pack）`, p.audioNce.bytes],
    [`public/audio/pronunc 发音 ${p.audioPronunc.files} 个（folder reference，不进 pack）`, p.audioPronunc.bytes],
    [`public/ 其余 ${p.other.files} 个文件`, p.other.bytes],
    ['App 资源合计（public/ + content.pack，不含可执行文件）', p.total.bytes + report.pack.bytes],
  ];
  for (const [label, bytes] of rows) console.log(`[ios-stage]   ${formatBytes(bytes).padStart(9)}  ${label}`);
  if (report.runtime.notInjected.length) log(`提示：这些运行时脚本已拷贝但不在注入清单里：${report.runtime.notInjected.join('、')}`);
  log(`输出：${toPosix(path.relative(repoRoot, out)) || '.'}/{content.pack, pack-report.json, userscripts.json, runtime/（${report.runtime.copied.length} 个脚本）}`);
}

function main(argv) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        out: { type: 'string' },
        'include-ielts-local': { type: 'boolean' },
        'no-validate': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    console.error(`[ios-stage] 参数错误：${error.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.out === '') {
    console.error(`[ios-stage] 参数错误：--out 不能为空\n${USAGE}`);
    return 2;
  }
  const repoRoot = DEFAULT_REPO_ROOT;
  const out = path.resolve(args.out || path.join(repoRoot, 'ios', 'build', 'app'));
  try {
    const report = stage({ out, repoRoot, includeIeltsLocal: !!args['include-ielts-local'], validate: !args['no-validate'] });
    printSummary(report, out, repoRoot);
    return 0;
  } catch (error) {
    if (error.code && String(error.code).startsWith('E_STAGE')) {
      console.error(`[ios-stage] 失败：${error.message}`);
      return 1;
    }
    throw error; // 非预期错误带堆栈抛出，便于定位
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  buildPack,
  stage,
  // 以下给 scripts/test-ios-pack.js 用
  checkLfs,
  scanModule,
  classifyData,
  USERSCRIPTS,
  EXCLUDED_MODULES,
};

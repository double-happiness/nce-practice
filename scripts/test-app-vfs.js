'use strict';
/*
 * iOS 离线 App 运行时 —— VFS、Node shim、CommonJS 加载器测试（依据 docs/design/ios-standalone-app-20261216.md §4.3–4.5、§5.2–5.4、§8.3、§14.3 T4）
 *
 * 运行：node scripts/test-app-vfs.js      有失败时退出码 1
 *
 * 覆盖：
 *   - path shim 与 Node path.posix 对拍；
 *   - VFS 读写、错误码与 message、路径规范化与逃逸、目录操作、原子写（tmp→rename 合并成一次正式写）、
 *     损坏文件另存（跨启动 pid 不同，备份不重名）；
 *   - 落盘批次：合并、rename 顺序、restoreBatch、flush（排队与等待、失败重试）、启动安全阀（overlay 未装载 / 装载失败禁止写）；
 *   - 多档案：首启写 profiles.json、create/remove 产生目录 rename 进 .trash、空档案不产生 rename、重启后装载；
 *   - fs/crypto/process/@anthropic-ai/sdk shim，不支持的调用抛 E_APP_UNSUPPORTED；
 *   - 加载器：解析顺序、exports/module.exports、缓存与循环依赖（与 Node 原生 require 对拍）、出错不进缓存、sourceURL 行号；
 *   - 用加载器原样加载真实 lib：data/ielts/词典等结果与 Node 原生 require 对拍；全部 routes/*.js 能在假 express 下加载。
 *
 * 【隔离】不写仓库：VFS 全在内存；Node 原生对拍时把用到的 lib 与内容复制到系统临时目录，在子进程里 require，结束后删除。
 */

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const nodeCrypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { createVfs, compactOps } = require('../ios/runtime/vfs.js');
const { createNodeShims } = require('../ios/runtime/node-shims.js');
const { createLoader } = require('../ios/runtime/cjs-loader.js');

// ---------- 小工具 ----------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function expectCode(fn, code, messageIncludes) {
  let caught = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, `应抛出 ${code}，实际没有抛错`);
  assert.strictEqual(caught.code, code, `应抛出 ${code}，实际 ${caught.code}：${caught.message}`);
  if (messageIncludes) assert.ok(caught.message.includes(messageIncludes), `错误信息应包含「${messageIncludes}」，实际：${caught.message}`);
  return caught;
}

// lib 里有 console.log/error（如档案初始化提示、损坏文件提示）；测试时收起来，避免刷屏
function quiet(fn) {
  const saved = { log: console.log, error: console.error, warn: console.warn };
  const lines = [];
  console.log = console.error = console.warn = (...args) => lines.push(args.join(' '));
  try {
    const result = fn();
    return { result, lines };
  } finally {
    Object.assign(console, saved);
  }
}

const sha1 = (text) => nodeCrypto.createHash('sha1').update(text).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- 仓库文件 → 内存（模拟 content.pack；T3 的 buildPack 就绪前用这份最小实现，只在测试里用）----------
const EXCLUDED_MODULES = new Set(['word-pick.js', 'word-match.js', 'nce-official-util.js', 'pronunc-util.js', 'answer-variant.js', 'snapshot.js']);
const CONTENT_DIRS = ['questions', 'lessons', 'articles', 'transforms', 'dialogues'];
const CONTENT_FILES = ['questions.json', 'lessons.json', 'meta.json', 'official/passages.json', 'global-vocab.json', 'word-enrich.json', 'reference/cambridge-grammar.json', 'lesson-texts.json'];
const IELTS_DIRS = ['vocab', 'writing', 'speaking', 'listening', 'reading', 'knowledge'];

function readRepoFile(rel, into) {
  into.set(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}
function readRepoDir(rel, into, filter) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  for (const name of fs.readdirSync(abs).sort()) {
    const child = `${rel}/${name}`;
    if (fs.statSync(path.join(ROOT, child)).isDirectory()) readRepoDir(child, into, filter);
    else if (!filter || filter(name)) readRepoFile(child, into);
  }
}

function loadCodeFiles() {
  const files = new Map();
  readRepoDir('lib', files, (name) => name.endsWith('.js') && !EXCLUDED_MODULES.has(name));
  readRepoDir('routes', files, (name) => name.endsWith('.js'));
  readRepoFile('public/js/answer-match.js', files);
  return files;
}
function loadContentFiles() {
  const files = new Map();
  for (const dir of CONTENT_DIRS) readRepoDir(`data/${dir}`, files, (name) => name.endsWith('.json'));
  for (const file of CONTENT_FILES) readRepoFile(`data/${file}`, files);
  for (const name of fs.readdirSync(path.join(ROOT, 'data')).sort()) {
    if (/^word-lexicon.*\.json$/.test(name)) readRepoFile(`data/${name}`, files);
  }
  for (const dir of IELTS_DIRS) readRepoDir(`data/ielts/${dir}`, files, (name) => name.endsWith('.json'));
  readRepoFile('data/ielts/plan.json', files);
  readRepoFile('data/ielts/rubrics.json', files);
  return files;
}

const CODE = loadCodeFiles();
const CONTENT = loadContentFiles();
const ALL = new Map([...CODE, ...CONTENT]);

// 假的原生持久层：按 §8.4 fs.commit 的语义把 ops 应用到一个 Map（rename 的源不存在时报错，和 moveItem 一样）
function applyOps(disk, ops) {
  for (const op of ops) {
    if (op.op === 'write') {
      disk.set(op.path, op.text);
      continue;
    }
    let moved = 0;
    if (disk.has(op.from)) {
      disk.set(op.to, disk.get(op.from));
      disk.delete(op.from);
      moved++;
    }
    for (const key of Array.from(disk.keys())) {
      if (key.startsWith(op.from + '/')) {
        disk.set(op.to + key.slice(op.from.length), disk.get(key));
        disk.delete(key);
        moved++;
      }
    }
    if (!moved) throw Object.assign(new Error(`E_NOT_FOUND: rename 源不存在 ${op.from}`), { code: 'E_NOT_FOUND' });
  }
}
// 原生装载 overlay 时排除 .trash/、*.tmp.*、*.corrupt.*（§5.2）
function overlayFromDisk(disk) {
  const out = new Map();
  for (const [key, text] of disk) {
    if (key.includes('/.trash/') || key.includes('.tmp.') || key.includes('.corrupt.')) continue;
    out.set(key, text);
  }
  return out;
}
function assertDiskMatches(disk, vfs) {
  const expected = vfs.overlayFiles();
  assert.deepStrictEqual(Array.from(disk.keys()).sort(), Array.from(expected.keys()).sort(), '原生持久层的文件列表应与 VFS 一致');
  for (const [key, text] of expected) assert.strictEqual(disk.get(key), text, `原生持久层 ${key} 的内容应与 VFS 一致`);
}

// 一套运行时：VFS + shim + 加载器（express 用假的 Router，只为让 routes/*.js 能加载）
function fakeExpress() {
  const express = () => ({});
  express.Router = () => ({ get() {}, post() {}, delete() {} });
  express.json = () => (req, res, next) => next();
  express.static = () => (req, res, next) => next();
  return express;
}
function createRuntime({ base = CODE, overlay = new Map(), fresh = true, commit, env, log, mount = true } = {}) {
  const vfs = createVfs({ commit });
  vfs.mountBase(base);
  if (mount) vfs.mountOverlay(overlay, { fresh });
  const logs = [];
  const shims = createNodeShims({ vfs, env, log: log || ((level, msg, ctx) => logs.push({ level, msg, ctx })) });
  const express = fakeExpress();
  const loader = createLoader({ sources: base, builtins: { ...shims.builtins, express }, globals: { process: shims.process } });
  return { vfs, shims, loader, logs, express, req: (id) => loader.require(id) };
}

// ======================================================================
// path shim
// ======================================================================
test('path shim 与 Node path.posix 对拍', () => {
  const { path: p } = createNodeShims({ vfs: createVfs(), log() {} });
  const posix = path.posix;
  const samples = ['', '.', '..', '/', '//', '///a//b/', 'a/b/../../..', '/a/b/../../../c', './a/./b/', 'a/.b', '.bashrc', 'a.b.c', '/x/y.tar.gz', 'dir/', '/nce/lib/..', 'a/..'];
  for (const s of samples) {
    assert.strictEqual(p.normalize(s), posix.normalize(s), `normalize(${JSON.stringify(s)})`);
    assert.strictEqual(p.dirname(s), posix.dirname(s), `dirname(${JSON.stringify(s)})`);
    assert.strictEqual(p.basename(s), posix.basename(s), `basename(${JSON.stringify(s)})`);
    assert.strictEqual(p.extname(s), posix.extname(s), `extname(${JSON.stringify(s)})`);
    assert.strictEqual(p.isAbsolute(s), posix.isAbsolute(s), `isAbsolute(${JSON.stringify(s)})`);
  }
  for (const [s, ext] of [['/a/b.json', '.json'], ['b.json', 'b.json'], ['/a/b.json/', '.json'], ['x.js', 's'], ['aaa', 'a']]) {
    assert.strictEqual(p.basename(s, ext), posix.basename(s, ext), `basename(${s}, ${ext})`);
  }
  const joins = [[], [''], ['/nce/lib', '..', 'data'], ['a', '', 'b/', '../c'], ['/a', '/b'], ['a', '..', '..']];
  for (const args of joins) assert.strictEqual(p.join(...args), posix.join(...args), `join(${JSON.stringify(args)})`);
  // resolve 的 cwd 是虚拟根 /nce
  const resolves = [[], ['data'], ['/a', 'b', '../c'], ['x', '/y', 'z'], ['..', '..', 'q'], ['data/ielts', '']];
  for (const args of resolves) assert.strictEqual(p.resolve(...args), posix.resolve('/nce', ...args), `resolve(${JSON.stringify(args)})`);
  const relatives = [['/nce/lib', '/nce/data/x.json'], ['/a/b/c', '/a'], ['/a', '/a/b/c'], ['/', '/x'], ['/x', '/'], ['/a/bc', '/a/b'], ['lib', 'data']];
  for (const [a, b] of relatives) assert.strictEqual(p.relative(a, b), posix.relative(posix.resolve('/nce', a), posix.resolve('/nce', b)), `relative(${a}, ${b})`);
  assert.strictEqual(p.sep, '/');
  assert.strictEqual(p.posix, p);
  expectCode(() => p.parse('/a/b'), 'E_APP_UNSUPPORTED', 'path.parse');
  expectCode(() => p.join('a', 1), 'ERR_INVALID_ARG_TYPE');
});

// ======================================================================
// VFS 基础
// ======================================================================
function makeVfs(baseFiles, overlayFiles, fresh) {
  const vfs = createVfs();
  vfs.mountBase(new Map(Object.entries(baseFiles || { 'data/meta.json': '{"books":[]}', 'lib/x.js': 'module.exports=1' })));
  vfs.mountOverlay(new Map(Object.entries(overlayFiles || {})), { fresh: fresh === undefined ? !overlayFiles : fresh });
  return vfs;
}

test('读：overlay 优先于 base；错误码与 message 格式同 Node', () => {
  const vfs = makeVfs({ 'data/lesson-texts.json': 'base', 'data/meta.json': '{}' }, { 'data/lesson-texts.json': 'mine' }, false);
  assert.strictEqual(vfs.readFile('/nce/data/lesson-texts.json'), 'mine');
  assert.strictEqual(vfs.readFile('/nce/data/meta.json'), '{}');
  assert.strictEqual(vfs.readFile('data/meta.json'), '{}', '相对路径按虚拟根解析');
  const e = expectCode(() => vfs.readFile('/nce/data/nope.json'), 'ENOENT');
  assert.strictEqual(e.message, "ENOENT: no such file or directory, open '/nce/data/nope.json'");
  assert.strictEqual(e.errno, -2);
  assert.strictEqual(e.syscall, 'open');
  assert.strictEqual(e.path, '/nce/data/nope.json');
  // 读目录：与 Node 原生 readFileSync(目录) 对拍（message 不带路径、没有 path 属性，errno/syscall 相同）
  const dirErr = expectCode(() => vfs.readFile('/nce/data'), 'EISDIR');
  let nodeDirErr = null;
  try {
    fs.readFileSync(os.tmpdir(), 'utf8');
  } catch (err) {
    nodeDirErr = err;
  }
  assert.ok(nodeDirErr, 'Node 读目录应抛错');
  assert.strictEqual(dirErr.message, 'EISDIR: illegal operation on a directory, read');
  for (const key of ['message', 'code', 'errno', 'syscall']) assert.strictEqual(dirErr[key], nodeDirErr[key], `EISDIR 的 ${key} 应与 Node 一致`);
  assert.strictEqual('path' in dirErr, 'path' in nodeDirErr, 'EISDIR 是否带 path 应与 Node 一致');
  expectCode(() => vfs.readFile('/nce/data/meta.json/x'), 'ENOTDIR');
  assert.strictEqual(vfs.exists('/nce/data'), true);
  assert.strictEqual(vfs.exists('/nce/data/meta.json'), true);
  assert.strictEqual(vfs.exists('/nce/data/none'), false);
  assert.strictEqual(vfs.exists('/nce'), true);
});

test('路径规范化与逃逸：.. 越出虚拟根抛 E_PATH，existsSync 返回 false', () => {
  const vfs = makeVfs();
  assert.strictEqual(vfs.readFile('/nce/lib/../data/./meta.json'), '{"books":[]}');
  assert.strictEqual(vfs.readFile('/nce//data///meta.json'), '{"books":[]}');
  expectCode(() => vfs.readFile('/nce/../etc/passwd'), 'E_PATH');
  expectCode(() => vfs.readFile('/nce/data/../../../etc/passwd'), 'E_PATH');
  expectCode(() => vfs.readFile('/ncefake/data/meta.json'), 'E_PATH');
  expectCode(() => vfs.readFile('../outside'), 'E_PATH');
  expectCode(() => vfs.writeFile('/nce/data/../../x.json', '1'), 'E_PATH');
  expectCode(() => vfs.rename('/nce/data/meta.json', '/tmp/x'), 'E_PATH');
  assert.strictEqual(vfs.exists('/nce/../etc'), false);
  assert.strictEqual(vfs.exists(123), false);
  expectCode(() => vfs.readFile(42), 'ERR_INVALID_ARG_TYPE');
  expectCode(() => vfs.readFile('/nce/data/a\u0000b'), 'ERR_INVALID_ARG_VALUE');
  // 写入路径的字符与长度要过原生侧校验（§8.4），在 VFS 里同步拦下，避免批次被原生永久拒收
  expectCode(() => vfs.writeFile('/nce/data/a\\b.json', '1'), 'E_PATH');
  expectCode(() => vfs.writeFile('/nce/data/a\u0001.json', '1'), 'E_PATH');
  expectCode(() => vfs.writeFile('/nce/data/' + 'x'.repeat(260) + '.json', '1'), 'E_PATH');
});

test('写：只允许 /nce/data/ 下；父目录必须存在；不能写到目录上', () => {
  const vfs = makeVfs();
  vfs.writeFile('/nce/data/a.json', '1');
  assert.strictEqual(vfs.readFile('/nce/data/a.json'), '1');
  expectCode(() => vfs.writeFile('/nce/lib/x.js', 'hack'), 'EROFS');
  expectCode(() => vfs.writeFile('/nce/top.json', '1'), 'EROFS');
  expectCode(() => vfs.writeFile('/nce/data/no/such/dir.json', '1'), 'ENOENT');
  expectCode(() => vfs.writeFile('/nce/data/meta.json/x', '1'), 'ENOTDIR');
  expectCode(() => vfs.writeFile('/nce/data', '1'), 'EROFS');
  vfs.mkdir('/nce/data/d', { recursive: true });
  expectCode(() => vfs.writeFile('/nce/data/d', '1'), 'EISDIR');
  expectCode(() => vfs.writeFile('/nce/data/b.json', 123), 'ERR_INVALID_ARG_TYPE');
});

test('mkdir：recursive 幂等并返回第一个新建目录；只在内存里，不产生落盘操作', () => {
  const vfs = makeVfs();
  assert.strictEqual(vfs.mkdir('/nce/data/profiles/p1/sub', { recursive: true }), '/nce/data/profiles');
  assert.strictEqual(vfs.mkdir('/nce/data/profiles/p1/sub', { recursive: true }), undefined);
  assert.strictEqual(vfs.exists('/nce/data/profiles/p1'), true);
  expectCode(() => vfs.mkdir('/nce/data/profiles'), 'EEXIST');
  expectCode(() => vfs.mkdir('/nce/data/x/y'), 'ENOENT');
  expectCode(() => vfs.mkdir('/nce/data/meta.json', { recursive: true }), 'EEXIST');
  expectCode(() => vfs.mkdir('/nce/data/meta.json/x', { recursive: true }), 'ENOTDIR');
  expectCode(() => vfs.mkdir('/nce/lib/new', { recursive: true }), 'EROFS');
  vfs.mkdir('/nce/data/flat');
  assert.strictEqual(vfs.exists('/nce/data/flat'), true);
  assert.strictEqual(vfs.takeBatch(), null, 'mkdir 不应产生落盘操作');
  // 包里一个 data/ 文件都没有时，data 目录本身也能建
  const empty = createVfs();
  empty.mountBase(new Map());
  empty.mountOverlay(new Map(), { fresh: true });
  empty.mkdir('/nce/data/profiles', { recursive: true });
  assert.strictEqual(empty.exists('/nce/data/profiles'), true);
});

test('readdir：base 与 overlay 合并、排序；不存在抛 ENOENT，文件抛 ENOTDIR', () => {
  const vfs = makeVfs({ 'data/q/b.json': '[]', 'data/q/a.json': '[]', 'data/meta.json': '{}' }, { 'data/q/c.json': '[]', 'data/profiles/default/progress.json': '{}' }, false);
  vfs.mkdir('/nce/data/q/sub');
  assert.deepStrictEqual(vfs.readdir('/nce/data/q'), ['a.json', 'b.json', 'c.json', 'sub']);
  assert.deepStrictEqual(vfs.readdir('/nce/data'), ['meta.json', 'profiles', 'q']);
  assert.deepStrictEqual(vfs.readdir('/nce'), ['data']);
  assert.deepStrictEqual(vfs.readdir('/nce/data/q/sub'), []);
  const e = expectCode(() => vfs.readdir('/nce/data/ielts/local'), 'ENOENT');
  assert.strictEqual(e.message, "ENOENT: no such file or directory, scandir '/nce/data/ielts/local'");
  expectCode(() => vfs.readdir('/nce/data/meta.json'), 'ENOTDIR');
});

test('rename：文件覆盖目标；包内文件只读；目录不能移进自己；非空目标 ENOTEMPTY', () => {
  const vfs = makeVfs({ 'data/meta.json': '{}', 'data/lesson-texts.json': 'base' }, { 'data/a.json': 'A', 'data/b.json': 'B' }, false);
  vfs.rename('/nce/data/a.json', '/nce/data/b.json');
  assert.strictEqual(vfs.readFile('/nce/data/b.json'), 'A');
  assert.strictEqual(vfs.exists('/nce/data/a.json'), false);
  expectCode(() => vfs.rename('/nce/data/meta.json', '/nce/data/m2.json'), 'EROFS');
  expectCode(() => vfs.rename('/nce/data/none.json', '/nce/data/x.json'), 'ENOENT');
  vfs.writeFile('/nce/data/lesson-texts.json', 'mine');
  expectCode(() => vfs.rename('/nce/data/lesson-texts.json', '/nce/data/lt.json'), 'EROFS');
  vfs.mkdir('/nce/data/d1/inner', { recursive: true });
  vfs.writeFile('/nce/data/d1/f.json', 'F');
  expectCode(() => vfs.rename('/nce/data/d1', '/nce/data/d1/inner/x'), 'EINVAL');
  vfs.mkdir('/nce/data/d2');
  vfs.writeFile('/nce/data/d2/g.json', 'G');
  expectCode(() => vfs.rename('/nce/data/d1', '/nce/data/d2'), 'ENOTEMPTY');
  expectCode(() => vfs.rename('/nce/data/d1', '/nce/data/b.json'), 'ENOTDIR');
  expectCode(() => vfs.rename('/nce/data/b.json', '/nce/data/d2'), 'EISDIR');
  vfs.mkdir('/nce/data/empty');
  vfs.rename('/nce/data/d1', '/nce/data/empty');
  assert.strictEqual(vfs.readFile('/nce/data/empty/f.json'), 'F');
  assert.deepStrictEqual(vfs.readdir('/nce/data/empty'), ['f.json', 'inner']);
  assert.strictEqual(vfs.exists('/nce/data/d1'), false);
  const e = expectCode(() => vfs.rename('/nce/data/zz', '/nce/data/yy'), 'ENOENT');
  assert.strictEqual(e.message, "ENOENT: no such file or directory, rename '/nce/data/zz' -> '/nce/data/yy'");
});

test('copyFile：可从包内复制到 overlay，记一次正式写', () => {
  const vfs = makeVfs({ 'data/meta.json': '{"m":1}' });
  vfs.copyFile('/nce/data/meta.json', '/nce/data/meta-copy.json');
  assert.strictEqual(vfs.readFile('/nce/data/meta-copy.json'), '{"m":1}');
  assert.deepStrictEqual(vfs.takeBatch().ops, [{ op: 'write', path: 'data/meta-copy.json', text: '{"m":1}' }]);
  expectCode(() => vfs.copyFile('/nce/data/none', '/nce/data/x'), 'ENOENT');
  expectCode(() => vfs.copyFile('/nce/data', '/nce/data/x'), 'EISDIR');
  expectCode(() => vfs.copyFile('/nce/data/meta.json', '/nce/lib/x'), 'EROFS');
});

// ======================================================================
// 原子写、损坏文件、批次合并
// ======================================================================
test('store.writeJSONAtomic：批次里只有正式文件的写，没有 .tmp；内存里不残留临时文件', () => {
  const rt = createRuntime({ overlay: new Map([['data/profiles/profiles.json', '{"current":"default","profiles":[{"id":"default","name":"默认档案"}]}']]), fresh: false });
  const store = rt.req('lib/store.js');
  rt.vfs.mkdir('/nce/data/profiles/default', { recursive: true });
  store.writeJSONAtomic('/nce/data/profiles/default/progress.json', { attempts: [1, 2] });
  store.writeJSONAtomic('/nce/data/profiles/default/progress.json', { attempts: [1, 2, 3] });
  const batch = rt.vfs.takeBatch();
  assert.ok(batch && typeof batch.batchId === 'string' && batch.batchId, '应有 batchId');
  assert.deepStrictEqual(batch.ops, [{ op: 'write', path: 'data/profiles/default/progress.json', text: JSON.stringify({ attempts: [1, 2, 3] }, null, 2) }]);
  assert.ok(!batch.ops.some((op) => /\.tmp\./.test(op.path || op.to || '')), '批次里不应出现 .tmp');
  assert.deepStrictEqual(rt.vfs.readdir('/nce/data/profiles/default'), ['progress.json']);
  assert.deepStrictEqual(store.readJSON('/nce/data/profiles/default/progress.json', null), { attempts: [1, 2, 3] });
  assert.strictEqual(rt.vfs.takeBatch(), null, '取走后应为空');
});

test('store.readJSON：JSON 损坏时另存 .corrupt.<pid>.<n> 并落盘，返回默认值', () => {
  const rt = createRuntime({ overlay: new Map([['data/profiles/default/srs.json', '{ broken']]), fresh: false });
  const store = rt.req('lib/store.js');
  const { result, lines } = quiet(() => store.readJSON('/nce/data/profiles/default/srs.json', { items: [] }));
  assert.deepStrictEqual(result, { items: [] });
  assert.ok(lines.some((l) => l.includes('JSON 解析失败')), '应打印损坏提示');
  const batch = rt.vfs.takeBatch();
  const pid = rt.shims.process.pid;
  assert.deepStrictEqual(batch.ops, [{ op: 'write', path: `data/profiles/default/srs.json.corrupt.${pid}.0`, text: '{ broken' }]);
  assert.strictEqual(rt.vfs.readFile('/nce/data/profiles/default/srs.json'), '{ broken', '原文件保持不动');
});

test('损坏文件备份跨启动不重名：两次启动的 pid 不同，第二次的备份不会覆盖第一次的', () => {
  const SRS = 'data/profiles/default/srs.json';
  const disk = new Map([[SRS, '{ broken 1']]);
  const names = [];
  for (const [boot, text] of [[1, '{ broken 1'], [2, '{ broken 2']]) {
    disk.set(SRS, text); // 第二次启动前文件又坏了一次（内容不同）
    // 每次启动都是全新的 VFS + shim + 加载器；原生装载 overlay 时排除 *.corrupt.*（§5.2），store.js 的计数从 0 开始
    const rt = createRuntime({ overlay: overlayFromDisk(disk), fresh: false });
    const store = rt.req('lib/store.js');
    quiet(() => store.readJSON(`/nce/${SRS}`, { items: {} }));
    const ops = rt.vfs.takeBatch().ops;
    assert.strictEqual(ops.length, 1, `第 ${boot} 次启动应只有一次备份写`);
    assert.strictEqual(ops[0].path, `${SRS}.corrupt.${rt.shims.process.pid}.0`);
    names.push(ops[0].path);
    applyOps(disk, ops);
  }
  assert.notStrictEqual(names[0], names[1], '两次启动的备份名应不同');
  assert.strictEqual(disk.get(names[0]), '{ broken 1', '第一次的备份应原样保留');
  assert.strictEqual(disk.get(names[1]), '{ broken 2');
});

test('批次合并：同一文件只留最后内容；rename 保持顺序且作为屏障', () => {
  const vfs = makeVfs();
  vfs.mkdir('/nce/data/profiles/p1', { recursive: true });
  vfs.writeFile('/nce/data/profiles/p1/a.json', 'v1');
  vfs.writeFile('/nce/data/x.json', 'x1');
  vfs.writeFile('/nce/data/profiles/p1/a.json', 'v2');
  vfs.mkdir('/nce/data/profiles/.trash', { recursive: true });
  vfs.rename('/nce/data/profiles/p1', '/nce/data/profiles/.trash/p1-1');
  vfs.mkdir('/nce/data/profiles/p1', { recursive: true });
  vfs.writeFile('/nce/data/profiles/p1/a.json', 'v3');
  vfs.writeFile('/nce/data/x.json', 'x2');
  assert.strictEqual(vfs.stats().dirtyCount, 4);
  assert.deepStrictEqual(vfs.takeBatch().ops, [
    { op: 'write', path: 'data/profiles/p1/a.json', text: 'v2' },
    { op: 'rename', from: 'data/profiles/p1', to: 'data/profiles/.trash/p1-1' },
    { op: 'write', path: 'data/profiles/p1/a.json', text: 'v3' },
    { op: 'write', path: 'data/x.json', text: 'x2' },
  ]);
  // compactOps 单独验证：rename 的 to 也算屏障
  assert.deepStrictEqual(
    compactOps([
      { op: 'write', path: 'data/b', text: '1' },
      { op: 'rename', from: 'data/a', to: 'data/b' },
      { op: 'write', path: 'data/b', text: '2' },
    ]).length,
    3,
  );
});

test('restoreBatch：失败批次回到队首，与之后的新写合并（新内容为准）', () => {
  const vfs = makeVfs();
  vfs.writeFile('/nce/data/a.json', 'a1');
  vfs.writeFile('/nce/data/b.json', 'b1');
  const failed = vfs.takeBatch();
  vfs.writeFile('/nce/data/a.json', 'a2');
  vfs.writeFile('/nce/data/c.json', 'c1');
  vfs.restoreBatch(failed);
  assert.deepStrictEqual(vfs.takeBatch().ops, [
    { op: 'write', path: 'data/b.json', text: 'b1' },
    { op: 'write', path: 'data/a.json', text: 'a2' },
    { op: 'write', path: 'data/c.json', text: 'c1' },
  ]);
  assert.throws(() => vfs.restoreBatch({ ops: [{ op: 'delete', path: 'x' }] }), TypeError);
  const s = vfs.stats();
  assert.strictEqual(s.dirtyCount, 0);
  assert.strictEqual(s.overlay, 'mounted');
  assert.ok(s.files >= 4 && s.bytes > 0);
});

// ======================================================================
// flush：排队落盘与等待
// ======================================================================
test('flush：等原生确认后才 resolve；并发调用共用一轮；在途期间的新写一并落盘', async () => {
  const disk = new Map();
  const commits = [];
  const commit = (batch) =>
    new Promise((resolve) => {
      commits.push(batch.ops.map((op) => op.path || op.from));
      setTimeout(() => {
        applyOps(disk, batch.ops);
        resolve({ batchId: batch.batchId });
      }, 30);
    });
  const vfs = createVfs({ commit });
  vfs.mountBase(new Map([['data/meta.json', '{}']]));
  vfs.mountOverlay(new Map(), { fresh: true });
  assert.deepStrictEqual(await vfs.flush(), { batches: 0, ops: 0 }, '没有待落盘时立即完成');
  vfs.writeFile('/nce/data/a.json', 'a1');
  const first = vfs.flush();
  assert.strictEqual(vfs.hasPending(), true);
  await delay(5); // 第一批在途
  assert.strictEqual(vfs.stats().committing, true);
  vfs.writeFile('/nce/data/b.json', 'b1');
  const second = vfs.flush();
  assert.strictEqual(first, second, '在途时再次 flush 应拿到同一个 Promise');
  assert.strictEqual(disk.size, 0, '原生还没确认');
  const result = await second;
  assert.deepStrictEqual(result, { batches: 2, ops: 2 });
  assert.deepStrictEqual(commits, [['data/a.json'], ['data/b.json']]);
  assert.strictEqual(vfs.hasPending(), false);
  assertDiskMatches(disk, vfs);
  // 一轮结束后的写开启新一轮
  vfs.writeFile('/nce/data/a.json', 'a2');
  await vfs.flush();
  assert.strictEqual(disk.get('data/a.json'), 'a2');
});

test('flush 失败：reject、内存保留新值、批次回到队列；下次 flush 重试成功', async () => {
  const disk = new Map();
  let failNext = true;
  const commit = async (batch) => {
    await delay(5);
    if (failNext) {
      failNext = false;
      throw Object.assign(new Error('E_IO: 写入失败'), { code: 'E_IO' });
    }
    applyOps(disk, batch.ops);
  };
  const vfs = createVfs({ commit });
  vfs.mountBase(new Map([['data/meta.json', '{}']]));
  vfs.mountOverlay(new Map(), { fresh: true });
  vfs.writeFile('/nce/data/a.json', 'a1');
  await assert.rejects(vfs.flush(), (e) => e.code === 'E_IO');
  assert.strictEqual(vfs.readFile('/nce/data/a.json'), 'a1');
  assert.strictEqual(vfs.stats().dirtyCount, 1);
  vfs.writeFile('/nce/data/a.json', 'a2');
  await vfs.flush();
  assert.strictEqual(disk.get('data/a.json'), 'a2');
  assert.strictEqual(vfs.stats().dirtyCount, 0);
  // commit 同步抛错也要放回队列
  const vfs2 = createVfs({
    commit: () => {
      throw new Error('sync boom');
    },
  });
  vfs2.mountBase(new Map([['data/meta.json', '{}']]));
  vfs2.mountOverlay(new Map(), { fresh: true });
  vfs2.writeFile('/nce/data/z.json', 'z');
  await assert.rejects(vfs2.flush(), /sync boom/);
  assert.strictEqual(vfs2.stats().dirtyCount, 1);
  await assert.rejects(createVfs().flush(), (e) => e.code === 'E_NO_COMMIT');
});

// ======================================================================
// 启动安全阀
// ======================================================================
test('overlay 未装载：一切写都抛 E_OVERLAY_NOT_READY；require lib/profile.js 失败且没有任何落盘操作', () => {
  const rt = createRuntime({ mount: false });
  expectCode(() => rt.vfs.writeFile('/nce/data/a.json', '1'), 'E_OVERLAY_NOT_READY');
  expectCode(() => rt.vfs.mkdir('/nce/data/profiles/default', { recursive: true }), 'E_OVERLAY_NOT_READY');
  expectCode(() => rt.vfs.mkdir('/nce/data', { recursive: true }), 'E_OVERLAY_NOT_READY');
  expectCode(() => quiet(() => rt.req('lib/profile.js')), 'E_OVERLAY_NOT_READY');
  assert.strictEqual(rt.vfs.takeBatch(), null);
  assert.strictEqual(rt.loader.cache['/nce/lib/profile.js'], undefined, '执行失败的模块不应留在缓存里');
  assert.strictEqual(rt.vfs.readFile('/nce/lib/store.js').length > 0, true, '包内内容照常可读');
});

test('overlay 装载失败：failOverlay 后禁止写；fresh 缺省或与内容矛盾时拒绝装载并锁死写入', () => {
  const vfs = createVfs();
  vfs.mountBase(new Map([['data/meta.json', '{}']]));
  vfs.failOverlay(new Error('E_IO: 读 overlay 失败'));
  expectCode(() => vfs.writeFile('/nce/data/a.json', '1'), 'E_OVERLAY_FAILED', '读 overlay 失败');
  expectCode(() => vfs.mountOverlay(new Map(), { fresh: true }), 'E_OVERLAY_FAILED');
  assert.strictEqual(vfs.readFile('/nce/data/meta.json'), '{}');
  assert.strictEqual(vfs.stats().overlay, 'failed');

  const noFresh = createVfs();
  noFresh.mountBase(new Map());
  expectCode(() => noFresh.mountOverlay(new Map(), {}), 'E_OVERLAY_BAD');
  expectCode(() => noFresh.writeFile('/nce/data/a.json', '1'), 'E_OVERLAY_FAILED');

  const contradict = createVfs();
  contradict.mountBase(new Map());
  expectCode(() => contradict.mountOverlay(new Map([['data/profiles/profiles.json', '{}']]), { fresh: true }), 'E_OVERLAY_BAD');

  const outside = createVfs();
  outside.mountBase(new Map());
  expectCode(() => outside.mountOverlay(new Map([['lib/evil.js', 'x']]), { fresh: false }), 'E_OVERLAY_BAD');
  const dotdot = createVfs();
  dotdot.mountBase(new Map());
  expectCode(() => dotdot.mountOverlay(new Map([['data/../lib/x.js', 'x']]), { fresh: false }), 'E_PATH');
  expectCode(() => dotdot.writeFile('/nce/data/a.json', '1'), 'E_OVERLAY_FAILED');

  const order = createVfs();
  expectCode(() => order.mountOverlay(new Map(), { fresh: true }), 'E_STATE');
});

// ======================================================================
// 多档案（真实 lib/profile.js）
// ======================================================================
test('首启（fresh 空 overlay）require lib/profile.js：批次里只有 profiles.json 的写', () => {
  const rt = createRuntime({ fresh: true });
  quiet(() => rt.req('lib/profile.js'));
  const batch = rt.vfs.takeBatch();
  assert.deepStrictEqual(batch.ops.map((op) => [op.op, op.path]), [['write', 'data/profiles/profiles.json']]);
  assert.strictEqual(JSON.parse(batch.ops[0].text).current, 'default');
  assert.strictEqual(rt.vfs.exists('/nce/data/profiles/default'), true, 'default 目录在内存里');
});

test('已有数据（fresh=false）require lib/profile.js：不产生任何写；读到真实档案', () => {
  const meta = { current: 'p2', profiles: [{ id: 'default', name: '默认档案' }, { id: 'p2', name: '小明' }] };
  const rt = createRuntime({
    overlay: new Map([
      ['data/profiles/profiles.json', JSON.stringify(meta)],
      ['data/profiles/p2/progress.json', '{"attempts":[]}'],
    ]),
    fresh: false,
  });
  const profile = rt.req('lib/profile.js');
  assert.strictEqual(profile.currentId(), 'p2');
  assert.strictEqual(profile.file('progress.json'), '/nce/data/profiles/p2/progress.json');
  profile.file('srs.json');
  assert.strictEqual(rt.vfs.takeBatch(), null, 'file() 里的 mkdir 不应产生落盘');
});

test('profile.create + remove：目录 rename 进 .trash；原生侧应用后与 VFS 一致；重启后照常装载', () => {
  const disk = new Map();
  const rt = createRuntime({ fresh: true });
  const profile = quiet(() => rt.req('lib/profile.js')).result;
  const store = rt.req('lib/store.js');
  applyOps(disk, rt.vfs.takeBatch().ops);

  const created = profile.create('临时', '🙂');
  assert.ok(created.ok && created.id, JSON.stringify(created));
  const id = created.id;
  const createBatch = rt.vfs.takeBatch();
  assert.deepStrictEqual(createBatch.ops.map((op) => [op.op, op.path]), [['write', 'data/profiles/profiles.json']], 'create 只写 profiles.json，mkdir 不落盘');
  applyOps(disk, createBatch.ops);

  store.writeJSONAtomic(profile.file('progress.json'), { attempts: [{ id: 'q1' }] });
  assert.deepStrictEqual(profile.switchTo('default'), { ok: true, current: 'default' });
  assert.deepStrictEqual(profile.remove(id), { ok: true });
  const ops = rt.vfs.takeBatch().ops;
  assert.deepStrictEqual(ops.map((op) => op.op), ['write', 'write', 'rename']);
  assert.strictEqual(ops[0].path, `data/profiles/${id}/progress.json`);
  assert.strictEqual(ops[1].path, 'data/profiles/profiles.json');
  assert.strictEqual(ops[2].from, `data/profiles/${id}`);
  assert.match(ops[2].to, new RegExp(`^data/profiles/\\.trash/${id}-\\d+$`));
  assert.strictEqual(rt.vfs.exists(`/nce/data/profiles/${id}`), false);
  const trashed = rt.vfs.readdir('/nce/data/profiles/.trash');
  assert.strictEqual(trashed.length, 1);
  assert.ok(rt.vfs.readFile(`/nce/data/profiles/.trash/${trashed[0]}/progress.json`).includes('q1'));
  applyOps(disk, ops);
  assertDiskMatches(disk, rt.vfs);

  // 重启：原生装载时排除 .trash
  const rt2 = createRuntime({ overlay: overlayFromDisk(disk), fresh: false });
  const profile2 = rt2.req('lib/profile.js');
  assert.deepStrictEqual(profile2.list().profiles.map((p) => p.id), ['default']);
  assert.strictEqual(rt2.vfs.exists('/nce/data/profiles/.trash'), false);
  assert.strictEqual(rt2.vfs.takeBatch(), null);
});

test('新建后没写过数据的空档案被删除：不产生 rename（原生侧没有该目录），内存照常移入 .trash', () => {
  const disk = new Map();
  const rt = createRuntime({ fresh: true });
  const profile = quiet(() => rt.req('lib/profile.js')).result;
  applyOps(disk, rt.vfs.takeBatch().ops);
  const { id } = profile.create('空档案');
  profile.switchTo('default');
  profile.remove(id);
  const ops = rt.vfs.takeBatch().ops;
  assert.deepStrictEqual(ops.map((op) => [op.op, op.path]), [['write', 'data/profiles/profiles.json']]);
  applyOps(disk, ops);
  assert.strictEqual(rt.vfs.exists(`/nce/data/profiles/${id}`), false);
  assert.strictEqual(rt.vfs.readdir('/nce/data/profiles/.trash').length, 1);
  assertDiskMatches(disk, rt.vfs);
});

// ======================================================================
// shim
// ======================================================================
test('fs shim：不支持的方法与选项抛 E_APP_UNSUPPORTED，并记 warn 日志', () => {
  const rt = createRuntime();
  const { fs: vfsFs } = rt.shims;
  expectCode(() => vfsFs.statSync('/nce/data'), 'E_APP_UNSUPPORTED', 'fs.statSync');
  expectCode(() => vfsFs.unlinkSync('/nce/data/x'), 'E_APP_UNSUPPORTED', 'fs.unlinkSync');
  expectCode(() => vfsFs.rmSync('/nce/data/x'), 'E_APP_UNSUPPORTED', 'fs.rmSync');
  expectCode(() => vfsFs.cpSync('/nce/data/x', '/nce/data/y'), 'E_APP_UNSUPPORTED', 'fs.cpSync');
  expectCode(() => vfsFs.readFile('/nce/lib/store.js', () => {}), 'E_APP_UNSUPPORTED', 'fs.readFile');
  expectCode(() => vfsFs.promises.readFile('/nce/lib/store.js'), 'E_APP_UNSUPPORTED', 'fs.promises.readFile');
  expectCode(() => vfsFs.readFileSync('/nce/lib/store.js'), 'E_APP_UNSUPPORTED', 'utf8');
  expectCode(() => vfsFs.readFileSync('/nce/lib/store.js', 'latin1'), 'E_APP_UNSUPPORTED');
  expectCode(() => vfsFs.readdirSync('/nce/lib', { withFileTypes: true }), 'E_APP_UNSUPPORTED', 'withFileTypes');
  expectCode(() => vfsFs.writeFileSync('/nce/data/a.json', new Uint8Array(2)), 'E_APP_UNSUPPORTED', '字符串');
  expectCode(() => vfsFs.writeFileSync('/nce/data/a.json', 'x', { flag: 'a' }), 'E_APP_UNSUPPORTED', 'flag');
  expectCode(() => vfsFs.copyFileSync('/nce/lib/store.js', '/nce/data/s', 1), 'E_APP_UNSUPPORTED');
  assert.ok(rt.logs.some((l) => l.level === 'warn' && l.ctx && l.ctx.module === 'fs' && l.ctx.fn === 'statSync'), '应记 warn 日志');
  // 已实现的函数
  assert.ok(vfsFs.readFileSync('/nce/lib/store.js', 'utf8').includes('writeJSONAtomic'));
  assert.ok(vfsFs.readFileSync('/nce/lib/store.js', { encoding: 'utf-8' }).length > 0);
  assert.strictEqual(vfsFs.existsSync('/nce/lib/store.js'), true);
  assert.ok(vfsFs.readdirSync('/nce/lib').includes('data.js'));
  assert.ok(!vfsFs.readdirSync('/nce/lib').includes('word-pick.js'), '被排除的模块不在包里');
  vfsFs.mkdirSync('/nce/data/t', { recursive: true });
  vfsFs.writeFileSync('/nce/data/t/a.json', '1', 'utf8');
  vfsFs.copyFileSync('/nce/data/t/a.json', '/nce/data/t/b.json');
  vfsFs.renameSync('/nce/data/t/b.json', '/nce/data/t/c.json');
  assert.deepStrictEqual(vfsFs.readdirSync('/nce/data/t'), ['a.json', 'c.json']);
  expectCode(() => vfsFs.readFileSync('/nce/data/t/none', 'utf8'), 'ENOENT');
});

test('crypto / process / @anthropic-ai/sdk shim', () => {
  const vfs = makeVfs();
  const logs = [];
  const shims = createNodeShims({ vfs, log: (level, msg, ctx) => logs.push({ level, msg, ctx }) });
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(shims.crypto.randomUUID(), UUID_V4);
  // 非安全上下文：只有 getRandomValues
  const fallback = createNodeShims({ vfs, log() {}, webCrypto: { getRandomValues: (a) => nodeCrypto.getRandomValues(a) } });
  const ids = new Set(Array.from({ length: 50 }, () => fallback.crypto.randomUUID()));
  assert.strictEqual(ids.size, 50);
  for (const id of ids) assert.match(id, UUID_V4);
  const none = createNodeShims({ vfs, log() {}, webCrypto: null });
  expectCode(() => none.crypto.randomUUID(), 'E_APP_UNSUPPORTED', 'WebCrypto');
  expectCode(() => shims.crypto.createHash('sha1'), 'E_APP_UNSUPPORTED', 'crypto.createHash');
  expectCode(() => shims.crypto.randomBytes(8), 'E_APP_UNSUPPORTED', 'crypto.randomBytes');

  const proc = shims.process;
  // pid 每次创建 shim（每次启动）随机，正的 32 位整数；没有 WebCrypto 时退回 Math.random
  assert.ok(Number.isInteger(proc.pid) && proc.pid >= 1 && proc.pid <= 0x7fffffff, `pid 应为正整数：${proc.pid}`);
  const pids = new Set(Array.from({ length: 20 }, () => createNodeShims({ vfs, log() {} }).process.pid));
  assert.strictEqual(pids.size, 20, '每次启动的 pid 应不同');
  assert.ok(Number.isInteger(none.process.pid) && none.process.pid >= 1, '没有 WebCrypto 时 pid 仍是正整数');
  assert.strictEqual(proc.platform, 'ios');
  assert.strictEqual(proc.cwd(), '/nce');
  assert.strictEqual(proc.env.IELTS_AI_ENABLED, '0');
  expectCode(() => proc.exit(0), 'E_APP_UNSUPPORTED', 'process.exit');
  expectCode(() => proc.on('exit', () => {}), 'E_APP_UNSUPPORTED', 'process.on');
  const env = { FOO: 'bar' };
  const withEnv = createNodeShims({ vfs, env, log() {} });
  assert.strictEqual(withEnv.process.env, env, 'env 是传入的活对象');
  assert.strictEqual(env.IELTS_AI_ENABLED, '0', '没给开关时补 0（AI 关闭）');

  const A = shims.anthropicSdk;
  assert.throws(() => new A.default({}), (e) => e.code === 'E_APP_UNSUPPORTED' && e.message.includes('AI'));
  assert.ok(new A.APIConnectionTimeoutError() instanceof A.APIConnectionError);
  assert.ok(new A.RateLimitError(429) instanceof A.APIError);
  assert.strictEqual(A.default.APIError, A.APIError);
});

test('nextTick 异步执行；lib/ielts-ai.js 在 shim 下读活的 env、mapError 用 shim 的错误类', async () => {
  const rt = createRuntime();
  const order = [];
  rt.shims.process.nextTick((x) => order.push(x), 'tick');
  order.push('sync');
  await delay(0);
  assert.deepStrictEqual(order, ['sync', 'tick']);
  const ai = quiet(() => rt.req('lib/ielts-ai.js')).result;
  assert.strictEqual(ai.config().enabled, false);
  rt.shims.process.env.IELTS_AI_ENABLED = '1';
  assert.strictEqual(ai.config().enabled, true, 'env 是活对象，运行时可打开');
  const A = rt.shims.anthropicSdk;
  assert.strictEqual(ai.mapError(new A.RateLimitError(429, null, 'rate')).status, 429);
  assert.strictEqual(ai.mapError(new A.APIConnectionTimeoutError()).status, 504);
  assert.strictEqual(ai.mapError(new A.APIError(503, null, 'busy')).status, 503);
  assert.strictEqual(ai.mapError(new Error('x')).status, 500);
});

// ======================================================================
// 加载器
// ======================================================================
const LOADER_FIXTURES = {
  'fx/util.js': "'use strict';\nexports.kind = 'util';\nexports.thisIsExports = this === exports;\nexports.file = __filename;\nexports.dir = __dirname;\n",
  'fx/conf.json': '{"answer":42}',
  'fx/pkg/index.js': "module.exports = { kind: 'pkg-index' };\n",
  'fx/replace.js': "exports.before = 1;\nmodule.exports = function replaced() { return 'fn'; };\n",
  'fx/main.js': [
    "'use strict';",
    "const util = require('./util');",
    "const conf = require('./conf');",
    "const pkg = require('./pkg');",
    "const replaced = require('./replace.js');",
    "const again = require('./util.js');",
    "module.exports = { util, conf, pkg, replaced: replaced(), same: again === util, resolved: require.resolve('./conf') };",
  ].join('\n'),
  'fx/missing.js': "require('./nope');\n",
  'fx/bare.js': "require('lodash');\n",
  'fx/os.js': "require('os');\n",
  'fx/node-prefix.js': "module.exports = { fs: require('node:fs'), express: require('express') };\n",
  'fx/counter.js': 'module.exports = { n: 0 };\n',
  'fx/flaky.js': "const counter = require('./counter');\ncounter.n += 1;\nif (counter.n === 1) throw new Error('first load fails');\nmodule.exports = 'ok-' + counter.n;\n",
  'fx/thrower.js': "'use strict';\n// line 2\n// line 3\nfunction boom() {\n  return new Error('boom');\n}\nmodule.exports = boom;\n",
  'fx/sloppy.js': 'module.exports = (function () { return this === undefined; })();\n',
  'fx/strict.js': "'use strict';\nmodule.exports = (function () { return this === undefined; })();\n",
};
// 循环依赖语料：同一份源码分别交给 Node 原生 require 与本加载器，比较执行轨迹
const CYCLE_FIXTURES = {
  'cyc/log.js': 'module.exports = [];\n',
  'cyc/a.js': [
    "'use strict';",
    "const log = require('./log');",
    "log.push('a start');",
    'exports.done = false;',
    "const b = require('./b.js');",
    "log.push('in a, b.done = ' + b.done);",
    'exports.done = true;',
    "log.push('a done');",
  ].join('\n'),
  'cyc/b.js': [
    "const log = require('./log');",
    "log.push('b start');",
    'exports.done = false;',
    "const a = require('./a');",
    "log.push('in b, a.done = ' + a.done + ', keys = ' + Object.keys(a).join(','));",
    'exports.done = true;',
    "log.push('b done');",
  ].join('\n'),
  'cyc/c.js': "exports.early = 1;\nconst d = require('./d');\nmodule.exports = { replaced: true, dSawEarly: d.sawEarly, dSawReplaced: d.sawReplaced, dLater: d.later() };\n",
  'cyc/d.js': "const c = require('./c');\nexports.sawEarly = c.early;\nexports.sawReplaced = c.replaced === true;\nexports.later = () => require('./c').replaced === true;\n",
  'cyc/main.js': [
    "const log = require('./log');",
    "const a = require('./a');",
    "const b = require('./b');",
    "log.push('main: a.done = ' + a.done + ', b.done = ' + b.done);",
    "const c = require('./c');",
    "log.push('c = ' + JSON.stringify(c));",
    "log.push('d later = ' + require('./d').later());",
    'module.exports = log;',
  ].join('\n'),
};

function fixtureLoader(extra) {
  const sources = new Map(Object.entries({ ...LOADER_FIXTURES, ...CYCLE_FIXTURES, ...(extra || {}) }));
  const vfs = makeVfs();
  const shims = createNodeShims({ vfs, log() {} });
  const express = fakeExpress();
  const loader = createLoader({ sources, builtins: { ...shims.builtins, express }, globals: { process: shims.process } });
  return { loader, shims, express };
}

test('加载器：解析 .js / .json / index.js；exports 与 module.exports；__filename/__dirname；this；缓存', () => {
  const { loader } = fixtureLoader();
  const main = loader.require('fx/main.js');
  assert.deepStrictEqual(main.util, { kind: 'util', thisIsExports: true, file: '/nce/fx/util.js', dir: '/nce/fx' });
  assert.deepStrictEqual(main.conf, { answer: 42 });
  assert.deepStrictEqual(main.pkg, { kind: 'pkg-index' });
  assert.strictEqual(main.replaced, 'fn');
  assert.strictEqual(main.same, true);
  assert.strictEqual(main.resolved, '/nce/fx/conf.json');
  assert.strictEqual(loader.require('./fx/main'), main, '宿主再 require 命中缓存');
  assert.strictEqual(loader.require('/nce/fx/main.js'), main);
  assert.ok(loader.cache['/nce/fx/util.js'] && loader.cache['/nce/fx/util.js'].loaded);
  assert.strictEqual(loader.has('fx/util.js'), true);
  assert.strictEqual(loader.has('/nce/fx/util.js'), true);
  assert.strictEqual(loader.has('fx/nope.js'), false);
  assert.strictEqual(loader.resolve('fx/pkg'), '/nce/fx/pkg/index.js');
  assert.strictEqual(loader.require('fx/sloppy.js'), false, '没有 use strict 的模块是非严格模式（同 Node）');
  assert.strictEqual(loader.require('fx/strict.js'), true, "'use strict' 仍是指令序言");
});

test('加载器：找不到的模块抛 MODULE_NOT_FOUND（带 require stack）；内置映射与 node: 前缀', () => {
  const { loader, shims, express } = fixtureLoader();
  const e = expectCode(() => loader.require('fx/missing.js'), 'MODULE_NOT_FOUND', "Cannot find module './nope'");
  assert.deepStrictEqual(e.requireStack, ['/nce/fx/missing.js']);
  expectCode(() => loader.require('fx/bare.js'), 'MODULE_NOT_FOUND', "'lodash'");
  expectCode(() => loader.require('fx/os.js'), 'MODULE_NOT_FOUND', 'Node 内置模块 os');
  expectCode(() => loader.require('node:events'), 'MODULE_NOT_FOUND');
  expectCode(() => loader.require('../../etc/passwd'), 'MODULE_NOT_FOUND', '越出虚拟根');
  const np = loader.require('fx/node-prefix.js');
  assert.strictEqual(np.fs, shims.fs);
  assert.strictEqual(np.express, express, "require('express') 走注入的映射表");
  assert.strictEqual(loader.require('path'), shims.path);
  assert.strictEqual(loader.require('@anthropic-ai/sdk'), shims.anthropicSdk);
  assert.throws(() => createLoader({ sources: new Map() }), TypeError, '缺 globals.process 应报错');
});

test('加载器：模块执行抛错时不进缓存，下次 require 重新执行（同 Node）', () => {
  const { loader } = fixtureLoader();
  assert.throws(() => loader.require('fx/flaky.js'), /first load fails/);
  assert.strictEqual(loader.cache['/nce/fx/flaky.js'], undefined);
  assert.strictEqual(loader.require('fx/flaky.js'), 'ok-2');
});

test('加载器：sourceURL 指向 app://localhost/__src/<相对路径>，行号与原文件一致', () => {
  const { loader } = fixtureLoader();
  const boom = loader.require('fx/thrower.js');
  const stack = boom().stack;
  assert.ok(stack.includes('app://localhost/__src/fx/thrower.js:5:'), `错误栈应指向第 5 行：\n${stack}`);
});

test('加载器：循环 require 的行为与 Node 原生 require 一致', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-app-vfs-cycle-'));
  try {
    for (const [rel, text] of Object.entries(CYCLE_FIXTURES)) {
      fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), text);
    }
    const native = require(path.join(tmp, 'cyc/main.js'));
    const { loader } = fixtureLoader();
    const ours = loader.require('cyc/main.js');
    assert.deepStrictEqual(ours, native);
    assert.ok(native.includes('in b, a.done = false, keys = done'), '语料应确实覆盖「拿到部分导出」');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ======================================================================
// 真实 lib 原样加载，与 Node 原生 require 对拍
// ======================================================================
// 两边各跑一遍；req 是 require 函数（参数为仓库相对路径），hash 是 sha1
function fingerprint(req, hash) {
  const data = req('lib/data.js');
  const ielts = req('lib/ielts.js');
  const listening = req('lib/ielts-listening.js');
  const reading = req('lib/ielts-reading.js');
  const knowledge = req('lib/ielts-knowledge.js');
  const wordlookup = req('lib/wordlookup.js');
  const dict = req('lib/dict.js');
  const grade = req('lib/grade.js');
  const detail = req('lib/word-detail.js');
  const weak = req('lib/weak-recommend.js');
  const forms = req('lib/word-forms.js');
  const transformCn = req('lib/transform-cn.js');
  const cambridge = req('lib/cambridge-grammar.js');
  const globalvocab = req('lib/globalvocab.js');
  const ic = ielts.getContent();
  const q = data.getQuestions()[0];
  const perQuestion = Object.fromEntries(data.getQuestions().slice(0, 60).map((x, i) => [x.id, { seen: 3, correct: i % 4 }]));
  const grammarList = weak.buildGrammarStats({ perQuestion }, { attempts: [] });
  return {
    questions: data.getQuestions().length,
    lessons: data.getLessons().length,
    transforms: data.getTransforms().length,
    dialogues: data.getDialogues().length,
    official: data.getOfficialPassages().length,
    metaBooks: (data.getMeta().books || []).length,
    hashQuestions: hash(JSON.stringify(data.getQuestions())),
    hashLessons: hash(JSON.stringify(data.getLessons())),
    hashTransforms: hash(JSON.stringify(data.getTransforms())),
    hashDialogues: hash(JSON.stringify(data.getDialogues())),
    publicQuestionKeys: Object.keys(data.publicQuestion(q)).sort(),
    ieltsVocab: ic.vocab.length,
    ieltsWriting: ic.writing.length,
    ieltsSpeaking: ic.speaking.length,
    ieltsIssues: ic.issues,
    listening: listening.getSections().length,
    reading: reading.getPassages().length,
    knowledge: knowledge.getArticles().length,
    lookup: wordlookup.buildLookupDict().length,
    dict: dict.buildDict().length,
    search: wordlookup.search({ q: 'take' }).slice(0, 5).map((e) => e.word),
    grade: [grade.normalizeAnswer('  Isn’t it?  '), grade.isCorrect(q, q.answer), grade.isCorrect(q, 'zzz-wrong')],
    detail: hash(JSON.stringify(detail.getWordDetail('apple'))),
    recommend: hash(JSON.stringify([grammarList, weak.buildRecommendations(grammarList)])),
    forms: hash(JSON.stringify(['go', 'take', 'happy', 'child'].map((w) => forms.getWordForms(w)))),
    transformCn: hash(JSON.stringify(data.getTransforms().slice(0, 30).map((t) => (t.steps || []).map((s) => { try { return transformCn.answerCn(t, s); } catch (e) { return 'ERR ' + e.message; } })))),
    cambridgeLevels: Object.keys(cambridge.loadRef().levels).length,
    globalDict: globalvocab.buildGlobalDict().length,
  };
}

test('真实 lib：data / ielts / 词典等结果与 Node 原生 require 一致（对拍）', () => {
  const rt = createRuntime({ base: ALL, fresh: true });
  const ours = quiet(() => fingerprint((id) => rt.loader.require(id), sha1)).result;
  assert.strictEqual(ours.questions, 1473, `题目数应为 1473，实际 ${ours.questions}`);
  assert.strictEqual(ours.lessons, 276, `课程数应为 276，实际 ${ours.lessons}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-app-vfs-native-'));
  try {
    for (const [rel, text] of ALL) {
      fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), text);
    }
    const MARK = '@@FINGERPRINT@@';
    const script = [
      "const path = require('path');",
      "const crypto = require('crypto');",
      'const dir = process.argv[1];',
      'const req = (id) => require(path.join(dir, id));',
      "const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');",
      `const fp = (${fingerprint.toString()})(req, hash);`,
      `process.stdout.write('\\n${MARK}' + JSON.stringify(fp));`,
    ].join('\n');
    const env = { ...process.env };
    delete env.IELTS_DATA_DIR;
    delete env.IELTS_KNOWLEDGE_DIR;
    const child = spawnSync(process.execPath, ['-e', script, tmp], { env, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    assert.strictEqual(child.status, 0, `Node 原生子进程失败：${child.stderr || child.error}`);
    const native = JSON.parse(child.stdout.slice(child.stdout.lastIndexOf(MARK) + MARK.length));
    assert.deepStrictEqual(ours, native);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 lib：data/ielts/local 不存在时 readdir 抛 ENOENT，lib/ielts.js 正常忽略', () => {
  const rt = createRuntime({ base: ALL, fresh: true });
  const ielts = quiet(() => rt.req('lib/ielts.js')).result;
  expectCode(() => rt.shims.fs.readdirSync('/nce/data/ielts/local/vocab'), 'ENOENT');
  const issues = ielts.getContent().issues;
  assert.ok(!issues.some((s) => s.includes('local/')), `不应有 local/ 相关问题：${JSON.stringify(issues)}`);
  assert.ok(ielts.getContent().vocab.length > 0);
});

test('真实 lib：被排除的模块（word-pick）require 抛 MODULE_NOT_FOUND，data.reload() 照常', () => {
  const rt = createRuntime({ base: ALL, fresh: true });
  const data = quiet(() => rt.req('lib/data.js')).result;
  expectCode(() => rt.req('lib/word-pick.js'), 'MODULE_NOT_FOUND');
  expectCode(() => rt.req('lib/snapshot.js'), 'MODULE_NOT_FOUND');
  const before = data.getQuestions().length;
  quiet(() => data.reload());
  assert.strictEqual(data.getQuestions().length, before);
  assert.strictEqual(rt.loader.cache['/nce/lib/word-pick.js'], undefined);
});

test('真实 routes：全部 routes/*.js 在假 express 下能加载（require 闭包都能由 pack + shim 满足）', () => {
  const rt = createRuntime({ base: ALL, fresh: true });
  const routeFiles = Array.from(ALL.keys()).filter((k) => k.startsWith('routes/')).sort();
  assert.ok(routeFiles.length >= 28, `routes 文件数异常：${routeFiles.length}`);
  quiet(() => {
    for (const rel of routeFiles) rt.req(rel);
  });
  const loaded = Object.keys(rt.loader.cache).filter((k) => k.startsWith('/nce/lib/'));
  assert.ok(loaded.length >= 30, `应加载到大部分 lib 模块，实际 ${loaded.length}`);
  assert.ok(!rt.logs.some((l) => l.level === 'warn'), `加载期间不应调用不支持的 shim：${JSON.stringify(rt.logs)}`);
});

// ---------- 运行 ----------
async function main() {
  let passed = 0;
  let failed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`✓ ${t.name}`);
    } catch (e) {
      failed++;
      failures.push(t.name);
      console.log(`✗ ${t.name}`);
      console.log(`    ${String(e.stack || e.message).split('\n').join('\n    ')}`);
    }
  }
  console.log(`\n共 ${passed + failed} 项：通过 ${passed}，失败 ${failed}`);
  if (failures.length) {
    console.log('失败清单：');
    for (const name of failures) console.log(`  - ${name}`);
  }
  process.exit(failed ? 1 : 0);
}

main();

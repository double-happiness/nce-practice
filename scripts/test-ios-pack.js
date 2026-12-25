'use strict';
/*
 * iOS App 的 pack 格式与 stage 脚本测试（依据 docs/design/ios-standalone-app-20261216.md §6.3、§8.2、§14.3 T3）
 *
 * 运行：node scripts/test-ios-pack.js                   有失败时退出码 1
 *       node scripts/test-ios-pack.js --update-vectors  重新生成 scripts/fixtures/ios-pack/ 下给 T6 原生测试用的字节向量
 *
 * 覆盖：
 *   - pack-format：SHA-1 与 node:crypto 一致；编码 → 解码逐字节往返（中文、emoji、空文件、BOM、CRLF、NUL）；
 *     头部字节布局；索引查找；损坏、截断、逐字节翻转、非法 manifest 一律抛带 E_PACK_* code 的错误；encode 参数校验；
 *     字节向量与提交的文件逐字节一致（格式被意外改动时这里先失败）。
 *   - 真实仓库（只读）：buildPack 的内容条目与磁盘上的 data 分片一一对应、模块清单正确、条目逐字节等于源文件；
 *     不含 data/profiles、data/backups、.env 等；两次运行同字节；stage 输出目录结构；命令行。
 *   - 临时仓库副本（系统临时目录，结束后删除）：放进档案、快照、密钥哨兵后 stage 仍通过且产物里搜不到哨兵；
 *     LFS 指针、shim 不支持的 API、require 闭包断裂、没归类的 data 条目、非 UTF-8、数据校验错误、输出目录保护都让 stage 失败。
 *
 * 不写真实仓库的任何文件：stage 的数据校验用替身挡住 lib/profile.js 的 ensureInit，不会建 data/profiles/
 * （临时仓库副本里有一条测试专门核对 stage 前后 data/ 不变）。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const packFormat = require('../ios/runtime/pack-format');
const iosStage = require('./ios-stage');
const { writeJSONAtomic } = require('../lib/store');

const ROOT = path.join(__dirname, '..');
const VECTOR_DIR = path.join(__dirname, 'fixtures', 'ios-pack');
const UPDATE_VECTORS = process.argv.includes('--update-vectors');
const STAGE_SCRIPT = path.join(__dirname, 'ios-stage.js');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------- 小工具 ----------
const textEncoder = new TextEncoder();
const sha1 = (bytes) => crypto.createHash('sha1').update(bytes).digest('hex');
const toPosix = (p) => p.split(path.sep).join('/');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const concat = (bytes, extra) => Uint8Array.from([...bytes, ...extra]);

function expectCode(fn, code, includes) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `应抛出 ${code}，实际没有抛错`);
  assert.strictEqual(thrown.code, code, `应抛出 ${code}，实际 ${thrown.code}：${thrown.message}`);
  for (const needle of [].concat(includes || [])) {
    assert.ok(thrown.message.includes(needle), `错误信息应包含「${needle}」，实际：${thrown.message}`);
  }
  return thrown;
}

function labelled(name, fn) {
  try {
    fn();
  } catch (error) {
    error.message = `${name}：${error.message}`;
    throw error;
  }
}

// 手工拼一个 pack（manifest 可以是对象、原始字符串或原始字节），用来构造各种损坏输入
function rawPack(manifest, payload = new Uint8Array(0)) {
  const manifestBytes = manifest instanceof Uint8Array
    ? manifest
    : textEncoder.encode(typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  const out = new Uint8Array(12 + manifestBytes.length + payload.length);
  out.set(textEncoder.encode(packFormat.MAGIC), 0);
  new DataView(out.buffer).setUint32(8, manifestBytes.length, false);
  out.set(manifestBytes, 12);
  out.set(payload, 12 + manifestBytes.length);
  return out;
}

function readRaw(bytes) {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, false);
  return {
    manifest: JSON.parse(Buffer.from(bytes.subarray(12, 12 + length)).toString('utf8')),
    payload: bytes.subarray(12 + length),
    payloadStart: 12 + length,
  };
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeysDeep(value[key])]));
  }
  return value;
}

const SAMPLE = {
  chinese: '{"cn":"中文：一般现在时"}',
  emoji: '表情 😀👍🏽 和 𝄞（四字节 UTF-8）',
  bom: '﻿{"bom":true}',
  crlfNul: 'line1\r\nline2\u0000end',
};
function sampleAppEntries() {
  return [
    { path: 'lib/data.js', kind: 'module', text: "'use strict';\nmodule.exports = 1;\n" },
    { path: 'data/questions/中文.json', kind: 'content', text: SAMPLE.chinese },
    { path: 'data/emoji.json', kind: 'content', text: SAMPLE.emoji },
    { path: 'data/empty.json', kind: 'content', text: '' },
    { path: 'data/bom.json', kind: 'content', text: SAMPLE.bom },
    { path: 'data/crlf.json', kind: 'content', text: SAMPLE.crlfNul },
  ];
}
const APP_META = { kind: 'app', buildId: 'test.000000000000', excluded: ['lib/word-pick.js'] };

// ================= A. pack-format =================

test('sha1Hex 与 node:crypto 一致（含 55/56/64 字节边界）', () => {
  for (const length of [...Array(140).keys(), 1000, 4096, 65543]) {
    const bytes = crypto.randomBytes(length);
    assert.strictEqual(packFormat.sha1Hex(bytes), sha1(bytes), `长度 ${length}`);
  }
  assert.strictEqual(packFormat.sha1Hex(new Uint8Array(0)), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
  assert.strictEqual(packFormat.sha1Hex(textEncoder.encode('abc')), 'a9993e364706816aba3e25717850c26c9cd0d89d');
});

test('app 包往返：中文、emoji、空文件、BOM、CRLF 与 NUL 逐字节一致', () => {
  const entries = sampleAppEntries();
  const buffer = packFormat.encode(entries, APP_META);
  assert.ok(buffer instanceof Uint8Array);
  const { manifest, files, kinds } = packFormat.decode(buffer, { verify: true });
  assert.deepStrictEqual([...files.keys()], entries.map((e) => e.path));
  for (const entry of entries) {
    assert.strictEqual(files.get(entry.path), entry.text, entry.path);
    assert.strictEqual(kinds.get(entry.path), entry.kind, entry.path);
  }
  const expectedPayload = Buffer.concat(entries.map((e) => Buffer.from(e.text, 'utf8')));
  assert.ok(Buffer.from(readRaw(buffer).payload).equals(expectedPayload), 'payload 应为各条目 UTF-8 原文首尾相接');
  assert.strictEqual(manifest.format, 'nce-pack/1');
  assert.strictEqual(manifest.kind, 'app');
  assert.strictEqual(manifest.buildId, APP_META.buildId);
  assert.strictEqual(manifest.fresh, null);
  assert.strictEqual(manifest.root, '/nce');
  assert.deepStrictEqual(manifest.excluded, ['lib/word-pick.js']);
  assert.deepStrictEqual(manifest.stats, { modules: 1, contentFiles: 5, bytes: expectedPayload.length });
  manifest.entries.forEach((entry, i) => assert.strictEqual(entry.sha1, sha1(Buffer.from(entries[i].text, 'utf8')), entry.path));
});

test('overlay 包往返：fresh 为布尔值，省略 sha1、excluded、buildId；空 overlay 可编码', () => {
  const entries = [
    { path: 'data/profiles/profiles.json', kind: 'data', text: '{"name":"默认档案","emoji":"👤"}' },
    { path: 'data/profiles/default/progress.json', kind: 'data', text: '' },
  ];
  for (const fresh of [true, false]) {
    const { manifest, files, kinds } = packFormat.decode(packFormat.encode(entries, { kind: 'overlay', fresh }), { verify: true });
    assert.strictEqual(manifest.kind, 'overlay');
    assert.strictEqual(manifest.fresh, fresh);
    assert.ok(!('excluded' in manifest) && !('buildId' in manifest), 'overlay 包不写 excluded、buildId');
    assert.ok(manifest.entries.every((e) => !('sha1' in e)), 'overlay 包不写 sha1');
    assert.deepStrictEqual(manifest.stats, { files: 2, bytes: Buffer.byteLength(entries[0].text) });
    for (const entry of entries) {
      assert.strictEqual(files.get(entry.path), entry.text);
      assert.strictEqual(kinds.get(entry.path), 'data');
    }
  }
  const empty = packFormat.decode(packFormat.encode([], { kind: 'overlay', fresh: true }));
  assert.strictEqual(empty.files.size, 0);
  assert.strictEqual(empty.manifest.fresh, true);
});

test('头部字节布局符合 §8.2：魔数、大端 uint32 长度、manifest、首尾相接的 payload；键顺序固定', () => {
  const buffer = packFormat.encode(sampleAppEntries(), APP_META);
  assert.strictEqual(Buffer.from(buffer.subarray(0, 8)).toString('latin1'), 'NCEPACK1');
  const length = ((buffer[8] << 24) | (buffer[9] << 16) | (buffer[10] << 8) | buffer[11]) >>> 0;
  const manifest = JSON.parse(Buffer.from(buffer.subarray(12, 12 + length)).toString('utf8'));
  assert.deepStrictEqual(Object.keys(manifest), ['format', 'kind', 'buildId', 'fresh', 'root', 'entries', 'excluded', 'stats']);
  assert.deepStrictEqual(Object.keys(manifest.entries[0]), ['path', 'kind', 'offset', 'length', 'sha1']);
  let offset = 0;
  for (const entry of manifest.entries) {
    assert.strictEqual(entry.offset, offset, entry.path);
    offset += entry.length;
  }
  assert.strictEqual(12 + length + offset, buffer.length);
});

test('同输入同字节：encode 两次结果完全一致', () => {
  const a = packFormat.encode(sampleAppEntries(), APP_META);
  const b = packFormat.encode(sampleAppEntries(), APP_META);
  assert.ok(Buffer.from(a).equals(Buffer.from(b)));
});

test('open：按路径索引查找，条目按需解码', () => {
  const entries = sampleAppEntries();
  const pack = packFormat.open(packFormat.encode(entries, APP_META));
  assert.deepStrictEqual(pack.paths(), entries.map((e) => e.path));
  assert.ok(pack.has('data/emoji.json'));
  assert.ok(!pack.has('data/none.json'));
  assert.strictEqual(pack.text('data/emoji.json'), SAMPLE.emoji);
  assert.strictEqual(pack.entry('data/empty.json').length, 0);
  assert.strictEqual(pack.text('data/empty.json'), '');
  assert.strictEqual(pack.entry('data/none.json'), null);
  assert.ok(Buffer.from(pack.bytes('data/bom.json')).equals(Buffer.from(SAMPLE.bom, 'utf8')));
  expectCode(() => pack.text('data/none.json'), 'E_PACK_NOT_FOUND', 'data/none.json');
  assert.strictEqual(pack.verify(), entries.length);
});

test('decode 接受 ArrayBuffer、Buffer、DataView 和带偏移的 Uint8Array 视图', () => {
  const buffer = packFormat.encode(sampleAppEntries(), APP_META);
  const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const padded = new Uint8Array(buffer.length + 10);
  padded.set(buffer, 5);
  const inputs = { ArrayBuffer: arrayBuffer, Buffer: Buffer.from(buffer), DataView: new DataView(arrayBuffer), 偏移视图: padded.subarray(5, 5 + buffer.length) };
  for (const [name, input] of Object.entries(inputs)) {
    labelled(name, () => assert.strictEqual(packFormat.decode(input, { verify: true }).files.get('data/emoji.json'), SAMPLE.emoji));
  }
});

test('解码不依赖 manifest 的键顺序、空白和 \\/ 转义（原生 JSONEncoder 的输出也能读）', () => {
  const text = 'hello 世界';
  const payload = textEncoder.encode(text);
  const manifest = sortKeysDeep({
    format: 'nce-pack/1', kind: 'overlay', fresh: false, root: '/nce',
    entries: [{ path: 'data/profiles/a.json', kind: 'data', offset: 0, length: payload.length }],
  });
  const variants = {
    排序加缩进: JSON.stringify(manifest, null, 2),
    斜杠转义: JSON.stringify(manifest).replace(/\//g, '\\/'),
  };
  for (const [name, json] of Object.entries(variants)) {
    labelled(name, () => assert.strictEqual(packFormat.decode(rawPack(json, payload)).files.get('data/profiles/a.json'), text));
  }
  // 省略 root 时按默认处理（manifest 原样返回，不补字段）
  const noRoot = { ...manifest };
  delete noRoot.root;
  assert.strictEqual(packFormat.decode(rawPack(noRoot, payload)).manifest.root, undefined);
});

test('损坏与截断输入一律抛带 code 的错误，不返回空结果', () => {
  const good = packFormat.encode(
    [{ path: 'data/a.json', kind: 'data', text: '{"a":1}' }, { path: 'data/b.json', kind: 'data', text: '中文' }],
    { kind: 'overlay', fresh: false },
  );
  const { manifest, payload } = readRaw(good);
  const withManifest = (mutate) => {
    const copy = JSON.parse(JSON.stringify(manifest));
    mutate(copy);
    return rawPack(copy, payload);
  };
  const patched = (mutate) => {
    const copy = Uint8Array.from(good);
    mutate(copy);
    return copy;
  };
  const cases = [
    ['参数是字符串', 'NCEPACK1', 'E_PACK_INPUT'],
    ['参数是 null', null, 'E_PACK_INPUT'],
    ['空输入', new Uint8Array(0), 'E_PACK_TRUNCATED'],
    ['头不完整（11 字节）', good.subarray(0, 11), 'E_PACK_TRUNCATED'],
    ['魔数不对', patched((b) => { b[7] = 0x32; }), 'E_PACK_MAGIC'],
    ['manifest 长度超出文件', patched((b) => new DataView(b.buffer).setUint32(8, b.length, false)), 'E_PACK_TRUNCATED'],
    ['manifest 不是 JSON', rawPack('{"format":', payload), 'E_PACK_MANIFEST'],
    ['manifest 不是合法 UTF-8', rawPack(Uint8Array.from([0x7b, 0xff, 0x7d])), 'E_PACK_MANIFEST'],
    ['manifest 是数组', rawPack('[]'), 'E_PACK_MANIFEST'],
    ['format 不对', withManifest((m) => { m.format = 'nce-pack/2'; }), 'E_PACK_MANIFEST'],
    ['kind 不对', withManifest((m) => { m.kind = 'zip'; }), 'E_PACK_MANIFEST'],
    ['缺 entries', withManifest((m) => { delete m.entries; }), 'E_PACK_MANIFEST'],
    ['overlay 缺 fresh', withManifest((m) => { delete m.fresh; }), 'E_PACK_MANIFEST'],
    ['overlay 的 fresh 是字符串', withManifest((m) => { m.fresh = 'true'; }), 'E_PACK_MANIFEST'],
    ['overlay 的 fresh 是 null', withManifest((m) => { m.fresh = null; }), 'E_PACK_MANIFEST'],
    ['root 不是绝对路径', withManifest((m) => { m.root = 'nce'; }), 'E_PACK_MANIFEST'],
    ['excluded 不是字符串数组', withManifest((m) => { m.excluded = 'lib/x.js'; }), 'E_PACK_MANIFEST'],
    ['stats 不是对象', withManifest((m) => { m.stats = []; }), 'E_PACK_MANIFEST'],
    ['payload 被截掉 1 字节', good.subarray(0, good.length - 1), 'E_PACK_TRUNCATED'],
    ['末尾多 1 字节', concat(good, [0]), 'E_PACK_ENTRY'],
    ['offset 有空隙', withManifest((m) => { m.entries[1].offset += 1; }), 'E_PACK_ENTRY'],
    ['条目重叠', withManifest((m) => { m.entries[1].offset -= 1; }), 'E_PACK_ENTRY'],
    ['offset 为负', withManifest((m) => { m.entries[0].offset = -1; }), 'E_PACK_ENTRY'],
    ['length 不是整数', withManifest((m) => { m.entries[0].length = 1.5; }), 'E_PACK_ENTRY'],
    ['length 是字符串', withManifest((m) => { m.entries[0].length = '7'; }), 'E_PACK_ENTRY'],
    ['path 重复', withManifest((m) => { m.entries[1].path = m.entries[0].path; }), 'E_PACK_ENTRY'],
    ['overlay 的 path 不在 data/ 下', withManifest((m) => { m.entries[0].path = 'lib/a.json'; }), 'E_PACK_ENTRY'],
    ['overlay 条目 kind 不是 data', withManifest((m) => { m.entries[0].kind = 'content'; }), 'E_PACK_ENTRY'],
    ['overlay 条目 kind 是 user', withManifest((m) => { m.entries[0].kind = 'user'; }), 'E_PACK_ENTRY'],
    ['overlay 条目缺 kind', withManifest((m) => { delete m.entries[0].kind; }), 'E_PACK_ENTRY'],
    ['sha1 格式不对', withManifest((m) => { m.entries[0].sha1 = 'XYZ'; }), 'E_PACK_ENTRY'],
    ['条目不是对象', withManifest((m) => { m.entries[0] = 'data/a.json'; }), 'E_PACK_ENTRY'],
  ];
  for (const bad of ['../data/a.json', '/data/a.json', 'data\\a.json', 'data//a.json', 'data/./a.json', 'data/../a.json', '', 'data/a\u0001.json', 'data/']) {
    cases.push([`不安全的 path ${JSON.stringify(bad)}`, withManifest((m) => { m.entries[0].path = bad; }), 'E_PACK_ENTRY']);
  }
  for (const [name, input, code] of cases) labelled(name, () => expectCode(() => packFormat.decode(input), code));
});

test('app 包的 manifest 约束：fresh 必须为 null、必须有 buildId、条目 kind 只能是 module / content', () => {
  const good = packFormat.encode([{ path: 'lib/a.js', kind: 'module', text: 'x' }], APP_META);
  const { manifest, payload } = readRaw(good);
  const withManifest = (mutate) => {
    const copy = JSON.parse(JSON.stringify(manifest));
    mutate(copy);
    return rawPack(copy, payload);
  };
  const cases = [
    ['fresh 为 true', withManifest((m) => { m.fresh = true; }), 'E_PACK_MANIFEST'],
    ['fresh 为 false', withManifest((m) => { m.fresh = false; }), 'E_PACK_MANIFEST'],
    ['缺 buildId', withManifest((m) => { delete m.buildId; }), 'E_PACK_MANIFEST'],
    ['buildId 为空串', withManifest((m) => { m.buildId = ''; }), 'E_PACK_MANIFEST'],
    ['条目 kind 是 data（overlay 专用）', withManifest((m) => { m.entries[0].kind = 'data'; }), 'E_PACK_ENTRY'],
  ];
  for (const [name, input, code] of cases) labelled(name, () => expectCode(() => packFormat.decode(input), code));
  const noFresh = withManifest((m) => { delete m.fresh; });
  assert.strictEqual(packFormat.decode(noFresh).files.get('lib/a.js'), 'x', '缺 fresh 的 app 包按 null 处理');
});

test('任意位置截断都会报 E_PACK_* 错误（逐字节）', () => {
  const good = packFormat.encode(sampleAppEntries(), APP_META);
  for (let length = 0; length < good.length; length++) {
    let error = null;
    try {
      packFormat.decode(good.subarray(0, length));
    } catch (e) {
      error = e;
    }
    assert.ok(error, `截到 ${length} 字节时应报错`);
    assert.ok(/^E_PACK_/.test(error.code), `截到 ${length} 字节：应带 E_PACK_* code，实际 ${error.code} ${error.message}`);
  }
});

test('逐字节翻转：任何报错都带 E_PACK_* code；payload 被改后 verify 必定发现', () => {
  const good = packFormat.encode(sampleAppEntries(), APP_META);
  const { payloadStart } = readRaw(good);
  for (let i = 0; i < good.length; i++) {
    const bytes = Uint8Array.from(good);
    bytes[i] ^= 0xff;
    let error = null;
    try {
      packFormat.decode(bytes, { verify: true });
    } catch (e) {
      error = e;
    }
    if (error) assert.ok(/^E_PACK_/.test(error.code), `第 ${i} 字节：应带 E_PACK_* code，实际 ${error.code} ${error.message}`);
    if (i >= payloadStart) assert.ok(error, `payload 第 ${i - payloadStart} 字节被改后应报错`);
  }
});

test('sha1：默认不核对（启动成本），verify=true 时发现篡改', () => {
  const good = packFormat.encode([{ path: 'data/a.json', kind: 'content', text: '{"answer":"A"}' }], APP_META);
  const tampered = Uint8Array.from(good);
  tampered[tampered.length - 3] = 'B'.charCodeAt(0);
  assert.strictEqual(packFormat.decode(tampered).files.get('data/a.json'), '{"answer":"B"}');
  expectCode(() => packFormat.decode(tampered, { verify: true }), 'E_PACK_SHA1', 'data/a.json');
  expectCode(() => packFormat.open(tampered).verify(), 'E_PACK_SHA1');
});

test('payload 不是合法 UTF-8：open 能建索引，取文本时报 E_PACK_UTF8', () => {
  const raw = rawPack(
    { format: 'nce-pack/1', kind: 'overlay', fresh: false, entries: [{ path: 'data/a.json', kind: 'data', offset: 0, length: 3 }] },
    Uint8Array.from([0x61, 0xff, 0x62]),
  );
  const pack = packFormat.open(raw);
  assert.ok(pack.has('data/a.json'));
  expectCode(() => pack.text('data/a.json'), 'E_PACK_UTF8', 'data/a.json');
  expectCode(() => packFormat.decode(raw), 'E_PACK_UTF8');
});

test('encode 参数校验：落单代理项、重复路径、非法 kind、fresh 与 buildId 规则', () => {
  const app = { kind: 'app', buildId: 'b' };
  const overlay = { kind: 'overlay', fresh: false };
  const cases = [
    ['entries 不是数组', () => packFormat.encode('x', app)],
    ['meta 不是对象', () => packFormat.encode([], null)],
    ['meta.kind 非法', () => packFormat.encode([], { kind: 'zip' })],
    ['app 缺 buildId', () => packFormat.encode([], { kind: 'app' })],
    ['app 的 fresh 不是 null', () => packFormat.encode([], { ...app, fresh: true })],
    ['overlay 缺 fresh', () => packFormat.encode([], { kind: 'overlay' })],
    ['root 不是绝对路径', () => packFormat.encode([], { ...app, root: 'nce' })],
    ['excluded 不是字符串数组', () => packFormat.encode([], { ...app, excluded: [1] })],
    ['条目不是对象', () => packFormat.encode([null], app)],
    ['text 不是字符串', () => packFormat.encode([{ path: 'lib/a.js', kind: 'module', text: 1 }], app)],
    ['text 有落单的高代理项', () => packFormat.encode([{ path: 'lib/a.js', kind: 'module', text: 'a\uD83Db' }], app)],
    ['text 有落单的低代理项', () => packFormat.encode([{ path: 'lib/a.js', kind: 'module', text: '\uDE00' }], app)],
    ['path 重复', () => packFormat.encode([{ path: 'lib/a.js', kind: 'module', text: '' }, { path: 'lib/a.js', kind: 'module', text: '' }], app)],
    ['app 条目 kind 是 data', () => packFormat.encode([{ path: 'lib/a.js', kind: 'data', text: '' }], app)],
    ['overlay 条目 kind 是 content', () => packFormat.encode([{ path: 'data/a.json', kind: 'content', text: '' }], overlay)],
    ['overlay 的 path 不在 data/ 下', () => packFormat.encode([{ path: 'lib/a.js', kind: 'data', text: '' }], overlay)],
    ['path 含 ..', () => packFormat.encode([{ path: '../a.js', kind: 'module', text: '' }], app)],
    ['path 是绝对路径', () => packFormat.encode([{ path: '/lib/a.js', kind: 'module', text: '' }], app)],
  ];
  for (const [name, fn] of cases) labelled(name, () => expectCode(fn, 'E_PACK_INPUT'));
});

// ---------- 字节向量（给 T6 的原生测试） ----------
function buildVectors() {
  const ok = [
    {
      file: 'app-basic.pack',
      entries: [
        { path: 'data/empty.json', kind: 'content', text: '' },
        { path: 'data/questions/q.json', kind: 'content', text: '[{"id":"q1","stem":"中文题干 😀","answer":"A"}]\n' },
        { path: 'lib/x.js', kind: 'module', text: "'use strict';\nmodule.exports = { ok: true };\n" },
      ],
      meta: { kind: 'app', buildId: 'vector.000000000000', fresh: null, root: '/nce', excluded: ['lib/word-pick.js'] },
    },
    { file: 'overlay-fresh-empty.pack', entries: [], meta: { kind: 'overlay', fresh: true } },
    {
      file: 'overlay-existing.pack',
      entries: [
        { path: 'data/lesson-texts.json', kind: 'data', text: '{"texts":{}}' },
        { path: 'data/profiles/.trash/p1-1765000000000/srs.json', kind: 'data', text: '[]' },
        { path: 'data/profiles/default/empty.json', kind: 'data', text: '' },
        { path: 'data/profiles/default/progress.json', kind: 'data', text: '{\n  "attempts": []\n}' },
        { path: 'data/profiles/profiles.json', kind: 'data', text: '{"current":"default","profiles":[{"id":"default","name":"默认档案","emoji":"👤","createdAt":0}]}' },
      ],
      meta: { kind: 'overlay', fresh: false },
    },
  ].map((v) => ({ ...v, bytes: packFormat.encode(v.entries, v.meta) }));
  // 原生端可能的写法：键按字母排序、缩进、"/" 转义成 "\/"、省略 root 和 stats（JSONSerialization 的默认输出就是这类）。
  // 解码方必须接受；它也说明 manifest 不要求与 JS 逐字节相同，只要求语义一致
  const minimalEntries = [{ path: 'data/profiles/profiles.json', kind: 'data', text: '{"current":"default"}' }];
  const minimalPayload = textEncoder.encode(minimalEntries[0].text);
  const minimalManifest = sortKeysDeep({
    format: 'nce-pack/1', kind: 'overlay', fresh: false,
    entries: [{ path: minimalEntries[0].path, kind: 'data', offset: 0, length: minimalPayload.length }],
  });
  ok.push({
    file: 'overlay-native-style.pack',
    entries: minimalEntries,
    bytes: rawPack(JSON.stringify(minimalManifest, null, 2).replace(/\//g, '\\/'), minimalPayload),
  });
  const existing = ok.find((v) => v.file === 'overlay-existing.pack').bytes;
  const bad = [
    { file: 'bad-magic.pack', code: 'E_PACK_MAGIC', bytes: (() => { const b = Uint8Array.from(existing); b[0] = 0x58; return b; })() },
    { file: 'bad-truncated.pack', code: 'E_PACK_TRUNCATED', bytes: existing.slice(0, existing.length - 1) },
    { file: 'bad-trailing.pack', code: 'E_PACK_ENTRY', bytes: concat(existing, [0x0a]) },
    { file: 'bad-overlay-no-fresh.pack', code: 'E_PACK_MANIFEST', bytes: rawPack({ format: 'nce-pack/1', kind: 'overlay', root: '/nce', entries: [] }) },
    {
      file: 'bad-utf8.pack',
      code: 'E_PACK_UTF8',
      bytes: rawPack(
        { format: 'nce-pack/1', kind: 'overlay', fresh: false, root: '/nce', entries: [{ path: 'data/a.json', kind: 'data', offset: 0, length: 2 }] },
        Uint8Array.from([0xc3, 0x28]),
      ),
    },
  ];
  return { ok, bad };
}

function vectorIndex(vectors) {
  return {
    format: 'nce-pack-vectors/1',
    about: '由 node scripts/test-ios-pack.js --update-vectors 生成，供原生 PackWriter / 解码测试对照（设计 §8.2、T6）。'
      + 'ok：解码后的 manifest 与 files 应与这里一致（manifest 的键顺序、空白和 \\/ 转义不重要，只比较语义）；'
      + '同样的条目按同样的顺序编码时，payload（从 payloadOffset 到文件末尾）必须逐字节一致，可用 payloadSha1 核对；'
      + 'bad：解码必须失败，expectCode 是 JS 端的错误码。',
    ok: vectors.ok.map((v) => {
      const { payloadStart, payload } = readRaw(v.bytes);
      return {
        file: v.file,
        bytes: v.bytes.length,
        sha1: sha1(v.bytes),
        payloadOffset: payloadStart,
        payloadSha1: sha1(payload),
        manifest: packFormat.decode(v.bytes).manifest,
        files: Object.fromEntries(v.entries.map((e) => [e.path, e.text])),
      };
    }),
    bad: vectors.bad.map((v) => ({ file: v.file, bytes: v.bytes.length, sha1: sha1(v.bytes), expectCode: v.code })),
  };
}

test('字节向量（scripts/fixtures/ios-pack/，给 T6 原生测试）与当前编码逐字节一致', () => {
  const vectors = buildVectors();
  for (const v of vectors.ok) {
    const { files } = packFormat.decode(v.bytes, { verify: true });
    for (const entry of v.entries) assert.strictEqual(files.get(entry.path), entry.text, `${v.file} ${entry.path}`);
  }
  for (const v of vectors.bad) labelled(v.file, () => expectCode(() => packFormat.decode(v.bytes, { verify: true }), v.code));
  const all = [...vectors.ok, ...vectors.bad];
  const index = vectorIndex(vectors);
  const indexFile = path.join(VECTOR_DIR, 'vectors.json');
  if (UPDATE_VECTORS) {
    fs.mkdirSync(VECTOR_DIR, { recursive: true });
    for (const v of all) fs.writeFileSync(path.join(VECTOR_DIR, v.file), v.bytes);
    writeJSONAtomic(indexFile, index);
    console.log(`  已重新生成 ${all.length} 个向量和 vectors.json（${toPosix(path.relative(ROOT, VECTOR_DIR))}）`);
  }
  const hint = 'pack 格式变了？确认是有意的变更后用 --update-vectors 重新生成，并通知 T6 同步原生测试';
  for (const v of all) {
    const file = path.join(VECTOR_DIR, v.file);
    assert.ok(fs.existsSync(file), `缺少向量 ${v.file}，先运行 node scripts/test-ios-pack.js --update-vectors`);
    assert.ok(fs.readFileSync(file).equals(Buffer.from(v.bytes)), `向量 ${v.file} 与当前编码不一致：${hint}`);
  }
  assert.strictEqual(fs.readFileSync(indexFile, 'utf8'), JSON.stringify(index, null, 2), `vectors.json 与当前编码不一致：${hint}`);
  const expectedNames = [...all.map((v) => v.file), 'vectors.json'].sort();
  assert.deepStrictEqual(fs.readdirSync(VECTOR_DIR).filter((n) => n !== '.DS_Store').sort(), expectedNames, '向量目录里有多余或缺失的文件');
});

// ================= B. 真实仓库（只读） =================

// 按 §6.2 独立枚举应当打包的内容分片，和 stage 的分类规则互相核对
function expectedContentPaths(root) {
  const out = [];
  const jsonIn = (relDir) => {
    const abs = path.join(root, relDir);
    if (!fs.existsSync(abs)) return;
    for (const name of fs.readdirSync(abs)) {
      if (name.endsWith('.json') && fs.statSync(path.join(abs, name)).isFile()) out.push(`${relDir}/${name}`);
    }
  };
  for (const dir of ['questions', 'lessons', 'articles', 'transforms', 'dialogues']) jsonIn(`data/${dir}`);
  for (const dir of ['vocab', 'writing', 'speaking', 'listening', 'reading', 'knowledge']) jsonIn(`data/ielts/${dir}`);
  const singles = ['questions.json', 'lessons.json', 'meta.json', 'official/passages.json', 'global-vocab.json', 'global-vocab-eg.json', 'word-enrich.json',
    'reference/cambridge-grammar.json', 'lesson-texts.json', 'search-scenes.json', 'ielts/plan.json', 'ielts/rubrics.json'];
  for (const rel of singles) if (fs.existsSync(path.join(root, 'data', rel))) out.push(`data/${rel}`);
  for (const name of fs.readdirSync(path.join(root, 'data'))) if (/^word-lexicon.*\.json$/.test(name)) out.push(`data/${name}`);
  jsonIn('data/path');
  return out.filter((p) => !p.startsWith('data/path/alt-')).sort();
}

function expectedModulePaths(root) {
  const excluded = new Set(Object.keys(iosStage.EXCLUDED_MODULES));
  const out = [];
  for (const dir of ['routes', 'lib']) {
    for (const name of fs.readdirSync(path.join(root, dir))) {
      const rel = `${dir}/${name}`;
      if (name.endsWith('.js') && !excluded.has(rel)) out.push(rel);
    }
  }
  out.push('public/js/answer-match.js');
  return out.sort();
}

const FORBIDDEN_IN_PACK = [
  /^data\/profiles(\/|$)/, /^data\/backups(\/|$)/, /(^|\/)\.env/, /^data\/ielts\/local(\/|$)/, /^data\/lesson-texts-cn\//,
  /^data\/word-enrich-manual/, /^data\/reference\/nce-vocab-b/, /^data\/reference\/rd-english-cn\//, /\.tmp\.|\.corrupt\./,
  /^data\/(progress|srs|plan|exams|vocab|words|ui|ielts)\.json$/, /^server\.js$/, /^scripts\//, /^node_modules\//, /^\.git\//, /\.mp3$/,
];
const ALLOWED_IN_PACK = [/^lib\/[^/]+\.js$/, /^routes\/[^/]+\.js$/, /^public\/js\/answer-match\.js$/, /^data\/.+\.json$/];

function assertSafePaths(paths) {
  for (const p of paths) {
    for (const re of FORBIDDEN_IN_PACK) assert.ok(!re.test(p), `不应打包：${p}（命中 ${re}）`);
    assert.ok(ALLOWED_IN_PACK.some((re) => re.test(p)), `不在允许打包的范围内：${p}`);
  }
}

let realBuild = null;
function getRealBuild() {
  if (!realBuild) realBuild = iosStage.buildPack({ repoRoot: ROOT });
  return realBuild;
}

test('真实仓库 buildPack（含数据校验）：内容条目与磁盘上的 data 分片一一对应', () => {
  const { manifest, report } = getRealBuild();
  const content = manifest.entries.filter((e) => e.kind === 'content').map((e) => e.path).sort();
  const expected = expectedContentPaths(ROOT);
  assert.deepStrictEqual(content, expected);
  assert.strictEqual(manifest.stats.contentFiles, expected.length);
  assert.ok(expected.length >= 300, `内容分片应约 315 个，实际 ${expected.length}`);
  assert.strictEqual(report.validation.ran, true);
  assert.strictEqual(report.validation.errors, 0);
});

test('真实仓库 buildPack：模块 = routes 全部 + lib 去掉排除清单 + answer-match；require 闭包只缺可选的 word-pick', () => {
  const { manifest, report } = getRealBuild();
  const modules = manifest.entries.filter((e) => e.kind === 'module').map((e) => e.path).sort();
  assert.deepStrictEqual(modules, expectedModulePaths(ROOT));
  assert.strictEqual(manifest.stats.modules, modules.length);
  const excludedOnDisk = Object.keys(iosStage.EXCLUDED_MODULES).filter((rel) => fs.existsSync(path.join(ROOT, rel))).sort();
  assert.deepStrictEqual(manifest.excluded, excludedOnDisk);
  assert.deepStrictEqual(report.optionalRequires, ['lib/data.js → ./word-pick']);
});

test('真实仓库 pack：每个条目逐字节等于源文件，sha1 正确，verify 通过', () => {
  const { buffer, manifest } = getRealBuild();
  const pack = packFormat.open(buffer);
  for (const entry of manifest.entries) {
    const source = fs.readFileSync(path.join(ROOT, entry.path));
    assert.ok(Buffer.from(pack.bytes(entry.path)).equals(source), `${entry.path} 字节不一致`);
    assert.strictEqual(entry.sha1, sha1(source), entry.path);
  }
  assert.strictEqual(packFormat.decode(buffer, { verify: true }).files.size, manifest.entries.length);
});

test('安全：真实仓库 pack 不含用户学习数据、密钥、脚本专用数据和 MP3', () => {
  const { manifest, report } = getRealBuild();
  assertSafePaths(manifest.entries.map((e) => e.path));
  assert.deepStrictEqual(report.privacy, { checkedPaths: manifest.entries.length, forbiddenRules: report.privacy.forbiddenRules, violations: 0 });
  if (fs.existsSync(path.join(ROOT, 'data', 'profiles'))) {
    assert.ok(report.excluded.data.some((e) => e.path === 'data/profiles/'), '本机有 data/profiles 时，报告里应记录它被排除');
  }
  assert.ok(!JSON.stringify(report).includes(ROOT), '报告里不应出现本机绝对路径');
});

test('同输入同字节：buildPack 连续两次输出完全一致，buildId 不含时间戳', () => {
  const first = getRealBuild();
  const second = iosStage.buildPack({ repoRoot: ROOT, validate: false });
  assert.ok(Buffer.from(first.buffer).equals(Buffer.from(second.buffer)), 'content.pack 两次输出不一致');
  const strip = (report) => ({ ...report, validation: null });
  assert.deepStrictEqual(strip(second.report), strip(first.report));
  assert.match(first.report.buildId, /^([0-9a-f]{7,}(\+dirty)?|nogit)\.[0-9a-f]{12}$/);
});

let TMP = null;
function tmpRoot() {
  if (!TMP) TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-ios-pack-'));
  return TMP;
}

function listRuntime(root) {
  const dir = path.join(root, 'ios', 'runtime');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort() : [];
}

// userscripts.json 必须和 §8.2 的注入清单逐项一致，且列出的脚本都已拷贝到 <out>/runtime/
function assertUserscripts(out) {
  const userscripts = JSON.parse(fs.readFileSync(path.join(out, 'userscripts.json'), 'utf8'));
  assert.deepStrictEqual(userscripts, iosStage.USERSCRIPTS);
  assert.deepStrictEqual(userscripts.always.slice(0, 2), ['runtime/bridge-client.js', 'runtime/pack-format.js'], '注入顺序应与 §8.2 一致');
  for (const p of [...userscripts.always, ...userscripts.selftest]) assert.ok(fs.existsSync(path.join(out, p)), `${p} 应已拷贝`);
  return userscripts;
}

test('stage（真实仓库 → 临时输出目录）：产物结构、可解码、运行时与注入清单、重复运行同字节', () => {
  const out = path.join(tmpRoot(), 'stage-real');
  const report = iosStage.stage({ repoRoot: ROOT, out, validate: false });
  assert.deepStrictEqual(fs.readdirSync(out).sort(), ['content.pack', 'pack-report.json', 'runtime', 'userscripts.json']);
  const packBytes = fs.readFileSync(path.join(out, 'content.pack'));
  assert.strictEqual(packFormat.decode(packBytes, { verify: true }).files.size, report.stats.entries);
  assert.strictEqual(sha1(packBytes), report.pack.sha1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(out, 'pack-report.json'), 'utf8')), report);
  const mp3Count = fs.readdirSync(path.join(ROOT, 'public', 'audio', 'nce')).filter((n) => n.endsWith('.mp3')).length;
  assert.strictEqual(report.lfs.files, mp3Count);
  assert.strictEqual(report.public.audioNce.files, mp3Count);

  const runtimeNames = listRuntime(ROOT);
  assert.deepStrictEqual(fs.readdirSync(path.join(out, 'runtime')).sort(), runtimeNames);
  for (const name of runtimeNames) {
    assert.ok(fs.readFileSync(path.join(out, 'runtime', name)).equals(fs.readFileSync(path.join(ROOT, 'ios', 'runtime', name))), `runtime/${name} 拷贝不一致`);
  }
  assertUserscripts(out);

  const reportText = fs.readFileSync(path.join(out, 'pack-report.json'), 'utf8');
  iosStage.stage({ repoRoot: ROOT, out, validate: false });
  assert.ok(fs.readFileSync(path.join(out, 'content.pack')).equals(packBytes), '重复运行 content.pack 不一致');
  assert.strictEqual(fs.readFileSync(path.join(out, 'pack-report.json'), 'utf8'), reportText, '重复运行 pack-report.json 不一致');
});

test('命令行：--out 生成产物（含数据校验与原声检查，跨进程同字节）；未知参数退出码 2；--help 退出码 0', () => {
  const out = path.join(tmpRoot(), 'stage-cli');
  const run = spawnSync(process.execPath, [STAGE_SCRIPT, '--out', out], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
  assert.ok(run.stdout.includes('content.pack') && run.stdout.includes('体积统计'), run.stdout);
  const inProcess = fs.readFileSync(path.join(tmpRoot(), 'stage-real', 'content.pack'));
  assert.ok(fs.readFileSync(path.join(out, 'content.pack')).equals(inProcess), '命令行与进程内 stage 的 content.pack 应逐字节一致');

  const bad = spawnSync(process.execPath, [STAGE_SCRIPT, '--bogus'], { encoding: 'utf8' });
  assert.strictEqual(bad.status, 2, bad.stderr);
  const help = spawnSync(process.execPath, [STAGE_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.strictEqual(help.status, 0);
  assert.ok(help.stdout.includes('用法'));
});

// ================= C. 临时仓库副本 =================

let tempRepo = null;
function getTempRepo() {
  if (tempRepo) return tempRepo;
  const repo = path.join(tmpRoot(), 'repo');
  const notUserData = (src) => !/^data\/(profiles|backups)(\/|$)/.test(toPosix(path.relative(ROOT, src)));
  for (const dir of ['lib', 'routes']) fs.cpSync(path.join(ROOT, dir), path.join(repo, dir), { recursive: true });
  fs.cpSync(path.join(ROOT, 'data'), path.join(repo, 'data'), { recursive: true, filter: notUserData });
  // scripts/ios-stage.js 也拷进来：命令行版的仓库根取自脚本所在位置，要在副本里跑就得用副本里的脚本
  for (const rel of ['scripts/validate.js', 'scripts/ios-stage.js', 'public/js/answer-match.js']) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(repo, rel));
  }
  fs.mkdirSync(path.join(repo, 'ios', 'runtime'), { recursive: true });
  for (const name of listRuntime(ROOT)) fs.copyFileSync(path.join(ROOT, 'ios', 'runtime', name), path.join(repo, 'ios', 'runtime', name));
  // 假原声：ID3 开头的小文件，代替 552 MB 的真实 MP3
  fs.mkdirSync(path.join(repo, 'public', 'audio', 'nce'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'public', 'audio', 'pronunc'), { recursive: true });
  for (const name of ['b1-l001.mp3', 'b1-l003.mp3']) fs.writeFileSync(path.join(repo, 'public', 'audio', 'nce', name), Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 1)]));
  // 闯关内容会校验引用的录音是否存在，要带上真实文件
  const pathAudio = path.join(ROOT, 'public', 'audio', 'path');
  if (fs.existsSync(pathAudio)) fs.cpSync(pathAudio, path.join(repo, 'public', 'audio', 'path'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'public', 'audio', 'pronunc', 'apple.mp3'), Buffer.concat([Buffer.from('ID3'), Buffer.alloc(50, 2)]));
  fs.writeFileSync(path.join(repo, 'public', 'index.html'), '<!doctype html>\n');
  tempRepo = repo;
  return repo;
}

function firstMissingAncestor(abs) {
  let current = abs;
  let missing = null;
  while (!fs.existsSync(current)) {
    missing = current;
    current = path.dirname(current);
  }
  return missing;
}

// 临时写入一组文件（content 可以是字符串、Buffer 或 (原文) => 新内容），fn 结束后恢复原状、删掉新建的目录
function withFiles(repo, files, fn) {
  const restores = [];
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repo, rel);
      const existed = fs.existsSync(abs);
      const original = existed ? fs.readFileSync(abs) : null;
      const createdRoot = firstMissingAncestor(path.dirname(abs));
      restores.push(() => {
        if (createdRoot) fs.rmSync(createdRoot, { recursive: true, force: true });
        else if (existed) fs.writeFileSync(abs, original);
        else fs.rmSync(abs, { force: true });
      });
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, typeof content === 'function' ? content(existed ? original.toString('utf8') : '') : content);
    }
    return fn();
  } finally {
    for (const restore of restores.reverse()) restore();
  }
}

const stageTemp = (extra = {}) => iosStage.stage({ repoRoot: getTempRepo(), out: path.join(tmpRoot(), 'out-temp'), validate: false, ...extra });
const buildTemp = (extra = {}) => iosStage.buildPack({ repoRoot: getTempRepo(), validate: false, ...extra });

test('临时仓库副本：基线 stage 通过', () => {
  const report = stageTemp();
  assert.strictEqual(report.lfs.files, 2);
  assert.strictEqual(report.stats.contentFiles, expectedContentPaths(getTempRepo()).length);
  assert.strictEqual(report.public.audioPronunc.files, 1);
});

// 目录树快照：相对路径 → 文件内容的 sha1（目录记为 'dir'），用来比对前后有没有被改动
function treeDigest(root) {
  const out = new Map();
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(childAbs);
      if (stat.isDirectory()) {
        out.set(`${childRel}/`, 'dir');
        walk(childAbs, childRel);
      } else {
        out.set(childRel, stat.isSymbolicLink() ? `symlink:${fs.readlinkSync(childAbs)}` : sha1(fs.readFileSync(childAbs)));
      }
    }
  };
  walk(root, '');
  return out;
}

function diffDigest(before, after) {
  const changes = [];
  for (const [rel, digest] of after) {
    if (!before.has(rel)) changes.push(`新增 ${rel}`);
    else if (before.get(rel) !== digest) changes.push(`改动 ${rel}`);
  }
  for (const rel of before.keys()) if (!after.has(rel)) changes.push(`删除 ${rel}`);
  return changes;
}

// 全新 clone 的情形：data/ 下没有 profiles/。数据校验会 require lib/*（lib/profile.js 加载时就会 ensureInit），
// stage 不能因此建出默认档案或迁移 data/ 根下的旧数据
test('临时仓库副本：命令行 stage（含数据校验）前后 data/ 内容不变，不建默认档案', () => {
  const repo = getTempRepo();
  const dataDir = path.join(repo, 'data');
  assert.ok(!fs.existsSync(path.join(dataDir, 'profiles')), '前提：副本里没有 data/profiles/（模拟全新 clone）');
  const before = treeDigest(dataDir);
  const run = spawnSync(process.execPath, [path.join(repo, 'scripts', 'ios-stage.js'), '--out', path.join(tmpRoot(), 'out-fresh')], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, `退出码 ${run.status}\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /数据校验：0 个错误/, '这条测试要求数据校验真的跑过');
  const changes = diffDigest(before, treeDigest(dataDir));
  assert.deepStrictEqual(changes, [], `stage 改动了 data/：\n  ${changes.join('\n  ')}`);
});

test('安全：放进档案、快照、.env、旧版用户数据、私有资料和临时文件后，stage 通过且产物里搜不到哨兵', () => {
  const sentinel = `NCE-SENTINEL-${crypto.randomBytes(6).toString('hex')}`;
  const planted = {
    'data/profiles/profiles.json': `{"current":"default","secret":"${sentinel}"}`,
    'data/profiles/default/progress.json': `{"attempts":["${sentinel}"]}`,
    'data/profiles/.trash/old-1/srs.json': `["${sentinel}"]`,
    'data/backups/2026-12-16/default/ielts.json': `{"k":"${sentinel}"}`,
    '.env': `ANTHROPIC_API_KEY=${sentinel}\n`,
    'data/.env': `ANTHROPIC_API_KEY=${sentinel}\n`,
    'data/.env.local': `ANTHROPIC_API_KEY=${sentinel}\n`,
    'data/progress.json': `{"legacy":"${sentinel}"}`,
    'data/ielts.json': `{"legacy":"${sentinel}"}`,
    'data/ielts/local/vocab/private.json': `[{"word":"${sentinel}"}]`,
    'data/dialogues/zz.json.tmp.123.0': `["${sentinel}"]`,
    'data/lessons/zz.json.corrupt.123.0': `["${sentinel}"]`,
    'data/word-enrich-manual-secret.json': `{"k":"${sentinel}"}`,
    'data/lesson-texts-cn/zz.json': `{"k":"${sentinel}"}`,
  };
  withFiles(getTempRepo(), planted, () => {
    const out = path.join(tmpRoot(), 'out-sentinel');
    const report = iosStage.stage({ repoRoot: getTempRepo(), out, validate: false });
    const outputs = ['content.pack', 'pack-report.json', 'userscripts.json', ...fs.readdirSync(path.join(out, 'runtime')).map((n) => `runtime/${n}`)];
    for (const rel of outputs) assert.ok(!fs.readFileSync(path.join(out, rel)).includes(sentinel), `${rel} 里出现了哨兵内容`);
    const decoded = packFormat.decode(fs.readFileSync(path.join(out, 'content.pack')), { verify: true });
    assertSafePaths([...decoded.files.keys()]);
    const excluded = report.excluded.data.map((e) => e.path);
    for (const p of ['data/profiles/', 'data/backups/', 'data/.env', 'data/.env.local', 'data/progress.json', 'data/ielts.json', 'data/ielts/local/',
      'data/dialogues/zz.json.tmp.123.0', 'data/lessons/zz.json.corrupt.123.0', 'data/word-enrich-manual-secret.json', 'data/lesson-texts-cn/']) {
      assert.ok(excluded.includes(p), `排除清单应包含 ${p}，实际：${excluded.join(', ')}`);
    }
  });
});

test('--include-ielts-local：打开后私有资料进 pack，未打开时只进排除清单；local/ 里没归类的仍然失败', () => {
  const rel = 'data/ielts/local/vocab/private.json';
  withFiles(getTempRepo(), { [rel]: '[{"word":"local-word"}]' }, () => {
    const off = buildTemp();
    assert.ok(!off.files.has(rel));
    assert.ok(off.report.excluded.data.some((e) => e.path === 'data/ielts/local/'));
    const on = buildTemp({ includeIeltsLocal: true });
    assert.strictEqual(on.files.get(rel), '[{"word":"local-word"}]');
    assert.strictEqual(on.report.options.includeIeltsLocal, true);
    assert.notStrictEqual(on.report.buildId, off.report.buildId);
  });
  withFiles(getTempRepo(), { 'data/ielts/local/notes.txt': 'x' }, () => {
    expectCode(() => buildTemp({ includeIeltsLocal: true }), 'E_STAGE_CHECK', 'data/ielts/local/notes.txt');
  });
});

test('LFS：原声是指针文件、空文件或目录缺失时 stage 失败', () => {
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:0123\nsize 661438\n';
  withFiles(getTempRepo(), { 'public/audio/nce/b1-l003.mp3': pointer }, () => {
    expectCode(() => stageTemp(), 'E_STAGE_LFS', ['b1-l003.mp3', 'git lfs pull']);
  });
  withFiles(getTempRepo(), { 'public/audio/nce/b1-l005.mp3': '' }, () => {
    expectCode(() => stageTemp(), 'E_STAGE_LFS', ['b1-l005.mp3', '空文件']);
  });
  expectCode(() => iosStage.checkLfs(path.join(tmpRoot(), 'no-such-repo')), 'E_STAGE_LFS', 'public/audio/nce');
});

test('静态扫描：出现 shim 不支持的 fs / path / crypto / process / 全局 API 时失败，并指出文件和行号', () => {
  const cases = [
    ['lib/store.js', (s) => `${s}\nfs.statSync(__filename);\n`, 'fs.statSync'],
    ['lib/store.js', (s) => `${s}\nconst { statSync } = require('fs');\n`, 'fs.statSync'],
    ['lib/store.js', (s) => `${s}\nconst nodeFs = require('node:fs');\nnodeFs.statSync(__filename);\n`, 'fs.statSync'],
    ['lib/progress.js', (s) => `${s}\nrequire('fs').watch('x');\n`, 'fs.watch'],
    ['routes/stats.js', (s) => `${s}\nconst { createHash } = require('crypto');\n`, 'crypto.createHash'],
    ['lib/grade.js', (s) => `${s}\nconst pathModule = require('path');\npathModule.parse('x');\n`, 'path.parse'],
    ['routes/stats.js', (s) => `${s}\nprocess.exit(1);\n`, 'process.exit'],
    ['lib/grade.js', (s) => `${s}\nconst probe = Buffer.from('x');\n`, 'Buffer'],
    ['lib/grade.js', (s) => `${s}\nsetImmediate(() => {});\n`, 'setImmediate'],
    ['lib/grade.js', (s) => `${s}\nrequire.resolve('./store');\n`, 'require.resolve'],
  ];
  for (const [rel, mutate, needle] of cases) {
    labelled(`${rel} 加 ${needle}`, () => withFiles(getTempRepo(), { [rel]: mutate }, () => {
      const error = expectCode(() => buildTemp(), 'E_STAGE_CHECK', needle);
      assert.match(error.message, new RegExp(`${escapeRegExp(rel)}:\\d+`), '应指出文件和行号');
    }));
  }
});

test('静态扫描的支持范围取自 node-shims 的 IMPLEMENTED：shim 已实现的用法（含 node: 前缀）都能通过', () => {
  const { IMPLEMENTED } = require('../ios/runtime/node-shims');
  const uses = [
    "const nodePath = require('node:path');",
    ...IMPLEMENTED.path.map((name) => `void nodePath.${name};`),
    "const nodeFs = require('node:fs');",
    ...IMPLEMENTED.fs.map((name) => `void nodeFs.${name};`),
    "const { randomUUID } = require('node:crypto');",
    ...IMPLEMENTED.process.map((name) => `void process.${name};`),
  ];
  withFiles(getTempRepo(), { 'lib/grade.js': (s) => `${s}\n${uses.join('\n')}\n` }, () => {
    assert.ok(buildTemp().files.get('lib/grade.js').includes("require('node:path')"));
  });
});

test('require 闭包：解析不到、裸模块名、非字面量、依赖被排除的模块、可选 require 不在 try 里时失败', () => {
  const tryLine = "try { require('./word-pick').invalidateWordPickCache(); } catch (_) { /* */ }";
  const cases = [
    ['lib/grade.js', (s) => `${s}\nrequire('./nope');\n`, "require('./nope')"],
    ['lib/grade.js', (s) => `${s}\nrequire('os');\n`, "require('os')"],
    ['lib/grade.js', (s) => `${s}\nrequire('node:os');\n`, "require('node:os')"],
    ['lib/grade.js', (s) => `${s}\nrequire('node:express');\n`, "require('node:express')"],
    ['lib/grade.js', (s) => `${s}\nconst moduleName = 'x';\nrequire(moduleName);\n`, '不是字符串字面量'],
    ['routes/stats.js', (s) => `${s}\nrequire('../lib/snapshot');\n`, "require('../lib/snapshot')"],
    ['lib/data.js', (s) => {
      assert.ok(s.includes(tryLine), 'lib/data.js 里应有包在 try 里的 word-pick require（测试前提）');
      return s.replace(tryLine, "require('./word-pick').invalidateWordPickCache();");
    }, "require('./word-pick')"],
  ];
  for (const [rel, mutate, needle] of cases) {
    labelled(`${rel} → ${needle}`, () => withFiles(getTempRepo(), { [rel]: mutate }, () => expectCode(() => buildTemp(), 'E_STAGE_CHECK', needle)));
  }
});

test('隐私分类：data 下没归类的条目、分片目录里的杂项、符号链接都让 stage 失败；.DS_Store 忽略', () => {
  const cases = [
    [{ 'data/new-stuff/a.json': '[]' }, 'data/new-stuff/'],
    [{ 'data/notes.json': '{}' }, 'data/notes.json'],
    [{ 'data/dialogues/README.md': 'x' }, 'data/dialogues/README.md'],
    [{ 'data/dialogues/drafts/a.json': '[]' }, 'data/dialogues/drafts/'],
    [{ 'data/ielts/unknown/a.json': '[]' }, 'data/ielts/unknown/'],
    [{ 'data/official/extra.json': '{}' }, 'data/official/extra.json'],
  ];
  for (const [files, needle] of cases) {
    labelled(needle, () => withFiles(getTempRepo(), files, () => expectCode(() => buildTemp(), 'E_STAGE_CHECK', needle)));
  }
  const link = path.join(getTempRepo(), 'data', 'link');
  fs.symlinkSync(path.join(getTempRepo(), 'data', 'profiles'), link);
  try {
    expectCode(() => buildTemp(), 'E_STAGE_CHECK', ['data/link', '符号链接']);
  } finally {
    fs.unlinkSync(link);
  }
  withFiles(getTempRepo(), { 'data/.DS_Store': 'x', 'data/dialogues/.DS_Store': 'x' }, () => {
    assert.ok(!buildTemp().files.has('data/.DS_Store'));
  });
});

test('内容文件不是合法 UTF-8 时失败', () => {
  withFiles(getTempRepo(), { 'data/dialogues/zz-bad.json': Buffer.from([0x5b, 0xff, 0x5d]) }, () => {
    expectCode(() => buildTemp(), 'E_STAGE_CHECK', ['data/dialogues/zz-bad.json', 'UTF-8']);
  });
});

test('输出目录保护：有不认识的文件、或指向仓库根及其上级时拒绝写入', () => {
  const out = path.join(tmpRoot(), 'out-guard');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'keep-me.txt'), 'x');
  expectCode(() => stageTemp({ out }), 'E_STAGE_OUT', 'keep-me.txt');
  assert.ok(fs.existsSync(path.join(out, 'keep-me.txt')), '拒绝时不能删用户文件');
  const out2 = path.join(tmpRoot(), 'out-guard-runtime');
  fs.mkdirSync(path.join(out2, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(out2, 'runtime', 'notes.md'), 'x');
  expectCode(() => stageTemp({ out: out2 }), 'E_STAGE_OUT', 'runtime/notes.md');
  expectCode(() => stageTemp({ out: getTempRepo() }), 'E_STAGE_OUT');
  expectCode(() => stageTemp({ out: path.dirname(getTempRepo()) }), 'E_STAGE_OUT');
});

test('运行时同步：清掉过期脚本和中断留下的临时文件；不在注入清单里的脚本只拷贝不注入', () => {
  const out = path.join(tmpRoot(), 'out-runtime');
  fs.mkdirSync(path.join(out, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(out, 'runtime', 'stale.js'), '// old');
  fs.writeFileSync(path.join(out, 'content.pack.tmp.999'), 'partial');
  withFiles(getTempRepo(), { 'ios/runtime/extra-tool.js': '// extra\n' }, () => {
    const report = stageTemp({ out });
    assert.ok(!fs.existsSync(path.join(out, 'runtime', 'stale.js')), '过期脚本应被清掉');
    assert.ok(!fs.existsSync(path.join(out, 'content.pack.tmp.999')), '中断留下的临时文件应被清掉');
    assert.ok(fs.existsSync(path.join(out, 'runtime', 'extra-tool.js')));
    assert.deepStrictEqual(report.runtime.notInjected, ['runtime/extra-tool.js']);
    assertUserscripts(out);
  });
});

test('运行时清单：注入清单里的脚本缺一个就失败，且不写任何产物', () => {
  const victim = path.join(getTempRepo(), 'ios', 'runtime', 'vfs.js');
  const original = fs.readFileSync(victim);
  const out = path.join(tmpRoot(), 'out-runtime-missing');
  fs.rmSync(victim);
  try {
    expectCode(() => stageTemp({ out }), 'E_STAGE_RUNTIME', 'runtime/vfs.js');
    assert.deepStrictEqual(fs.readdirSync(out), ['runtime'], '失败时不应写出 content.pack 等产物');
    assert.deepStrictEqual(fs.readdirSync(path.join(out, 'runtime')), []);
  } finally {
    fs.writeFileSync(victim, original);
  }
});

// 放在临时仓库测试的最后：validate 会在本进程里 require 临时仓库的 lib（stage 校验完会把它们移出 require.cache）
test('数据校验有错误时失败（临时仓库，跑它自己的 scripts/validate.js）；进程内校验同样不建档案', () => {
  withFiles(getTempRepo(), { 'data/questions/zz-bad.json': JSON.stringify([{ id: 'zz-bad-1', type: 'mcq', stem: '', answer: '' }]) }, () => {
    expectCode(() => iosStage.buildPack({ repoRoot: getTempRepo() }), 'E_STAGE_VALIDATE', 'zz-bad-1');
  });
  assert.ok(!fs.existsSync(path.join(getTempRepo(), 'data', 'profiles')), '进程内跑数据校验也不应建出 data/profiles/');
});

// ---------- 运行 ----------
function main() {
  let passed = 0;
  const failures = [];
  try {
    for (const t of tests) {
      try {
        t.fn();
        passed++;
        console.log(`✓ ${t.name}`);
      } catch (error) {
        failures.push(t.name);
        console.error(`✗ ${t.name}\n    ${String(error.stack || error.message).split('\n').join('\n    ')}`);
      }
    }
  } finally {
    if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(`\n共 ${tests.length} 项：通过 ${passed}，失败 ${failures.length}`);
  if (failures.length) {
    console.log('失败清单：');
    for (const name of failures) console.log(`  - ${name}`);
  }
  process.exit(failures.length ? 1 : 0);
}

main();

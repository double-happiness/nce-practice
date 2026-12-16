'use strict';
/*
 * gen-ios-storage-fixtures.js —— T6 原生存储测试（ios/NCETests/StorageTests.swift）用的 pack 字节向量
 *
 *   node scripts/gen-ios-storage-fixtures.js              同步 T3 向量并重新生成 T6 交叉向量
 *   node scripts/gen-ios-storage-fixtures.js --check      只检查 ios/NCETests/Fixtures/ 是否最新（不写文件）
 *   node scripts/gen-ios-storage-fixtures.js --verify-dir <dir>
 *       用 pack-format.js 解码 Swift 测试导出的 pack（<name>.pack + <name>.expect.json），核对「JS 能解原生的输出」。
 *       导出方法：xcodebuild … test 时加环境变量 TEST_RUNNER_NCE_STORAGE_EXPORT_DIR=<dir>
 *
 * 向量来源：
 *   - scripts/fixtures/ios-pack/*（T3 的 test-ios-pack.js 生成）原样复制到 ios/NCETests/Fixtures/ios-pack/；
 *   - t6-cross.json 与 t6-*.pack：用 ios/runtime/pack-format.js 的 encode 生成，覆盖 JSON 转义、非 ASCII 路径、
 *     BOM/控制字符内容、空文件，以及 OverlayStore 对一棵固定目录树应当产出的 overlay 包。
 * 测试目标把 Fixtures/ 下的文件按资源打进 xctest bundle（xcodegen 按扩展名归到 resources），文件名不能重复。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const T3_DIR = path.join(ROOT, 'scripts', 'fixtures', 'ios-pack');
const OUT_DIR = path.join(ROOT, 'ios', 'NCETests', 'Fixtures', 'ios-pack');
const packFormat = require(path.join(ROOT, 'ios', 'runtime', 'pack-format.js'));

// OverlayStore 测试在磁盘上建出这棵树（另加回收站、临时文件、损坏备份等不该装载的噪声），
// 装载出的 overlay 包必须与这里 JS 编码的结果逐字节相同。顺序用 JS 默认 sort（按 UTF-16 码元）。
const OVERLAY_STORE_TREE = {
  'data/lesson-texts.json': '{"texts":{"1-1":"Excuse me!"}}',
  'data/profiles/profiles.json':
    '{\n  "current": "default",\n  "profiles": [\n    {\n      "id": "default",\n      "name": "默认档案",\n      "emoji": "👤",\n      "createdAt": 0\n    }\n  ]\n}',
  'data/profiles/default/progress.json': '{\n  "attempts": []\n}',
  'data/profiles/default/empty.json': '',
  'data/profiles/Zeta/ielts.json': '{"note":"大写目录排在小写前面 😀"}',
  'data/中文.json': '"﻿带 BOM 的内容"',
};

function crossVectors() {
  return [
    {
      file: 't6-cross-overlay.pack',
      meta: { kind: 'overlay', fresh: false },
      // 故意不排序：编码器必须按给定顺序写
      entries: [
        { path: 'data/profiles/p"q/progress.json', kind: 'data', text: '{"a":"\\"引号\\""}' },
        { path: 'data/中文 目录/档案.json', kind: 'data', text: '﻿{"bom":true}\r\n' },
        { path: 'data/emoji/😀👤.json', kind: 'data', text: '😀\u0000\t\u001f end' },
        { path: 'data/sep/  .json', kind: 'data', text: ' ' },
        { path: 'data/nfd/é.json', kind: 'data', text: 'nfd' },
        { path: 'data/nfc/é.json', kind: 'data', text: 'nfc' },
        { path: 'data/empty/a.json', kind: 'data', text: '' },
        { path: 'data/profiles/.trash/p1-1/x.json', kind: 'data', text: '[]' },
      ],
    },
    {
      file: 't6-cross-app.pack',
      meta: {
        kind: 'app',
        buildId: 'build "q" \\ ✓\u0001',
        fresh: null,
        root: '/nce',
        excluded: ['lib/a"b.js', 'x\ty\u0001\u001f\b\f\r\n\\/'],
      },
      entries: [
        { path: 'lib/m.js', kind: 'module', text: 'module.exports = 1;\n' },
        { path: 'data/c.json', kind: 'content', text: '' },
        { path: 'data/题.json', kind: 'content', text: '中文' },
      ],
    },
    {
      file: 't6-overlay-store.pack',
      meta: { kind: 'overlay', fresh: false },
      entries: Object.keys(OVERLAY_STORE_TREE)
        .sort()
        .map((p) => ({ path: p, kind: 'data', text: OVERLAY_STORE_TREE[p] })),
    },
  ];
}

function expectedFiles() {
  const files = new Map();
  for (const name of fs.readdirSync(T3_DIR).sort()) {
    if (name === '.DS_Store') continue;
    files.set(name, fs.readFileSync(path.join(T3_DIR, name)));
  }
  const vectors = crossVectors();
  for (const v of vectors) files.set(v.file, Buffer.from(packFormat.encode(v.entries, v.meta)));
  // base64 是 text 的 UTF-8 字节：Foundation 的 JSONSerialization 会吞掉字符串开头的 U+FEFF，Swift 侧按 base64 取原文
  const withBytes = vectors.map((v) => ({
    ...v,
    entries: v.entries.map((e) => ({ ...e, base64: Buffer.from(e.text, 'utf8').toString('base64') })),
  }));
  const index = {
    format: 't6-cross-vectors/1',
    about:
      '由 node scripts/gen-ios-storage-fixtures.js 用 ios/runtime/pack-format.js 生成。PackWriter.swift 对同样的 entries/meta 编码必须与 file 逐字节相同（条目原文以 base64 为准）；t6-overlay-store.pack 是 OverlayStore 对 tree 这棵目录树应当产出的 overlay 包。',
    vectors: withBytes,
    tree: OVERLAY_STORE_TREE,
  };
  files.set('t6-cross.json', Buffer.from(JSON.stringify(index, null, 2) + '\n'));
  return files;
}

function sync(check) {
  const files = expectedFiles();
  const existing = fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR).filter((n) => n !== '.DS_Store') : [];
  const problems = [];
  for (const [name, bytes] of files) {
    const target = path.join(OUT_DIR, name);
    if (fs.existsSync(target) && fs.readFileSync(target).equals(bytes)) continue;
    problems.push(`过期或缺少：${name}`);
    if (!check) {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(target, bytes);
    }
  }
  for (const name of existing) {
    if (files.has(name)) continue;
    problems.push(`多余：${name}`);
    if (!check) fs.unlinkSync(path.join(OUT_DIR, name));
  }
  const rel = path.relative(ROOT, OUT_DIR);
  if (check) {
    if (problems.length) {
      console.error(`[gen-ios-storage-fixtures] ${rel} 不是最新：\n  ${problems.join('\n  ')}`);
      process.exit(1);
    }
    console.log(`[gen-ios-storage-fixtures] ${rel} 已是最新（${files.size} 个文件）`);
  } else {
    console.log(`[gen-ios-storage-fixtures] 已写入 ${rel}：${files.size} 个文件，更新 ${problems.length} 处`);
  }
}

// Swift 测试导出的 <name>.pack + <name>.expect.json（{ fresh, files: [[path, 原文 UTF-8 的 base64], …] }）
function verifyDir(dir) {
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.pack')).sort();
  if (!names.length) throw new Error(`${dir} 里没有 .pack 文件（先带 TEST_RUNNER_NCE_STORAGE_EXPORT_DIR 跑 xcodebuild test）`);
  let failed = 0;
  for (const name of names) {
    const expect = JSON.parse(fs.readFileSync(path.join(dir, name.replace(/\.pack$/, '.expect.json')), 'utf8'));
    try {
      const { manifest, files } = packFormat.decode(fs.readFileSync(path.join(dir, name)), { verify: true });
      if (manifest.kind !== 'overlay' || manifest.fresh !== expect.fresh) throw new Error(`manifest 不符：kind=${manifest.kind} fresh=${manifest.fresh}`);
      const got = Array.from(files.entries(), ([p, text]) => [p, Buffer.from(text, 'utf8').toString('base64')]);
      if (JSON.stringify(got) !== JSON.stringify(expect.files)) throw new Error(`条目不符：\n  期望 ${JSON.stringify(expect.files)}\n  实际 ${JSON.stringify(got)}`);
      console.log(`  ✓ ${name}（${got.length} 个条目，fresh=${manifest.fresh}）`);
    } catch (error) {
      failed++;
      console.error(`  ✗ ${name}：${error.code || ''} ${error.message}`);
    }
  }
  console.log(`[gen-ios-storage-fixtures] pack-format.js 解码原生输出：${names.length - failed}/${names.length} 通过`);
  if (failed) process.exit(1);
}

const args = process.argv.slice(2);
const verifyIndex = args.indexOf('--verify-dir');
if (verifyIndex >= 0) {
  if (!args[verifyIndex + 1]) throw new Error('--verify-dir 需要目录参数');
  verifyDir(path.resolve(args[verifyIndex + 1]));
} else {
  sync(args.includes('--check'));
}

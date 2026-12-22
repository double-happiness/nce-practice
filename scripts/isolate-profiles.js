'use strict';
// 测试专用：让本进程和它启动的子进程都用一个临时的档案目录，不碰 data/profiles 里的真实学习数据。
// 会读写档案的测试必须在加载 lib/ 之前先 require 本文件；临时目录在进程退出时删除。
// 以前的做法是在真实目录里新建临时档案再切回来，测试跑着的时候打开网页会看到一个空档案，点的内容还会随它一起被删掉。

const fs = require('fs');
const os = require('os');
const path = require('path');

const loaded = Object.keys(require.cache).find((f) => f === path.join(__dirname, '..', 'lib', 'profile.js'));
if (loaded) throw new Error('isolate-profiles 必须在 lib/profile.js 之前加载，否则测试会写到真实档案');

const PROFILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nce-test-profiles-'));
process.env.NCE_PROFILES_DIR = PROFILES_DIR;
process.on('exit', () => fs.rmSync(PROFILES_DIR, { recursive: true, force: true }));

module.exports = { PROFILES_DIR };

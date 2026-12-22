'use strict';

// 测量单词真人发音的响度，把播放时要补的增益（dB）写进 pronunc-index.json 各条的 gain 字段。
// 用法：node scripts/build-pronunc-gain.js [--check]     需要本机装有 ffmpeg；不改动任何 MP3
//   --check  只检查每条发音是否都有合法的 gain，不测量、不写文件（不需要 ffmpeg）
//
// 单词很短、前后常有静音，整段平均响度不准，所以取「最响的 400 毫秒」（EBU R128 momentary 最大值）。
// 重新拉取过发音（npm run fetch:pronunc）后要再跑一次。

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { readJSON, writeJSONAtomic } = require('../lib/store');

const execFileAsync = promisify(execFile);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const INDEX_PATH = path.join(PUBLIC_DIR, 'audio', 'pronunc-index.json');

const TARGET_LUFS = -18; // 与教材原声、系统语音合成接近
const MAX_BOOST_DB = 20; // 很轻的录音最多放大这么多，免得底噪过响
const PEAK_CEILING_DB = -1; // 放大后的峰值上限，防止破音
const CONCURRENCY = Math.min(4, os.cpus().length);

async function measure(file) {
  // 末尾补 0.5 秒静音：不足 400 毫秒的录音也能得到一个完整的测量窗口
  const filter = 'apad=pad_dur=0.5,ebur128=peak=true:framelog=verbose:metadata=1,ametadata=print:key=lavfi.r128.M:file=-';
  const { stdout, stderr } = await execFileAsync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-threads', '1', '-i', file, '-map', '0:a:0', '-af', filter, '-f', 'null', '-'],
    { maxBuffer: 1 << 26 }
  );
  const momentary = [...stdout.matchAll(/lavfi\.r128\.M=(-?[\d.]+)/g)].map((m) => Number(m[1]));
  const peak = stderr.match(/Peak:\s+(-?[\d.]+) dBFS/);
  if (!momentary.length || !peak) throw new Error(`测不出响度：${file}`);
  return { loudness: Math.max(...momentary), peak: Number(peak[1]) };
}

function gainFor({ loudness, peak }) {
  const wanted = TARGET_LUFS - loudness;
  const gain = wanted <= 0 ? wanted : Math.min(wanted, MAX_BOOST_DB, Math.max(0, PEAK_CEILING_DB - peak));
  return Math.round(gain * 10) / 10;
}

const entriesOf = (index) => Object.keys(index).filter((k) => !k.startsWith('_')).map((k) => index[k]);

function check(index) {
  const bad = entriesOf(index).filter((e) => !Number.isFinite(e.gain) || e.gain > MAX_BOOST_DB);
  if (bad.length) {
    throw new Error(`${bad.length} 条发音缺少合法的 gain（如 ${bad[0].word}），请运行 npm run build:pronunc-gain`);
  }
  console.log(`响度增益检查通过：${entriesOf(index).length} 条`);
}

async function main() {
  const index = readJSON(INDEX_PATH, null);
  if (!index) throw new Error(`读不到发音索引：${INDEX_PATH}`);
  if (process.argv.includes('--check')) return check(index);

  const files = [...new Set(entriesOf(index).map((e) => e.file))];
  const gains = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < files.length) {
      const file = files[next++];
      gains.set(file, gainFor(await measure(path.join(PUBLIC_DIR, file))));
    }
  }));
  // 全部测完才写：中途失败时索引保持原样
  for (const e of entriesOf(index)) e.gain = gains.get(e.file);
  writeJSONAtomic(INDEX_PATH, index);
  console.log(`已写入 ${files.length} 个发音文件的增益，目标 ${TARGET_LUFS} LUFS`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});

'use strict';

// 场景词表（data/search-scenes.json）和打标：判断一条内容和哪些场景有关，供 lib/search-index.js 用。
const path = require('path');
const { readJSON } = require('./store');

const SCENES_PATH = path.join(__dirname, '..', 'data', 'search-scenes.json');
const HAS_CJK = /[\u3400-\u9fff]/;

function loadScenes() {
  const raw = readJSON(SCENES_PATH, null);
  if (!raw || !Array.isArray(raw.scenes)) {
    console.error('[search] data/search-scenes.json 缺失或格式不对，按场景搜索不可用');
    return [];
  }
  return raw.scenes;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 中文按包含算；英文按整词算（可带复数），免得 rent 命中 parent
function matcherOf(words) {
  const cn = words.filter((w) => HAS_CJK.test(w));
  const en = words.filter((w) => !HAS_CJK.test(w)).map((w) => escapeRe(w.toLowerCase()));
  const re = en.length ? new RegExp(`(^|[^a-z])(${en.join('|')})(s|es)?(?![a-z])`) : null;
  return (text) => cn.some((w) => text.indexOf(w) >= 0) || !!(re && re.test(text));
}

// 返回 tag(主题文字, 描述文字) → 场景标记数组。标记 = 场景序号 × 2，只在描述里提到的再加 1（排在后面）
function createTagger(scenes) {
  const matchers = scenes.map((s) => matcherOf([s.label, ...(s.words || [])]));
  return (topic, description) => {
    const strong = String(topic || '').toLowerCase();
    const weak = String(description || '').toLowerCase();
    const tags = [];
    matchers.forEach((match, i) => {
      if (match(strong)) tags.push(i * 2);
      else if (weak && match(weak)) tags.push(i * 2 + 1);
    });
    return tags;
  };
}

module.exports = { loadScenes, createTagger };

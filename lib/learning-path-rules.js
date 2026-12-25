'use strict';
// 闯关内容的公共规则：id 格式、两句切分、授权清单。
// 运行时（lib/learning-path.js）、制作脚本和校验共用，避免各写一份。只有纯函数和常量，不读文件。

const CEFR_LEVELS = ['A1', 'A2', 'B1', 'B2'];
const LEVEL_TITLES = { A1: '入门', A2: '初级', B1: '中级', B2: '中高级' };

const UNIT_ID_RE = /^[a-z][a-z0-9-]{2,39}$/; // 单元和阶段同一规则
const LESSON_REF_RE = /^([a-z][a-z0-9-]{2,39})\.(l[1-4]|ch)$/;
const STORY_ID_RE = /^([a-z][a-z0-9-]{2,39})\.st([12])$/;
const GRAMMAR_ID_RE = /^([a-z][a-z0-9-]{2,39})\.g([1-9])$/;
const SENTENCE_ID_RE = /^([a-z][a-z0-9-]{2,39})\.l([1-4])\.s(\d{2,3})$/;

// 句末标点后跟空格和大写字母（可隔着引号）处切开；Mr. 等称谓后面不切
const SENTENCE_BREAK_RE = /([.?!]["'”’]?)\s+(?=["'“‘]?[A-Z])/g;
const TITLE_END_RE = /\b(?:Mr|Mrs|Ms|Dr)\.$/;

/** 把一条 en 切成单句数组；只有一句时返回一个元素 */
function splitSentences(text) {
  const source = String(text == null ? '' : text).trim();
  if (!source) return [];
  const parts = [];
  let start = 0;
  for (const match of source.matchAll(SENTENCE_BREAK_RE)) {
    const end = match.index + match[1].length;
    if (TITLE_END_RE.test(source.slice(start, end))) continue;
    parts.push(source.slice(start, end));
    start = match.index + match[0].length;
  }
  parts.push(source.slice(start));
  return parts;
}

// text / audio：能不能用于文本、录音；dir：录音所在目录（public/audio/path/ 下）
function license(name, url, text, dir) {
  return { name, url, text, audio: true, dir };
}
const CC = 'https://creativecommons.org';
const LICENSES = {
  'CC0-1.0': license('CC0 1.0', `${CC}/publicdomain/zero/1.0/`, true, 'by'),
  PD: license('公共领域', `${CC}/publicdomain/mark/1.0/`, true, 'by'),
  'CC-BY-2.0': license('CC BY 2.0', `${CC}/licenses/by/2.0/`, true, 'by'),
  'CC-BY-2.0-FR': license('CC BY 2.0 FR', `${CC}/licenses/by/2.0/fr/`, true, 'by'),
  'CC-BY-2.5': license('CC BY 2.5', `${CC}/licenses/by/2.5/`, true, 'by'),
  'CC-BY-3.0': license('CC BY 3.0', `${CC}/licenses/by/3.0/`, true, 'by'),
  'CC-BY-4.0': license('CC BY 4.0', `${CC}/licenses/by/4.0/`, true, 'by'),
  'CC-BY-SA-3.0': license('CC BY-SA 3.0', `${CC}/licenses/by-sa/3.0/`, false, 'by-sa'),
  'CC-BY-SA-4.0': license('CC BY-SA 4.0', `${CC}/licenses/by-sa/4.0/`, false, 'by-sa'),
  'CC-BY-NC-3.0': license('CC BY-NC 3.0', `${CC}/licenses/by-nc/3.0/`, false, 'nc'),
  'CC-BY-NC-4.0': license('CC BY-NC 4.0', `${CC}/licenses/by-nc/4.0/`, false, 'nc'),
  'CC-BY-NC-ND-3.0': license('CC BY-NC-ND 3.0', `${CC}/licenses/by-nc-nd/3.0/`, false, 'nc-nd'),
  'CC-BY-NC-ND-4.0': license('CC BY-NC-ND 4.0', `${CC}/licenses/by-nc-nd/4.0/`, false, 'nc-nd'),
};
const AUDIO_DIRS = ['by', 'by-sa', 'nc', 'nc-nd', 'synth'];

module.exports = {
  CEFR_LEVELS,
  LEVEL_TITLES,
  UNIT_ID_RE,
  LESSON_REF_RE,
  STORY_ID_RE,
  GRAMMAR_ID_RE,
  SENTENCE_ID_RE,
  splitSentences,
  LICENSES,
  AUDIO_DIRS,
};

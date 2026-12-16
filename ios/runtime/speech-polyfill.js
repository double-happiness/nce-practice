'use strict';
// speech-polyfill.js —— 与 webkitSpeechRecognition 同接口的离线识别 polyfill，转给原生 speech.*（设计 §7.3.2）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T7)。由 T7 实现。
// 桩阶段不改动页面里的 SpeechRecognition。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.speechPolyfill，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).speechPolyfill = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T7)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * 在 win 上安装 SpeechRecognition / webkitSpeechRecognition（含 available()、install()）与 SpeechRecognitionPhrase
   * @param {Window} win
   * @param {{bridge: object}} options
   */
  function install(win, options) {
    return todo('speechPolyfill.install');
  }

  return { install };
});

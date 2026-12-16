'use strict';
// node-shims.js —— Node 内置模块在 App 里的替身：fs（基于 VFS）、path、crypto、process、@anthropic-ai/sdk（设计 §4.3、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T4)。由 T4 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.nodeShims，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).nodeShims = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T4)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {{vfs: object, env?: object, log?: function}} options
   * @returns {{fs: object, path: object, crypto: object, process: object, anthropicSdk: object}}
   */
  function createNodeShims(options) {
    return todo('nodeShims.createNodeShims');
  }

  return { createNodeShims };
});

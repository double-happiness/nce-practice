'use strict';
// cjs-loader.js —— 运行时 CommonJS 加载器：把 pack 里的 lib/、routes/ 原文用 new Function 包装执行（设计 §4.5、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T4)。由 T4 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.cjsLoader，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).cjsLoader = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T4)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {{root: string, sources: Map<string, string>, builtins: Object<string, any>, globals: {process: object}}} options
   * @returns {{require(id: string, fromDir?: string): any, has(relPath: string): boolean, cache: object}}
   */
  function createLoader(options) {
    return todo('cjsLoader.createLoader');
  }

  return { createLoader };
});

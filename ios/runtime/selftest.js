'use strict';
// selftest.js —— 模拟器自测（-selftest 启动时注入）：按阶段跑各模块主路径，结果经 selftest.report 交给原生（设计 §15.2、T8）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T8)。由 T8 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.selftest，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).selftest = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T8)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {{phase: 'write'|'verify'}} options
   * @returns {Promise<object>} 自测结果
   */
  function run(options) {
    return todo('selftest.run');
  }

  return { run };
});

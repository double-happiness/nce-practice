'use strict';
// boot.js —— 启动编排：建 window.__NCE_APP__、固定 navigator.onLine、提供 nce_pid、替换 fetch、装载 pack 与 overlay（设计 §3.3、§3.5、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T5)。由 T5 实现。
// 注意：桩阶段不能定义 window.__NCE_APP__ —— 页面以它判断「在 App 里且运行时可用」。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.boot，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).boot = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T5)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * 在 document start 启动运行时；返回 window.__NCE_APP__（形状见设计 §8.3）
   * @param {Window} win
   * @returns {object}
   */
  function start(win) {
    return todo('boot.start');
  }

  return { start };
});

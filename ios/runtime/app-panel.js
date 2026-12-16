'use strict';
// app-panel.js —— App 信息页：版本、启动耗时、存储、快照与恢复、语音识别状态、导出日志（设计 §2.1-8、T8）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T8)。由 T8 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.appPanel，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).appPanel = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T8)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * 通过 NCE.registerFeature 注册「App 信息」标签
   * @param {Window} win
   */
  function register(win) {
    return todo('appPanel.register');
  }

  return { register };
});

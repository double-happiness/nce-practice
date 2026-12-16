'use strict';
// bridge-client.js —— 页面侧的原生桥客户端：webkit.messageHandlers.nce（设计 §8.3、§8.4）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T5)。由 T5 实现。
// 原生回复失败时的字符串格式是 "<CODE>: <中文说明>"，这里要转成带 code 的 Error。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.bridgeClient，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).bridgeClient = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T5)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {Window} win
   * @returns {{
   *   available: boolean,
   *   call(op: string, args?: object, opts?: {timeoutMs?: number}): Promise<any>,
   *   post(op: string, args?: object): void,
   *   on(channel: string, handler: function): void,
   *   _emit(channel: string, payload: object): void
   * }}
   */
  function createBridge(win) {
    return todo('bridgeClient.createBridge');
  }

  return { createBridge };
});

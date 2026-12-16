'use strict';
// local-api.js —— 本地 API：加载 routes、按请求分发、先落盘再响应（设计 §5.3、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T5)。由 T5 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.localApi，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).localApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T5)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {{loader: object, vfs: object, bridge: object, hooks?: {beforeDispatch?(req: object): any, afterDispatch?(req: object, res: object): any}}} options
   * @returns {{init(): Promise<void>, dispatch(req: object): Promise<object>, routes(): Array<{method: string, path: string, file: string}>}}
   */
  function createLocalApi(options) {
    return todo('localApi.createLocalApi');
  }

  return { createLocalApi };
});

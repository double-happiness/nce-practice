'use strict';
// mini-express.js —— routes/*.js 用到的最小 Express 4 子集与 /api 分发器（设计 §4.6、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T5)。由 T5 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.miniExpress，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).miniExpress = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T5)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /** express()：app 对象 */
  function express() {
    return todo('miniExpress.express');
  }
  /** express.Router()：get/post/delete 注册，按注册顺序匹配 */
  express.Router = function Router() {
    return todo('miniExpress.express.Router');
  };
  /** express.json()：返回透传中间件（请求体由分发器统一解析） */
  express.json = function json(options) {
    return todo('miniExpress.express.json');
  };
  /** express.static()：返回透传中间件 */
  express.static = function serveStatic(rootDir) {
    return todo('miniExpress.express.static');
  };

  /**
   * @param {{prefix?: string, routers: Array<object>, bodyLimit?: number, timeoutMs?: number}} options
   * @returns {{handle(req: {method: string, url: string, headers: object, bodyText: string}): Promise<{status: number, headers: object, bodyText: string}>}}
   */
  function createDispatcher(options) {
    return todo('miniExpress.createDispatcher');
  }

  return { express, createDispatcher };
});

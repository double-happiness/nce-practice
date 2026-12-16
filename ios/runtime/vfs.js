'use strict';
// vfs.js —— 分层内存文件系统：base（content.pack，只读）+ overlay（原生持久化的用户数据）（设计 §5.2、§8.3）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T4)。由 T4 实现。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.vfs，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).vfs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T4)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {{root?: string, persistPrefix?: string}} [options] 默认 root='/nce'、persistPrefix='data/'
   * @returns {{
   *   mountBase(files: Map<string, string>): void,
   *   mountOverlay(files: Map<string, string>, opts: {fresh: boolean}): void,
   *   readFile(absPath: string): string,
   *   writeFile(absPath: string, text: string): void,
   *   rename(fromAbs: string, toAbs: string): void,
   *   copyFile(fromAbs: string, toAbs: string): void,
   *   exists(absPath: string): boolean,
   *   mkdir(absPath: string, opts?: {recursive?: boolean}): void,
   *   readdir(absPath: string): string[],
   *   takeBatch(): null | {batchId: string, ops: Array<{op: 'write', path: string, text: string} | {op: 'rename', from: string, to: string}>},
   *   restoreBatch(batch: object): void,
   *   stats(): {files: number, bytes: number, dirtyCount: number}
   * }}
   */
  function createVfs(options) {
    return todo('vfs.createVfs');
  }

  return { createVfs };
});

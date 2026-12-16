'use strict';
// pack-format.js —— NCEPACK1 容器的编码与解码（设计 §8.2）
// 接口桩（T0）：只有导出签名，调用时抛 TODO(T3)。由 T3 实现，原生 PackWriter.swift 必须与它字节兼容。
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.packFormat，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).packFormat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function todo(what) {
    const error = new Error('TODO(T3)：' + what + ' 尚未实现');
    error.code = 'E_TODO';
    throw error;
  }

  /**
   * @param {Array<{path: string, kind: string, text: string}>} entries
   * @param {{kind: 'app'|'overlay', buildId?: string, fresh?: boolean|null, root?: string, excluded?: string[]}} meta
   * @returns {Uint8Array}
   */
  function encode(entries, meta) {
    return todo('packFormat.encode');
  }

  /**
   * @param {ArrayBuffer|Uint8Array} buffer
   * @returns {{manifest: object, files: Map<string, string>, kinds: Map<string, string>}}
   */
  function decode(buffer) {
    return todo('packFormat.decode');
  }

  return { MAGIC: 'NCEPACK1', encode, decode };
});

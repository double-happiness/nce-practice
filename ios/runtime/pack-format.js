'use strict';
// pack-format.js —— NCEPACK1 容器的编码、解码与索引查找（设计 docs/design/ios-standalone-app-20261216.md §8.2、§8.3）
//
// 字节布局（原生 PackWriter.swift 必须与之兼容）：
//   偏移 0      8 字节   ASCII "NCEPACK1"
//   偏移 8      4 字节   uint32 大端：manifest 的字节数 M
//   偏移 12     M 字节   manifest（UTF-8 JSON，键顺序与空白不影响解码）
//   偏移 12+M   ……      payload：按 manifest.entries 的顺序，把各条目的 UTF-8 原文首尾相接
//
// 契约细则（解码时逐条强制检查，任何一条不满足都抛带 code 的 Error，不会静默返回空结果）：
//   - manifest.format 为 "nce-pack/1"；kind 为 "app" 或 "overlay"。
//   - entries[i].offset 从 payload 起点算、单位字节；entries[0].offset 为 0，后一个紧接前一个
//     （offset[i] = offset[i-1] + length[i-1]），最后一个的结尾恰好等于 payload 总长度。
//   - path 是相对路径：不以 / 开头，没有空段、"."、".."，不含反斜杠和控制字符，同一个包里不重复。
//   - app 包：entry.kind 为 "module" 或 "content"；fresh 为 null；buildId 为非空字符串；
//     encode 会给每个条目写 sha1（UTF-8 字节的 SHA-1，小写十六进制）。
//   - overlay 包：entry.kind 为 "data"（与 PackWriter.swift 桩注释的 module | content | data 一致）；path 必须以 "data/" 开头；
//     fresh 为布尔值（true = 首次启动）；
//     sha1、excluded、buildId 可以省略。
//   - 条目文本必须是合法 UTF-8；BOM 原样保留（与 Node 的 fs.readFileSync(p, 'utf8') 一致）。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.packFormat，Node 里 module.exports。只用 TextEncoder/TextDecoder，
// 两端都内置，零依赖。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).packFormat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MAGIC = 'NCEPACK1';
  const FORMAT = 'nce-pack/1';
  const HEADER_BYTES = 12; // 魔数 8 + 长度 4
  const DEFAULT_ROOT = '/nce';
  const ENTRY_KINDS = { app: ['module', 'content'], overlay: ['data'] };
  const OVERLAY_PREFIX = 'data/';
  const MAX_PATH_LENGTH = 1024;

  const textEncoder = new TextEncoder();
  // fatal：非法 UTF-8 直接抛错；ignoreBOM：保留 BOM，保证往返逐字节一致
  const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  function packError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // ---------- SHA-1（纯 JS，同步；WebCrypto 的 digest 是异步的，满足不了同步的 encode/decode） ----------
  const SHA1_W = new Int32Array(80);

  function sha1Hex(input) {
    const bytes = toBytes(input, 'sha1Hex');
    const state = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
    const length = bytes.length;
    const fullBlocks = Math.floor(length / 64);
    for (let block = 0; block < fullBlocks; block++) sha1Block(state, bytes, block * 64);

    // 尾块：剩余字节 + 0x80 + 补零 + 64 位大端的比特长度
    const remainder = length - fullBlocks * 64;
    const tail = new Uint8Array(remainder < 56 ? 64 : 128);
    tail.set(bytes.subarray(fullBlocks * 64));
    tail[remainder] = 0x80;
    const bitLengthHigh = Math.floor(length / 0x20000000);
    const bitLengthLow = (length << 3) >>> 0;
    const end = tail.length;
    tail[end - 8] = bitLengthHigh >>> 24;
    tail[end - 7] = (bitLengthHigh >>> 16) & 0xff;
    tail[end - 6] = (bitLengthHigh >>> 8) & 0xff;
    tail[end - 5] = bitLengthHigh & 0xff;
    tail[end - 4] = bitLengthLow >>> 24;
    tail[end - 3] = (bitLengthLow >>> 16) & 0xff;
    tail[end - 2] = (bitLengthLow >>> 8) & 0xff;
    tail[end - 1] = bitLengthLow & 0xff;
    for (let offset = 0; offset < tail.length; offset += 64) sha1Block(state, tail, offset);

    let hex = '';
    for (const word of state) hex += (word >>> 0).toString(16).padStart(8, '0');
    return hex;
  }

  function sha1Block(state, bytes, offset) {
    const w = SHA1_W;
    for (let t = 0; t < 16; t++) {
      const j = offset + t * 4;
      w[t] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let t = 16; t < 80; t++) {
      const x = w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16];
      w[t] = (x << 1) | (x >>> 31);
    }
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    for (let t = 0; t < 80; t++) {
      let f;
      let k;
      if (t < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (t < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (t < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc | 0;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6 | 0;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[t]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    state[0] = (state[0] + a) | 0;
    state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0;
    state[3] = (state[3] + d) | 0;
    state[4] = (state[4] + e) | 0;
  }

  // ---------- 输入与校验工具 ----------
  function toBytes(input, where) {
    if (input instanceof Uint8Array) return input; // Node 的 Buffer 也是 Uint8Array
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw packError('E_PACK_INPUT', `${where}：参数必须是 ArrayBuffer 或 Uint8Array，实际是 ${describe(input)}`);
  }

  function describe(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
  }

  // 字符串里不能有落单的代理项：TextEncoder 会把它换成 U+FFFD，往返就不再一致
  function isWellFormed(text) {
    if (typeof text.isWellFormed === 'function') return text.isWellFormed();
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i++;
          continue;
        }
        return false;
      }
      if (code >= 0xdc00 && code <= 0xdfff) return false;
    }
    return true;
  }

  // 返回 null 表示合法，否则返回原因
  function pathProblem(path, packKind) {
    if (typeof path !== 'string' || path === '') return 'path 必须是非空字符串';
    if (path.length > MAX_PATH_LENGTH) return `path 超过 ${MAX_PATH_LENGTH} 个字符`;
    if (!isWellFormed(path)) return 'path 含有不合法的 Unicode 字符';
    if (path.charAt(0) === '/') return 'path 不能是绝对路径';
    if (path.indexOf('\\') !== -1) return 'path 不能含反斜杠';
    if (/[\u0000-\u001f\u007f]/.test(path)) return 'path 不能含控制字符';
    for (const segment of path.split('/')) {
      if (segment === '' || segment === '.' || segment === '..') return 'path 不能有空段、"." 或 ".."';
    }
    if (packKind === 'overlay' && path.indexOf(OVERLAY_PREFIX) !== 0) return `overlay 包的 path 必须以 ${OVERLAY_PREFIX} 开头`;
    return null;
  }

  function isStringArray(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
  }

  // ---------- 编码 ----------
  /**
   * @param {Array<{path: string, kind: string, text: string}>} entries 按给定顺序写入（调用方负责排序以保证输出稳定）
   * @param {{kind: 'app'|'overlay', buildId?: string, fresh?: boolean|null, root?: string, excluded?: string[]}} meta
   * @returns {Uint8Array}
   */
  function encode(entries, meta) {
    const fail = (message) => packError('E_PACK_INPUT', `pack 编码参数错误：${message}`);
    if (!Array.isArray(entries)) throw fail('entries 必须是数组');
    if (!isPlainObject(meta)) throw fail('meta 必须是对象');
    const packKind = meta.kind;
    if (!Object.prototype.hasOwnProperty.call(ENTRY_KINDS, packKind)) throw fail(`meta.kind 必须是 "app" 或 "overlay"，实际是 ${JSON.stringify(packKind)}`);

    let fresh;
    if (packKind === 'app') {
      if (meta.fresh != null) throw fail('app 包的 fresh 必须为 null');
      if (typeof meta.buildId !== 'string' || meta.buildId === '') throw fail('app 包必须提供非空的 buildId');
      fresh = null;
    } else {
      if (typeof meta.fresh !== 'boolean') throw fail('overlay 包的 fresh 必须是布尔值（true 表示首次启动）');
      if (meta.buildId != null && typeof meta.buildId !== 'string') throw fail('buildId 必须是字符串');
      fresh = meta.fresh;
    }
    const root = meta.root == null ? DEFAULT_ROOT : meta.root;
    if (typeof root !== 'string' || root.charAt(0) !== '/') throw fail('root 必须是以 / 开头的字符串');
    let excluded;
    if (meta.excluded != null) {
      if (!isStringArray(meta.excluded)) throw fail('excluded 必须是字符串数组');
      excluded = meta.excluded.slice();
    } else if (packKind === 'app') {
      excluded = [];
    }

    const allowedKinds = ENTRY_KINDS[packKind];
    const seen = new Set();
    const chunks = [];
    const manifestEntries = [];
    let offset = 0;
    let moduleCount = 0;
    let contentCount = 0;
    entries.forEach((entry, index) => {
      const where = `entries[${index}]`;
      if (!isPlainObject(entry)) throw fail(`${where} 必须是对象`);
      const problem = pathProblem(entry.path, packKind);
      if (problem) throw fail(`${where}：${problem}（${JSON.stringify(entry.path)}）`);
      if (seen.has(entry.path)) throw fail(`${where}：path 重复（${entry.path}）`);
      seen.add(entry.path);
      if (allowedKinds.indexOf(entry.kind) === -1) throw fail(`${where}：${packKind} 包的 kind 只能是 ${allowedKinds.join(' / ')}，实际是 ${JSON.stringify(entry.kind)}`);
      if (typeof entry.text !== 'string') throw fail(`${where}：text 必须是字符串（${entry.path}）`);
      if (!isWellFormed(entry.text)) throw fail(`${where}：text 含有落单的 UTF-16 代理项，无法无损编码（${entry.path}）`);

      const bytes = textEncoder.encode(entry.text);
      const manifestEntry = { path: entry.path, kind: entry.kind, offset, length: bytes.length };
      if (packKind === 'app') manifestEntry.sha1 = sha1Hex(bytes);
      manifestEntries.push(manifestEntry);
      chunks.push(bytes);
      offset += bytes.length;
      if (entry.kind === 'module') moduleCount++;
      else if (entry.kind === 'content') contentCount++;
    });

    // 键顺序固定，保证同输入同字节；解码方不依赖键顺序
    const manifest = { format: FORMAT, kind: packKind };
    if (meta.buildId != null) manifest.buildId = meta.buildId;
    manifest.fresh = fresh;
    manifest.root = root;
    manifest.entries = manifestEntries;
    if (excluded) manifest.excluded = excluded;
    manifest.stats = packKind === 'app'
      ? { modules: moduleCount, contentFiles: contentCount, bytes: offset }
      : { files: manifestEntries.length, bytes: offset };

    const manifestBytes = textEncoder.encode(JSON.stringify(manifest));
    if (manifestBytes.length > 0xffffffff) throw fail('manifest 超过 4 GB');
    const out = new Uint8Array(HEADER_BYTES + manifestBytes.length + offset);
    for (let i = 0; i < MAGIC.length; i++) out[i] = MAGIC.charCodeAt(i);
    new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(8, manifestBytes.length, false);
    out.set(manifestBytes, HEADER_BYTES);
    let cursor = HEADER_BYTES + manifestBytes.length;
    for (const chunk of chunks) {
      out.set(chunk, cursor);
      cursor += chunk.length;
    }
    return out;
  }

  // ---------- 解码 ----------
  function corrupt(code, message) {
    return packError(code, `pack 损坏：${message}`);
  }

  function readHeader(bytes) {
    if (bytes.length < HEADER_BYTES) throw corrupt('E_PACK_TRUNCATED', `只有 ${bytes.length} 字节，连 ${HEADER_BYTES} 字节的头都不完整`);
    for (let i = 0; i < MAGIC.length; i++) {
      if (bytes[i] !== MAGIC.charCodeAt(i)) throw corrupt('E_PACK_MAGIC', `开头不是 ${MAGIC}`);
    }
    const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, false);
    const payloadStart = HEADER_BYTES + manifestLength;
    if (payloadStart > bytes.length) {
      throw corrupt('E_PACK_TRUNCATED', `manifest 声明 ${manifestLength} 字节，但文件只剩 ${bytes.length - HEADER_BYTES} 字节`);
    }
    let manifest;
    try {
      manifest = JSON.parse(textDecoder.decode(bytes.subarray(HEADER_BYTES, payloadStart)));
    } catch (error) {
      throw corrupt('E_PACK_MANIFEST', `manifest 不是合法的 UTF-8 JSON（${error.message}）`);
    }
    return { manifest, payloadStart };
  }

  function checkManifest(manifest, payloadLength) {
    const bad = (message) => corrupt('E_PACK_MANIFEST', message);
    if (!isPlainObject(manifest)) throw bad('manifest 必须是 JSON 对象');
    if (manifest.format !== FORMAT) throw bad(`format 应为 ${FORMAT}，实际是 ${JSON.stringify(manifest.format)}`);
    const packKind = manifest.kind;
    if (!Object.prototype.hasOwnProperty.call(ENTRY_KINDS, packKind)) throw bad(`kind 应为 app 或 overlay，实际是 ${JSON.stringify(packKind)}`);
    if (packKind === 'app') {
      if (manifest.fresh != null) throw bad('app 包的 fresh 必须为 null');
      if (typeof manifest.buildId !== 'string' || manifest.buildId === '') throw bad('app 包缺少 buildId');
    } else {
      // 启动安全阀（§5.3-7）依赖这个字段：缺失或类型不对一律当作损坏，不能当成首次启动
      if (typeof manifest.fresh !== 'boolean') throw bad('overlay 包的 fresh 必须是布尔值');
      if (manifest.buildId != null && typeof manifest.buildId !== 'string') throw bad('buildId 必须是字符串');
    }
    if (manifest.root != null && (typeof manifest.root !== 'string' || manifest.root.charAt(0) !== '/')) throw bad('root 必须是以 / 开头的字符串');
    if (manifest.excluded != null && !isStringArray(manifest.excluded)) throw bad('excluded 必须是字符串数组');
    if (manifest.stats != null && !isPlainObject(manifest.stats)) throw bad('stats 必须是对象');
    if (!Array.isArray(manifest.entries)) throw bad('缺少 entries 数组');

    const allowedKinds = ENTRY_KINDS[packKind];
    const index = new Map();
    let expectedOffset = 0;
    manifest.entries.forEach((entry, i) => {
      const where = `entries[${i}]`;
      const badEntry = (message) => corrupt('E_PACK_ENTRY', `${where}：${message}`);
      if (!isPlainObject(entry)) throw badEntry('必须是对象');
      const problem = pathProblem(entry.path, packKind);
      if (problem) throw badEntry(`${problem}（${JSON.stringify(entry.path)}）`);
      if (index.has(entry.path)) throw badEntry(`path 重复（${entry.path}）`);
      if (allowedKinds.indexOf(entry.kind) === -1) throw badEntry(`${packKind} 包的 kind 只能是 ${allowedKinds.join(' / ')}，实际是 ${JSON.stringify(entry.kind)}`);
      if (!Number.isSafeInteger(entry.offset) || entry.offset < 0) throw badEntry('offset 必须是非负整数');
      if (!Number.isSafeInteger(entry.length) || entry.length < 0) throw badEntry('length 必须是非负整数');
      if (entry.sha1 != null && (typeof entry.sha1 !== 'string' || !/^[0-9a-f]{40}$/.test(entry.sha1))) throw badEntry('sha1 必须是 40 位小写十六进制');
      if (entry.offset !== expectedOffset) throw badEntry(`offset 应为 ${expectedOffset}（条目必须首尾相接），实际是 ${entry.offset}`);
      expectedOffset += entry.length;
      if (expectedOffset > payloadLength) {
        throw corrupt('E_PACK_TRUNCATED', `${where}（${entry.path}）超出 payload：需要到第 ${expectedOffset} 字节，payload 只有 ${payloadLength} 字节`);
      }
      index.set(entry.path, entry);
    });
    if (expectedOffset !== payloadLength) {
      throw corrupt('E_PACK_ENTRY', `payload 有 ${payloadLength} 字节，条目只覆盖了 ${expectedOffset} 字节，末尾有多余数据`);
    }
    return index;
  }

  function decodeText(slice, path) {
    try {
      return textDecoder.decode(slice);
    } catch (error) {
      throw corrupt('E_PACK_UTF8', `条目 ${path} 不是合法的 UTF-8`);
    }
  }

  /**
   * 只解析头和 manifest、建索引，条目文本按需解码（索引查找用）。
   * @param {ArrayBuffer|Uint8Array} buffer
   */
  function open(buffer) {
    const bytes = toBytes(buffer, 'packFormat.open');
    const { manifest, payloadStart } = readHeader(bytes);
    const index = checkManifest(manifest, bytes.length - payloadStart);
    const sliceOf = (entry) => bytes.subarray(payloadStart + entry.offset, payloadStart + entry.offset + entry.length);
    const lookup = (path) => {
      const entry = index.get(path);
      if (!entry) throw packError('E_PACK_NOT_FOUND', `pack 里没有条目 ${path}`);
      return entry;
    };
    return {
      manifest,
      paths: () => manifest.entries.map((entry) => entry.path),
      has: (path) => index.has(path),
      entry: (path) => index.get(path) || null,
      bytes: (path) => sliceOf(lookup(path)),
      text: (path) => decodeText(sliceOf(lookup(path)), path),
      // 有 sha1 的条目重新计算并比对；返回核对过的条目数
      verify() {
        let checked = 0;
        for (const entry of manifest.entries) {
          if (entry.sha1 == null) continue;
          if (sha1Hex(sliceOf(entry)) !== entry.sha1) throw corrupt('E_PACK_SHA1', `条目 ${entry.path} 的 sha1 不匹配`);
          checked++;
        }
        return checked;
      },
    };
  }

  /**
   * @param {ArrayBuffer|Uint8Array} buffer
   * @param {{verify?: boolean}} [options] verify=true 时逐条核对 sha1（默认关闭：11 MB 纯 JS 计算有启动成本）
   * @returns {{manifest: object, files: Map<string, string>, kinds: Map<string, string>}}
   */
  function decode(buffer, options) {
    const pack = open(buffer);
    if (options && options.verify) pack.verify();
    const files = new Map();
    const kinds = new Map();
    for (const entry of pack.manifest.entries) {
      files.set(entry.path, pack.text(entry.path));
      kinds.set(entry.path, entry.kind);
    }
    return { manifest: pack.manifest, files, kinds };
  }

  return { MAGIC, FORMAT, DEFAULT_ROOT, encode, decode, open, sha1Hex };
});

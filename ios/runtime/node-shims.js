'use strict';
// node-shims.js —— Node 内置模块在 App 里的替身（设计 §4.3、§8.3）
//
// 只实现 lib/、routes/ 实际用到的部分（2026-12-16 盘点）：
// - fs：readFileSync(utf8) / writeFileSync(字符串) / renameSync / copyFileSync / existsSync / mkdirSync / readdirSync，转给 VFS
// - path：POSIX 子集 join / resolve / dirname / basename / extname / relative / normalize / isAbsolute / sep / delimiter / posix；
//   resolve 的 cwd 是虚拟根（默认 /nce）
// - crypto：randomUUID（WebCrypto；没有 randomUUID 时用 getRandomValues 生成 v4）
// - process：env（活对象）/ pid（每次启动随机的正整数）/ platform / cwd / nextTick / versions / argv / title
// - @anthropic-ai/sdk：只给 lib/ielts-ai.js 的 mapError 提供 instanceof 用的错误类；default 类一构造就抛错（MVP 不联网，L4 再接原生桥）
// 其余函数一律显式抛 E_APP_UNSUPPORTED（message 带「模块.函数」），并通过 log 记一条 warn，不会静默返回 undefined。
// lib/routes 没 require 的内置模块（events、os、util…）这里不提供，cjs-loader 会按 MODULE_NOT_FOUND 报出模块名。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.nodeShims，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).nodeShims = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Node 20 里 fs / fs.promises / crypto 的全部函数名（用来生成「显式抛错」的桩；已实现的会被覆盖）
  const FS_FUNCTIONS = [
    'Dir', 'Dirent', 'FileReadStream', 'FileWriteStream', 'ReadStream', 'Stats', 'WriteStream',
    'access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync', 'chown', 'chownSync',
    'close', 'closeSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync', 'createReadStream', 'createWriteStream',
    'exists', 'existsSync', 'fchmod', 'fchmodSync', 'fchown', 'fchownSync', 'fdatasync', 'fdatasyncSync',
    'fstat', 'fstatSync', 'fsync', 'fsyncSync', 'ftruncate', 'ftruncateSync', 'futimes', 'futimesSync',
    'lchmod', 'lchmodSync', 'lchown', 'lchownSync', 'link', 'linkSync', 'lstat', 'lstatSync', 'lutimes', 'lutimesSync',
    'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'open', 'openAsBlob', 'openSync', 'opendir', 'opendirSync',
    'read', 'readFile', 'readFileSync', 'readSync', 'readdir', 'readdirSync', 'readlink', 'readlinkSync',
    'readv', 'readvSync', 'realpath', 'realpathSync', 'rename', 'renameSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync',
    'stat', 'statSync', 'statfs', 'statfsSync', 'symlink', 'symlinkSync', 'truncate', 'truncateSync',
    'unlink', 'unlinkSync', 'unwatchFile', 'utimes', 'utimesSync', 'watch', 'watchFile',
    'write', 'writeFile', 'writeFileSync', 'writeSync', 'writev', 'writevSync',
  ];
  const FS_PROMISES_FUNCTIONS = [
    'access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'lchmod', 'lchown', 'link', 'lstat', 'lutimes',
    'mkdir', 'mkdtemp', 'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rename', 'rm', 'rmdir',
    'stat', 'statfs', 'symlink', 'truncate', 'unlink', 'utimes', 'watch', 'writeFile',
  ];
  const CRYPTO_FUNCTIONS = [
    'Certificate', 'Cipher', 'Cipheriv', 'Decipher', 'Decipheriv', 'DiffieHellman', 'DiffieHellmanGroup', 'ECDH',
    'Hash', 'Hmac', 'KeyObject', 'Sign', 'Verify', 'X509Certificate', 'checkPrime', 'checkPrimeSync',
    'createCipheriv', 'createDecipheriv', 'createDiffieHellman', 'createDiffieHellmanGroup', 'createECDH',
    'createHash', 'createHmac', 'createPrivateKey', 'createPublicKey', 'createSecretKey', 'createSign', 'createVerify',
    'diffieHellman', 'generateKey', 'generateKeyPair', 'generateKeyPairSync', 'generateKeySync', 'generatePrime',
    'generatePrimeSync', 'getCipherInfo', 'getCiphers', 'getCurves', 'getDiffieHellman', 'getFips', 'getHashes',
    'getRandomValues', 'hash', 'hkdf', 'hkdfSync', 'pbkdf2', 'pbkdf2Sync', 'privateDecrypt', 'privateEncrypt',
    'publicDecrypt', 'publicEncrypt', 'randomBytes', 'randomFill', 'randomFillSync', 'randomInt', 'randomUUID',
    'scrypt', 'scryptSync', 'secureHeapUsed', 'setEngine', 'setFips', 'sign', 'timingSafeEqual', 'verify',
  ];
  const IMPLEMENTED = {
    fs: ['readFileSync', 'writeFileSync', 'renameSync', 'copyFileSync', 'existsSync', 'mkdirSync', 'readdirSync'],
    path: ['join', 'resolve', 'dirname', 'basename', 'extname', 'relative', 'normalize', 'isAbsolute', 'sep', 'delimiter', 'posix'],
    crypto: ['randomUUID'],
    process: ['env', 'pid', 'platform', 'cwd', 'nextTick', 'versions', 'version', 'argv', 'title'],
  };
  // createHash 等同步摘要：WebCrypto 的 subtle.digest 只有异步版本，同步替代只能另写纯 JS 实现；lib 目前没用到，故不提供
  const HINTS = {
    'crypto.createHash': 'WebCrypto 只有异步的 subtle.digest，同步摘要需要纯 JS 实现，lib 目前没用到',
    'crypto.randomBytes': 'App 里没有 Buffer；需要随机数请用 crypto.randomUUID 或 WebCrypto getRandomValues',
    'fs.statSync': 'lib 目前没用到；需要时先在 VFS 里实现，并更新 ios-stage 的静态扫描白名单',
  };

  /**
   * @param {{vfs: object, env?: object, log?: (level: string, msg: string, ctx?: object) => void, webCrypto?: object}} options
   *   vfs：createVfs() 的实例；env：作为 process.env 的活对象（原样使用，没给 IELTS_AI_ENABLED 时补 '0'）；
   *   log：不支持的调用会以 warn 记一条（默认 console.warn）；webCrypto：默认 globalThis.crypto（测试可注入）。
   * @returns {{fs: object, path: object, crypto: object, process: object, anthropicSdk: object, builtins: object}}
   *   builtins：给 cjs-loader 的映射表（含 node: 前缀别名），不含 express（由 mini-express 注入）。
   */
  function createNodeShims(options) {
    const opts = options || {};
    const vfs = opts.vfs;
    if (!vfs || typeof vfs.readFile !== 'function') throw new TypeError('createNodeShims 需要 vfs（createVfs 的实例）');
    const log =
      typeof opts.log === 'function'
        ? opts.log
        : (level, msg) => {
            if (typeof console !== 'undefined') (console[level] || console.log).call(console, msg);
          };
    const cwd = typeof vfs.root === 'string' ? vfs.root : '/nce';

    function unsupportedError(moduleName, fnName, detail) {
      const key = `${moduleName}.${fnName}`;
      const hint = detail || HINTS[key] || 'lib/routes 目前没用到';
      const implemented = IMPLEMENTED[moduleName] ? `；已实现：${IMPLEMENTED[moduleName].join('、')}` : '';
      const error = new Error(`App 运行时不支持 ${key}（${hint}${implemented}）`);
      error.code = 'E_APP_UNSUPPORTED';
      error.module = moduleName;
      error.fn = fnName;
      try {
        log('warn', error.message, { module: moduleName, fn: fnName });
      } catch (_) {
        /* 日志失败不影响抛出原错误 */
      }
      return error;
    }
    function unsupportedFn(moduleName, fnName) {
      const stub = function () {
        throw unsupportedError(moduleName, fnName);
      };
      Object.defineProperty(stub, 'name', { value: fnName });
      return stub;
    }
    function stubAll(moduleName, names, target) {
      for (const name of names) target[name] = unsupportedFn(moduleName, name);
      return target;
    }

    // ---------- fs ----------
    const UTF8 = /^utf-?8$/i;
    // 解析 options 里的 encoding / flag；只接受 lib 实际用到的组合，其余显式报不支持
    function parseOptions(fnName, options, allowedKeys) {
      if (options === undefined || options === null) return { encoding: null };
      if (typeof options === 'string') return { encoding: options };
      if (typeof options === 'number' && fnName === 'mkdirSync') return { mode: options };
      if (typeof options !== 'object') throw unsupportedError('fs', fnName, `options 只支持字符串或对象，收到 ${typeof options}`);
      for (const key of Object.keys(options)) {
        if (options[key] === undefined) continue;
        if (!allowedKeys.includes(key)) throw unsupportedError('fs', fnName, `不支持选项 ${key}`);
      }
      return options;
    }
    function requireUtf8(fnName, encoding, optional) {
      if ((encoding === null || encoding === undefined) && optional) return;
      if (typeof encoding !== 'string' || !UTF8.test(encoding)) {
        throw unsupportedError('fs', fnName, `只支持 utf8 编码（App 里没有 Buffer），收到 ${JSON.stringify(encoding)}`);
      }
    }

    const fs = stubAll('fs', FS_FUNCTIONS, {});
    fs.promises = stubAll('fs.promises', FS_PROMISES_FUNCTIONS, {});

    fs.readFileSync = function readFileSync(file, options) {
      const parsed = parseOptions('readFileSync', options, ['encoding', 'flag']);
      requireUtf8('readFileSync', parsed.encoding, false);
      if (parsed.flag !== undefined && parsed.flag !== 'r') throw unsupportedError('fs', 'readFileSync', `不支持 flag=${parsed.flag}`);
      return vfs.readFile(file);
    };
    fs.writeFileSync = function writeFileSync(file, data, options) {
      const parsed = parseOptions('writeFileSync', options, ['encoding', 'flag', 'mode']);
      requireUtf8('writeFileSync', parsed.encoding, true);
      if (parsed.flag !== undefined && parsed.flag !== 'w') throw unsupportedError('fs', 'writeFileSync', `不支持 flag=${parsed.flag}`);
      if (typeof data !== 'string') throw unsupportedError('fs', 'writeFileSync', `只支持字符串内容，收到 ${data === null ? 'null' : typeof data}`);
      vfs.writeFile(file, data);
    };
    fs.renameSync = function renameSync(from, to) {
      vfs.rename(from, to);
    };
    fs.copyFileSync = function copyFileSync(from, to, mode) {
      if (mode !== undefined && mode !== 0) throw unsupportedError('fs', 'copyFileSync', `不支持 mode=${mode}`);
      vfs.copyFile(from, to);
    };
    fs.existsSync = function existsSync(file) {
      return vfs.exists(file);
    };
    fs.mkdirSync = function mkdirSync(dir, options) {
      const parsed = parseOptions('mkdirSync', options, ['recursive', 'mode']);
      return vfs.mkdir(dir, { recursive: !!parsed.recursive });
    };
    fs.readdirSync = function readdirSync(dir, options) {
      const parsed = parseOptions('readdirSync', options, ['encoding', 'withFileTypes', 'recursive']);
      requireUtf8('readdirSync', parsed.encoding, true);
      if (parsed.withFileTypes) throw unsupportedError('fs', 'readdirSync', '不支持 withFileTypes（没有 Dirent）');
      if (parsed.recursive) throw unsupportedError('fs', 'readdirSync', '不支持 recursive');
      return vfs.readdir(dir);
    };

    // ---------- path（POSIX；算法与 Node lib/path.js 的 posix 实现一致）----------
    function validateString(value, name) {
      if (typeof value !== 'string') {
        const error = new TypeError(`The "${name}" argument must be of type string. Received ${value === null ? 'null' : typeof value}`);
        error.code = 'ERR_INVALID_ARG_TYPE';
        throw error;
      }
    }
    const SLASH = 47;
    const DOT = 46;
    function normalizeString(p, allowAboveRoot) {
      let res = '';
      let lastSegmentLength = 0;
      let lastSlash = -1;
      let dots = 0;
      let code = 0;
      for (let i = 0; i <= p.length; ++i) {
        if (i < p.length) code = p.charCodeAt(i);
        else if (code === SLASH) break;
        else code = SLASH;
        if (code === SLASH) {
          if (lastSlash === i - 1 || dots === 1) {
            // 连续的 / 或单个 .：跳过
          } else if (dots === 2) {
            if (res.length < 2 || lastSegmentLength !== 2 || res.charCodeAt(res.length - 1) !== DOT || res.charCodeAt(res.length - 2) !== DOT) {
              if (res.length > 2) {
                const lastSlashIndex = res.lastIndexOf('/');
                if (lastSlashIndex === -1) {
                  res = '';
                  lastSegmentLength = 0;
                } else {
                  res = res.slice(0, lastSlashIndex);
                  lastSegmentLength = res.length - 1 - res.lastIndexOf('/');
                }
                lastSlash = i;
                dots = 0;
                continue;
              } else if (res.length !== 0) {
                res = '';
                lastSegmentLength = 0;
                lastSlash = i;
                dots = 0;
                continue;
              }
            }
            if (allowAboveRoot) {
              res += res.length > 0 ? '/..' : '..';
              lastSegmentLength = 2;
            }
          } else {
            if (res.length > 0) res += '/' + p.slice(lastSlash + 1, i);
            else res = p.slice(lastSlash + 1, i);
            lastSegmentLength = i - lastSlash - 1;
          }
          lastSlash = i;
          dots = 0;
        } else if (code === DOT && dots !== -1) {
          ++dots;
        } else {
          dots = -1;
        }
      }
      return res;
    }

    const path = {
      sep: '/',
      delimiter: ':',
      resolve(...args) {
        let resolvedPath = '';
        let resolvedAbsolute = false;
        for (let i = args.length - 1; i >= -1 && !resolvedAbsolute; i--) {
          const p = i >= 0 ? args[i] : cwd;
          validateString(p, `paths[${i}]`);
          if (p.length === 0) continue;
          resolvedPath = `${p}/${resolvedPath}`;
          resolvedAbsolute = p.charCodeAt(0) === SLASH;
        }
        resolvedPath = normalizeString(resolvedPath, !resolvedAbsolute);
        if (resolvedAbsolute) return `/${resolvedPath}`;
        return resolvedPath.length > 0 ? resolvedPath : '.';
      },
      normalize(p) {
        validateString(p, 'path');
        if (p.length === 0) return '.';
        const isAbsolute = p.charCodeAt(0) === SLASH;
        const trailingSeparator = p.charCodeAt(p.length - 1) === SLASH;
        let out = normalizeString(p, !isAbsolute);
        if (out.length === 0) {
          if (isAbsolute) return '/';
          return trailingSeparator ? './' : '.';
        }
        if (trailingSeparator) out += '/';
        return isAbsolute ? `/${out}` : out;
      },
      isAbsolute(p) {
        validateString(p, 'path');
        return p.length > 0 && p.charCodeAt(0) === SLASH;
      },
      join(...args) {
        if (args.length === 0) return '.';
        let joined;
        for (const arg of args) {
          validateString(arg, 'path');
          if (arg.length > 0) joined = joined === undefined ? arg : `${joined}/${arg}`;
        }
        if (joined === undefined) return '.';
        return path.normalize(joined);
      },
      relative(from, to) {
        validateString(from, 'from');
        validateString(to, 'to');
        if (from === to) return '';
        from = path.resolve(from);
        to = path.resolve(to);
        if (from === to) return '';
        const fromStart = 1;
        const fromEnd = from.length;
        const fromLen = fromEnd - fromStart;
        const toStart = 1;
        const toLen = to.length - toStart;
        const length = fromLen < toLen ? fromLen : toLen;
        let lastCommonSep = -1;
        let i = 0;
        for (; i < length; i++) {
          const fromCode = from.charCodeAt(fromStart + i);
          if (fromCode !== to.charCodeAt(toStart + i)) break;
          else if (fromCode === SLASH) lastCommonSep = i;
        }
        if (i === length) {
          if (toLen > length) {
            if (to.charCodeAt(toStart + i) === SLASH) return to.slice(toStart + i + 1);
            if (i === 0) return to.slice(toStart + i);
          } else if (fromLen > length) {
            if (from.charCodeAt(fromStart + i) === SLASH) lastCommonSep = i;
            else if (i === 0) lastCommonSep = 0;
          }
        }
        let out = '';
        for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
          if (i === fromEnd || from.charCodeAt(i) === SLASH) out += out.length === 0 ? '..' : '/..';
        }
        return `${out}${to.slice(toStart + lastCommonSep)}`;
      },
      dirname(p) {
        validateString(p, 'path');
        if (p.length === 0) return '.';
        const hasRoot = p.charCodeAt(0) === SLASH;
        let end = -1;
        let matchedSlash = true;
        for (let i = p.length - 1; i >= 1; --i) {
          if (p.charCodeAt(i) === SLASH) {
            if (!matchedSlash) {
              end = i;
              break;
            }
          } else {
            matchedSlash = false;
          }
        }
        if (end === -1) return hasRoot ? '/' : '.';
        if (hasRoot && end === 1) return '//';
        return p.slice(0, end);
      },
      basename(p, suffix) {
        if (suffix !== undefined) validateString(suffix, 'ext');
        validateString(p, 'path');
        let start = 0;
        let end = -1;
        let matchedSlash = true;
        if (suffix !== undefined && suffix.length > 0 && suffix.length <= p.length) {
          if (suffix === p) return '';
          let extIdx = suffix.length - 1;
          let firstNonSlashEnd = -1;
          for (let i = p.length - 1; i >= 0; --i) {
            const code = p.charCodeAt(i);
            if (code === SLASH) {
              if (!matchedSlash) {
                start = i + 1;
                break;
              }
            } else {
              if (firstNonSlashEnd === -1) {
                matchedSlash = false;
                firstNonSlashEnd = i + 1;
              }
              if (extIdx >= 0) {
                if (code === suffix.charCodeAt(extIdx)) {
                  if (--extIdx === -1) end = i;
                } else {
                  extIdx = -1;
                  end = firstNonSlashEnd;
                }
              }
            }
          }
          if (start === end) end = firstNonSlashEnd;
          else if (end === -1) end = p.length;
          return p.slice(start, end);
        }
        for (let i = p.length - 1; i >= 0; --i) {
          if (p.charCodeAt(i) === SLASH) {
            if (!matchedSlash) {
              start = i + 1;
              break;
            }
          } else if (end === -1) {
            matchedSlash = false;
            end = i + 1;
          }
        }
        if (end === -1) return '';
        return p.slice(start, end);
      },
      extname(p) {
        validateString(p, 'path');
        let startDot = -1;
        let startPart = 0;
        let end = -1;
        let matchedSlash = true;
        let preDotState = 0;
        for (let i = p.length - 1; i >= 0; --i) {
          const code = p.charCodeAt(i);
          if (code === SLASH) {
            if (!matchedSlash) {
              startPart = i + 1;
              break;
            }
            continue;
          }
          if (end === -1) {
            matchedSlash = false;
            end = i + 1;
          }
          if (code === DOT) {
            if (startDot === -1) startDot = i;
            else if (preDotState !== 1) preDotState = 1;
          } else if (startDot !== -1) {
            preDotState = -1;
          }
        }
        if (startDot === -1 || end === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
          return '';
        }
        return p.slice(startDot, end);
      },
    };
    stubAll('path', ['parse', 'format', 'toNamespacedPath', 'matchesGlob'], path);
    path.posix = path;
    path.win32 = stubAll('path.win32', ['join', 'resolve', 'normalize', 'dirname', 'basename', 'extname', 'relative', 'isAbsolute', 'parse', 'format'], {});

    // ---------- crypto ----------
    const webCrypto = opts.webCrypto !== undefined ? opts.webCrypto : typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
    const crypto = stubAll('crypto', CRYPTO_FUNCTIONS, {});
    crypto.randomUUID = function randomUUID() {
      if (webCrypto && typeof webCrypto.randomUUID === 'function') return webCrypto.randomUUID();
      if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
        // 非安全上下文里 randomUUID 不可用，但 getRandomValues 可用：按 RFC 4122 v4 组装
        const bytes = webCrypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
      throw unsupportedError('crypto', 'randomUUID', '当前环境没有 WebCrypto（crypto.randomUUID / getRandomValues）');
    };

    // ---------- process ----------
    // pid：每次启动（每次 createNodeShims）随机生成一个正整数，模仿 Node「每次启动 pid 不同」。
    // lib/store.js 用 <pid>.<计数> 给损坏文件的备份命名（.corrupt.<pid>.<n>），计数每次启动归零；
    // pid 若固定，第二次启动再遇到损坏时 copyFileSync 会覆盖上一次的备份。
    function randomPid() {
      const MAX = 0x7fffffff; // 2^31-1，与常见系统 pid 一样是正的 32 位有符号整数
      if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
        return 1 + (webCrypto.getRandomValues(new Uint32Array(1))[0] % MAX);
      }
      return 1 + Math.floor(Math.random() * MAX);
    }
    const env = opts.env && typeof opts.env === 'object' ? opts.env : {};
    if (!Object.prototype.hasOwnProperty.call(env, 'IELTS_AI_ENABLED')) env.IELTS_AI_ENABLED = '0';
    const schedule =
      typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn);
    const process = stubAll('process', ['exit', 'on', 'once', 'off', 'emit', 'hrtime', 'memoryUsage', 'uptime', 'kill', 'chdir', 'umask', 'emitWarning'], {
      env,
      pid: randomPid(),
      platform: 'ios',
      versions: {},
      version: '',
      argv: ['nce-app'],
      title: 'nce-app',
    });
    process.cwd = function cwdFn() {
      return cwd;
    };
    process.nextTick = function nextTick(fn, ...args) {
      if (typeof fn !== 'function') throw new TypeError('process.nextTick 需要函数');
      schedule(() => fn(...args));
    };

    // ---------- @anthropic-ai/sdk ----------
    class APIError extends Error {
      constructor(status, error, message, headers) {
        super(message || 'APIError');
        this.name = 'APIError';
        this.status = status;
        this.error = error;
        this.headers = headers;
      }
    }
    class APIConnectionError extends APIError {
      constructor(options) {
        super(undefined, undefined, (options && options.message) || 'Connection error.', undefined);
        this.name = 'APIConnectionError';
      }
    }
    class APIConnectionTimeoutError extends APIConnectionError {
      constructor(options) {
        super({ message: (options && options.message) || 'Request timed out.' });
        this.name = 'APIConnectionTimeoutError';
      }
    }
    class AuthenticationError extends APIError {}
    class PermissionDeniedError extends APIError {}
    class RateLimitError extends APIError {}
    class Anthropic {
      constructor() {
        throw unsupportedError('@anthropic-ai/sdk', 'Anthropic', 'App 里写作 AI 批改未开启：MVP 不联网，L4 再换成原生桥客户端');
      }
    }
    const errorClasses = { APIError, APIConnectionError, APIConnectionTimeoutError, AuthenticationError, PermissionDeniedError, RateLimitError };
    Object.assign(Anthropic, errorClasses);
    const anthropicSdk = Object.assign({ __esModule: true, default: Anthropic, Anthropic }, errorClasses);

    const builtins = {
      fs,
      path,
      crypto,
      '@anthropic-ai/sdk': anthropicSdk,
      'node:fs': fs,
      'node:path': path,
      'node:crypto': crypto,
    };

    return { fs, path, crypto, process, anthropicSdk, builtins };
  }

  return { createNodeShims, IMPLEMENTED };
});

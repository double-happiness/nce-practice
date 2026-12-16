'use strict';
// cjs-loader.js —— 运行时 CommonJS 加载器：把 pack 里的 lib/、routes/ 原文包装执行（设计 §4.5、§8.3）
//
// 语义（与 Node 对齐的部分）：
// - 模块 id 规范成虚拟绝对路径 <root>/<仓库相对路径>（默认 /nce/lib/data.js），__filename / __dirname 同 Node，
//   所以 path.join(__dirname, '..', 'data') 正好落到 /nce/data。
// - 解析顺序：① builtins 映射表（fs、path、crypto、express、@anthropic-ai/sdk…，支持 node: 前缀）；
//   ② ./ ../ / 开头的按相对路径依次试 <p>、<p>.js、<p>.json、<p>/index.js、<p>/index.json；
//   ③ 找不到抛 Error("Cannot find module '<id>'")，code = 'MODULE_NOT_FOUND'，带 requireStack。
//   模块内部 require 裸名（不在 builtins 里）一律 MODULE_NOT_FOUND，和 Node 找不到 node_modules 时一样。
// - 先放进缓存再执行：循环 require 拿到部分导出；模块执行抛错时从缓存里删掉（下次 require 会重试），和 Node 一致。
// - this === module.exports；.json 用 JSON.parse。
// 宿主调用（boot / local-api / 测试）的便利：loader.require('lib/data.js') 这类不以 ./ 开头的路径按虚拟根解析。
//
// 包装方式：用间接 eval 执行 "(function (exports, require, module, __filename, __dirname, process) {<源码>\n})"，
// 末尾带 //# sourceURL=app://localhost/__src/<相对路径>。与设计 §4.5 写的 new Function 相比：
// 二者都需要页面没有禁止 eval 的 CSP（index.html 没有 CSP），但 new Function 会在源码前多出两行函数头，
// 调试器和错误栈里的行号整体偏移 2；包装头放在源码第一行同一行里，行号就和原文件完全一致（§4.1「原行号」）。
// 源文件首行的 'use strict' 仍是函数体的指令序言，严格模式不变。
//
// UMD：浏览器里挂到 window.__NCE_APP_LIB__.cjsLoader，Node 里 module.exports。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else (root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {}).cjsLoader = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // 间接 eval：在全局作用域执行，模块源码看不到本加载器的局部变量
  const globalEval = (0, eval);
  const WRAPPER_HEAD = '(function (exports, require, module, __filename, __dirname, process) {';

  // Node 20 的内置模块名：require 了却没在 builtins 里提供时，错误信息里点明是「App 未提供的内置模块」
  const NODE_BUILTINS = new Set([
    'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram',
    'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
    'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
    'sys', 'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
  ]);

  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  // 绝对路径规范化（只处理 / 开头的路径）：去掉空段和 .，.. 回退一级，越过 / 时停在 /
  function normalizeAbsolute(p) {
    const segments = [];
    for (const segment of p.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') segments.pop();
      else segments.push(segment);
    }
    return '/' + segments.join('/');
  }
  function dirnameOf(file) {
    const i = file.lastIndexOf('/');
    return i <= 0 ? '/' : file.slice(0, i);
  }
  function isRelativeId(id) {
    return id === '.' || id === '..' || id.startsWith('./') || id.startsWith('../') || id.startsWith('/');
  }

  /**
   * @param {{root?: string, sources: Map<string, string>, builtins?: Object<string, any>, globals: {process: object}}} options
   *   sources：仓库相对路径 → 源码（通常就是 pack 解出的 files，含 lib/、routes/、public/js/answer-match.js）；
   *   builtins：内置模块映射（node-shims 的 builtins 再加 express: mini-express）；globals.process：模块看到的 process。
   * @returns {{require(id: string, fromDir?: string): any, has(relPath: string): boolean, cache: object, resolve(id: string, fromDir?: string): string}}
   */
  function createLoader(options) {
    const opts = options || {};
    const root = opts.root === undefined ? '/nce' : opts.root;
    if (typeof root !== 'string' || !root.startsWith('/') || root.length < 2 || normalizeAbsolute(root) !== root) {
      throw new TypeError(`createLoader：root 必须是规范的绝对路径且不是 /，收到 ${JSON.stringify(root)}`);
    }
    const sources = opts.sources instanceof Map ? opts.sources : new Map(Object.entries(opts.sources || {}));
    const builtins = opts.builtins || {};
    const processObject = opts.globals && opts.globals.process;
    if (!processObject || typeof processObject !== 'object') {
      throw new TypeError('createLoader 需要 globals.process（node-shims 的 process）');
    }
    const cache = Object.create(null);

    function relOf(absolute) {
      return absolute.startsWith(root + '/') ? absolute.slice(root.length + 1) : null;
    }

    function requireStackOf(parent) {
      const stack = [];
      for (let m = parent; m; m = m.parent) stack.push(m.filename);
      return stack;
    }

    function notFound(id, parent, detail) {
      const stack = requireStackOf(parent);
      let message = `Cannot find module '${id}'`;
      if (detail) message += `（${detail}）`;
      if (stack.length) message += `\nRequire stack:\n- ${stack.join('\n- ')}`;
      const error = new Error(message);
      error.code = 'MODULE_NOT_FOUND';
      error.requireStack = stack;
      return error;
    }

    // → { builtin: name } 或 { file: 绝对路径, rel: 仓库相对路径 }
    function resolveRequest(id, fromDir, parent, hostCall) {
      if (typeof id !== 'string' || id === '') {
        const error = new TypeError(`The argument 'id' must be a non-empty string. Received ${JSON.stringify(id)}`);
        error.code = 'ERR_INVALID_ARG_VALUE';
        throw error;
      }
      if (hasOwn(builtins, id)) return { builtin: id };
      const bare = id.startsWith('node:') ? id.slice(5) : id;
      if (bare !== id && hasOwn(builtins, bare)) return { builtin: bare };
      if (bare !== id || (!isRelativeId(id) && NODE_BUILTINS.has(id))) {
        throw notFound(id, parent, `App 运行时未提供 Node 内置模块 ${bare}`);
      }
      let target;
      if (isRelativeId(id)) target = normalizeAbsolute(id.startsWith('/') ? id : `${fromDir}/${id}`);
      else if (hostCall) target = normalizeAbsolute(`${root}/${id}`);
      else throw notFound(id, parent, 'App 里没有 node_modules，只能 require 内置映射表里的包');
      if (relOf(target) === null) throw notFound(id, parent, `越出虚拟根 ${root}`);
      for (const candidate of [target, `${target}.js`, `${target}.json`, `${target}/index.js`, `${target}/index.json`]) {
        const rel = relOf(candidate);
        if (rel !== null && sources.has(rel)) return { file: candidate, rel };
      }
      throw notFound(id, parent);
    }

    function makeRequire(module) {
      const localRequire = function require(id) {
        return requireFrom(id, module.path, module, false);
      };
      localRequire.cache = cache;
      localRequire.resolve = function resolve(id) {
        const resolved = resolveRequest(id, module.path, module, false);
        return resolved.builtin !== undefined ? resolved.builtin : resolved.file;
      };
      return localRequire;
    }

    function compile(module, text, rel) {
      const source = text.startsWith('#!') ? '//' + text.slice(2) : text;
      const wrapper = globalEval(`${WRAPPER_HEAD}${source}\n})\n//# sourceURL=app://localhost/__src/${rel}`);
      wrapper.call(module.exports, module.exports, module.require, module, module.filename, module.path, processObject);
    }

    function load(file, rel, parent) {
      const cached = cache[file];
      if (cached) {
        if (parent && !parent.children.includes(cached)) parent.children.push(cached);
        return cached.exports;
      }
      const module = { id: file, filename: file, path: dirnameOf(file), exports: {}, loaded: false, parent: parent || null, children: [] };
      module.require = makeRequire(module);
      cache[file] = module;
      if (parent) parent.children.push(module);
      let threw = true;
      try {
        const text = sources.get(rel);
        if (typeof text !== 'string') throw new TypeError(`模块源码必须是字符串：${rel}`);
        if (rel.endsWith('.json')) {
          try {
            module.exports = JSON.parse(text);
          } catch (error) {
            error.message = `${file}: ${error.message}`;
            throw error;
          }
        } else {
          compile(module, text, rel);
        }
        threw = false;
      } finally {
        if (threw) {
          delete cache[file];
          if (parent) parent.children = parent.children.filter((child) => child !== module);
        }
      }
      module.loaded = true;
      return module.exports;
    }

    function requireFrom(id, fromDir, parent, hostCall) {
      const resolved = resolveRequest(id, fromDir, parent, hostCall);
      if (resolved.builtin !== undefined) return builtins[resolved.builtin];
      return load(resolved.file, resolved.rel, parent);
    }

    function hostFromDir(fromDir) {
      if (fromDir === undefined) return root;
      if (typeof fromDir !== 'string') throw new TypeError('require 的 fromDir 必须是字符串');
      return normalizeAbsolute(fromDir.startsWith('/') ? fromDir : `${root}/${fromDir}`);
    }

    return {
      root,
      cache,
      // 宿主入口：不以 ./ 开头的路径按虚拟根解析（如 'lib/data.js'、'routes/core.js'）
      require(id, fromDir) {
        return requireFrom(id, hostFromDir(fromDir), null, true);
      },
      resolve(id, fromDir) {
        const resolved = resolveRequest(id, hostFromDir(fromDir), null, true);
        return resolved.builtin !== undefined ? resolved.builtin : resolved.file;
      },
      has(relPath) {
        if (typeof relPath !== 'string') return false;
        const absolute = normalizeAbsolute(relPath.startsWith('/') ? relPath : `${root}/${relPath}`);
        const rel = relOf(absolute);
        return rel !== null && sources.has(rel);
      },
    };
  }

  return { createLoader, NODE_BUILTINS };
});

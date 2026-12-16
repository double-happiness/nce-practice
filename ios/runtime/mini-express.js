'use strict';
// iOS App 运行时：Express 4 的极小替身（设计 docs/design/ios-standalone-app-20261216.md §4.6、§8.3）。
// routes/*.js 与 lib/vocabtest.js 原样 require('express') 时拿到的就是本模块，业务代码一行不改。
//
// 复刻范围（以 routes 实际用到的为准，语义对齐 express@4.22 + body-parser@1.20 + qs@6.16）：
//   - express.Router()：get / post / delete / use；按注册顺序匹配（/dialogue/stats 必须先于 /dialogue/:id）；
//     路径不区分大小写、尾部斜杠可有可无、只支持「/:param」（匹配 [^/]+，decodeURIComponent，解码失败按错误处理）；
//     HEAD 自动走 GET 路由；next() / next(err) / next('route') / next('router')；四参数错误中间件。
//   - req：method / url / originalUrl / baseUrl / path / query / params / body / headers / get()。
//     query 按 qs 的平铺语义解析：重复的键变成数组、「+」当空格、解码失败保留原文；不支持 a[b] 嵌套。
//   - res：status / setHeader / getHeader / removeHeader / json / send / end / statusCode / headersSent。
//     Content-Type 与 Express 一致（json → application/json; charset=utf-8；字符串 → text/html; charset=utf-8）；
//     204/304 去掉 body；HEAD 只回状态和头。
//   - createDispatcher：等价于 server.js 的 express.json({limit:'10mb'}) + 按顺序 app.use('/api', router)
//     + /api 兜底 404 + 错误兜底（413 / 400 / 500），文案与 server.js 一致。
// 有意不做（App 用不到）：ETag/304、X-Powered-By、Set-Cookie（nce_pid 由 boot.js 提供）、OPTIONS 自动应答、
//   router.param、正则/通配/可选参数路径、mergeParams。
// 与 Express 4 的有意差异：处理函数返回的 Promise 被 reject 时按 next(err) 处理（Express 4 会让请求挂起直到超时）；
//   处理函数既不响应也不调 next 时，超时后回 500（AI 批改 200 s，其余 30 s，由调用方传入）。
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.__NCE_APP_LIB__ = root.__NCE_APP_LIB__ || {};
    root.__NCE_APP_LIB__.miniExpress = api;
  }
})(typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : this, function () {
  var DEFAULT_BODY_LIMIT = 10 * 1024 * 1024; // 与 server.js 的 express.json({ limit: '10mb' }) 相同（bytes.parse('10mb')）
  var DEFAULT_TIMEOUT_MS = 30000;
  var MSG_INTERNAL = '服务器内部错误，详情见服务端日志';
  var MSG_BAD_JSON = '请求体不是合法的 JSON';
  var SUPPORTED_ROUTE_METHODS = ['get', 'post', 'delete'];

  // ---------------------------------------------------------------------------
  // 路径编译：对齐 path-to-regexp@0.1（Express 4 自带）在本项目用到的子集
  // ---------------------------------------------------------------------------
  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
  }

  // end=true：路由（整段匹配）；end=false：use 前缀匹配（后面必须是 / 或结尾）
  function compilePath(path, end) {
    if (typeof path !== 'string') {
      throw new TypeError('mini-express 只支持字符串路径，收到：' + String(path));
    }
    // 这些字符在 Express 里是正则/通配/可选参数语法，本项目没有用到；直接报错，避免语义悄悄不一致
    if (/[*?()+[\]{}^$|\\]/.test(path)) {
      throw new TypeError('mini-express 不支持通配、可选参数或正则路径：' + path);
    }
    if (!end && (path === '/' || path === '')) return { fastSlash: true, keys: [], regexp: null };
    var keys = [];
    var src = '';
    var last = 0;
    var re = /:(\w+)/g;
    var m;
    while ((m = re.exec(path))) {
      if (path[m.index - 1] !== '/') {
        throw new TypeError('mini-express 只支持「/:param」形式的路径参数：' + path);
      }
      // 参数前的「/」并进分组，与 path-to-regexp 的 (?:\/([^\/]+?)) 一致
      src += escapeRegExp(path.slice(last, m.index - 1)) + '(?:\\/([^\\/]+?))';
      keys.push(m[1]);
      last = m.index + m[0].length;
    }
    src += escapeRegExp(path.slice(last));
    src += path[path.length - 1] === '/' ? '?' : '\\/?'; // 非 strict：尾部斜杠可有可无
    src += end ? '$' : '(?=\\/|$)';
    return { fastSlash: false, keys: keys, regexp: new RegExp('^' + src, 'i') };
  }

  function decodeParam(val) {
    if (typeof val !== 'string' || val.length === 0) return val;
    try {
      return decodeURIComponent(val);
    } catch (err) {
      if (err instanceof URIError) {
        err.message = "Failed to decode param '" + val + "'";
        err.status = err.statusCode = 400;
      }
      throw err;
    }
  }

  // 返回 null（不匹配）或 { path: 匹配到的前缀, params }；参数解码失败时抛错（由调用方转成 layerError）
  function matchLayer(layer, pathname) {
    if (layer.compiled.fastSlash) return { path: '', params: {} };
    var m = layer.compiled.regexp.exec(pathname);
    if (!m) return null;
    var params = {};
    for (var i = 1; i < m.length; i++) {
      var name = layer.compiled.keys[i - 1];
      var val = decodeParam(m[i]);
      if (val !== undefined || !Object.prototype.hasOwnProperty.call(params, name)) params[name] = val;
    }
    return { path: m[0], params: params };
  }

  function pathnameOf(url) {
    var q = url.indexOf('?');
    return q === -1 ? url : url.slice(0, q);
  }

  // ---------------------------------------------------------------------------
  // query：qs@6.16 平铺键的语义（Express 4 默认 "extended" 解析器）
  // ---------------------------------------------------------------------------
  function qsDecode(str) {
    var s = str.replace(/\+/g, ' ');
    try {
      return decodeURIComponent(s);
    } catch (e) {
      return s; // qs：解码失败保留原文
    }
  }

  function parseQuery(search) {
    var out = {};
    if (!search) return out;
    var parts = search.split('&', 1000); // qs 默认 parameterLimit 1000
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      var eq = part.indexOf('=');
      var key = qsDecode(eq === -1 ? part : part.slice(0, eq));
      var val = eq === -1 ? '' : qsDecode(part.slice(eq + 1));
      if (!key || key === '__proto__') continue; // qs 同样丢弃空键；__proto__ 防原型污染
      if (Object.prototype.hasOwnProperty.call(out, key)) out[key] = [].concat(out[key], val);
      else out[key] = val;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 处理函数调用：同 Express Layer.handle_request / handle_error
  // ---------------------------------------------------------------------------
  function callHandler(fn, err, req, res, next) {
    var isErrorHandler = fn.length === 4;
    if (err ? !isErrorHandler : isErrorHandler) return next(err);
    try {
      var ret = err ? fn(err, req, res, next) : fn(req, res, next);
      if (ret && typeof ret.then === 'function') {
        ret.then(undefined, function (e) {
          next(e || new Error('处理函数返回的 Promise 被 reject（无错误对象）'));
        });
      }
    } catch (e) {
      next(e);
    }
  }

  function flattenHandlers(args, what) {
    var out = [];
    (function walk(list) {
      for (var i = 0; i < list.length; i++) {
        if (Array.isArray(list[i])) walk(list[i]);
        else if (typeof list[i] === 'function') out.push(list[i]);
        else throw new TypeError(what + ' 需要处理函数，收到：' + Object.prototype.toString.call(list[i]));
      }
    })(args);
    if (!out.length) throw new TypeError(what + ' 至少需要一个处理函数');
    return out;
  }

  // ---------------------------------------------------------------------------
  // Router
  // ---------------------------------------------------------------------------
  function Router() {
    function router(req, res, next) {
      router.handle(req, res, next);
    }
    router.stack = [];

    SUPPORTED_ROUTE_METHODS.forEach(function (method) {
      router[method] = function (path) {
        var handlers = flattenHandlers(Array.prototype.slice.call(arguments, 1), 'router.' + method + '(' + path + ')');
        router.stack.push({
          kind: 'route',
          method: method.toUpperCase(),
          path: path,
          compiled: compilePath(path, true),
          handlers: handlers,
        });
        return router;
      };
    });

    router.use = function (path) {
      var offset = 1;
      if (typeof path !== 'string') {
        path = '/';
        offset = 0;
      }
      var fns = flattenHandlers(Array.prototype.slice.call(arguments, offset), 'router.use(' + path + ')');
      var compiled = compilePath(path, false);
      fns.forEach(function (fn) {
        router.stack.push({ kind: 'use', method: null, path: path, compiled: compiled, handlers: [fn] });
      });
      return router;
    };

    router.handle = function (req, res, out) {
      handleStack(router.stack, req, res, out);
    };
    return router;
  }

  // 同 Express Router.prototype.handle：逐层匹配，use 层剥掉前缀，离开时还原 url / baseUrl / params
  function handleStack(stack, req, res, out) {
    var idx = 0;
    var removed = '';
    var slashAdded = false;
    var parentParams = req.params;
    var parentUrl = req.baseUrl || '';

    function done(err) {
      req.baseUrl = parentUrl;
      req.params = parentParams;
      out(err);
    }

    function next(err) {
      var layerError = err === 'route' ? null : err;
      if (slashAdded) {
        req.url = req.url.slice(1);
        slashAdded = false;
      }
      if (removed.length !== 0) {
        req.baseUrl = parentUrl;
        req.url = removed + req.url;
        removed = '';
      }
      if (layerError === 'router') return done(null);

      var path = pathnameOf(req.url);
      var layer = null;
      var hit = null;
      while (idx < stack.length) {
        var candidate = stack[idx++];
        var m;
        try {
          m = matchLayer(candidate, path);
        } catch (e) {
          layerError = layerError || e; // 参数解码失败：记下错误，后续只有错误中间件会执行
          continue;
        }
        if (!m) continue;
        if (candidate.kind === 'route') {
          if (layerError) continue; // 有未处理的错误时不进路由
          var method = req.method === 'HEAD' ? 'GET' : req.method; // HEAD 走 GET 路由（本项目没有显式 HEAD 路由）
          if (candidate.method !== method) continue;
        }
        layer = candidate;
        hit = m;
        break;
      }
      if (!layer) return done(layerError);

      if (layer.kind === 'route') {
        req.params = hit.params;
        return dispatchRoute(layer, layerError, req, res, next);
      }

      // use 层：剥掉匹配到的前缀
      req.params = {};
      var layerPath = hit.path;
      if (layerPath.length !== 0) {
        var c = path[layerPath.length];
        if (c && c !== '/' && c !== '.') return next(layerError);
        removed = layerPath;
        req.url = req.url.slice(removed.length);
        if (req.url[0] !== '/') {
          req.url = '/' + req.url;
          slashAdded = true;
        }
        req.baseUrl = parentUrl + (removed[removed.length - 1] === '/' ? removed.slice(0, -1) : removed);
      }
      callHandler(layer.handlers[0], layerError, req, res, next);
    }

    next();
  }

  // 同 Express Route.prototype.dispatch：next('route') 跳出本路由，next('router') 跳出整个 Router
  function dispatchRoute(layer, err, req, res, done) {
    var i = 0;
    function next(e) {
      if (e === 'route') return done();
      if (e === 'router') return done(e);
      var fn = layer.handlers[i++];
      if (!fn) return done(e);
      callHandler(fn, e, req, res, next);
    }
    next(err);
  }

  // 列出路由（诊断用，App 信息页 / 对拍）：[{ method, path }]，嵌套 Router 会带上前缀
  function listRoutes(router, prefix) {
    var out = [];
    var base = prefix || '';
    (router.stack || []).forEach(function (layer) {
      if (layer.kind === 'route') out.push({ method: layer.method, path: base + layer.path });
      else if (layer.handlers[0] && Array.isArray(layer.handlers[0].stack)) {
        var p = layer.path === '/' ? '' : layer.path;
        out = out.concat(listRoutes(layer.handlers[0], base + p));
      }
    });
    return out;
  }

  // ---------------------------------------------------------------------------
  // 请求 / 响应对象
  // ---------------------------------------------------------------------------
  function lowerHeaders(headers) {
    var out = {};
    if (!headers) return out;
    Object.keys(headers).forEach(function (k) {
      out[k.toLowerCase()] = String(headers[k]);
    });
    return out;
  }

  function createRequest(input) {
    var url = input.url || '/';
    var q = url.indexOf('?');
    var req = {
      method: String(input.method || 'GET').toUpperCase(),
      url: url,
      originalUrl: url,
      baseUrl: '',
      headers: lowerHeaders(input.headers),
      query: parseQuery(q === -1 ? '' : url.slice(q + 1)),
      params: {},
      body: undefined,
      _bodyText: input.bodyText == null ? null : String(input.bodyText),
      get: function (name) {
        return this.headers[String(name).toLowerCase()];
      },
    };
    req.header = req.get;
    Object.defineProperty(req, 'path', {
      enumerable: true,
      get: function () {
        return pathnameOf(this.url);
      },
    });
    return req;
  }

  function headersSentError() {
    var e = new Error('Cannot set headers after they are sent to the client');
    e.code = 'ERR_HTTP_HEADERS_SENT';
    return e;
  }

  // Express utils.setCharset：type 统一小写，charset 参数替换为 utf-8，参数按名字排序输出（同 content-type.format）
  function setCharset(type) {
    var parts = String(type).split(';');
    var params = {};
    for (var i = 1; i < parts.length; i++) {
      var eq = parts[i].indexOf('=');
      if (eq === -1) continue;
      params[parts[i].slice(0, eq).trim().toLowerCase()] = parts[i].slice(eq + 1).trim();
    }
    params.charset = 'utf-8';
    return (
      parts[0].trim().toLowerCase() +
      Object.keys(params)
        .sort()
        .map(function (k) {
          return '; ' + k + '=' + params[k];
        })
        .join('')
    );
  }

  function createResponse(req, onFinish) {
    var headers = {}; // 小写名 → 值
    var res = {
      statusCode: 200,
      headersSent: false,
      finished: false,
      locals: {},
      req: req,
      status: function (code) {
        res.statusCode = code;
        return res;
      },
      setHeader: function (name, value) {
        if (res.headersSent) throw headersSentError();
        headers[String(name).toLowerCase()] = Array.isArray(value) ? value.map(String).join(', ') : String(value);
        return res;
      },
      getHeader: function (name) {
        return headers[String(name).toLowerCase()];
      },
      removeHeader: function (name) {
        if (res.headersSent) throw headersSentError();
        delete headers[String(name).toLowerCase()];
      },
      getHeaders: function () {
        var copy = {};
        Object.keys(headers).forEach(function (k) {
          copy[k] = headers[k];
        });
        return copy;
      },
      json: function (obj) {
        var body = JSON.stringify(obj);
        // Express 用 res.set 设置，会顺带补上 charset
        if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.send(body);
      },
      send: function (body) {
        var chunk = body;
        switch (typeof chunk) {
          case 'string':
            if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'text/html');
            break;
          case 'boolean':
          case 'number':
          case 'object':
            if (chunk === null) chunk = '';
            else return res.json(chunk);
            break;
        }
        if (typeof chunk === 'string') {
          var type = res.getHeader('content-type');
          if (typeof type === 'string') res.setHeader('Content-Type', setCharset(type));
        }
        if (res.statusCode === 204 || res.statusCode === 304) {
          res.removeHeader('Content-Type');
          chunk = '';
        }
        return res.end(chunk);
      },
      end: function (chunk) {
        if (res.finished) throw headersSentError();
        res.finished = true;
        res.headersSent = true;
        var text = chunk == null || typeof chunk === 'function' ? '' : String(chunk);
        if (req.method === 'HEAD') text = '';
        onFinish({ status: res.statusCode, headers: res.getHeaders(), bodyText: text });
        return res;
      },
    };
    return res;
  }

  // ---------------------------------------------------------------------------
  // body：同 body-parser json({ limit, strict: true })
  // ---------------------------------------------------------------------------
  function utf8Length(str, stopAbove) {
    var n = 0;
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i++;
      } else n += 3; // 包括落单的代理项：编码为 U+FFFD，同样 3 字节
      if (n > stopAbove) return n;
    }
    return n;
  }

  function bodyError(status, message, type) {
    var e = new Error(message);
    e.status = e.statusCode = status;
    e.type = type;
    e.expose = status < 500;
    return e;
  }

  function contentTypeParts(ctype) {
    var parts = String(ctype).split(';');
    var charset = null;
    for (var i = 1; i < parts.length; i++) {
      var m = /^\s*charset\s*=\s*"?([^";]*)"?\s*$/i.exec(parts[i]);
      if (m) charset = m[1].toLowerCase();
    }
    return { type: parts[0].trim().toLowerCase(), charset: charset };
  }

  function jsonBodyParser(limit) {
    return function jsonBody(req, res, next) {
      req.body = req.body || {}; // body-parser：所有请求的 req.body 默认是 {}
      var text = req._bodyText;
      if (text == null) return next();
      var ctype = req.headers['content-type'];
      if (!ctype) return next();
      var ct = contentTypeParts(ctype);
      if (ct.type !== 'application/json') return next(); // type-is('application/json')：不含 +json、text/json
      var charset = ct.charset || 'utf-8';
      if (charset.slice(0, 4) !== 'utf-') {
        return next(bodyError(415, 'unsupported charset "' + charset.toUpperCase() + '"', 'charset.unsupported'));
      }
      // 上限按 UTF-8 字节数算；长度本身就能判定的情况跳过逐字符计数
      if (text.length > limit || (text.length * 3 > limit && utf8Length(text, limit) > limit)) {
        return next(bodyError(413, 'request entity too large', 'entity.too.large'));
      }
      var body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // raw-body/iconv 会去掉 BOM
      if (body.length === 0) return next();
      var first = /^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])/.exec(body);
      if (!first || (first[1] !== '{' && first[1] !== '[')) {
        return next(bodyError(400, 'Unexpected token in JSON (strict mode)', 'entity.parse.failed'));
      }
      try {
        req.body = JSON.parse(body);
      } catch (e) {
        return next(bodyError(400, e.message, 'entity.parse.failed'));
      }
      next();
    };
  }

  function limitLabel(limit) {
    var mb = limit / (1024 * 1024);
    return Number.isInteger(mb) ? mb + 'MB' : limit + 'B';
  }

  // ---------------------------------------------------------------------------
  // 分发器：等价于 server.js 里 /api 相关的中间件链
  // ---------------------------------------------------------------------------
  function createDispatcher(options) {
    var opts = options || {};
    var prefix = opts.prefix || '/api';
    var bodyLimit = opts.bodyLimit || DEFAULT_BODY_LIMIT;
    var timeoutMs = opts.timeoutMs == null ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;
    var logger = opts.logger || console;

    var app = Router();
    app.use(jsonBodyParser(bodyLimit));
    (opts.routers || []).forEach(function (r) {
      app.use(prefix, r);
    });
    app.use(prefix, function apiNotFound(req, res) {
      res.status(404).json({ error: '接口不存在：' + req.method + ' ' + prefix + req.path });
    });
    // eslint-disable-next-line no-unused-vars
    app.use(function apiErrorHandler(err, req, res, next) {
      if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ error: '请求体过大（上限 ' + limitLabel(bodyLimit) + '）' });
      }
      if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: MSG_BAD_JSON });
      }
      logger.error('未捕获的路由错误:', err);
      res.status(500).json({ error: MSG_INTERNAL });
    });

    function handle(input) {
      return new Promise(function (resolve) {
        var settled = false;
        var timer = null;
        var req = createRequest(input || {});
        var res = createResponse(req, function (out) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(out);
        });

        var ms = typeof timeoutMs === 'function' ? timeoutMs(req) : timeoutMs;
        if (ms > 0) {
          timer = setTimeout(function () {
            if (settled) return;
            logger.error('接口处理超时（' + ms + ' ms）：' + req.method + ' ' + req.originalUrl);
            settled = true;
            res.finished = true;
            res.headersSent = true;
            resolve({
              status: 500,
              headers: { 'content-type': 'application/json; charset=utf-8' },
              bodyText: req.method === 'HEAD' ? '' : JSON.stringify({ error: MSG_INTERNAL }),
            });
          }, ms);
        }

        // 整条链走完仍没人响应时的兜底（正常情况下 /api 兜底和错误中间件已经处理）
        function finalHandler(err) {
          if (res.finished) {
            if (err) logger.error('响应已发出后仍有错误:', err);
            return;
          }
          try {
            if (err) {
              logger.error('未捕获的路由错误:', err);
              res.status(500).json({ error: MSG_INTERNAL });
            } else {
              res.status(404).json({ error: '接口不存在：' + req.method + ' ' + req.path });
            }
          } catch (e) {
            logger.error('兜底响应失败:', e);
          }
        }

        try {
          app.handle(req, res, finalHandler);
        } catch (e) {
          finalHandler(e);
        }
      });
    }

    return { app: app, handle: handle };
  }

  // ---------------------------------------------------------------------------
  // express() 与静态成员
  // ---------------------------------------------------------------------------
  function passthrough() {
    return function (req, res, next) {
      next();
    };
  }

  // App 不加载 server.js（核心接口已在 routes/core.js），express() 只为契约完整：返回一个带空 listen 的 Router
  function express() {
    var app = Router();
    app.listen = function () {
      var cb = arguments[arguments.length - 1];
      if (typeof cb === 'function') setTimeout(cb, 0);
      return { close: function () {} };
    };
    return app;
  }
  // T0 接口桩约定的导出形状是 { express, createDispatcher }；模块本身也必须是 express 函数（require('express') 直接拿到它）
  express.express = express;
  express.Router = Router;
  express.json = passthrough;
  express.static = passthrough;
  express.createDispatcher = createDispatcher;
  express.listRoutes = listRoutes;
  // 单测用的内部工具
  express._internal = { compilePath: compilePath, parseQuery: parseQuery, utf8Length: utf8Length, setCharset: setCharset };
  return express;
});

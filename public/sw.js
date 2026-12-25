'use strict';
/* Service Worker:离线壳 + 缓存策略(无 ES module 语法,兼容 SW 环境)
 *
 * 策略:
 * - /api/ 的 GET 请求:network-first,成功后写入缓存,离线时回退缓存;
 *   非 GET(如判分 POST /api/grade)一律不拦截、不缓存。
 *   /api/sync/(两台设备同步)例外:直接走网络,不缓存。
 *   带请求头 X-NCE-Offline: 1 的(页面「离线下载」发出)另存到不随发版清空的 CACHE_OFFLINE。
 * - 静态资源(html/js/css/svg 等同源 GET):stale-while-revalidate。
 * - 页面导航请求离线时回退到预缓存的 /index.html(App Shell)。
 * - /audio/nce/、/audio/pronunc/、/audio/path/ 的 MP3:整文件缓存,按 Range 切片返回(见 handleAudio)。
 *
 * 升级方式:改动任何静态资源后把 SW_VERSION +1,
 * 新 SW activate 时会清掉旧版本的静态 / API 缓存;音频缓存单独定版本,发版不清空。
 */

var SW_VERSION = 'v69';
var CACHE_STATIC = 'nce-static-' + SW_VERSION;
var CACHE_API = 'nce-api-' + SW_VERSION;
// 音频缓存与 SW_VERSION 解耦:用户播过 / 离线下载的 MP3 可达几百 MB,不能每次发版都清空。
// MP3 只能通过 npm run import:official 更新,内容极少变化;真要让已缓存的音频整体失效,
// 把 AUDIO_CACHE_VERSION +1(activate 时会删掉旧的音频缓存),或给文件换名。
// (v27 及以前的音频缓存名是 'nce-audio-' + SW_VERSION,升级时按旧版本清理掉。)
var AUDIO_CACHE_VERSION = 'v1';
var CACHE_AUDIO = 'nce-audio-' + AUDIO_CACHE_VERSION;
// 用户主动「离线下载」的课程数据(/api/lesson 等):同样与 SW_VERSION 解耦,否则发一次版
// 下载过的课就打不开了(MP3 还在,课程页却进不去)。页面用 caches.match(url, { cacheName })
// 判断是否已离线,改名时同步改 public/app.js 的 OFFLINE_DATA_CACHE。
var CACHE_OFFLINE = 'nce-offline-v1';
var OFFLINE_HEADER = 'X-NCE-Offline';

// 核心壳:index.html 实际引用的全部脚本与样式
var PRECACHE_URLS = [
  '/',
  '/index.html',
  '/help.html',
  '/manifest.json',
  '/icon.svg',
  '/styles.css',
  '/themes.css',
  '/theme.js',
  '/profile.js',
  '/app.js',
  '/js/profile-store.js',
  '/js/pwa.js',
  '/js/offline-outbox.js',
  '/js/local-asr.js',
  '/js/feat-review.js',
  '/js/word-offline.js',
  '/js/answer-match.js',
  '/js/dialogue-offline.js',
  '/js/feat-dictionary.js',
  '/js/feat-vocab.js',
  '/js/feat-dictation.js',
  '/js/feat-transform.js',
  '/js/feat-dialogue.js',
  '/js/feat-stats.js',
  '/js/feat-plan.js',
  '/js/feat-words.js',
  '/js/vocabtest-ui.js',
  '/js/feat-listenvocab.js',
  '/js/feat-readvocab.js',
  '/js/feat-globalvocab.js',
  '/js/feat-vocabtrend.js',
  '/js/feat-backup.js',
  '/js/feat-sync.js',
  '/js/feat-exam.js',
  '/js/feat-comprehension.js',
  '/js/feat-ielts.js',
  '/js/ielts-plan-ui.js',
  '/js/ielts-vocab-ui.js',
  '/js/ielts-chart.js',
  '/js/ielts-writing-ui.js',
  '/js/ielts-speaking-ui.js',
  '/js/ielts-weakness-ui.js',
  '/js/ielts-history-ui.js',
  '/js/ielts-listening-ui.js',
  '/js/ielts-reading-ui.js',
  '/js/ielts-knowledge-ui.js',
  '/js/ielts-mock-ui.js',
  '/js/feat-level.js',
  '/js/global-search.js',
  '/js/path-player.js',
  '/js/path-story.js',
  '/js/path-index.js',
  '/js/feat-path.js',
  '/audio/pronunc-index.json',
  '/audio/official-segments.json',
  '/data/word-bundle.json',
  '/data/dialogue-bundle.json',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(CACHE_STATIC)
      .then(function (cache) {
        return cache.addAll(PRECACHE_URLS);
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys.map(function (key) {
            // 清理旧版本缓存(nce- 前缀但不是当前在用的):静态 / API 随 SW_VERSION 换代,
            // 音频只在 AUDIO_CACHE_VERSION 变化时换代,当前音频缓存保留
            var keep = [CACHE_STATIC, CACHE_API, CACHE_AUDIO, CACHE_OFFLINE];
            if (keep.indexOf(key) < 0 && key.indexOf('nce-') === 0) {
              return caches.delete(key);
            }
            return Promise.resolve(false);
          })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

// /api/:network-first,离线回退缓存;无缓存时返回 503 JSON
function apiCacheKey(request) {
  var u = new URL(request.url);
  return u.pathname + u.search;
}

// 写入本版本 API 缓存;离线下载的请求再另存一份到 CACHE_OFFLINE。
// 已离线下载过的 URL 在联网请求时顺手刷新,免得离线时读到旧数据。
function saveApiResponse(key, copy, offlineDownload) {
  return caches
    .open(CACHE_API)
    .then(function (apiCache) {
      return apiCache.put(key, copy).then(function () {
        return caches.open(CACHE_OFFLINE).then(function (offlineCache) {
          var wanted = offlineDownload
            ? Promise.resolve(true)
            : offlineCache.match(key).then(function (hit) {
                return !!hit;
              });
          return wanted.then(function (yes) {
            if (!yes) return null;
            return apiCache.match(key).then(function (fresh) {
              return fresh ? offlineCache.put(key, fresh) : null;
            });
          });
        });
      });
    })
    .catch(function (err) {
      console.warn('[sw] API 响应写入缓存失败:', key, err);
    });
}

// 先查本版本 API 缓存(较新),再查离线下载缓存
function matchApiCache(key) {
  return caches
    .open(CACHE_API)
    .then(function (c) {
      return c.match(key);
    })
    .then(function (hit) {
      if (hit) return hit;
      return caches.open(CACHE_OFFLINE).then(function (c) {
        return c.match(key);
      });
    });
}

function apiNetworkFirst(request) {
  var key = apiCacheKey(request);
  var offlineDownload = request.headers.get(OFFLINE_HEADER) === '1';
  return fetch(request).then(
    function (resp) {
      if (!resp || !resp.ok) return resp;
      var saved = saveApiResponse(key, resp.clone(), offlineDownload);
      // 离线下载要等缓存写完再返回:页面随后用 caches.match 核对是否已离线可用
      return offlineDownload
        ? saved.then(function () {
            return resp;
          })
        : resp;
    },
    function () {
      return matchApiCache(key).then(function (cached) {
        if (cached) return cached;
        return new Response(JSON.stringify({ error: '无法连接本机服务，且该数据尚无离线缓存' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      });
    }
  );
}

// 音频:整文件缓存 + 按 Range 切片(离线优先读已缓存的 mp3)
//
// 浏览器播放 <audio> / new Audio() 时每个请求都带 Range(如 bytes=0-),服务器回 206,
// 而 Cache API 不接受 206(cache.put 直接抛 TypeError),所以「边播边缓存」永远存不进去。
// 做法:
// 1. 缓存未命中时,不带 Range 把整个文件取回(200 全量),以 URL 路径为 key 写入 CACHE_AUDIO;
// 2. 回复媒体元素时,原请求带 Range 就从缓存的 Blob 里切出对应字节,构造 206
//    (Content-Range / Accept-Ranges / Content-Length / Content-Type)。Chrome 接受 200,
//    但 Safari / iOS 播媒体必须拿到 206,所以统一切片;
// 3. 同一文件的并发请求(媒体元素会连发 bytes=0- 和 bytes=N-)共用一次整文件下载。
// 权衡:第一次播放要等整文件下载完才开始(本机 1–2MB 可忽略,远程部署多等几百毫秒);
// Blob 在 Chrome 里由磁盘支撑,slice 不会把几 MB 的文件整个复制到内存。
//
// Git LFS 未拉取时 MP3 只是 ~130B 的文本指针(以 "version https://git-lfs" 开头),
// 而 express.static 仍按扩展名回 Content-Type: audio/mpeg。所以按内容识别:
// 类型不是音频,或文件头是 LFS 指针,都不缓存(否则 play() 永远失败)。
// 不按大小判断:最小的真人发音文件只有 8,334B,任何字节阈值都容易误伤。
var LFS_POINTER_PREFIX = 'version https://git-lfs';
var audioInflight = {}; // 路径 → 进行中的整文件下载 Promise

function isAudioPath(pathname) {
  return ['/audio/pronunc/', '/audio/nce/', '/audio/path/'].some(function (dir) {
    return pathname.indexOf(dir) === 0;
  });
}

// 类型要求 audio/*;application/octet-stream 也放行(部分静态托管对 mp3 不给具体类型),
// 由文件头检查兜底。没有类型头时只看文件头。
function isAudioContentType(type) {
  if (!type) return true;
  var t = type.toLowerCase();
  return t.indexOf('audio/') === 0 || t.indexOf('application/octet-stream') === 0;
}

// resolve 为 true 表示是可播放的音频内容(不是 LFS 指针、不是 HTML / JSON 错误页)
function audioBlobUsable(blob, type) {
  if (!blob || !blob.size || !isAudioContentType(type)) return Promise.resolve(false);
  return new Response(blob.slice(0, LFS_POINTER_PREFIX.length)).text().then(function (head) {
    return head !== LFS_POINTER_PREFIX;
  });
}

// 解析单段 Range。返回 { start, end };语法不支持(多段等)返回 null(按规范可忽略 Range 回 200);
// 范围越界返回 false(回 416)
function parseRange(header, size) {
  var m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  var start;
  var end;
  if (m[1] === '') {
    // 后缀形式 bytes=-N:最后 N 个字节
    var n = Number(m[2]);
    if (n === 0) return false;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    // 末尾小于起点(如 bytes=5-2)在语法上无效:按 RFC 7233 忽略 Range、回 200 全量,而不是 416
    if (m[2] !== '' && Number(m[2]) < start) return null;
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size) return false; // 起点越界才是真正的「范围无法满足」
  return { start: start, end: end };
}

function respondFromBlob(blob, contentType, rangeHeader) {
  var size = blob.size;
  var headers = { 'Content-Type': contentType || 'audio/mpeg', 'Accept-Ranges': 'bytes' };
  var range = rangeHeader ? parseRange(rangeHeader, size) : null;
  if (range === false) {
    headers['Content-Range'] = 'bytes */' + size;
    return new Response(null, { status: 416, statusText: 'Range Not Satisfiable', headers: headers });
  }
  if (!range) {
    headers['Content-Length'] = String(size);
    return new Response(blob, { status: 200, headers: headers });
  }
  headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + size;
  headers['Content-Length'] = String(range.end - range.start + 1);
  return new Response(blob.slice(range.start, range.end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: headers,
  });
}

// 不能缓存的响应(404、LFS 指针等)原样转给页面,让媒体元素报错、页面据此提示。
// 并发等待者各自需要一个新的 Response,所以存成工厂函数。
// 200 但内容不是音频时加 X-NCE-Audio-Error: not-audio,页面诊断时据此提示执行 git lfs pull。
// 原样透传(非音频 / 非 200)时 blob 已是解码后的内容:去掉描述原始传输编码和长度的头,按 blob 重新给长度
var PASSTHROUGH_DROP_HEADERS = { 'content-encoding': true, 'content-length': true, 'transfer-encoding': true };
function passthroughFactory(resp, blob) {
  var headers = {};
  resp.headers.forEach(function (v, k) {
    if (!PASSTHROUGH_DROP_HEADERS[k.toLowerCase()]) headers[k] = v;
  });
  if (blob && typeof blob.size === 'number') headers['Content-Length'] = String(blob.size);
  if (resp.status === 200) headers['X-NCE-Audio-Error'] = 'not-audio';
  var nullBody = [204, 205, 304].indexOf(resp.status) >= 0;
  return function () {
    return new Response(nullBody ? null : blob, { status: resp.status, statusText: resp.statusText, headers: headers });
  };
}

// 不带 Range 取整个文件并写入缓存。resolve 为 { blob, type }(可用音频)或 { passthrough }(不可缓存)。
// 等 cache.put 完成后才 resolve:页面「离线下载」拿到响应时缓存已写好,可立即用 caches.match 核对。
function loadFullAudio(cache, key) {
  if (audioInflight[key]) return audioInflight[key];
  var p = fetch(key, { credentials: 'same-origin' })
    .then(function (resp) {
      return resp.blob().then(function (blob) {
        var rawType = resp.headers.get('content-type');
        var type = rawType || 'audio/mpeg';
        var usable = resp.status === 200 ? audioBlobUsable(blob, rawType) : Promise.resolve(false);
        return usable.then(function (ok) {
          if (!ok) return { passthrough: passthroughFactory(resp, blob) };
          return cacheFullAudio(cache, key, resp, blob, type);
        });
      });
    })
    .then(
      function (v) {
        delete audioInflight[key];
        return v;
      },
      function (err) {
        delete audioInflight[key];
        throw err;
      }
    );
  audioInflight[key] = p;
  return p;
}

// 以 200 全量写入音频缓存;写失败只告警,本次仍用内存里的 Blob 回复
function cacheFullAudio(cache, key, resp, blob, type) {
  var headers = { 'Content-Type': type, 'Content-Length': String(blob.size), 'Accept-Ranges': 'bytes' };
  var lastModified = resp.headers.get('last-modified');
  if (lastModified) headers['Last-Modified'] = lastModified;
  return cache
    .put(key, new Response(blob, { status: 200, headers: headers }))
    .catch(function (err) {
      // 写缓存失败(多为存储空间不足)不影响本次播放,但要留痕,否则离线时才发现没存上
      console.warn('[sw] 音频写入缓存失败,本次照常播放但不会离线可用:', key, err);
    })
    .then(function () {
      return { blob: blob, type: type };
    });
}

function handleAudio(request, url) {
  var key = url.pathname; // 以路径为 key,忽略 Range 等请求头与查询串
  var rangeHeader = request.headers.get('range');
  return caches
    .open(CACHE_AUDIO)
    .then(function (cache) {
      return cache.match(key).then(function (cached) {
        if (!cached) return loadFullAudio(cache, key);
        var rawType = cached.headers.get('content-type');
        return cached.blob().then(function (blob) {
          return audioBlobUsable(blob, rawType).then(function (ok) {
            if (ok) return { blob: blob, type: rawType || 'audio/mpeg' };
            // 旧版本可能缓存过指针文件:删掉重取
            return cache.delete(key).then(function () {
              return loadFullAudio(cache, key);
            });
          });
        });
      });
    })
    .then(function (full) {
      if (full.passthrough) return full.passthrough();
      return respondFromBlob(full.blob, full.type, rangeHeader);
    })
    .catch(function (err) {
      // 网络不通(离线 / 本机服务停了)且无缓存。带上原因头,页面诊断时可据此区分
      console.warn('[sw] 音频不可用(未缓存且网络失败):', key, err && err.message);
      return new Response('', {
        status: 503,
        statusText: 'Audio Unavailable',
        headers: { 'X-NCE-Audio-Error': 'network' },
      });
    });
}

// 静态资源:stale-while-revalidate(先回缓存,后台更新)
function staleWhileRevalidate(request) {
  return caches.open(CACHE_STATIC).then(function (cache) {
    return cache.match(request).then(function (cached) {
      var network = fetch(request)
        .then(function (resp) {
          if (resp && resp.ok) cache.put(request, resp.clone());
          return resp;
        })
        .catch(function (err) {
          if (cached) return cached;
          throw err;
        });
      return cached || network;
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;

  // 非 GET(判分 POST、状态同步等)一律不拦截、不缓存
  if (request.method !== 'GET') return;

  var url = new URL(request.url);
  // 跨域请求不处理
  if (url.origin !== self.location.origin) return;

  // 真人发音 / 原声课文音频:整文件缓存,按 Range 切片
  if (isAudioPath(url.pathname)) {
    event.respondWith(handleAudio(request, url));
    return;
  }

  // 两台设备同步:登录码、设备状态都是实时的,不拦截、不缓存
  if (url.pathname.indexOf('/api/sync/') === 0) return;

  // API:network-first
  if (url.pathname.indexOf('/api/') === 0) {
    event.respondWith(apiNetworkFirst(request));
    return;
  }

  // 页面导航:SWR,彻底失败时回退 App Shell
  if (request.mode === 'navigate') {
    event.respondWith(
      staleWhileRevalidate(request).catch(function () {
        return caches.match('/index.html');
      })
    );
    return;
  }

  // 其余静态资源:SWR
  event.respondWith(staleWhileRevalidate(request));
});

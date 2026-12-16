'use strict';
// iOS WKWebView 能力探测：结果显示在页面上，同时通过 webkit.messageHandlers 回传原生写入沙盒文件
(function () {
  const results = [];
  const native = window.__NATIVE__ || {};
  const table = document.getElementById('results');
  const ICON = { ok: '✅', warn: '⚠️', fail: '❌', info: 'ℹ️' };
  const startedAt = performance.now();

  function post(message) {
    try {
      window.webkit.messageHandlers.spike.postMessage(message);
    } catch (error) {
      console.warn('postMessage failed', error);
    }
  }

  function record(id, status, detail, data) {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
    results.push({ id, status, detail: text, data: data === undefined ? null : data });
    const row = document.createElement('tr');
    row.className = status;
    row.innerHTML = '<td class="s"></td><td class="id"></td><td></td>';
    row.children[0].textContent = ICON[status] || status;
    row.children[1].textContent = id;
    row.children[2].textContent = text;
    table.appendChild(row);
    post({ type: 'result', id, status, detail: text });
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout ' + ms + 'ms: ' + label)), ms)),
    ]);
  }
  function once(target, eventName, ms) {
    return withTimeout(
      new Promise((resolve, reject) => {
        target.addEventListener(eventName, resolve, { once: true });
        target.addEventListener('error', () => reject(target.error || new Error('error event')), { once: true });
      }),
      ms,
      eventName,
    );
  }
  function errorText(error) {
    if (!error) return String(error);
    const name = error.name || error.constructor?.name || '';
    const message = error.message || error.error || String(error);
    return (name ? name + ': ' : '') + message + (error.code !== undefined ? ' (code ' + error.code + ')' : '');
  }
  function handlerLog() {
    return window.webkit.messageHandlers.spikeReply.postMessage({ cmd: 'handlerLog' });
  }
  const nativeEvents = {};
  window.__onNative = (eventName, payload) => {
    (nativeEvents[eventName] = nativeEvents[eventName] || []).push(payload);
  };

  async function run(name, fn) {
    const t0 = performance.now();
    try {
      await fn();
    } catch (error) {
      record(name, 'fail', 'uncaught: ' + errorText(error));
    }
    post({ type: 'log', message: name + ' took ' + Math.round(performance.now() - t0) + 'ms' });
  }

  // ---------- 1. 环境 ----------
  async function testEnv() {
    document.getElementById('meta').textContent =
      location.href + ' | run ' + native.launchCount + ' | blockNetwork=' + native.blockNetwork;
    record('env.location', 'info', location.href + ' origin=' + location.origin);
    record('env.isSecureContext', window.isSecureContext ? 'ok' : 'warn', String(window.isSecureContext));
    record('env.userAgent', 'info', navigator.userAgent);
    record('env.native', 'info', native);
    record(
      'env.crypto',
      window.crypto && crypto.subtle && crypto.randomUUID ? 'ok' : 'warn',
      'subtle=' + !!(window.crypto && crypto.subtle) + ' randomUUID=' + !!(window.crypto && crypto.randomUUID),
    );
    record('env.navigator.onLine', 'info', String(navigator.onLine));
  }

  // ---------- 2. 存储持久化 ----------
  function idbOpen() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('spike-db', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('blocked'));
    });
  }
  function idbRequest(db, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const request = fn(tx.objectStore('kv'));
      let value;
      request.onsuccess = () => {
        value = request.result;
      };
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('abort'));
    });
  }

  async function testStorage() {
    const run = native.launchCount;
    // localStorage
    const previousRun = localStorage.getItem('spike.lastRun');
    const previousCounter = parseInt(localStorage.getItem('spike.counter') || '0', 10);
    localStorage.setItem('spike.lastRun', String(run));
    localStorage.setItem('spike.counter', String(previousCounter + 1));
    const readBack = localStorage.getItem('spike.lastRun') === String(run);
    let lsStatus;
    let lsDetail = 'run=' + run + ' prevLastRun=' + previousRun + ' counterAfter=' + (previousCounter + 1) + ' readBack=' + readBack;
    if (!readBack) lsStatus = 'fail';
    else if (run <= 1) lsStatus = 'info';
    else if (previousRun === null) {
      lsStatus = 'fail';
      lsDetail += ' （重启后数据丢失）';
    } else {
      lsStatus = 'ok';
      lsDetail += ' （重启后仍在）';
    }
    record('storage.localStorage', lsStatus, lsDetail);

    // IndexedDB（顺带写 1MB 负载，看配额/大值写入是否正常）
    if (!window.indexedDB) {
      record('storage.indexedDB', 'fail', 'indexedDB missing');
      return;
    }
    const db = await withTimeout(idbOpen(), 5000, 'idb open');
    const previous = await idbRequest(db, 'readonly', (store) => store.get('state'));
    const payload = 'x'.repeat(1024 * 1024);
    await idbRequest(db, 'readwrite', (store) =>
      store.put({ lastRun: run, counter: ((previous && previous.counter) || 0) + 1, payload, at: Date.now() }, 'state'),
    );
    const after = await idbRequest(db, 'readonly', (store) => store.get('state'));
    db.close();
    const prevRun = previous ? previous.lastRun : null;
    let idbStatus;
    let idbDetail =
      'run=' + run + ' prevLastRun=' + prevRun + ' counterAfter=' + (after && after.counter) + ' payloadBytes=' + (after && after.payload.length);
    if (!after || after.lastRun !== run) idbStatus = 'fail';
    else if (run <= 1) idbStatus = 'info';
    else if (prevRun === null) {
      idbStatus = 'fail';
      idbDetail += ' （重启后数据丢失）';
    } else {
      idbStatus = 'ok';
      idbDetail += ' （重启后仍在）';
    }
    record('storage.indexedDB', idbStatus, idbDetail);
  }

  // ---------- 3. fetch 本地 JSON ----------
  async function testFetchLocal() {
    let t0 = performance.now();
    let response = await fetch('/data/lessons.json');
    let json = await response.json();
    record(
      'fetch.relative /data/lessons.json',
      response.ok ? 'ok' : 'fail',
      'status=' + response.status + ' type=' + response.headers.get('content-type') + ' len=' + response.headers.get('content-length') +
        ' items=' + (Array.isArray(json) ? json.length : Object.keys(json).length) + ' ' + Math.round(performance.now() - t0) + 'ms',
    );

    t0 = performance.now();
    response = await fetch('app://localhost/data/global-vocab.json');
    const text = await response.text();
    json = JSON.parse(text);
    record(
      'fetch.absolute app://localhost/data/global-vocab.json',
      response.ok ? 'ok' : 'fail',
      'status=' + response.status + ' bytes=' + text.length + ' keys=' + Object.keys(json).length + ' ' + Math.round(performance.now() - t0) + 'ms',
    );

    response = await fetch('/data/not-exist.json');
    const body = await response.text();
    record('fetch.404', response.status === 404 ? 'ok' : 'warn', 'status=' + response.status + ' body=' + body);

    // JS 主动带 Range 头
    response = await fetch('/audio/nce/b1-l001.mp3', { headers: { Range: 'bytes=100-199' } });
    const buffer = await response.arrayBuffer();
    record(
      'fetch.Range header from JS',
      response.status === 206 && buffer.byteLength === 100 ? 'ok' : 'warn',
      'status=' + response.status + ' content-range=' + response.headers.get('content-range') + ' accept-ranges=' +
        response.headers.get('accept-ranges') + ' bytes=' + buffer.byteLength,
    );

    // XHR 也走 scheme handler
    const xhrResult = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/data/lessons.json');
      xhr.onload = () => resolve('status=' + xhr.status + ' len=' + xhr.responseText.length);
      xhr.onerror = () => resolve('error');
      xhr.send();
    });
    record('fetch.XMLHttpRequest', xhrResult.startsWith('status=200') ? 'ok' : 'fail', xhrResult);
  }

  // ---------- 4. /api/* 是否被 scheme handler 拦截 ----------
  async function testApi() {
    let response = await fetch('/api/progress?profile=default');
    let json = await response.json();
    record('api.GET /api/progress', json.intercepted ? 'ok' : 'fail', 'status=' + response.status + ' ' + JSON.stringify({ method: json.method, path: json.path, query: json.query }));

    const smallBody = JSON.stringify({ hello: 'world', n: 42 });
    response = await fetch('/api/echo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: smallBody });
    json = await response.json();
    record(
      'api.POST JSON body (small)',
      json.body === smallBody ? 'ok' : 'fail',
      'bodySource=' + json.bodySource + ' bodyLength=' + json.bodyLength + ' echoMatches=' + (json.body === smallBody),
    );

    const bigBody = JSON.stringify({ data: 'y'.repeat(200 * 1024) });
    response = await fetch('/api/echo-big', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bigBody });
    json = await response.json();
    record(
      'api.POST JSON body (200KB)',
      json.bodyLength === bigBody.length ? 'ok' : 'fail',
      'bodySource=' + json.bodySource + ' bodyLength=' + json.bodyLength + ' expected=' + bigBody.length,
    );

    response = await fetch('/api/ui-state', { method: 'PUT', body: 'plain text body' });
    json = await response.json();
    record('api.PUT text body', json.body === 'plain text body' ? 'ok' : 'fail', 'method=' + json.method + ' bodySource=' + json.bodySource + ' body=' + json.body);

    const blobBody = new Blob([new Uint8Array([1, 2, 3, 4, 5])]);
    response = await fetch('/api/blob', { method: 'POST', body: blobBody });
    json = await response.json();
    record('api.POST Blob body', json.bodyLength === 5 ? 'ok' : 'warn', 'bodySource=' + json.bodySource + ' bodyLength=' + json.bodyLength);

    // 其它 body 类型：决定以后「原生实现 API」时前端要怎么序列化请求体
    const bodyCases = [
      ['ArrayBuffer', () => new Uint8Array([1, 2, 3, 4, 5]).buffer, 5],
      ['Uint8Array', () => new Uint8Array([1, 2, 3, 4, 5]), 5],
      ['URLSearchParams', () => new URLSearchParams({ a: '1', b: 'two' }), 'a=1&b=two'.length],
      ['FormData(text)', () => { const form = new FormData(); form.append('k', 'v'); return form; }, -1],
      ['FormData(file)', () => { const form = new FormData(); form.append('f', new Blob(['abc']), 'a.txt'); return form; }, -1],
      ['File', () => new File(['{"x":1}'], 'backup.json', { type: 'application/json' }), 7],
    ];
    for (const [label, makeBody, expected] of bodyCases) {
      try {
        response = await fetch('/api/body-' + label, { method: 'POST', body: makeBody() });
        json = await response.json();
        const ok = expected === -1 ? json.bodyLength > 0 : json.bodyLength === expected;
        record('api.POST ' + label + ' body', ok ? 'ok' : 'warn', 'bodySource=' + json.bodySource + ' bodyLength=' + json.bodyLength + ' contentType=' + json.contentType);
      } catch (error) {
        record('api.POST ' + label + ' body', 'fail', errorText(error));
      }
    }
  }

  // ---------- 5. <audio> 原声：播放 / seek / Range ----------
  async function testAudio() {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'auto';
    audio.src = '/audio/nce/b1-l001.mp3';
    document.body.appendChild(audio);
    const events = [];
    ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'seeking', 'seeked', 'waiting', 'stalled', 'error', 'ended'].forEach((name) =>
      audio.addEventListener(name, () => events.push(name + '@' + audio.currentTime.toFixed(2))),
    );
    try {
      await once(audio, 'loadedmetadata', 8000);
    } catch (error) {
      record('audio.load', 'fail', errorText(error) + ' mediaError=' + (audio.error && audio.error.code) + ' events=' + events.join(','));
      return;
    }
    record('audio.load', 'ok', 'duration=' + audio.duration.toFixed(2) + 's');

    try {
      await audio.play();
    } catch (error) {
      record('audio.play', 'fail', errorText(error));
      return;
    }
    await sleep(1500);
    const t1 = audio.currentTime;
    record('audio.play', t1 > 0.3 ? 'ok' : 'fail', 'currentTime after 1.5s=' + t1.toFixed(2) + ' paused=' + audio.paused);

    audio.currentTime = 20;
    try {
      await once(audio, 'seeked', 5000);
    } catch (error) {
      record('audio.seek 20s', 'fail', errorText(error));
    }
    const t2 = audio.currentTime;
    await sleep(1500);
    const t3 = audio.currentTime;
    record(
      'audio.seek 20s',
      t2 >= 19.5 && t3 > t2 + 0.5 ? 'ok' : 'fail',
      'afterSeek=' + t2.toFixed(2) + ' after1.5s=' + t3.toFixed(2) + ' paused=' + audio.paused,
    );

    // 拖到末尾附近，确认 ended
    audio.currentTime = Math.max(0, audio.duration - 1);
    try {
      await once(audio, 'ended', 5000);
      record('audio.ended near end', 'ok', 'ended fired');
    } catch (error) {
      record('audio.ended near end', 'warn', errorText(error));
    }
    audio.pause();

    const log = await handlerLog();
    const audioRequests = log.filter((entry) => entry.path === '/audio/nce/b1-l001.mp3' && entry.event === undefined && entry.method !== undefined);
    const mediaRequests = audioRequests.filter((entry) => !(entry.range === 'bytes=100-199')); // 去掉 JS 主动发的那次
    const ranged = mediaRequests.filter((entry) => entry.range);
    record(
      'audio.Range reached handler',
      ranged.length > 0 && ranged.every((entry) => entry.status === 206) ? 'ok' : 'warn',
      mediaRequests.length + ' media requests: ' + mediaRequests.map((entry) => (entry.range || '(none)') + '→' + entry.status + '/' + entry.bytes + 'B').join('; '),
    );
    record('audio.events', 'info', events.join(', '));
  }

  // ---------- 6. 单词真人发音：同一元素切换 src 连播 ----------
  async function testPronunciation() {
    const audio = new Audio();
    const words = ['abroad', 'accept', 'accident'];
    const outcomes = [];
    for (const word of words) {
      audio.src = '/audio/pronunc/' + word + '.mp3';
      try {
        await audio.play();
        await once(audio, 'ended', 6000);
        outcomes.push(word + ':ended(' + audio.duration.toFixed(2) + 's)');
      } catch (error) {
        outcomes.push(word + ':' + errorText(error));
      }
    }
    record('audio.pronunc sequential', outcomes.every((text) => text.includes('ended')) ? 'ok' : 'fail', outcomes.join(' '));
  }

  // ---------- 7. speechSynthesis ----------
  async function testSpeechSynthesis() {
    if (!('speechSynthesis' in window)) {
      record('tts.exists', 'fail', 'speechSynthesis missing');
      return;
    }
    let voices = speechSynthesis.getVoices();
    if (!voices.length) {
      await withTimeout(new Promise((resolve) => speechSynthesis.addEventListener('voiceschanged', resolve, { once: true })), 4000, 'voiceschanged').catch(() => {});
      voices = speechSynthesis.getVoices();
    }
    const english = voices.filter((voice) => /^en/i.test(voice.lang));
    const remote = voices.filter((voice) => !voice.localService);
    record('tts.voices', english.length ? 'ok' : 'fail', 'total=' + voices.length + ' english=' + english.length + ' nonLocal=' + remote.length);
    record(
      'tts.english voices',
      'info',
      english.map((voice) => voice.name + '|' + voice.lang + '|local=' + voice.localService + (voice.default ? '|default' : '') + '|' + voice.voiceURI).join('; '),
      english.map((voice) => ({ name: voice.name, lang: voice.lang, localService: voice.localService, default: voice.default, voiceURI: voice.voiceURI })),
    );

    const utterance = new SpeechSynthesisUtterance('Hello! This is an offline speech test on iPhone.');
    utterance.lang = 'en-US';
    const usVoice = english.find((voice) => voice.lang === 'en-US') || english[0];
    if (usVoice) utterance.voice = usVoice;
    const t0 = performance.now();
    const events = [];
    const finished = new Promise((resolve) => {
      utterance.onstart = () => events.push('start@' + Math.round(performance.now() - t0) + 'ms');
      utterance.onend = () => {
        events.push('end@' + Math.round(performance.now() - t0) + 'ms');
        resolve('end');
      };
      utterance.onerror = (event) => {
        events.push('error:' + event.error);
        resolve('error');
      };
    });
    speechSynthesis.speak(utterance);
    const outcome = await withTimeout(finished, 15000, 'tts end').catch((error) => errorText(error));
    record(
      'tts.speak',
      outcome === 'end' && events.some((event) => event.startsWith('start')) ? 'ok' : 'fail',
      'voice=' + (usVoice ? usVoice.name : 'default') + ' outcome=' + outcome + ' events=' + events.join(','),
    );
  }

  // ---------- 8. SpeechRecognition ----------
  async function testSpeechRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    record(
      'asr.exists',
      SR ? 'ok' : 'fail',
      'SpeechRecognition=' + typeof window.SpeechRecognition + ' webkitSpeechRecognition=' + typeof window.webkitSpeechRecognition +
        ' available()=' + typeof (SR && SR.available) + ' SpeechRecognitionPhrase=' + typeof window.SpeechRecognitionPhrase,
    );
    if (!SR) return;
    const recognition = new SR();
    recognition.lang = 'en-US';
    recognition.interimResults = true;
    recognition.continuous = false;
    const events = [];
    const t0 = performance.now();
    const stamp = (name) => events.push(name + '@' + Math.round(performance.now() - t0) + 'ms');
    const settled = new Promise((resolve) => {
      ['start', 'audiostart', 'soundstart', 'speechstart', 'audioend', 'nomatch'].forEach((name) => recognition.addEventListener(name, () => stamp(name)));
      recognition.onresult = (event) => stamp('result:' + (event.results[0] && event.results[0][0] && event.results[0][0].transcript));
      recognition.onerror = (event) => {
        stamp('error:' + event.error + (event.message ? '(' + event.message + ')' : ''));
      };
      recognition.onend = () => {
        stamp('end');
        resolve('end');
      };
    });
    try {
      recognition.start();
    } catch (error) {
      record('asr.start', 'fail', 'start() threw ' + errorText(error));
      return;
    }
    const outcome = await withTimeout(settled, 8000, 'asr end').catch((error) => errorText(error));
    if (outcome !== 'end') {
      try {
        recognition.abort();
      } catch (error) {
        /* 记录在 events 里即可 */
      }
    }
    const hasError = events.find((event) => event.startsWith('error:'));
    const started = events.some((event) => event.startsWith('start'));
    record('asr.start', started && !hasError ? 'ok' : started ? 'warn' : 'fail', 'outcome=' + outcome + ' events=' + events.join(', '));
  }

  // ---------- 9. getUserMedia / MediaRecorder ----------
  async function testMicrophone() {
    const hasGUM = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    const hasMR = typeof window.MediaRecorder === 'function';
    const types = hasMR
      ? ['audio/mp4', 'audio/webm', 'audio/webm;codecs=opus', 'audio/aac'].map((type) => type + '=' + MediaRecorder.isTypeSupported(type)).join(' ')
      : '';
    record('mic.api exists', hasGUM && hasMR ? 'ok' : 'fail', 'getUserMedia=' + hasGUM + ' MediaRecorder=' + hasMR + ' ' + types);
    if (!hasGUM) return;
    let stream;
    try {
      stream = await withTimeout(navigator.mediaDevices.getUserMedia({ audio: true }), 10000, 'getUserMedia');
    } catch (error) {
      record('mic.getUserMedia', 'fail', errorText(error));
      return;
    }
    const track = stream.getAudioTracks()[0];
    record('mic.getUserMedia', 'ok', 'track=' + (track && track.label) + ' readyState=' + (track && track.readyState));
    if (hasMR) {
      try {
        const recorder = new MediaRecorder(stream);
        const chunks = [];
        recorder.ondataavailable = (event) => event.data && event.data.size && chunks.push(event.data);
        const stopped = new Promise((resolve) => (recorder.onstop = resolve));
        recorder.start();
        await sleep(2000);
        recorder.stop();
        await withTimeout(stopped, 5000, 'recorder stop');
        const blob = new Blob(chunks, { type: recorder.mimeType });
        // 录音回放（blob: URL）
        const playback = new Audio(URL.createObjectURL(blob));
        let playable = 'unknown';
        try {
          await once(playback, 'loadedmetadata', 5000);
          playable = 'duration=' + playback.duration;
        } catch (error) {
          playable = 'blob playback ' + errorText(error);
        }
        record('mic.MediaRecorder', blob.size > 0 ? 'ok' : 'warn', 'mimeType=' + recorder.mimeType + ' bytes=' + blob.size + ' ' + playable);
      } catch (error) {
        record('mic.MediaRecorder', 'fail', errorText(error));
      }
    }
    stream.getTracks().forEach((item) => item.stop());
  }

  // ---------- 10. 其它 PWA / 存储 API ----------
  async function testMiscApis() {
    // Service Worker
    if (!('serviceWorker' in navigator)) {
      record('sw.serviceWorker', 'info', "'serviceWorker' in navigator = false（自定义 scheme 下不可用，符合预期）");
    } else {
      try {
        const registration = await withTimeout(navigator.serviceWorker.register('/sw.js'), 4000, 'sw register');
        record('sw.serviceWorker', 'warn', 'register succeeded?! scope=' + registration.scope);
      } catch (error) {
        record('sw.serviceWorker', 'info', 'navigator.serviceWorker 存在但 register 失败（符合预期）: ' + errorText(error));
      }
    }

    // Web Locks
    if (navigator.locks && navigator.locks.request) {
      const value = await navigator.locks.request('spike-lock', async () => 42);
      record('api.navigator.locks', value === 42 ? 'ok' : 'warn', 'request returned ' + value);
    } else {
      record('api.navigator.locks', 'fail', 'missing');
    }

    // StorageManager
    if (navigator.storage) {
      const parts = [];
      if (navigator.storage.persist) {
        try {
          parts.push('persist()=' + (await withTimeout(navigator.storage.persist(), 3000, 'persist')));
        } catch (error) {
          parts.push('persist() ' + errorText(error));
        }
      } else parts.push('persist missing');
      if (navigator.storage.persisted) parts.push('persisted()=' + (await navigator.storage.persisted().catch(errorText)));
      if (navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate().catch(() => null);
        if (estimate) parts.push('quota=' + Math.round(estimate.quota / 1048576) + 'MB usage=' + Math.round(estimate.usage / 1024) + 'KB');
      }
      record('api.navigator.storage', navigator.storage.persist ? 'ok' : 'warn', parts.join(' '));
    } else {
      record('api.navigator.storage', 'fail', 'navigator.storage missing');
    }

    // Cache API
    if ('caches' in window) {
      try {
        const cache = await caches.open('spike-cache');
        await cache.put('/spike-cache-test', new Response('cached!'));
        const hit = await cache.match('/spike-cache-test');
        record('api.caches', hit ? 'ok' : 'warn', 'open/put/match ' + (hit ? await hit.text() : 'miss'));
      } catch (error) {
        record('api.caches', 'warn', "'caches' 存在但使用失败: " + errorText(error));
      }
    } else {
      record('api.caches', 'info', "'caches' in window = false");
    }

    record(
      'api.misc',
      'info',
      'Notification=' + ('Notification' in window ? Notification.permission : 'missing') + ' clipboard.writeText=' +
        !!(navigator.clipboard && navigator.clipboard.writeText) + ' share=' + !!navigator.share + ' AudioContext=' +
        !!(window.AudioContext || window.webkitAudioContext) + ' BroadcastChannel=' + !!window.BroadcastChannel + ' wakeLock=' + !!navigator.wakeLock,
    );
  }

  // ---------- 11. <a download> 导出（对应「导出备份」）----------
  async function testDownload() {
    const blob = new Blob([JSON.stringify({ spike: true, at: Date.now() })], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'spike-backup.json';
    document.body.appendChild(link);
    link.click();
    for (let i = 0; i < 20 && !nativeEvents.download; i++) await sleep(200);
    const event = nativeEvents.download && nativeEvents.download[0];
    record('api.<a download> blob', event && event.ok ? 'ok' : 'warn', event ? JSON.stringify(event) : '4s 内原生未收到下载（需 WKDownloadDelegate）');
  }

  // ---------- 12. 外网请求核查 ----------
  async function testNoNetwork() {
    const entries = performance.getEntriesByType('resource').map((entry) => entry.name);
    const external = entries.filter((name) => /^https?:/i.test(name));
    record(
      'net.resource timing',
      external.length ? 'fail' : entries.length ? 'ok' : 'info',
      entries.length + ' resources, external http(s)=' + external.length + (external.length ? ' ' + external.join(' ') : '') + ' | schemes=' +
        [...new Set(entries.map((name) => name.split(':')[0]))].join(','),
    );
    const log = await handlerLog();
    record('net.handler log', 'info', 'scheme handler 处理 ' + log.filter((entry) => entry.method).length + ' 个请求，' + log.filter((entry) => entry.event === 'stop').length + ' 个被取消（stop）');
  }

  async function main() {
    await run('env', testEnv);
    await run('storage', testStorage);
    await run('fetchLocal', testFetchLocal);
    await run('api', testApi);
    await run('audio', testAudio);
    await run('pronunc', testPronunciation);
    await run('tts', testSpeechSynthesis);
    await run('asr', testSpeechRecognition);
    await run('mic', testMicrophone);
    await run('misc', testMiscApis);
    await run('download', testDownload);
    await run('net', testNoNetwork);
    const elapsed = Math.round(performance.now() - startedAt);
    document.getElementById('state').textContent = 'done in ' + elapsed + 'ms';
    post({ type: 'done', launchCount: native.launchCount, elapsedMs: elapsed, results });
  }

  main();
})();

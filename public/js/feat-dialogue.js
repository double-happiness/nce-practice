// 情景对话练习 —— 按场景分类的角色扮演式口语输入训练
'use strict';

(function () {
  if (!window.NCE || !NCE.registerFeature) {
    console.error('[dialogue] NCE 未就绪，模块未加载');
    return;
  }

  function injectStyle() {
    if (document.getElementById('dlg-style')) return;
    var css =
      '.dlg-wrap{max-width:960px;margin:0 auto}' +
      '.dlg-hist{background:#f4f7ff;border:1px solid #dbe4ff;border-radius:10px;padding:10px 14px;margin-bottom:16px;font-size:14px;color:#334}' +
      '.dlg-hist b{color:#2b57d6}' +
      '.dlg-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 0}' +
      '.dlg-chips{display:flex;gap:8px;flex-wrap:wrap}' +
      '.dlg-chip{padding:7px 14px;border:1px solid #cfd6e6;border-radius:999px;background:#fff;cursor:pointer;font-size:14px;color:#223}' +
      '.dlg-chip.active{background:#2b57d6;border-color:#2b57d6;color:#fff}' +
      '.dlg-btn{padding:9px 16px;border:1px solid #cfd6e6;border-radius:8px;background:#fff;cursor:pointer;font-size:15px;color:#223}' +
      '.dlg-btn:hover{background:#f0f3fb}' +
      '.dlg-btn.primary{background:#2b57d6;border-color:#2b57d6;color:#fff}' +
      '.dlg-btn.primary:hover{background:#2149bd}' +
      '.dlg-btn:disabled{opacity:.5;cursor:not-allowed}' +
      '.dlg-btn.mini{padding:5px 10px;font-size:13px}' +
      '.dlg-card{background:#fff;border:1px solid #e5e9f2;border-radius:12px;padding:18px;margin-top:12px;box-shadow:0 1px 3px rgba(0,0,0,.04)}' +
      '.dlg-scene{background:#fffaf0;border:1px solid #f4e6c8;border-radius:10px;padding:12px 14px;font-size:14px;color:#654;margin-bottom:14px}' +
      '.dlg-list{display:grid;gap:10px;margin-top:10px}' +
      '.dlg-item{border:1px solid #e5e9f2;border-radius:10px;padding:12px 14px;cursor:pointer;background:#fff;transition:background .15s}' +
      '.dlg-item:hover{background:#f6f8fc;border-color:#cfd6e6}' +
      '.dlg-item .t{font-size:16px;font-weight:600;color:#123}' +
      '.dlg-item .s{font-size:13px;color:#889;margin-top:4px}' +
      '.dlg-item .m{font-size:12px;color:#aab;margin-top:6px}' +
      '.dlg-progress{font-size:14px;color:#667;margin-bottom:10px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}' +
      '.dlg-chat{display:flex;flex-direction:column;gap:10px;margin:14px 0;max-height:340px;overflow-y:auto;padding:4px}' +
      '.dlg-bubble .say{display:flex;align-items:baseline;gap:6px}.dlg-bubble .say .spk{flex:none}' +
      '.dlg-bubble{max-width:85%;padding:10px 14px;border-radius:14px;font-size:15px;line-height:1.5}' +
      '.dlg-bubble.them{align-self:flex-start;background:#f0f3fb;border:1px solid #dbe4ff;color:#234}' +
      '.dlg-bubble.you{align-self:flex-end;background:#e8f0ff;border:1px solid #c5d5f5;color:#123}' +
      '.dlg-bubble .role{font-size:12px;font-weight:600;color:#667;margin-bottom:4px}' +
      '.dlg-bubble .cn{font-size:13px;color:#889;margin-top:6px;border-top:1px dashed #dbe2ef;padding-top:6px}' +
      '.dlg-bubble.ok{border-color:#a8d5b5;background:#eef9f1}' +
      '.dlg-bubble.bad{border-color:#e8b4b4;background:#fef2f2}' +
      '.dlg-prompt{font-size:17px;font-weight:600;margin:10px 0 8px;color:#123}' +
      '.dlg-input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #ccd;border-radius:8px;font-size:16px;font-family:inherit}' +
      '.dlg-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}' +
      '.dlg-verdict{font-size:16px;font-weight:600;margin:10px 0 4px}' +
      '.dlg-verdict.ok{color:#178a3a}' +
      '.dlg-verdict.bad{color:#d12f2f}' +
      '.dlg-answer{margin-top:8px;padding:8px 12px;background:#f6f8fc;border-radius:8px;font-size:15px;color:#345}' +
      '.dlg-cn{margin-top:4px;padding-top:4px;border-top:1px dashed #dbe2ef;color:#67718a;font-size:14px}' +
      '.dlg-hint{color:#889;font-size:13px;margin:6px 0}' +
      '.dlg-summary{text-align:center;padding:20px}' +
      '.dlg-summary .big{font-size:40px;font-weight:700;color:#2b57d6}' +
      '.dlg-summary .sub{color:#667;margin-top:6px}' +
      '.dlg-chain{margin-top:16px;border:1px solid #c5d5f5;border-radius:12px;overflow:hidden;background:#f8faff}' +
      '.dlg-chain-hd{padding:12px 14px;background:linear-gradient(135deg,#eef3ff,#f6f8fc);border-bottom:1px solid #dbe4ff}' +
      '.dlg-chain-hd .t{font-size:15px;font-weight:700;color:#1a3fad}' +
      '.dlg-chain-hd .s{font-size:13px;color:#667;margin-top:4px}' +
      '.dlg-chain-parts{padding:8px}' +
      '.dlg-chain-part{border:1px solid #e5e9f2;border-radius:8px;padding:10px 12px;margin:6px;cursor:pointer;background:#fff}' +
      '.dlg-chain-part:hover{background:#f6f8fc;border-color:#cfd6e6}' +
      '.dlg-chain-part .p{font-size:12px;color:#2b57d6;font-weight:600}' +
      '.dlg-chain-part .t{font-size:15px;font-weight:600;color:#123;margin-top:2px}' +
      '.dlg-chain-part .s{font-size:13px;color:#889;margin-top:4px}' +
      '.dlg-chain-badge{display:inline-block;font-size:12px;background:#2b57d6;color:#fff;padding:2px 8px;border-radius:999px;margin-left:8px;vertical-align:middle}' +
      '.dlg-btn.rec{background:#d12f2f;border-color:#d12f2f;color:#fff;animation:dlgRecPulse 1.2s ease-in-out infinite}' +
      '.dlg-btn.rec:hover{background:#b82626}' +
      '.dlg-btn.offline{opacity:.55;cursor:not-allowed}' +
      '@keyframes dlgRecPulse{0%,100%{opacity:1}50%{opacity:.6}}' +
      '.dlg-shadow-fb{font-size:14px;margin-top:8px;min-height:1em}' +
      '.dlg-shadow-fb .ok{color:#178a3a;font-weight:600}' +
      '.dlg-shadow-fb .bad{color:#d12f2f}' +
      /* 左场景目录 + 右对话列表 */
      /* overflow:clip 同样裁圆角，但不像 hidden 那样成为滚动容器，里面的侧栏才能随页面吸顶；旧浏览器退回 hidden */
      '.dlg-layout{display:flex;align-items:stretch;gap:0;margin-top:14px;min-height:420px;border:1px solid #e5e9f2;border-radius:12px;background:#fff;overflow:hidden;overflow:clip;box-shadow:0 1px 4px rgba(0,0,0,.04)}' +
      '.dlg-sidebar{flex:0 0 240px;border-right:1px solid #e8ecf4;background:#f8faff}' +
      '.dlg-sidebar-sticky{position:sticky;top:calc(var(--topbar-h,64px) + 14px);max-height:calc(100vh - var(--topbar-h,64px) - 56px);display:flex;flex-direction:column;padding:14px 12px}' +
      '.dlg-sidebar-head{font-size:13px;font-weight:700;color:#556;letter-spacing:.12em;margin-bottom:4px}' +
      '.dlg-sidebar-sub{font-size:11px;color:#99a;margin-bottom:8px;line-height:1.4}' +
      '.dlg-cat-search{width:100%;margin-bottom:8px;padding:7px 10px;border:1px solid #dbe4ff;border-radius:8px;background:#fff;font-size:13px;color:#234}' +
      '.dlg-cat-search:focus{outline:none;border-color:#2b57d6;box-shadow:0 0 0 3px rgba(43,87,214,.14)}' +
      '.dlg-cat-toc{overflow-y:auto;flex:1;padding:2px 0}' +
      '.dlg-cat-toc::-webkit-scrollbar{width:5px}' +
      '.dlg-cat-toc::-webkit-scrollbar-thumb{background:#cfd8ee;border-radius:3px}' +
      '.dlg-cat-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;cursor:pointer;font-size:13px;color:#345;transition:background .12s}' +
      '.dlg-cat-item:hover{background:#eef3ff}' +
      '.dlg-cat-item.active{background:#e8f0ff;color:#1a3fad;font-weight:600}' +
      '.dlg-cat-item.active::before{content:"";flex:none;width:3px;height:14px;background:#2b57d6;border-radius:2px;margin-right:-2px}' +
      '.dlg-cat-item .ico{flex:none;font-size:15px}' +
      '.dlg-cat-item .lbl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.dlg-cat-item .cnt{flex:none;font-size:11px;color:#889;font-variant-numeric:tabular-nums}' +
      '.dlg-cat-item.active .cnt{color:#5a7fd6}' +
      '.dlg-group{margin-bottom:4px}' +
      '.dlg-group-hd{display:flex;align-items:center;gap:6px;padding:7px 8px;border-radius:8px;cursor:pointer;font-size:13px;font-weight:600;color:#456;background:transparent;user-select:none}' +
      '.dlg-group-hd:hover{background:#eef3ff}' +
      '.dlg-group-hd .chev{flex:none;font-size:10px;color:#889;width:12px;text-align:center;transition:transform .15s}' +
      '.dlg-group-hd.open .chev{transform:rotate(90deg)}' +
      '.dlg-group-hd .ico{flex:none;font-size:14px}' +
      '.dlg-group-hd .lbl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.dlg-group-hd .cnt{flex:none;font-size:11px;color:#889;font-variant-numeric:tabular-nums}' +
      '.dlg-group-items{display:none;padding:0 0 4px 4px}' +
      '.dlg-group-items.open{display:block}' +
      '.dlg-cat-item.nested{padding-left:22px;font-size:12px}' +
      '.dlg-main{flex:1;min-width:0;display:flex;flex-direction:column}' +
      '.dlg-main-head{padding:14px 16px 10px;border-bottom:1px solid #eef1f8;flex:none}' +
      '.dlg-main-head.hidden{display:none}' +
      '.dlg-main-title{font-size:16px;font-weight:700;color:#123;margin:0 0 8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}' +
      '.dlg-main-title .sub{font-size:13px;font-weight:400;color:#889}' +
      '.dlg-list-search{width:100%;padding:8px 11px;border:1px solid #e5e9f2;border-radius:8px;font-size:14px;color:#234;background:#fafbfd}' +
      '.dlg-list-search:focus{outline:none;border-color:#2b57d6;box-shadow:0 0 0 3px rgba(43,87,214,.14)}' +
      '.dlg-stage{flex:1;padding:12px 16px 16px;overflow-y:auto}' +
      '.dlg-pager{display:flex;align-items:center;justify-content:center;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid #eef1f8}' +
      '.dlg-pager button{padding:6px 14px;border:1px solid #cfd6e6;border-radius:8px;background:#fff;cursor:pointer;font-size:13px;color:#345}' +
      '.dlg-pager button:disabled{opacity:.4;cursor:not-allowed}' +
      '.dlg-pager .pg{font-size:13px;color:#889}' +
      '.dlg-item.done{border-color:#c8e6d0}' +
      '.dlg-item .prog{font-size:12px;font-weight:600;margin-left:auto;white-space:nowrap}' +
      '.dlg-item .prog.good{color:#178a3a}' +
      '.dlg-item .prog.mid{color:#b07f2a}' +
      '.dlg-item .prog.low{color:#d12f2f}' +
      '.dlg-item .t-row{display:flex;align-items:flex-start;gap:8px}' +
      '.dlg-item .t-row .t{flex:1;min-width:0}' +
      '.dlg-item.done .t::after{content:" ✓";color:#178a3a;font-size:13px;font-weight:600}' +
      '.dlg-item.active,.dlg-chain-part.active{background:#eef3ff;border-color:#2b57d6;box-shadow:0 0 0 2px rgba(43,87,214,.12)}' +
      '.dlg-layout.dlg-practicing .dlg-sidebar{display:none}' +
      '.dlg-layout.dlg-practicing .dlg-main-head{display:none}' +
      '@media(max-width:760px){.dlg-layout{flex-direction:column;min-height:0}.dlg-sidebar{flex:none;border-right:none;border-bottom:1px solid #e8ecf4}.dlg-sidebar-sticky{position:static;max-height:none}.dlg-cat-toc{max-height:36vh}.dlg-layout.dlg-practicing .dlg-sidebar{display:none}}';
    var st = document.createElement('style');
    st.id = 'dlg-style';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function offlineDlg() {
    return window.NCEDialogueOffline || null;
  }

  // 本机服务可达性：null 未知 / true / false。
  // navigator.onLine 只反映「有没有外网」，本项目的服务就在 localhost，断外网时服务照样可用（场景 A），
  // 所以一律先请求服务，网络失败（或超时、SW 无缓存的 503）才回退离线包。
  var SERVER_TIMEOUT_MS = 1500;
  var GRADE_TIMEOUT_MS = 3000; // 判分要写文件，比只读接口多留一点时间
  var serverReachable = null;
  var reachListeners = [];

  function setServerReachable(ok) {
    if (serverReachable === ok) return;
    serverReachable = ok;
    reachListeners.forEach(function (fn) {
      try { fn(ok); } catch (e) { console.error('[dialogue] 可达性回调出错', e); }
    });
  }

  function isOfflineMode() {
    return serverReachable === false;
  }

  function fetchWithTimeout(url, init, timeoutMs) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl
      ? setTimeout(function () { ctrl.abort(); }, timeoutMs || SERVER_TIMEOUT_MS)
      : null;
    var opts = Object.assign({}, init || {});
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(
      function (r) {
        if (timer) clearTimeout(timer);
        return r;
      },
      function (e) {
        if (timer) clearTimeout(timer);
        throw e;
      }
    );
  }

  // 直接请求本机服务并带超时；不走 NCE.api，避免回退离线包时还弹红色「网络请求失败」toast。
  // 网络失败 / 超时 → err.network=true；服务端报错 → err.status
  function serverJson(url, init, timeoutMs) {
    return fetchWithTimeout(url, init, timeoutMs).then(
      function (r) {
        return r
          .json()
          .catch(function () { return {}; })
          .then(function (j) {
            if (!r.ok) {
              var err = new Error((j && j.error) || '请求失败（' + r.status + '）');
              err.status = r.status;
              throw err;
            }
            return j;
          });
      },
      function (e) {
        var err = new Error(e && e.name === 'AbortError' ? '本机服务响应超时' : '本机服务连不上');
        err.network = true;
        throw err;
      }
    );
  }

  // 网络失败、超时、5xx（含 SW 离线且无缓存时返回的 503）视为服务不可达；4xx 是真实业务错误
  function isUnreachableError(err) {
    return !!(err && (err.network || err.status >= 500));
  }

  // 探测服务是否真的可达：HEAD 请求不经 SW（sw.js 只拦 GET），SW 缓存的旧数据不会让它误判为在线
  function probeServer() {
    return fetchWithTimeout('/api/dialogue/stats', { method: 'HEAD', cache: 'no-store' }).then(
      function () {
        setServerReachable(true);
        return true;
      },
      function () {
        setServerReachable(false);
        return false;
      }
    );
  }

  // 先请求服务，不可达再回退离线包。GET 可能由 SW 缓存应答，所以成功不代表服务在线，可达性以 probeServer 为准
  function dlgApi(url, offlineFn, init, timeoutMs) {
    var off = offlineDlg();
    return serverJson(url, init, timeoutMs).then(
      function (data) {
        if (init && init.method && init.method !== 'GET') setServerReachable(true);
        return data;
      },
      function (err) {
        if (!isUnreachableError(err)) throw err;
        if (err.network || err.status === 503) setServerReachable(false);
        if (!off) throw err;
        return offlineFn(off);
      }
    );
  }

  // ---------- 练习记录上报（离线时经 NCE.outbox 暂存，联网后补传）----------
  var GRADE_WAIT_MS = 3000; // 服务端迟迟不应答时，先用本地判分给反馈，请求在后台继续
  var OUTBOX_KIND = 'dialogue'; // 作答、完成记录
  var OUTBOX_KIND_SRS = 'dialogue-srs'; // 错句进复习（不计入页头「待同步」条数）

  function pendingRecords() {
    return NCE.outbox ? NCE.outbox.pending(OUTBOX_KIND) : 0;
  }

  // 与 lib/dialogue-srs.js 的 dialogueKey 同格式（服务端判分返回的 srsKey 也是它）
  function dialogueSrsKey(dlgId, turnIdx) {
    return 'dlg:' + dlgId + '#' + turnIdx;
  }

  function addToSrs(key) {
    if (!NCE.outbox) {
      return NCE.api('/api/srs/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [key] }),
      }).catch(function (e) {
        console.warn('[dialogue] 错句加入复习失败', e);
      });
    }
    // /srs/add 对已在队列里的 id 直接跳过，补传重放也不会重复添加
    return NCE.outbox
      .post('/api/srs/add', { ids: [key] }, { kind: OUTBOX_KIND_SRS, label: '情景对话错句进复习', silent: true })
      .catch(function (e) {
        console.warn('[dialogue] 错句加入复习失败', e);
      });
  }

  // 本地判分（离线包 + answer-match.js 共用规则）；离线包里没有这条对话时返回 correct:null
  function localGrade(dlgId, turnIdx, response) {
    var off = offlineDlg();
    var p = off ? off.gradeDialogue(dlgId, turnIdx, response) : Promise.reject(new Error('离线包未加载'));
    return p.then(
      function (r) { return Object.assign({}, r, { offline: true }); },
      function (e) {
        console.warn('[dialogue] 本地判分不可用', e);
        return { offline: true, correct: null, answer: null, cn: '', srsKey: null };
      }
    );
  }

  // 判分：作答原文经 NCE.outbox 上报，由服务端判分并记 attempts / activity；
  // 网络失败时 outbox 暂存，联网后补传（服务端按 clientId 去重、按原文重判），界面先给本地判分结果。
  // 错句进 SRS：服务端判分用返回的 srsKey，暂存的作答按本地判分结果把 /srs/add 也排进补传队列。
  function gradeTurn(dlgId, turnIdx, response) {
    if (!NCE.outbox) {
      // 补传底座没加载（旧缓存）：保持原来的「服务端优先、失败本地判分」
      return dlgApi(
        '/api/dialogue/grade',
        function (off) { return off.gradeDialogue(dlgId, turnIdx, response); },
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: dlgId, turn: turnIdx, response: response }),
        },
        GRADE_TIMEOUT_MS
      ).then(function (r) {
        if (r && r.srsKey) addToSrs(r.srsKey);
        return r;
      });
    }

    var sent = NCE.outbox.post(
      '/api/dialogue/grade',
      { id: dlgId, turn: turnIdx, response: response },
      { kind: OUTBOX_KIND, label: '情景对话作答', silent: true }
    );
    var localPromise = null;
    function local() {
      if (!localPromise) localPromise = localGrade(dlgId, turnIdx, response);
      return localPromise;
    }

    // 记录落地后的后续：可达性、错句进 SRS、页头待同步条数（与界面何时显示结果无关）
    sent.then(
      function (res) {
        if (!res.queued) {
          setServerReachable(true);
          if (res.data && res.data.srsKey) addToSrs(res.data.srsKey);
          return;
        }
        // 已暂存：可能是服务不可达，也可能只是前面还有积压在排队，重新探测一次
        probeServer();
        if (dlgUi && dlgUi.renderHist) dlgUi.renderHist();
        local().then(function (r) {
          if (r.correct === false) addToSrs(dialogueSrsKey(dlgId, turnIdx));
        });
      },
      function () { /* 业务错误由下面的 Promise 交给调用方提示 */ }
    );

    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        local().then(function (r) { settle(resolve, r); });
      }, GRADE_WAIT_MS);
      function settle(fn, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
      sent.then(
        function (res) {
          if (!res.queued) settle(resolve, res.data);
          else local().then(function (r) { settle(resolve, r); });
        },
        function (err) { settle(reject, err); }
      );
    });
  }

  var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  var ASR_LANG = 'en-US'; // en-GB 识别支持差，统一 en-US
  // iPhone 独立 App（运行时注入 window.__NCE_APP__）：识别始终由原生在本机完成，和联网无关，没有云端可退、也没有语言包可下载
  var IN_APP = !!window.__NCE_APP__;
  var activeRec = null; // 当前识别实例；切轮 / 切页时必须 abort，避免泄漏
  var ttsWaitTimer = null; // 跟读前等 TTS 播完的轮询定时器
  var activeRecording = null; // 离线跟读录音 { recorder, stream, timer, discard }
  var recordingUrl = null; // 上一段跟读录音的 object URL，换轮时释放
  // 跟读在「听标准音」和离线录音阶段被 stopVoice 打断（打开朗读整段、切轮、切页）时的收尾回调：
  // 这两个阶段被叫停后不会再有任何回调（afterTTS 的定时器被清掉、丢弃的录音 onstop 直接返回），
  // 不靠它复位，按钮会停在「听标准音…」「录音中…」。识别阶段被 abort 会走 onEnd，不用它
  var voiceCancel = null;
  // stopVoice 每调用一次加 1：等麦克风授权（getUserMedia）期间被叫停的录音，授权回来后据此放弃
  var voiceEpoch = 0;

  function stopVoice() {
    voiceEpoch++;
    var cancel = voiceCancel;
    voiceCancel = null;
    if (ttsWaitTimer) {
      clearInterval(ttsWaitTimer);
      ttsWaitTimer = null;
    }
    if (activeRec) {
      var rec = activeRec;
      activeRec = null; // 先置空，onend 里据此区分“主动停止”
      try {
        rec.abort();
      } catch (e) {
        /* 已停止的实例 abort 会抛，忽略 */
      }
    }
    stopRecording(true);
    if (recordingUrl) {
      URL.revokeObjectURL(recordingUrl);
      recordingUrl = null;
    }
    if (cancel) cancel();
  }

  // App 的出错说明。detail 是原生给的具体原因或指引（去哪里开权限、音频被谁占用），有就用它
  function appRecErrorMsg(code, detail) {
    if (code === 'no-speech') return '没听到声音，请靠近麦克风大声说一次';
    if (detail) return detail;
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      return '没有麦克风或语音识别权限，请到「设置 → 英语学习库」里打开麦克风和语音识别后重试';
    }
    if (code === 'audio-capture') return '暂时用不了麦克风（可能被占用），请稍后再试';
    return '本机语音识别暂时不可用，请稍后再试或改用键盘输入';
  }

  function recErrorMsg(code, detail) {
    if (IN_APP) return appRecErrorMsg(code, detail);
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      return '麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风后重试';
    }
    if (code === 'no-speech') return '没听到声音，请靠近麦克风大声说一次';
    if (code === 'audio-capture') return '未检测到麦克风设备，请检查连接';
    if (code === 'network') return '语音识别需联网（Chrome 在线服务），离线请改用键盘输入';
    return '语音识别出错（' + code + '），请重试';
  }

  // ---------- 本机离线识别（NCE.localAsr，见 js/local-asr.js）----------
  function localAsrReady() {
    return !!(NCE.localAsr && NCE.localAsr.isReady(ASR_LANG));
  }

  // 现在能不能识别：本机识别包可用 → 离线也能；否则要联网走 Chrome 云端识别
  function speechRecUsable() {
    if (IN_APP) return appAsrStarted() && NCE.localAsr.canRecognize(ASR_LANG);
    return !!SpeechRec && (localAsrReady() || navigator.onLine);
  }

  // App：本机识别（speech-polyfill）装好了没有
  function appAsrStarted() {
    return !!(SpeechRec && NCE.localAsr && NCE.localAsr.supported);
  }

  // 「开口说」能不能点：App 里就算上次查到不可用也让用户再试，真不行时原生会在错误里说明原因
  function canTryVoice() {
    return IN_APP ? appAsrStarted() : speechRecUsable();
  }

  // App：上次查到不可用时重新查一次（可能刚装好听写模型，或只是暂时不可用）
  function recheckAppAsr() {
    if (IN_APP && appAsrStarted() && !localAsrReady()) NCE.localAsr.refresh(ASR_LANG);
  }

  function hasRecorder() {
    return !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function warnOfflineRec() {
    if (IN_APP) {
      NCE.toast('本机语音识别没有启动，请改用键盘输入；重新打开 App 后再试', 'warn');
      return;
    }
    var tip = NCE.localAsr && NCE.localAsr.status(ASR_LANG) === 'downloadable'
      ? '；联网时可点「⬇ 启用离线识别」下载本机识别包'
      : '';
    NCE.toast('离线无法识别语音，请改用键盘输入' + tip, 'warn');
  }

  // 识别偏置：把目标句放进 rec.phrases（跟读用）。只在本机识别时设置，浏览器不支持就跳过
  function applyPhrases(rec, texts) {
    if (!texts || !texts.length) return false;
    if (!('phrases' in rec) || typeof window.SpeechRecognitionPhrase !== 'function') return false;
    try {
      rec.phrases = texts.map(function (t) {
        return new window.SpeechRecognitionPhrase(String(t), 5.0);
      });
      return true;
    } catch (e) {
      console.warn('[dialogue] 设置识别偏置 phrases 失败，忽略', e);
      return false;
    }
  }

  // 开始一次识别。opts: { onStart(), onResult(text), onEnd(), phrases: [目标句] }
  // 本机识别包可用时优先本机识别（语音不出本机，断网也能用），本机失败且在线时退回云端；
  // 已在识别中会先 abort 旧的再开新的，保证重复点击可停可重开
  function startVoice(opts) {
    opts = opts || {};
    stopVoice();
    var useLocal = IN_APP ? appAsrStarted() : localAsrReady();
    if (!useLocal && (IN_APP || !navigator.onLine)) {
      warnOfflineRec();
      if (opts.onEnd) opts.onEnd();
      return;
    }
    runRecognition(opts, useLocal, true);
  }

  function runRecognition(opts, wantLocal, withPhrases) {
    var rec = new SpeechRec();
    rec.lang = ASR_LANG;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    var local = wantLocal && NCE.localAsr.applyTo(rec, ASR_LANG);
    var phrased = local && withPhrases && applyPhrases(rec, opts.phrases);
    var finished = false;

    // 本机识别报「包不可用」类错误后不会再触发 end，所以 error 和 end 都走这里收尾，只执行一次
    function finish() {
      if (finished) return;
      finished = true;
      if (activeRec === rec) activeRec = null;
      if (opts.onEnd) opts.onEnd();
    }
    // 放弃这一次、换一种方式重来（不触发 onEnd，按钮状态由新的一次接管）
    function retry(nextLocal, nextPhrases) {
      finished = true;
      if (activeRec !== rec) {
        if (opts.onEnd) opts.onEnd(); // 期间已被主动停止
        return;
      }
      activeRec = null;
      runRecognition(opts, nextLocal, nextPhrases);
    }

    rec.onresult = function (ev) {
      var text = '';
      try {
        text = ev.results[0][0].transcript || '';
      } catch (e) {}
      text = text.trim();
      if (text && opts.onResult) opts.onResult(text);
    };
    rec.onerror = function (ev) {
      if (finished) return;
      var code = ev.error;
      if (code === 'aborted') return finish(); // 主动停止，不打扰
      if (phrased && code === 'phrases-not-supported') return retry(true, false);
      if (IN_APP) {
        if (NCE.localAsr.isLocalUnavailableError(code)) NCE.localAsr.refresh(ASR_LANG);
        NCE.toast(recErrorMsg(code, ev.message), 'warn');
        return finish();
      }
      if (local && NCE.localAsr.isLocalUnavailableError(code)) {
        NCE.localAsr.refresh(ASR_LANG); // 本机包实际不可用（未装好 / 被浏览器收回），刷新状态
        if (navigator.onLine) return retry(false, false);
        NCE.toast('本机离线识别暂不可用，请改用键盘输入；联网后可重新点「⬇ 启用离线识别」', 'warn');
        return finish();
      }
      NCE.toast(recErrorMsg(code), 'warn');
      finish();
    };
    rec.onend = finish;
    activeRec = rec;
    try {
      rec.start();
      if (opts.onStart) opts.onStart({ local: local });
    } catch (e) {
      activeRec = null;
      finished = true;
      if (local && navigator.onLine && !IN_APP) {
        runRecognition(opts, false, false);
        return;
      }
      NCE.toast('语音识别启动失败，请重试', 'error');
      if (opts.onEnd) opts.onEnd();
    }
  }

  // ---------- 离线跟读降级：录下用户跟读，回放对比（不识别、不计分、不上报）----------
  function stopRecording(discard) {
    var r = activeRecording;
    if (!r) return;
    activeRecording = null;
    r.discard = !!discard;
    if (r.timer) clearTimeout(r.timer);
    try {
      if (r.recorder.state !== 'inactive') r.recorder.stop();
    } catch (e) {
      console.warn('[dialogue] 停止录音失败', e);
    }
    r.stream.getTracks().forEach(function (t) { t.stop(); });
  }

  // opts: { maxMs, onStart(), onDone(url), onFail(err) }；onDone 拿到可回放的 object URL
  function startRecording(opts) {
    var epoch = voiceEpoch;
    navigator.mediaDevices.getUserMedia({ audio: true }).then(
      function (stream) {
        if (epoch !== voiceEpoch) {
          // 等授权期间已被 stopVoice 叫停（按钮已由 voiceCancel 复位）：不再开录，释放麦克风
          stream.getTracks().forEach(function (t) { t.stop(); });
          return;
        }
        var recorder;
        try {
          recorder = new MediaRecorder(stream);
        } catch (e) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          opts.onFail(e);
          return;
        }
        var chunks = [];
        var state = { recorder: recorder, stream: stream, timer: null, discard: false };
        recorder.ondataavailable = function (ev) {
          if (ev.data && ev.data.size) chunks.push(ev.data);
        };
        recorder.onstop = function () {
          if (state.discard || !chunks.length) {
            if (!state.discard) opts.onFail(new Error('没有录到声音'));
            return;
          }
          if (recordingUrl) URL.revokeObjectURL(recordingUrl);
          recordingUrl = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
          opts.onDone(recordingUrl);
        };
        activeRecording = state;
        recorder.start();
        state.timer = setTimeout(function () {
          if (activeRecording === state) stopRecording(false);
        }, opts.maxMs);
        opts.onStart();
      },
      function (err) {
        if (epoch !== voiceEpoch) {
          console.info('[dialogue] 跟读录音已取消，忽略麦克风授权结果', err);
          return;
        }
        opts.onFail(err);
      }
    );
  }

  // 按句长估一个录音上限：每词约 0.6 秒再留 2.5 秒余量，4～15 秒
  function recordLimitMs(text) {
    var words = String(text || '').split(/\s+/).filter(Boolean).length;
    return Math.max(4000, Math.min(15000, words * 600 + 2500));
  }

  // 跟读降级成录音时说明原因：App 里不能识别和断网没有关系
  var NO_REC_TEXT = IN_APP ? '本机识别暂时不可用' : '离线无法识别';

  // ---------- 按钮状态 ----------
  function asrInstallBtnHtml() {
    if (IN_APP || !SpeechRec || !NCE.localAsr || !NCE.localAsr.supported) return '';
    return '<button class="dlg-btn mini" id="dlg-asr-install" type="button" hidden>⬇ 启用离线识别（约 60MB）</button>';
  }

  // 下载按钮：install() 需要用户手势，必须在 click 回调里同步调用 handleInstallClick
  function bindAsrInstall(root) {
    var btn = root.querySelector('#dlg-asr-install');
    if (!btn) return;
    btn.onclick = function () {
      if (!navigator.onLine) {
        NCE.toast('下载离线识别包需要联网，请联网后再点', 'warn');
        return;
      }
      NCE.localAsr.handleInstallClick(btn, {
        lang: ASR_LANG,
        onDone: updateVoiceButtons,
        onError: updateVoiceButtons,
      });
    };
  }

  function updateVoiceButtons() {
    var canRec = speechRecUsable();
    var mic = document.getElementById('dlg-mic');
    if (mic) {
      mic.classList.toggle('offline', !canRec);
      mic.title = canRec
        ? (localAsrReady() ? '本机离线识别（语音不出本机）' : '')
        : '离线识别不可用，请用键盘输入';
    }
    var shadow = document.getElementById('dlg-shadow');
    if (shadow) {
      shadow.classList.remove('offline'); // 离线也能用：至少播标准音
      if (canRec) shadow.title = localAsrReady() ? '本机离线识别（语音不出本机）' : '';
      else if (IN_APP) shadow.title = NO_REC_TEXT + '：先听标准音，再录下你的跟读回放对比';
      else shadow.title = hasRecorder() ? '离线：先听标准音，再录下你的跟读回放对比' : '离线：播放标准音，跟着读';
    }
    var inst = document.getElementById('dlg-asr-install');
    if (inst && NCE.localAsr) {
      var st = NCE.localAsr.status(ASR_LANG);
      inst.hidden = !(st === 'downloadable' || st === 'downloading');
      if (st === 'downloading') {
        inst.disabled = true;
        inst.textContent = '⏳ 正在下载离线识别包（约 60MB）…';
      } else if (st === 'downloadable') {
        inst.disabled = false;
        inst.textContent = '⬇ 启用离线识别（约 60MB）';
      }
      inst.classList.toggle('offline', !navigator.onLine);
      inst.title = navigator.onLine
        ? '下载本机识别包后，断网也能跟读、开口说，语音不出本机'
        : '下载离线识别包需要联网';
    }
  }

  // 等 speechSynthesis 播完再回调（NCE.speak 无回调，轮询兜底，最多等 15 秒）
  function afterTTS(cb) {
    if (ttsWaitTimer) clearInterval(ttsWaitTimer);
    var waited = 0;
    ttsWaitTimer = setInterval(function () {
      waited += 200;
      var speaking =
        window.speechSynthesis && (speechSynthesis.speaking || speechSynthesis.pending);
      // 前 600ms 不判定：speak 是异步起播，刚调用时 speaking 可能还是 false
      if (waited < 600) return;
      if (!speaking || waited >= 15000) {
        clearInterval(ttsWaitTimer);
        ttsWaitTimer = null;
        cb();
      }
    }, 200);
  }

  // 宽松相似度：转小写去标点后按词算编辑距离，用于跟读即时反馈（不计分）
  function speechSimilarity(said, target) {
    function words(s) {
      return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9' ]+/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
    }
    var wa = words(said);
    var wb = words(target);
    if (!wa.length || !wb.length) return 0;
    var prev = [];
    var cur = [];
    var i, j;
    for (j = 0; j <= wb.length; j++) prev[j] = j;
    for (i = 1; i <= wa.length; i++) {
      cur[0] = i;
      for (j = 1; j <= wb.length; j++) {
        cur[j] = Math.min(
          prev[j] + 1,
          cur[j - 1] + 1,
          prev[j - 1] + (wa[i - 1] === wb[j - 1] ? 0 : 1)
        );
      }
      var tmp = prev;
      prev = cur;
      cur = tmp;
    }
    return 1 - prev[wb.length] / Math.max(wa.length, wb.length);
  }

  // ---------- 朗读整段（听全文）：完整台本逐句朗读，当前句高亮 ----------
  // 完整台本只在用户点「▶ 朗读整段」时才取（练习接口隐藏学习者英文）；本页会话内缓存，再次打开可在点击里同步起播。
  // 播放：逐句 speak，onend 后隔一小段停顿再读下一句（不一次塞满队列）；暂停 = 取消本句、继续时本句重读
  // （speechSynthesis.pause/resume 在 Android 等环境不可靠）。token 每次暂停 / 跳句 / 关闭都递增，旧回调一律作废。
  var LISTEN_GAP_MS = 300; // 句与句之间的停顿
  var LISTEN_LOOP_GAP_MS = 1200; // 循环时读完一遍、从头再读前的停顿
  var LISTEN_PREFS_KEY = 'nce-dlg-listen-prefs'; // { cn, loop }：界面偏好，不是学习数据，直接存 localStorage
  var scriptCache = {};
  var listen = null; // 当前「听全文」视图，见 openListen

  function injectListenStyle() {
    if (document.getElementById('dlg-listen-style')) return;
    var css =
      '.dlg-progress-r{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}' +
      '.dlg-listen-mask{position:fixed;top:0;right:0;bottom:0;left:0;z-index:990;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;padding:16px}' +
      '.dlg-listen{background:#fff;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);width:100%;max-width:640px;max-height:calc(100% - 24px);display:flex;flex-direction:column;overflow:hidden}' +
      '.dlg-listen-hd{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #eef1f8}' +
      '.dlg-listen-hd .t{flex:1;min-width:0;font-size:16px;font-weight:700;color:#123}' +
      '.dlg-listen-hd .sub{font-size:13px;font-weight:400;color:#889;margin-left:4px}' +
      '.dlg-listen-x{flex:none;width:36px;height:36px;border:none;border-radius:8px;background:transparent;font-size:18px;color:#667;cursor:pointer}' +
      '.dlg-listen-x:hover{background:#f0f3fb}' +
      '.dlg-listen-voices{padding:6px 14px;font-size:12px;color:#889;border-bottom:1px solid #f2f4f9}' +
      '.dlg-listen-voices:empty{display:none}' +
      '.dlg-listen-body{position:relative;flex:1;min-height:120px;overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:8px;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}' +
      '.dlg-listen-row{border:1px solid #e5e9f2;border-left:4px solid #cfd6e6;border-radius:10px;padding:8px 12px;cursor:pointer;background:#fff;transition:background .15s,border-color .15s}' +
      '.dlg-listen-row:hover{background:#f6f8fc}' +
      '.dlg-listen-row.you{border-left-color:#8fb0f0;background:#f7faff}' +
      '.dlg-listen-row .r{font-size:12px;font-weight:600;color:#667;margin-bottom:2px}' +
      '.dlg-listen-row .me{display:inline-block;font-size:11px;padding:0 6px;border-radius:999px;background:#2b57d6;color:#fff;margin-left:4px}' +
      '.dlg-listen-row .en{font-size:16px;line-height:1.5;color:#123}' +
      '.dlg-listen-row .cn{font-size:13px;color:#889;margin-top:4px}' +
      '.dlg-listen-row .miss{color:#b45309;font-size:13px}' +
      '.dlg-listen.no-cn .dlg-listen-row .cn{display:none}' +
      '.dlg-listen-row.on{background:#fff7e0;border-color:#f0c36d;border-left-color:#e0a21b;box-shadow:0 0 0 2px rgba(224,162,27,.18)}' +
      '.dlg-listen-status{padding:8px 14px 0;font-size:13px;color:#556;min-height:1.4em}' +
      '.dlg-listen-ctrl{display:flex;flex-wrap:wrap;gap:8px;padding:10px 14px 14px;justify-content:center}' +
      '.dlg-listen-ctrl .dlg-btn{min-width:44px;min-height:40px}' +
      '.dlg-listen-ctrl .dlg-btn.on{background:#e8f0ff;border-color:#2b57d6;color:#1a3fad}' +
      '@media(max-width:760px){.dlg-listen-mask{padding:0;align-items:flex-end}' +
      '.dlg-listen{max-width:none;max-height:92%;border-radius:16px 16px 0 0}' +
      '.dlg-listen-ctrl{padding-bottom:calc(14px + env(safe-area-inset-bottom))}}';
    var st = document.createElement('style');
    st.id = 'dlg-listen-style';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function listenPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem(LISTEN_PREFS_KEY) || 'null');
      if (p && typeof p === 'object') return { cn: p.cn !== false, loop: !!p.loop };
    } catch (e) {
      console.warn('[dialogue] 读取朗读整段偏好失败', e);
    }
    return { cn: true, loop: false };
  }

  function saveListenPrefs(p) {
    try {
      localStorage.setItem(LISTEN_PREFS_KEY, JSON.stringify({ cn: !!p.cn, loop: !!p.loop }));
    } catch (e) {
      console.warn('[dialogue] 保存朗读整段偏好失败', e);
    }
  }

  // 服务优先、不可达回退离线包；服务还是旧版、没有 /script 路由（404）时也退到离线包，离线包里没有才报错
  function loadDialogueScript(id) {
    if (scriptCache[id]) return Promise.resolve(scriptCache[id]);
    function fromBundle(off) {
      if (!off.getScript) throw new Error('离线包版本过旧，请刷新页面');
      return off.getScript(id);
    }
    return dlgApi('/api/dialogue/' + encodeURIComponent(id) + '/script', fromBundle)
      .catch(function (err) {
        var off = offlineDlg();
        if (err && err.status === 404 && off) return fromBundle(off);
        throw err;
      })
      .then(function (s) {
        if (!s || !Array.isArray(s.turns) || !s.turns.length) throw new Error('台本为空');
        scriptCache[id] = s;
        return s;
      });
  }

  function isListening() {
    return !!listen;
  }

  function ttsUsable() {
    return !!(window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function');
  }

  // iOS Safari / WKWebView：speechSynthesis 要先在用户点击的同步调用栈里 speak 过一次，之后异步回调里的 speak 才出声。
  // 台本需要异步加载时，先在点击里读一个静音的空格「解锁」
  function unlockSpeech() {
    if (!ttsUsable()) return;
    try {
      var u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch (e) {
      console.warn('[dialogue] 解锁语音朗读失败', e);
    }
  }

  // onend 不触发（部分浏览器的已知问题）时的兜底：按约 2.4 词/秒估算再放宽一倍，超时就当这句读完
  function listenWatchdogMs(text, rate) {
    var words = String(text).split(/\s+/).filter(Boolean).length;
    return Math.round((words / (2.4 * (rate || 1))) * 1000 * 2) + 4000;
  }

  // 停掉本句并作废旧回调、清掉句间停顿与看门狗定时器
  function listenHalt(L) {
    L.token++;
    if (L.timer) {
      clearTimeout(L.timer);
      L.timer = null;
    }
    if (L.dog) {
      clearTimeout(L.dog);
      L.dog = null;
    }
    L.nextIdx = null;
    L.keep = null;
    if (NCE.stopAllSpeakAudio) NCE.stopAllSpeakAudio();
    else if (window.speechSynthesis) {
      try { speechSynthesis.cancel(); } catch (e) { console.warn('[dialogue] speechSynthesis.cancel 失败', e); }
    }
  }

  // ---- 按角色分声音 ----
  // 候选声音来自 NCE.englishVoices（app.js 的选声规则：排除趣味声音、本地优先、离线 / App 不用云端，默认声音排第一）。
  // 角色顺序：对方（第一个出场的非学习者角色）→ 学习者 → 其余角色按出场顺序；第 k 个角色用第 k 个声音，
  // 对方用默认声音，与练习里听到的一致。声音不够时循环共用，共用的角色把音高错开一点以便区分。
  var ROLE_PITCHES = [1, 1.2, 0.85];

  // 同一人声的增强版 / 不同语言包（如 "Daniel" 与 "Daniel (Enhanced)"）听起来几乎一样，只留排序靠前的一个
  function voiceBaseName(v) {
    return String(v.name || '')
      .replace(/\s*\(.*$/, '')
      .replace(/\b(enhanced|premium|compact)\b/gi, '')
      .trim()
      .toLowerCase();
  }

  function distinctVoices() {
    var list = NCE.englishVoices ? NCE.englishVoices() : [];
    var seen = {};
    return list.filter(function (v) {
      var k = voiceBaseName(v) || v.voiceURI || v.name;
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    });
  }

  function listenRoleOrder(turns) {
    var others = [];
    var learner = null;
    turns.forEach(function (t) {
      if (t.practice) {
        if (learner == null) learner = t.role;
      } else if (others.indexOf(t.role) < 0) {
        others.push(t.role);
      }
    });
    var order = others.slice(0, 1);
    if (learner != null) order.push(learner);
    return order.concat(others.slice(1));
  }

  // 声音列表变了（异步加载完成、断网 / 联网）才重新分配；返回值表示是否有变化
  function assignRoleVoices(L) {
    var voices = distinctVoices();
    var key = voices.map(function (v) { return v.voiceURI || v.name; }).join('|');
    if (L.voiceKey === key) return false;
    L.voiceKey = key;
    L.roleVoice = {};
    if (!voices.length) return true; // 列表未加载：makeUtterance 用默认声音
    listenRoleOrder(L.script.turns).forEach(function (role, k) {
      L.roleVoice[role] = {
        voice: voices[k % voices.length],
        pitch: ROLE_PITCHES[Math.floor(k / voices.length) % ROLE_PITCHES.length],
      };
    });
    return true;
  }

  function renderListenVoices(L) {
    var box = L.el && L.el.querySelector('#dlg-listen-voices');
    if (!box) return;
    var roles = L.script ? listenRoleOrder(L.script.turns) : [];
    var parts = roles
      .filter(function (r) { return L.roleVoice && L.roleVoice[r]; })
      .map(function (r) {
        var rv = L.roleVoice[r];
        var pitch = rv.pitch !== 1 ? (rv.pitch > 1 ? '（音高调高）' : '（音高调低）') : '';
        return NCE.escapeHtml(r) + ' → ' + NCE.escapeHtml(rv.voice.name) + pitch;
      });
    box.innerHTML = parts.length ? '🗣 角色声音：' + parts.join('；') : '';
  }

  function listenUtterance(L, turn, text) {
    var u;
    if (NCE.makeUtterance) {
      u = NCE.makeUtterance(text); // 顶栏语速 + 默认声音
    } else {
      u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-GB';
    }
    if (assignRoleVoices(L)) renderListenVoices(L);
    var rv = L.roleVoice && L.roleVoice[turn.role];
    if (rv) {
      u.voice = rv.voice;
      u.lang = rv.voice.lang || u.lang;
      u.pitch = rv.pitch;
    }
    return u;
  }

  // 从第 i 句开始读。用户点击触发时在点击的同步调用栈里 speak（iOS 要求）；之后由 onend 串行推进
  function listenSpeak(i) {
    var L = listen;
    if (!L || !L.script) return;
    var turns = L.script.turns;
    if (i >= turns.length) {
      listenFinish(L);
      return;
    }
    listenHalt(L);
    L.idx = Math.max(0, i);
    L.note = '';
    if (!ttsUsable()) {
      L.state = 'unsupported';
      updateListenUi();
      return;
    }
    // 离线又没有本地英文声音：和 app.js 一样不交给浏览器（必然失败），只给一次安装语音的说明（toastSpeakFail 自带去重）
    if (NCE.ttsOfflineNoLocalVoice && NCE.ttsOfflineNoLocalVoice()) {
      if (NCE.toastSpeakFail) NCE.toastSpeakFail();
      L.state = 'novoice';
      updateListenUi();
      return;
    }
    L.state = 'playing';
    updateListenUi();
    var turn = turns[L.idx];
    var text = NCE.enOnly ? NCE.enOnly(turn.en) : String(turn.en || '');
    if (!text) {
      listenScheduleNext(L, LISTEN_GAP_MS); // 没有英文（旧离线包缺判分键）：跳过这句
      return;
    }
    try { speechSynthesis.resume(); } catch (e) { /* 部分浏览器卡在 paused 状态，resume 失败无妨 */ }
    var u = listenUtterance(L, turn, text);
    var token = L.token;
    var settled = false;
    function settle(kind) {
      if (settled) return;
      settled = true;
      if (token !== L.token || listen !== L) return; // 已暂停 / 跳句 / 关闭
      if (L.dog) {
        clearTimeout(L.dog);
        L.dog = null;
      }
      L.keep = null;
      if (kind === 'end') {
        listenScheduleNext(L, LISTEN_GAP_MS);
        return;
      }
      // 真错误统一走 app.js 的 toastSpeakFail（带去重）并停在本句，不逐句报错；
      // 被别处的朗读打断（interrupted / canceled）只停在本句，点 ▶ 从本句继续
      if (kind === 'error' && NCE.toastSpeakFail) NCE.toastSpeakFail();
      L.state = kind === 'error' ? 'error' : 'paused';
      updateListenUi();
    }
    u.onend = function () { settle('end'); };
    u.onerror = function (ev) {
      var code = ev && ev.error;
      if (code === 'interrupted' || code === 'canceled') {
        settle('interrupted');
        return;
      }
      console.warn('[dialogue] 朗读整段出错', code);
      settle('error');
    };
    L.dog = setTimeout(function () {
      console.warn('[dialogue] 朗读整段：超时未收到结束事件，继续下一句');
      settle('end');
    }, listenWatchdogMs(text, u.rate));
    L.keep = u; // 持有引用：utterance 被回收后部分浏览器不再触发 onend
    try {
      speechSynthesis.speak(u);
    } catch (e) {
      console.error('[dialogue] speechSynthesis.speak 失败', e);
      settle('error');
    }
  }

  function listenScheduleNext(L, gap) {
    var next = L.idx + 1;
    if (next >= L.script.turns.length) {
      if (!L.prefs.loop) {
        listenFinish(L);
        return;
      }
      next = 0;
      gap = LISTEN_LOOP_GAP_MS;
    }
    var token = L.token;
    L.nextIdx = next;
    L.timer = setTimeout(function () {
      L.timer = null;
      if (listen !== L || token !== L.token) return;
      listenSpeak(next);
    }, gap);
  }

  function listenFinish(L) {
    listenHalt(L);
    L.idx = L.script.turns.length - 1;
    L.state = 'ended';
    updateListenUi();
  }

  // reason：'hidden' 页面切到后台
  function listenPause(L, reason) {
    var resumeAt = L.timer && L.nextIdx != null ? L.nextIdx : L.idx; // 停在句间停顿：继续时从下一句开始
    listenHalt(L);
    L.idx = resumeAt;
    L.state = 'paused';
    L.note = reason || '';
    updateListenUi();
  }

  function listenStop(L) {
    listenHalt(L);
    L.idx = 0;
    L.state = 'stopped';
    updateListenUi();
  }

  function onListenAction(act) {
    var L = listen;
    if (!L) return;
    if (act === 'close') {
      closeListen(true);
      return;
    }
    if (act === 'cn' || act === 'loop') {
      L.prefs[act] = !L.prefs[act];
      saveListenPrefs(L.prefs);
      updateListenUi();
      return;
    }
    if (!L.script) return; // 台本还没加载好
    var last = L.script.turns.length - 1;
    if (act === 'toggle') {
      if (L.state === 'playing') listenPause(L);
      else if (L.state === 'stopped' || L.state === 'ended') listenSpeak(0);
      else listenSpeak(L.idx); // 暂停 / 出错 / 没有声音时重试本句
    } else if (act === 'stop') {
      listenStop(L);
    } else if (act === 'prev') {
      listenSpeak(Math.max(0, L.idx - 1));
    } else if (act === 'next') {
      if (L.idx < last) listenSpeak(L.idx + 1);
      else if (L.prefs.loop) listenSpeak(0);
      else listenFinish(L);
    }
  }

  function onListenKey(ev) {
    if (!listen) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeListen(true);
      return;
    }
    var row = ev.target && ev.target.closest ? ev.target.closest('.dlg-listen-row') : null;
    if (row && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      listenSpeak(Number(row.dataset.i));
    }
  }

  function buildListenView(L) {
    var dlg = L.dlg;
    var mask = document.createElement('div');
    mask.className = 'dlg-listen-mask';
    mask.id = 'dlg-listen';
    mask.innerHTML =
      '<div class="dlg-listen" role="dialog" aria-modal="true" aria-label="朗读整段">' +
      '<div class="dlg-listen-hd">' +
      '<div class="t">▶ 朗读整段<span class="sub">' + NCE.escapeHtml(dlg.titleCn || dlg.title || '') + '</span></div>' +
      '<button type="button" class="dlg-listen-x" data-act="close" title="关闭（Esc）" aria-label="关闭">✕</button>' +
      '</div>' +
      '<div class="dlg-listen-voices" id="dlg-listen-voices"></div>' +
      '<div class="dlg-listen-body" id="dlg-listen-body"><div class="dlg-hint">正在加载完整台本…</div></div>' +
      '<div class="dlg-listen-status" id="dlg-listen-status" aria-live="polite"></div>' +
      '<div class="dlg-listen-ctrl">' +
      '<button type="button" class="dlg-btn" data-act="prev" title="上一句" aria-label="上一句">⏮</button>' +
      '<button type="button" class="dlg-btn primary" data-act="toggle" id="dlg-listen-toggle">⏸ 暂停</button>' +
      '<button type="button" class="dlg-btn" data-act="next" title="下一句" aria-label="下一句">⏭</button>' +
      '<button type="button" class="dlg-btn" data-act="stop" title="停止，回到第一句">⏹ 停止</button>' +
      '<button type="button" class="dlg-btn" data-act="loop" title="读完一遍后从头循环">🔁 循环</button>' +
      '<button type="button" class="dlg-btn" data-act="cn" title="显示 / 隐藏中文">中文</button>' +
      '</div></div>';
    mask.addEventListener('click', function (ev) {
      if (ev.target === mask) {
        closeListen(true); // 点遮罩空白处关闭
        return;
      }
      var btn = ev.target.closest('[data-act]');
      if (btn) {
        if (!btn.disabled) onListenAction(btn.dataset.act);
        return;
      }
      var row = ev.target.closest('.dlg-listen-row');
      if (row) listenSpeak(Number(row.dataset.i)); // 点任意一句从那句开始读
    });
    return mask;
  }

  function renderListenScript(L) {
    var body = L.el.querySelector('#dlg-listen-body');
    body.innerHTML = L.script.turns
      .map(function (t, i) {
        var en = t.en
          ? NCE.escapeHtml(t.en)
          : '<span class="miss">（离线包缺这句英文，跳过朗读；联网后可读）</span>';
        return (
          '<div class="dlg-listen-row' + (t.practice ? ' you' : '') + '" data-i="' + i + '" role="button" tabindex="0">' +
          '<div class="r">' + NCE.escapeHtml(t.role || '') + (t.practice ? '<span class="me">你</span>' : '') + '</div>' +
          '<div class="en">' + en + '</div>' +
          (t.cn ? '<div class="cn">' + NCE.escapeHtml(t.cn) + '</div>' : '') +
          '</div>'
        );
      })
      .join('');
    L.rows = Array.prototype.slice.call(body.querySelectorAll('.dlg-listen-row'));
    L.scrolledIdx = -1;
    assignRoleVoices(L);
    renderListenVoices(L);
  }

  // 当前句不在可见区时滚到列表中部（只滚列表容器，不带动整页）
  function scrollListenRow(L, row) {
    var body = L.el.querySelector('#dlg-listen-body');
    if (!body || !row) return;
    var top = row.offsetTop;
    var bottom = top + row.offsetHeight;
    if (top >= body.scrollTop + 4 && bottom <= body.scrollTop + body.clientHeight - 4) return;
    var target = Math.max(0, top - (body.clientHeight - row.offsetHeight) / 2);
    if (typeof body.scrollTo === 'function') body.scrollTo({ top: target, behavior: 'smooth' });
    else body.scrollTop = target;
  }

  function listenStatusText(L) {
    var n = L.script ? L.script.turns.length : 0;
    var pos = '第 ' + (L.idx + 1) + ' / ' + n + ' 句';
    switch (L.state) {
      case 'loading': return '正在加载完整台本…';
      case 'failed': return '台本加载失败（' + L.note + '），请关闭后重试';
      case 'playing': return '🔊 正在朗读 · ' + pos;
      case 'paused':
        return (L.note === 'hidden' ? '⏸ 页面切到后台，已暂停 · ' : '⏸ 已暂停 · ') + pos + '，点 ▶ 继续';
      case 'error': return '朗读出错，已停在' + pos + '，点 ▶ 重试';
      case 'novoice': return '离线时没有可用的本地英文声音，暂时无法朗读（可先看台本）';
      case 'unsupported': return '当前浏览器不支持语音朗读，建议使用 Chrome / Edge / Safari';
      case 'stopped': return '⏹ 已停止 · 点 ▶ 从第一句开始，或点任意一句从那句读';
      case 'ended':
        return '✓ 已读完一遍（共 ' + n + ' 句）· 点 ↻ 从头再听' + (L.prefs.loop ? '' : '，或打开 🔁 循环');
      default: return '';
    }
  }

  var LISTEN_TOGGLE_LABEL = {
    playing: '⏸ 暂停',
    paused: '▶ 继续',
    error: '▶ 重试',
    ended: '↻ 从头再听',
  };

  function updateListenUi() {
    var L = listen;
    if (!L || !L.el) return;
    var el = L.el;
    var ready = !!L.script;
    var showIdx = ready && L.state !== 'stopped' && L.state !== 'ended';
    L.rows.forEach(function (row, i) {
      row.classList.toggle('on', showIdx && i === L.idx);
    });
    if (showIdx && L.scrolledIdx !== L.idx) {
      L.scrolledIdx = L.idx;
      scrollListenRow(L, L.rows[L.idx]);
    }
    if (!showIdx) L.scrolledIdx = -1;
    el.querySelector('.dlg-listen').classList.toggle('no-cn', !L.prefs.cn);
    var toggle = el.querySelector('#dlg-listen-toggle');
    toggle.textContent = LISTEN_TOGGLE_LABEL[L.state] || '▶ 播放';
    ['toggle', 'prev', 'next', 'stop'].forEach(function (act) {
      el.querySelector('[data-act="' + act + '"]').disabled = !ready;
    });
    var loopBtn = el.querySelector('[data-act="loop"]');
    loopBtn.classList.toggle('on', L.prefs.loop);
    loopBtn.setAttribute('aria-pressed', L.prefs.loop ? 'true' : 'false');
    var cnBtn = el.querySelector('[data-act="cn"]');
    cnBtn.classList.toggle('on', L.prefs.cn);
    cnBtn.setAttribute('aria-pressed', L.prefs.cn ? 'true' : 'false');
    cnBtn.textContent = L.prefs.cn ? '中文 ✓' : '中文';
    el.querySelector('#dlg-listen-status').textContent = listenStatusText(L);
  }

  // 打开「听全文」：必须由用户点击同步调用（iOS 要求第一次 speak 在点击的调用栈里）
  function openListen(dlg) {
    closeListen(false);
    stopVoice(); // 停跟读识别 / 离线跟读录音 / 等标准音播完的定时器
    var prevFocus = document.activeElement;
    var L = {
      dlg: dlg,
      script: null,
      idx: 0,
      state: 'loading',
      note: '',
      token: 0,
      timer: null,
      nextIdx: null,
      dog: null,
      keep: null,
      prefs: listenPrefs(),
      el: null,
      rows: [],
      scrolledIdx: -1,
      prevFocus: prevFocus,
      voiceKey: null, // 上次分配声音时的声音列表，见 assignRoleVoices
      roleVoice: null, // 角色 → { voice, pitch }
    };
    listen = L;
    listenHalt(L); // 停掉正在读的其他内容（练习自动朗读、🔊、真人发音）
    injectListenStyle();
    L.el = buildListenView(L);
    document.body.appendChild(L.el);
    document.addEventListener('keydown', onListenKey);
    var toggle = L.el.querySelector('#dlg-listen-toggle');

    var cached = scriptCache[dlg.id];
    if (cached) {
      L.script = cached;
      renderListenScript(L);
      listenSpeak(0); // 台本已缓存：在点击里同步起播
      toggle.focus();
      return;
    }
    unlockSpeech();
    updateListenUi();
    toggle.focus();
    loadDialogueScript(dlg.id).then(
      function (s) {
        if (listen !== L) return; // 加载期间已关闭
        L.script = s;
        renderListenScript(L);
        if (document.hidden) {
          L.state = 'paused';
          L.note = 'hidden';
          updateListenUi();
          return;
        }
        listenSpeak(0);
      },
      function (e) {
        if (listen !== L) return;
        console.error('[dialogue] 加载完整台本失败', e);
        L.state = 'failed';
        L.note = (e && e.message) || '未知原因';
        updateListenUi();
      }
    );
  }

  // 关闭「听全文」并停止朗读。userAction：用户主动关闭（✕ / Esc / 点遮罩）时把焦点还给练习
  function closeListen(userAction) {
    var L = listen;
    if (!L) return;
    listen = null;
    listenHalt(L);
    document.removeEventListener('keydown', onListenKey);
    if (L.el && L.el.parentNode) L.el.parentNode.removeChild(L.el);
    if (userAction) restorePracticeFocus(L);
  }

  function restorePracticeFocus(L) {
    var stage = dlgUi && dlgUi.stage;
    var target = stage
      ? stage.querySelector('#dlg-input:not(:disabled)') ||
        stage.querySelector('#dlg-next') ||
        stage.querySelector('#dlg-continue')
      : null;
    if (!target && L.prevFocus && document.body.contains(L.prevFocus)) target = L.prevFocus;
    if (target && typeof target.focus === 'function') target.focus();
  }

  // mini：练习页头用小按钮；完成页与其他操作按钮同尺寸
  function listenBtnHtml(mini) {
    return '<button type="button" class="dlg-btn' + (mini ? ' mini' : '') +
      '" id="dlg-listen-open" title="按顺序朗读这组对话的全部句子">▶ 朗读整段</button>';
  }

  function bindListenOpen(root, dlg) {
    var btn = root.querySelector('#dlg-listen-open');
    if (btn) btn.onclick = function () { openListen(dlg); };
  }

  // 练习里的自动朗读（对方台词、答错时的参考答案）：听全文进行中不触发
  function practiceAutoSpeak(text) {
    if (isListening()) return;
    NCE.speak(text);
  }

  // 页面切到后台：停掉朗读并清定时器（停在当前句，回来点 ▶ 继续）
  document.addEventListener('visibilitychange', function () {
    if (document.hidden && listen && listen.state === 'playing') listenPause(listen, 'hidden');
  });

  var metaCache = null;
  var BK_KEY = 'nce-last-dialogue';
  var PER_PAGE = 25;
  var dlgUi = null;

  // 与 lib/dialogue-meta.js 保持同步；API 响应或 SW 旧缓存缺 groups 时前端兜底
  var DLG_GROUPS = {
    home_life: { label: '居家社交', icon: '🏡', order: 1 },
    food_shop: { label: '餐饮购物', icon: '🛒', order: 2 },
    travel: { label: '出行旅游', icon: '✈️', order: 3 },
    work_study: { label: '职场学习', icon: '💼', order: 4 },
    housing: { label: '住房物业', icon: '🏘️', order: 5 },
    health: { label: '健康运动', icon: '🏥', order: 6 },
    life_svc: { label: '生活服务', icon: '🔧', order: 7 },
    leisure: { label: '休闲文娱', icon: '🎬', order: 8 },
  };
  var DLG_CAT_GROUP = {
    home: 'home_life', phone: 'home_life', daily: 'home_life', neighbor: 'home_life',
    parenting: 'home_life', social: 'home_life', community: 'home_life', holiday: 'home_life',
    wedding: 'home_life', voting: 'home_life',
    restaurant: 'food_shop', cafe: 'food_shop', grocery: 'food_shop', market: 'food_shop',
    shopping: 'food_shop', warehouse: 'food_shop', convenience: 'food_shop', bakery: 'food_shop',
    fleamarket: 'food_shop', secondhand: 'food_shop', delivery: 'food_shop', online: 'food_shop',
    airport: 'travel', travel: 'travel', transit: 'travel', directions: 'travel',
    driving: 'travel', customs: 'travel', carwash: 'travel', camping: 'travel',
    office: 'work_study', interview: 'work_study', itwork: 'work_study', remote: 'work_study',
    school: 'work_study', library: 'work_study', campus: 'work_study',
    housing: 'housing', property: 'housing', moving: 'housing', inspection: 'housing',
    storage: 'housing', clubhouse: 'housing', plumbing: 'housing', locksmith: 'housing', hardware: 'housing',
    hospital: 'health', pharmacy: 'health', gym: 'health', sports: 'health', emergency: 'health',
    bank: 'life_svc', insurance: 'life_svc', postoffice: 'life_svc', services: 'life_svc',
    salon: 'life_svc', tech: 'life_svc', auto: 'life_svc', pet: 'life_svc', complaint: 'life_svc',
    cleaning: 'life_svc', laundry: 'life_svc', garden: 'life_svc', farm: 'life_svc', recycle: 'life_svc',
    entertainment: 'leisure', nightlife: 'leisure', amusement: 'leisure', museum: 'leisure',
    park: 'leisure', fishing: 'leisure', golf: 'leisure',
  };

  function rebuildGroupsFromMeta(m) {
    var byCat = (m && m.byCategory) || {};
    var cats = (m && m.categories) || {};
    var buckets = {};
    Object.keys(DLG_GROUPS).forEach(function (gid) {
      var g = DLG_GROUPS[gid];
      buckets[gid] = { id: gid, label: g.label, icon: g.icon, order: g.order, count: 0, categories: [] };
    });
    Object.keys(byCat).forEach(function (catKey) {
      var n = byCat[catKey];
      if (!n) return;
      var gid = DLG_CAT_GROUP[catKey] || 'life_svc';
      if (!buckets[gid]) {
        buckets[gid] = { id: gid, label: gid, icon: '📁', order: 99, count: 0, categories: [] };
      }
      buckets[gid].categories.push({ id: catKey, count: n });
      buckets[gid].count += n;
    });
    return Object.keys(buckets)
      .filter(function (gid) { return buckets[gid].count > 0; })
      .map(function (gid) { return buckets[gid]; })
      .sort(function (a, b) { return (a.order || 99) - (b.order || 99); })
      .map(function (g) {
        g.categories.sort(function (a, b) {
          var diff = b.count - a.count;
          if (diff) return diff;
          var la = (cats[a.id] && cats[a.id].label) || a.id;
          var lb = (cats[b.id] && cats[b.id].label) || b.id;
          return la.localeCompare(lb, 'zh');
        });
        return g;
      });
  }

  function metaWithGroups(m) {
    if (!m) return m;
    if (!m.groups || !m.groups.length) m.groups = rebuildGroupsFromMeta(m);
    return m;
  }

  function groupsForMeta(m) {
    m = metaWithGroups(m || metaCache);
    return (m && m.groups) || [];
  }

  function dlgBookmark() {
    if (typeof NCEStore !== 'undefined') return NCEStore.get(BK_KEY) || null;
    try {
      return JSON.parse(localStorage.getItem(BK_KEY) || 'null');
    } catch (e) {
      return null;
    }
  }

  function saveDlgBookmark(patch) {
    var prev = dlgBookmark() || {};
    var next = Object.assign({}, prev, patch);
    if (typeof NCEStore !== 'undefined') NCEStore.set(BK_KEY, next);
    else {
      try {
        localStorage.setItem(BK_KEY, JSON.stringify(next));
      } catch (e) { /* ignore */ }
    }
  }

  function accClass(n) {
    if (n >= 80) return 'good';
    if (n >= 60) return 'mid';
    return 'low';
  }

  function onShow(panel) {
    injectStyle();
    injectListenStyle();
    stopVoice();
    closeListen(false);
    if (!panel._dlgVoiceWatcher && window.MutationObserver) {
      panel._dlgVoiceWatcher = new MutationObserver(function () {
        if (panel.classList.contains('hidden')) {
          stopVoice();
          closeListen(false); // 切到别的标签页：停掉朗读整段
        }
      });
      panel._dlgVoiceWatcher.observe(panel, { attributes: true, attributeFilter: ['class'] });
    }
    panel.innerHTML = '';

    var wrap = document.createElement('div');
    wrap.className = 'dlg-wrap';
    panel.appendChild(wrap);

    var hist = document.createElement('div');
    hist.className = 'dlg-hist';
    hist.innerHTML = '💬 <b>情景对话</b> —— 左侧先选大类，再选具体场景，右侧挑选对话练习。';
    wrap.appendChild(hist);

    var layout = document.createElement('div');
    layout.className = 'dlg-layout';
    layout.id = 'dlg-layout';
    layout.innerHTML =
      '<aside class="dlg-sidebar">' +
      '<div class="dlg-sidebar-sticky">' +
      '<div class="dlg-sidebar-head">场景目录</div>' +
      '<div class="dlg-sidebar-sub">二级：大类 → 场景</div>' +
      '<input class="dlg-cat-search" id="dlg-cat-search" type="text" placeholder="🔍 搜大类 / 场景…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />' +
      '<div class="dlg-cat-toc" id="dlg-cat-toc"></div>' +
      '</div></aside>' +
      '<div class="dlg-main">' +
      '<div class="dlg-main-head" id="dlg-main-head">' +
      '<h3 class="dlg-main-title" id="dlg-cat-title"></h3>' +
      '<input class="dlg-list-search" id="dlg-list-search" type="text" placeholder="🔍 搜标题 / 情景描述…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />' +
      '</div>' +
      '<div class="dlg-stage" id="dlg-stage"></div>' +
      '</div>';
    wrap.appendChild(layout);

    dlgUi = {
      layout: layout,
      stage: layout.querySelector('#dlg-stage'),
      catToc: layout.querySelector('#dlg-cat-toc'),
      catSearch: layout.querySelector('#dlg-cat-search'),
      listSearch: layout.querySelector('#dlg-list-search'),
      mainHead: layout.querySelector('#dlg-main-head'),
      catTitle: layout.querySelector('#dlg-cat-title'),
      category: '',
      listQ: '',
      catQ: '',
      page: 0,
      completedMap: {},
      highlightId: null,
      practicing: false,
      expandedGroups: {},
      lastStats: undefined,
      renderHist: null,
      refreshStats: null,
    };
    probeServer();

    function loadMeta() {
      return dlgApi('/api/dialogue/meta', function (off) { return off.getMeta(); }).then(function (m) {
        metaCache = metaWithGroups(m);
        return metaCache;
      });
    }

    // 页头：离线标签按 probeServer 的真实结果显示（SW 可能用缓存的旧统计应答，GET 成功不代表在线）
    function renderHist() {
      if (dlgUi.lastStats === undefined) return; // 统计还没返回，等 loadStats 渲染
      var s = dlgUi.lastStats;
      var head = '💬 <b>情景对话</b> —— 左侧先选大类，再选具体场景，右侧挑选对话练习。';
      var pending = pendingRecords();
      var tag = '';
      if (isOfflineMode()) {
        tag = ' <span style="color:#b45309">（' + (IN_APP ? '练习记录先暂存，稍后自动保存' : '离线模式 · 练习记录联网后自动同步') +
          (pending ? ' · 待同步 ' + pending + ' 条' : '') + '）</span>';
      } else if (pending) {
        tag = ' <span style="color:#b45309">（' + pending + ' 条离线练习记录待同步）</span>';
      }
      var body;
      if (s && s.total) {
        body = ' 累计 <b>' + s.total + '</b> 句 · 正确率 <b>' + s.accuracy + '%</b> · 完成 <b>' + s.completed + '</b> 篇。';
      } else if (s && s.offline) {
        body = ' 离线时暂时看不到累计统计。';
      } else {
        body = ' 还没有记录，来试试吧！';
      }
      hist.innerHTML = head + tag + body;
    }
    dlgUi.renderHist = renderHist;

    // 完成对话或离线记录补传后刷新页头统计与列表 ✓（练习进行中不重绘列表）
    function refreshStats() {
      return serverJson('/api/dialogue/stats')
        .then(function (s) {
          dlgUi.lastStats = s;
          dlgUi.completedMap = (s && s.completedMap) || {};
          renderHist();
          if (!dlgUi.practicing && dlgUi.category && document.body.contains(dlgUi.stage)) showList();
        })
        .catch(function (e) {
          console.warn('[dialogue] 刷新练习统计失败', e);
        });
    }
    dlgUi.refreshStats = refreshStats;

    function loadStats() {
      return dlgApi('/api/dialogue/stats', function (off) { return off.getStats(); })
        .then(function (s) {
          dlgUi.lastStats = s || null;
          renderHist();
          dlgUi.completedMap = (s && s.completedMap) || {};
        })
        .catch(function (e) {
          console.warn('[dialogue] 读取练习统计失败', e);
        });
    }

    function categoryKeys(m) {
      var cats = (m && m.categories) || {};
      var byCat = (m && m.byCategory) || {};
      return Object.keys(cats)
        .filter(function (key) {
          return byCat[key] > 0;
        })
        .sort(function (a, b) {
          var diff = (byCat[b] || 0) - (byCat[a] || 0);
          if (diff) return diff;
          return (cats[a].label || a).localeCompare(cats[b].label || b, 'zh');
        });
    }

    function pickDefaultCategory(m) {
      var keys = categoryKeys(m);
      if (!keys.length) return '';
      var bk = dlgBookmark();
      if (bk && bk.category && keys.indexOf(bk.category) >= 0) return bk.category;
      return keys[0];
    }

    function groupForCategory(catKey, m) {
      var gid = DLG_CAT_GROUP[catKey] || 'life_svc';
      var groups = groupsForMeta(m);
      for (var i = 0; i < groups.length; i++) {
        if (groups[i].id === gid) return gid;
        if ((groups[i].categories || []).some(function (c) { return c.id === catKey; })) return groups[i].id;
      }
      return gid;
    }

    function ensureGroupExpanded(gid) {
      if (gid) dlgUi.expandedGroups[gid] = true;
    }

    function renderCategoryToc(m) {
      m = metaWithGroups(m || metaCache);
      if (!m) return;
      var cats = m.categories || {};
      var groups = groupsForMeta(m);
      var q = (dlgUi.catQ || '').trim().toLowerCase();
      dlgUi.catToc.innerHTML = '';

      if (q) {
        categoryKeys(m).forEach(function (key) {
          var c = cats[key] || {};
          var label = (c.icon || '') + ' ' + (c.label || key);
          var gid = groupForCategory(key, m);
          var grp = groups.find(function (g) { return g.id === gid; }) || {};
          var grpLabel = grp.label || '';
          var hay = (label + ' ' + key + ' ' + grpLabel).toLowerCase();
          if (hay.indexOf(q) < 0) return;
          var item = document.createElement('div');
          item.className = 'dlg-cat-item' + (dlgUi.category === key ? ' active' : '');
          item.dataset.cat = key;
          var prefix = grp.label ? NCE.escapeHtml(grp.label) + ' · ' : '';
          item.innerHTML =
            '<span class="ico">' + NCE.escapeHtml(c.icon || '📁') + '</span>' +
            '<span class="lbl">' + prefix + NCE.escapeHtml(c.label || key) + '</span>' +
            '<span class="cnt">' + ((m.byCategory && m.byCategory[key]) || 0) + '</span>';
          item.onclick = function () { selectCategory(key); };
          dlgUi.catToc.appendChild(item);
        });
      } else {
        groups.forEach(function (g) {
          var groupWrap = document.createElement('div');
          groupWrap.className = 'dlg-group';
          var open = !!dlgUi.expandedGroups[g.id];
          var hd = document.createElement('div');
          hd.className = 'dlg-group-hd' + (open ? ' open' : '');
          hd.innerHTML =
            '<span class="chev">▶</span>' +
            '<span class="ico">' + NCE.escapeHtml(g.icon || '📁') + '</span>' +
            '<span class="lbl">' + NCE.escapeHtml(g.label || g.id) + '</span>' +
            '<span class="cnt">' + (g.count || 0) + '</span>';
          var items = document.createElement('div');
          items.className = 'dlg-group-items' + (open ? ' open' : '');
          (g.categories || []).forEach(function (entry) {
            var key = entry.id;
            var c = cats[key] || {};
            var item = document.createElement('div');
            item.className = 'dlg-cat-item nested' + (dlgUi.category === key ? ' active' : '');
            item.dataset.cat = key;
            item.innerHTML =
              '<span class="ico">' + NCE.escapeHtml(c.icon || '📁') + '</span>' +
              '<span class="lbl">' + NCE.escapeHtml(c.label || key) + '</span>' +
              '<span class="cnt">' + (entry.count || 0) + '</span>';
            item.onclick = function (ev) {
              ev.stopPropagation();
              selectCategory(key);
            };
            items.appendChild(item);
          });
          hd.onclick = function () {
            dlgUi.expandedGroups[g.id] = !dlgUi.expandedGroups[g.id];
            renderCategoryToc(m);
          };
          groupWrap.appendChild(hd);
          groupWrap.appendChild(items);
          dlgUi.catToc.appendChild(groupWrap);
        });
      }

      if (!dlgUi.catToc.children.length) {
        dlgUi.catToc.innerHTML = '<div class="dlg-hint">没有匹配的场景</div>';
        return;
      }
      var activeEl = dlgUi.catToc.querySelector('.dlg-cat-item.active');
      if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
    }

    function updateCategoryTitle(m) {
      m = metaWithGroups(m || metaCache);
      var cats = m.categories || {};
      var byCat = m.byCategory || {};
      var c = cats[dlgUi.category] || {};
      var n = byCat[dlgUi.category] || 0;
      var gid = groupForCategory(dlgUi.category, m);
      var grp = groupsForMeta(m).find(function (g) { return g.id === gid; }) || {};
      var prefix = grp.label ? NCE.escapeHtml(grp.label) + ' · ' : '';
      dlgUi.catTitle.innerHTML =
        prefix + NCE.escapeHtml((c.icon || '') + ' ' + (c.label || dlgUi.category)) +
        ' <span class="sub">共 ' + n + ' 篇</span>';
    }

    function selectCategory(key, opts) {
      opts = opts || {};
      if (!key) return;
      dlgUi.category = key;
      ensureGroupExpanded(groupForCategory(key, metaCache));
      if (!opts.keepPage) dlgUi.page = 0;
      if (!opts.keepListQ) {
        dlgUi.listQ = '';
        dlgUi.listSearch.value = '';
      }
      saveDlgBookmark({ category: key });
      renderCategoryToc(metaCache);
      updateCategoryTitle(metaCache);
      showList();
    }

    function filterDialogues(list) {
      var q = (dlgUi.listQ || '').trim().toLowerCase();
      if (!q) return list;
      return list.filter(function (item) {
        var hay =
          (item.title || '') + ' ' + (item.titleCn || '') + ' ' + (item.scene || '');
        return hay.toLowerCase().indexOf(q) >= 0;
      });
    }

    function buildDisplayUnits(list, meta) {
      var chains = (meta && meta.chains) || [];
      var chainIdSet = new Set();
      chains.forEach(function (ch) {
        (ch.partIds || []).forEach(function (id) {
          chainIdSet.add(id);
        });
      });
      var units = [];
      chains.forEach(function (ch) {
        var parts = list.filter(function (item) {
          return ch.partIds && ch.partIds.indexOf(item.id) >= 0;
        });
        if (!parts.length) return;
        parts.sort(function (a, b) {
          return (a.chain && a.chain.part || 0) - (b.chain && b.chain.part || 0);
        });
        units.push({ type: 'chain', chain: ch, parts: parts });
      });
      list.forEach(function (item) {
        if (!chainIdSet.has(item.id)) units.push({ type: 'item', item: item });
      });
      return units;
    }

    function unitHasId(unit, id) {
      if (unit.type === 'item') return unit.item.id === id;
      return unit.parts.some(function (p) {
        return p.id === id;
      });
    }

    function pageForDialogue(list, meta, id) {
      if (!id) return 0;
      var units = buildDisplayUnits(list, meta);
      for (var i = 0; i < units.length; i++) {
        if (unitHasId(units[i], id)) return Math.floor(i / PER_PAGE);
      }
      return 0;
    }

    function scrollToHighlight() {
      if (!dlgUi.highlightId) return;
      var el = dlgUi.stage.querySelector('[data-dlg-id="' + dlgUi.highlightId + '"]');
      dlgUi.highlightId = null;
      if (el) {
        el.classList.add('active');
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        setTimeout(function () {
          el.classList.remove('active');
        }, 2000);
      }
    }

    function showList() {
      stopVoice();
      closeListen(false);
      dlgUi.practicing = false;
      dlgUi.layout.classList.remove('dlg-practicing');
      dlgUi.mainHead.classList.remove('hidden');

      if (!dlgUi.category) {
        dlgUi.stage.innerHTML = '<div class="dlg-hint">请从左侧选择一个场景</div>';
        return;
      }

      var qs = '?category=' + encodeURIComponent(dlgUi.category);
      dlgUi.stage.innerHTML = '<div class="dlg-hint">加载对话列表…</div>';
      Promise.all([
        dlgApi('/api/dialogue/list' + qs, function (off) { return off.listDialogues(dlgUi.category); }),
        metaCache
          ? Promise.resolve(metaCache)
          : dlgApi('/api/dialogue/meta', function (off) { return off.getMeta(); }),
        dlgApi('/api/dialogue/stats', function (off) { return off.getStats(); }).catch(function () {
          return null;
        }),
      ])
        .then(function (res) {
          var d = res[0];
          var meta = res[1] || metaCache;
          if (meta && meta.chains) metaCache = meta;
          if (res[2] && res[2].completedMap) dlgUi.completedMap = res[2].completedMap;

          var list = filterDialogues((d && d.dialogues) || []);
          if (!list.length) {
            dlgUi.stage.innerHTML =
              '<div class="dlg-hint">' +
              (dlgUi.listQ ? '没有匹配的对话，试试换个关键词' : '该场景暂无对话内容') +
              '</div>';
            return;
          }

          if (dlgUi.highlightId) {
            dlgUi.page = pageForDialogue(list, metaCache, dlgUi.highlightId);
          }

          var units = buildDisplayUnits(list, metaCache);
          var totalPages = Math.max(1, Math.ceil(units.length / PER_PAGE));
          if (dlgUi.page >= totalPages) dlgUi.page = totalPages - 1;
          if (dlgUi.page < 0) dlgUi.page = 0;
          var slice = units.slice(dlgUi.page * PER_PAGE, dlgUi.page * PER_PAGE + PER_PAGE);

          dlgUi.stage.innerHTML = '<div id="dlg-list-root"></div>';
          var root = dlgUi.stage.querySelector('#dlg-list-root');

          slice.forEach(function (unit) {
            if (unit.type === 'chain') {
              var ch = unit.chain;
              var parts = unit.parts;
              var block = document.createElement('div');
              block.className = 'dlg-chain';
              block.innerHTML =
                '<div class="dlg-chain-hd">' +
                '<div class="t">🔗 ' + NCE.escapeHtml(ch.titleCn || ch.title) +
                ' <span class="dlg-chain-badge">' + parts.length + ' 环</span></div>' +
                '<div class="s">完整对话链 · 按顺序练习</div>' +
                '</div><div class="dlg-chain-parts"></div>';
              var partsBox = block.querySelector('.dlg-chain-parts');
              parts.forEach(function (item) {
                partsBox.appendChild(makeListItem(item, true));
              });
              root.appendChild(block);
            } else {
              root.appendChild(makeListItem(unit.item, false));
            }
          });

          if (units.length > PER_PAGE) {
            var pager = document.createElement('div');
            pager.className = 'dlg-pager';
            pager.innerHTML =
              '<button type="button" id="dlg-pg-prev">上一页</button>' +
              '<span class="pg">第 ' + (dlgUi.page + 1) + ' / ' + totalPages + ' 页 · 共 ' + units.length + ' 组</span>' +
              '<button type="button" id="dlg-pg-next">下一页</button>';
            root.appendChild(pager);
            var prevBtn = pager.querySelector('#dlg-pg-prev');
            var nextBtn = pager.querySelector('#dlg-pg-next');
            prevBtn.disabled = dlgUi.page <= 0;
            nextBtn.disabled = dlgUi.page >= totalPages - 1;
            prevBtn.onclick = function () {
              if (dlgUi.page > 0) {
                dlgUi.page--;
                showList();
              }
            };
            nextBtn.onclick = function () {
              if (dlgUi.page < totalPages - 1) {
                dlgUi.page++;
                showList();
              }
            };
          }

          requestAnimationFrame(scrollToHighlight);
        })
        .catch(function (e) {
          console.error('[dialogue] 加载列表失败', e);
          dlgUi.stage.innerHTML = '<div class="dlg-hint">加载失败，请稍后重试</div>';
        });
    }

    function makeListItem(item, inChain) {
      var el = document.createElement('div');
      el.className = inChain ? 'dlg-chain-part' : 'dlg-item';
      el.dataset.dlgId = item.id;
      var done = dlgUi.completedMap[item.id];
      if (done && done.count > 0) el.classList.add('done');
      var catLabel = (metaCache && metaCache.categories[item.category]) || {};
      var partLabel = item.chain
        ? '<div class="p">第 ' + item.chain.part + ' / ' + item.chain.parts + ' 环</div>'
        : '';
      var prog =
        done && done.count > 0
          ? '<span class="prog ' + accClass(done.best || 0) + '" title="已完成 ' + done.count + ' 次">最佳 ' + (done.best || 0) + '%</span>'
          : '';
      el.innerHTML =
        partLabel +
        '<div class="t-row"><div class="t">' + NCE.escapeHtml(item.titleCn || item.title) +
        ' <span style="font-weight:400;color:#889;font-size:14px">' + NCE.escapeHtml(item.title) + '</span></div>' +
        prog + '</div>' +
        '<div class="s">' + NCE.escapeHtml(item.scene || '') + '</div>' +
        (inChain
          ? ''
          : '<div class="m">' + NCE.escapeHtml((catLabel.icon || '') + ' ' + (catLabel.label || item.category)) +
            ' · ' + item.practiceCount + ' 句练习 · 共 ' + item.turnCount + ' 轮</div>');
      el.onclick = function () {
        startDialogue(item.id);
      };
      return el;
    }

    function startDialogue(id) {
      closeListen(false); // 切换对话（含「下一环」）
      dlgUi.practicing = true;
      dlgUi.layout.classList.add('dlg-practicing');
      dlgUi.mainHead.classList.add('hidden');
      saveDlgBookmark({ category: dlgUi.category, dialogueId: id });
      dlgUi.highlightId = id;
      dlgUi.stage.innerHTML = '<div class="dlg-hint">加载对话…</div>';
      dlgApi('/api/dialogue/' + encodeURIComponent(id), function (off) { return off.getDialogue(id); })
        .then(function (dlg) {
          if (!dlg || !dlg.turns || !dlg.turns.length) {
            NCE.toast('对话内容为空', 'warn');
            showList();
            return;
          }
          runPractice(dlgUi.stage, dlg, {
            onNextPart: function (nextId) {
              startDialogue(nextId);
            },
            onBack: function () {
              window.scrollTo(0, 0);
              showList();
            },
            onComplete: function () {
              refreshStats();
            },
          });
        })
        .catch(function (e) {
          console.error('[dialogue] 加载对话失败', e);
          NCE.toast('加载对话失败', 'error');
          showList();
        });
    }

    dlgUi.catSearch.oninput = function () {
      dlgUi.catQ = dlgUi.catSearch.value;
      renderCategoryToc(metaCache);
    };
    dlgUi.listSearch.oninput = function () {
      dlgUi.listQ = dlgUi.listSearch.value;
      dlgUi.page = 0;
      showList();
    };

    Promise.all([loadMeta(), loadStats()])
      .then(function (res) {
        var m = res[0];
        var cat = pickDefaultCategory(m);
        if (!cat) {
          dlgUi.catToc.innerHTML = '<div class="dlg-hint">暂无对话内容</div>';
          dlgUi.stage.innerHTML = '<div class="dlg-hint">暂无对话内容</div>';
          return;
        }
        ensureGroupExpanded(groupForCategory(cat, m));
        // 首次进入默认展开全部大类，避免侧栏只见标题不见场景
        groupsForMeta(m).forEach(function (g) {
          dlgUi.expandedGroups[g.id] = true;
        });
        var bk = dlgBookmark();
        if (bk && bk.dialogueId) dlgUi.highlightId = bk.dialogueId;
        selectCategory(cat, { keepListQ: true });
      })
      .catch(function (e) {
        console.error('[dialogue] 加载元数据失败', e);
        dlgUi.catToc.innerHTML = '<div class="dlg-hint">加载失败</div>';
        dlgUi.stage.innerHTML = '<div class="dlg-hint">加载失败，请稍后重试</div>';
      });
  }

  function runPractice(stage, dlg, hooks) {
    hooks = hooks || {};
    var turnIdx = 0;
    var chatLog = [];
    var tally = { correct: 0, total: 0 };

    render();

    function render() {
      stopVoice(); // 进入下一轮前中止未完成的识别
      stage.innerHTML = '';
      var card = document.createElement('div');
      card.className = 'dlg-card';

      var catLabel = '';
      if (dlg.category && metaCache && metaCache.categories) {
        var c = metaCache.categories[dlg.category] || {};
        catLabel = (c.icon || '') + ' ' + (c.label || dlg.category);
      }

      card.innerHTML =
        '<div class="dlg-progress">' +
        '<span>' + NCE.escapeHtml(dlg.titleCn || dlg.title) +
        (dlg.chain
          ? ' <span class="dlg-chain-badge">链 ' + dlg.chain.part + '/' + dlg.chain.parts + '</span>'
          : '') +
        '</span>' +
        '<span class="dlg-progress-r">第 ' + (turnIdx + 1) + ' / ' + dlg.turns.length + ' 轮' +
        listenBtnHtml(true) + '</span>' +
        '</div>' +
        (dlg.chain
          ? '<div class="dlg-scene" style="background:#eef3ff;border-color:#c5d5f5">🔗 ' +
            NCE.escapeHtml(dlg.chain.titleCn || dlg.chain.title) + '</div>'
          : '') +
        (dlg.scene ? '<div class="dlg-scene">📍 ' + NCE.escapeHtml(dlg.scene) + '</div>' : '') +
        '<div class="dlg-chat" id="dlg-chat"></div>' +
        '<div id="dlg-active"></div>';
      stage.appendChild(card);
      bindListenOpen(card, dlg);

      var chatBox = card.querySelector('#dlg-chat');
      chatLog.forEach(function (entry) {
        appendBubble(chatBox, entry);
      });
      chatBox.scrollTop = chatBox.scrollHeight;

      var active = card.querySelector('#dlg-active');
      var turn = dlg.turns[turnIdx];

      if (!turn) {
        finish();
        return;
      }

      if (turn.practice) {
        showPracticeTurn(active, turn);
      } else {
        showPartnerTurn(active, turn, function () {
          chatLog.push({ role: turn.role, en: turn.en, cn: turn.cn, practice: false });
          turnIdx++;
          render();
        });
      }
    }

    function appendBubble(box, entry) {
      var b = document.createElement('div');
      var cls = entry.practice ? 'dlg-bubble you' : 'dlg-bubble them';
      if (entry.correct === true) cls += ' ok';
      if (entry.correct === false) cls += ' bad';
      b.className = cls;
      b.innerHTML =
        '<div class="role">' + NCE.escapeHtml(entry.role) + '</div>' +
        '<div class="say">' +
        (NCE.speakBtnHtml && (entry.en || entry.userText) ? NCE.speakBtnHtml(entry.en || entry.userText) : '') +
        '<span>' + NCE.escapeHtml(entry.en || entry.userText || '') + '</span></div>' +
        (entry.cn ? '<div class="cn">' + NCE.escapeHtml(entry.cn) + '</div>' : '');
      if (NCE.bindSpeakClicks) NCE.bindSpeakClicks(b);
      box.appendChild(b);
    }

    function showPartnerTurn(active, turn, onNext) {
      active.innerHTML =
        '<div class="dlg-bubble them" style="max-width:100%">' +
        '<div class="role">' + NCE.escapeHtml(turn.role) + '</div>' +
        NCE.escapeHtml(turn.en) +
        '<div class="cn">' + NCE.escapeHtml(turn.cn) + '</div>' +
        '</div>' +
        '<div class="dlg-actions">' +
        '<button class="dlg-btn mini" id="dlg-speak">🔊 朗读</button>' +
        (SpeechRec ? '<button class="dlg-btn mini" id="dlg-shadow">🎤 跟读</button>' : '') +
        asrInstallBtnHtml() +
        '<button class="dlg-btn primary" id="dlg-continue">继续 →</button>' +
        '</div>' +
        '<div class="dlg-shadow-fb" id="dlg-shadow-fb"></div>';
      practiceAutoSpeak(turn.en);
      active.querySelector('#dlg-speak').onclick = function () {
        NCE.speak(turn.en);
      };

      // 跟读：先播标准音，再识别用户跟读，宽松比对给即时反馈；不计分不上报。
      // 识别不可用（离线且没有本机识别包）时降级：播标准音后录下用户跟读，回放对比、自评
      var shadowBtn = active.querySelector('#dlg-shadow');
      if (shadowBtn) {
        var shadowFb = active.querySelector('#dlg-shadow-fb');
        var resetShadowBtn = function () {
          shadowBtn.textContent = '🎤 跟读';
          shadowBtn.classList.remove('rec');
        };
        // 听标准音 / 录音阶段被 stopVoice 打断：按钮复位，清掉「正在录下你的跟读」这类已过时的提示
        var cancelShadow = function () {
          resetShadowBtn();
          shadowFb.innerHTML = '';
        };
        var clearShadowCancel = function () {
          if (voiceCancel === cancelShadow) voiceCancel = null;
        };
        var shadowWithRecognition = function () {
          startVoice({
            phrases: [turn.en],
            onStart: function (info) {
              shadowBtn.textContent = '🛑 跟读中…点击停止' + (info && info.local ? '（本机识别）' : '');
            },
            onResult: function (text) {
              var sim = speechSimilarity(text, turn.en);
              if (sim >= 0.65) {
                shadowFb.innerHTML = '<span class="ok">跟读得不错 ✓</span>';
              } else {
                shadowFb.innerHTML =
                  '<span class="bad">再试一次（你说的是: ' + NCE.escapeHtml(text) + '）</span>';
              }
            },
            onEnd: resetShadowBtn,
          });
        };
        var renderShadowReview = function (url) {
          shadowFb.innerHTML =
            '<div>📼 ' + (IN_APP ? '' : '离线') + '跟读回放（不识别、不计分、不上报），和标准音对比一下：</div>' +
            '<div class="dlg-actions" style="margin-top:6px">' +
            '<button class="dlg-btn mini" type="button" id="dlg-play-mine">▶ 我的跟读</button>' +
            '<button class="dlg-btn mini" type="button" id="dlg-play-std">🔊 标准音</button>' +
            '<button class="dlg-btn mini" type="button" id="dlg-self-ok">👍 读得不错</button>' +
            '<button class="dlg-btn mini" type="button" id="dlg-self-again">🔁 再练一次</button>' +
            '</div><div id="dlg-self-note"></div>';
          var player = new Audio(url);
          shadowFb.querySelector('#dlg-play-mine').onclick = function () {
            if (window.speechSynthesis) {
              try { speechSynthesis.cancel(); } catch (e) {}
            }
            player.currentTime = 0;
            player.play().catch(function (e) {
              console.warn('[dialogue] 回放跟读录音失败', e);
              NCE.toast('回放失败，请再录一次', 'warn');
            });
          };
          shadowFb.querySelector('#dlg-play-std').onclick = function () {
            player.pause();
            NCE.speak(turn.en);
          };
          shadowFb.querySelector('#dlg-self-ok').onclick = function () {
            shadowFb.querySelector('#dlg-self-note').innerHTML = '<span class="ok">已自评：读得不错 ✓</span>';
          };
          shadowFb.querySelector('#dlg-self-again').onclick = function () {
            player.pause();
            shadowBtn.click();
          };
        };
        var shadowOffline = function () {
          if (!hasRecorder()) {
            resetShadowBtn();
            shadowFb.innerHTML = '<span>' + NO_REC_TEXT + '：跟着标准音读一遍，自己对照（可点 🔊 朗读 再听）</span>';
            return;
          }
          voiceCancel = cancelShadow; // 覆盖等麦克风授权和录音中两段
          startRecording({
            maxMs: recordLimitMs(turn.en),
            onStart: function () {
              shadowBtn.textContent = '⏺ 录音中…点击结束';
              shadowFb.innerHTML = '<span>' + NO_REC_TEXT + '：正在录下你的跟读，结束后可回放对比</span>';
            },
            onDone: function (url) {
              clearShadowCancel();
              resetShadowBtn();
              renderShadowReview(url);
            },
            onFail: function (err) {
              clearShadowCancel();
              resetShadowBtn();
              console.warn('[dialogue] 离线跟读录音失败', err);
              shadowFb.innerHTML =
                '<span class="bad">无法录音（' + NCE.escapeHtml((err && (err.name || err.message)) || '未知原因') +
                '），请跟着标准音读一遍自己对照</span>';
            },
          });
        };
        shadowBtn.onclick = function () {
          if (activeRecording) {
            stopRecording(false); // 录音中再点 = 结束录音，进入回放
            return;
          }
          if (activeRec || ttsWaitTimer) {
            // 再点一次 = 停止（含还在播标准音的阶段）
            stopVoice();
            if (window.speechSynthesis) {
              try {
                speechSynthesis.cancel();
              } catch (e) {}
            }
            resetShadowBtn();
            return;
          }
          shadowFb.innerHTML = '';
          recheckAppAsr(); // 播标准音的时间足够查完，播完时按最新状态决定识别还是录音
          shadowBtn.textContent = '🔊 听标准音…';
          shadowBtn.classList.add('rec');
          NCE.speak(turn.en);
          voiceCancel = cancelShadow; // 听标准音期间被打断（如打开朗读整段）时复位
          afterTTS(function () {
            // 先清掉：识别阶段由 startVoice 的 onEnd 复位（startVoice 开头会调 stopVoice，不能让它误复位）
            clearShadowCancel();
            if (speechRecUsable()) shadowWithRecognition();
            else shadowOffline();
          });
        };
      }
      bindAsrInstall(active);
      updateVoiceButtons();

      var btn = active.querySelector('#dlg-continue');
      btn.onclick = onNext;
      btn.focus(); // 聚焦按钮后按回车会原生触发 click 推进；不再用 document.onkeydown（会与练习轮输入框回车双触发、跳过练习轮）
    }

    function showPracticeTurn(active, turn) {
      active.innerHTML =
        '<div class="dlg-prompt">🎭 你是 <b>' + NCE.escapeHtml(turn.role) + '</b>，请说出：</div>' +
        '<div class="dlg-scene" style="margin-bottom:10px;font-size:16px;color:#123;background:#f6f8fc;border-color:#dbe4ff">' +
        NCE.escapeHtml(turn.cn) + '</div>' +
        '<input class="dlg-input" id="dlg-input" maxlength="1000" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="输入英文台词，回车提交…" />' +
        '<div class="dlg-actions">' +
        '<button class="dlg-btn primary" id="dlg-submit">提交</button>' +
        (SpeechRec ? '<button class="dlg-btn" id="dlg-mic">🎤 开口说</button>' : '') +
        '<button class="dlg-btn" id="dlg-skip">显示答案</button>' +
        asrInstallBtnHtml() +
        '</div>' +
        '<div id="dlg-feedback"></div>';

      var input = active.querySelector('#dlg-input');
      var submitBtn = active.querySelector('#dlg-submit');
      var skipBtn = active.querySelector('#dlg-skip');
      var micBtn = active.querySelector('#dlg-mic');
      var feedback = active.querySelector('#dlg-feedback');
      bindAsrInstall(active);
      updateVoiceButtons();
      input.focus();

      var graded = false;

      function setBusy(busy) {
        submitBtn.disabled = busy;
        skipBtn.disabled = busy;
        input.disabled = busy;
        if (micBtn) micBtn.disabled = busy;
      }

      function doGrade(val, skipped) {
        if (graded) return;
        graded = true;
        stopVoice(); // 提交时中止仍在进行的识别
        setBusy(true);

        gradeTurn(dlg.id, turn.index, val || '')
          .then(function (r) {
            if (!r || r.error) {
              NCE.toast((r && r.error) || '判分失败', 'error');
              graded = false;
              setBusy(false);
              return;
            }
            // correct 为 null：作答已暂存但离线包里没有这条对话的判分键，联网后由服务端判分，本轮不计入正确率
            if (r.correct !== null) {
              tally.total++;
              if (r.correct) tally.correct++;
            }
            showTurnFeedback(r, val, skipped);
          })
          .catch(function (e) {
            console.error('[dialogue] 判分失败', e);
            NCE.toast(e && e.status ? e.message : '判分失败，请稍后重试', 'error');
            graded = false;
            setBusy(false);
          });
      }

      function showTurnFeedback(r, val, skipped) {
        var isLast = turnIdx + 1 >= dlg.turns.length;
        var pendingOnly = r.correct === null;
        var answerCnHtml = (r.cn || turn.cn)
          ? '<div class="dlg-cn">译：' + NCE.escapeHtml(r.cn || turn.cn) + '</div>'
          : '';
        var answersHtml = '';
        var primaryAnswer = '';
        if (!pendingOnly) {
          answersHtml = NCE.formatAnswersWithSpeak
            ? NCE.formatAnswersWithSpeak(r.answer, { btnClass: 'dlg-btn mini' })
            : NCE.escapeHtml(NCE.firstAnswer ? NCE.firstAnswer(r.answer) : r.answer);
          primaryAnswer = NCE.firstAnswer ? NCE.firstAnswer(r.answer) : r.answer;
        }
        var verdictHtml = pendingOnly
          ? '<div class="dlg-verdict">⏳ ' + (IN_APP ? '已暂存，稍后自动判分' : '已离线保存，联网后自动判分') + '</div>'
          : '<div class="dlg-verdict ' + (r.correct ? 'ok' : 'bad') + '">' +
            (r.correct ? '✓ 正确！' : (skipped ? '参考答案：' : '✗ 不对，看看参考答案')) + '</div>' +
            '<div class="dlg-answer">📖 ' + answersHtml + answerCnHtml + '</div>';
        feedback.innerHTML =
          verdictHtml +
          (r.offline ? '<div class="dlg-hint">本地判分 · 本轮记录会自动同步到服务端</div>' : '') +
          '<div class="dlg-actions">' +
          '<button class="dlg-btn primary" id="dlg-next">' + (isLast ? '完成对话 →' : '下一轮 →') + '</button>' +
          '</div>';

        chatLog.push({
          role: turn.role,
          en: primaryAnswer,
          userText: val,
          cn: turn.cn,
          practice: true,
          correct: r.correct,
        });

        if (NCE.bindSpeakClicks) NCE.bindSpeakClicks(feedback);
        if (!r.correct && primaryAnswer) practiceAutoSpeak(primaryAnswer);

        var nextBtn = feedback.querySelector('#dlg-next');
        nextBtn.focus();
        nextBtn.onclick = function () {
          turnIdx++;
          document.onkeydown = null;
          render();
        };
      }

      input.onkeydown = function (e) {
        if (e.key === 'Enter') doGrade(input.value.trim(), false);
      };
      submitBtn.onclick = function () {
        var val = input.value.trim();
        if (!val) {
          NCE.toast('先输入台词再提交', 'warn');
          return;
        }
        doGrade(val, false);
      };
      skipBtn.onclick = function () {
        doGrade('', true);
      };
      // 开口说：识别结果填入输入框并直接走 doGrade 判分链路（判分有口语等价容忍）
      if (micBtn) {
        micBtn.onclick = function () {
          recheckAppAsr();
          if (!canTryVoice()) {
            warnOfflineRec(); // 离线且没有本机识别包：提示改用键盘
            input.focus();
            return;
          }
          if (graded) return;
          if (activeRec) {
            stopVoice(); // 再点一次 = 停止，onend 会复位按钮
            return;
          }
          startVoice({
            onStart: function (info) {
              micBtn.textContent = '🛑 识别中…点击停止' + (info && info.local ? '（本机识别）' : '');
              micBtn.classList.add('rec');
            },
            onResult: function (text) {
              input.value = text;
              doGrade(text, false);
            },
            onEnd: function () {
              micBtn.textContent = '🎤 开口说';
              micBtn.classList.remove('rec');
            },
          });
        };
      }
    }

    // 完成记录：经 NCE.outbox 上报；网络失败时暂存并给中性提示，不弹红色报错、不再请求 stats
    function submitComplete(body) {
      if (!NCE.outbox) {
        NCE.api('/api/dialogue/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function () {
            if (hooks.onComplete) hooks.onComplete();
          })
          .catch(function (e) {
            console.warn('[dialogue] 完成记录上报失败', e);
          });
        return;
      }
      NCE.outbox
        .post('/api/dialogue/complete', body, {
          kind: OUTBOX_KIND,
          label: '情景对话完成记录',
          queuedMsg: IN_APP ? '已暂存，稍后自动保存' : '已离线保存，联网后自动同步',
        })
        .then(
          function (res) {
            if (res.queued) {
              probeServer();
              var note = stage.querySelector('#dlg-sync-note');
              if (note) note.textContent = IN_APP ? '📥 已暂存，稍后自动保存' : '📥 已离线保存，联网后自动同步';
              if (dlgUi && dlgUi.renderHist) dlgUi.renderHist();
              return;
            }
            setServerReachable(true);
            if (hooks.onComplete) hooks.onComplete();
          },
          function (e) {
            console.error('[dialogue] 完成记录被服务端拒收', e);
            NCE.toast('完成记录保存失败：' + e.message, 'bad');
          }
        );
    }

    function finish() {
      stopVoice();
      document.onkeydown = null;
      var acc = tally.total ? Math.round((tally.correct / tally.total) * 100) : 0;

      submitComplete({ id: dlg.id, correct: tally.correct, total: tally.total });

      stage.innerHTML = '';
      var card = document.createElement('div');
      card.className = 'dlg-card dlg-summary';
      var nextBtn =
        dlg.nextId
          ? '<button class="dlg-btn primary" id="dlg-next-part">下一环 →</button>'
          : '';
      card.innerHTML =
        '<div style="font-size:18px;font-weight:600;margin-bottom:8px">' + NCE.escapeHtml(dlg.titleCn || dlg.title) + '</div>' +
        (dlg.chain
          ? '<div class="sub">🔗 ' + NCE.escapeHtml(dlg.chain.titleCn || dlg.chain.title) +
            ' · 第 ' + dlg.chain.part + ' / ' + dlg.chain.parts + ' 环完成</div>'
          : '') +
        '<div class="big">' + acc + '%</div>' +
        '<div class="sub">本轮正确率 · 练习 ' + tally.total + ' 句 · 正确 ' + tally.correct + ' 句</div>' +
        '<div class="sub" id="dlg-sync-note"></div>' +
        '<div class="dlg-actions" style="justify-content:center;margin-top:16px">' +
        nextBtn +
        '<button class="dlg-btn primary" id="dlg-retry">再练一遍</button>' +
        listenBtnHtml() +
        '<button class="dlg-btn" id="dlg-back">返回列表</button>' +
        '</div>';
      stage.appendChild(card);
      bindListenOpen(card, dlg);

      if (dlg.nextId && hooks.onNextPart) {
        card.querySelector('#dlg-next-part').onclick = function () {
          hooks.onNextPart(dlg.nextId);
        };
      }

      card.querySelector('#dlg-retry').onclick = function () {
        turnIdx = 0;
        chatLog = [];
        tally = { correct: 0, total: 0 };
        render();
      };
      card.querySelector('#dlg-back').onclick = function () {
        if (hooks.onBack) hooks.onBack();
        else {
          window.scrollTo(0, 0);
          NCE.gotoTab('dialogue');
        }
      };
    }
  }

  window.addEventListener('online', function () {
    updateVoiceButtons();
    probeServer();
  });
  window.addEventListener('offline', function () {
    updateVoiceButtons();
    // 断外网不等于本机服务不可达（场景 A），重新探测一次再决定页头标签
    probeServer();
  });
  // 本机识别包状态变化（查询返回、下载中、下载完成）时刷新跟读 / 开口说 / 下载按钮
  if (NCE.localAsr) NCE.localAsr.onChange(updateVoiceButtons);

  // 可达性变化时刷新页头的离线标签
  reachListeners.push(function () {
    if (dlgUi && dlgUi.renderHist) dlgUi.renderHist();
  });

  // 离线记录补传完成：服务已可达，刷新统计（服务端已按原文重判，正确率以服务端为准）
  if (NCE.outbox) {
    NCE.outbox.onSynced(function (res) {
      if (!res || !res.synced) return;
      setServerReachable(true);
      var mine = (res.items || []).some(function (it) {
        return it.kind === OUTBOX_KIND || it.kind === OUTBOX_KIND_SRS;
      });
      if (!mine || !dlgUi) return;
      if (dlgUi.refreshStats) dlgUi.refreshStats();
    });
  }

  NCE.registerFeature({
    id: 'dialogue',
    label: '情景对话',
    icon: '💬',
    onShow: onShow,
  });
})();

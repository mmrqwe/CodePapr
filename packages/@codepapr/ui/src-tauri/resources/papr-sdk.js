(function () {
  'use strict';

  if (window.papr) return;

  var IPC_IDLE_TIMEOUT_MS = 300000;
  // 原型安全：普通对象字面量的 pending['__proto__'] 会命中 Object.prototype
  //（truthy 通过存在性检查，armIdleTimer 还会把 timer 写进原型，污染页面内
  // 所有对象）。null 原型对象上 '__proto__'/'constructor' 只是普通键。
  var pending = Object.create(null);
  var parentOrigin = window.__PAPR_PARENT_ORIGIN || '*';
  var documentId = createId();
  var currentTheme = null;
  var currentMode = null;
  var themeListeners = [];
  var boundsListeners = [];
  // app_publish 下行事件订阅表：channel -> [cb]（null 原型，防原型键污染）
  var eventListeners = Object.create(null);
  // seq 去重：channel -> 本页已消费过的最大 seq。实时事件与 db 回放
  // （inbox:<channel>）可能重叠（挂载竞态排队冲刷、订阅时序竞态），
  // seq 按 app+channel 单调递增，seq <= 已见值的实时事件按重复丢弃。
  var lastSeenSeq = Object.create(null);

  function createId() {
    return typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
  }

  function subscribe(list, cb, onEmpty) {
    var subscribed = true;
    list.push(cb);
    return function unsubscribe() {
      if (!subscribed) return;
      subscribed = false;
      var index = list.indexOf(cb);
      if (index >= 0) list.splice(index, 1);
      if (onEmpty && list.length === 0) onEmpty();
    };
  }

  function noteSeenSeq(channel, seq) {
    if (!channel || typeof seq !== 'number' || !(seq > 0)) return;
    var seen = lastSeenSeq[channel];
    if (typeof seen !== 'number' || seq > seen) lastSeenSeq[channel] = seq;
  }

  // db.get('inbox:<channel>') 回放即视为已消费：记下各条 seq，
  // 之后冲刷补发的同 seq 实时事件会被丢弃。
  function trackInboxReplay(key, value) {
    if (typeof key !== 'string' || key.indexOf('inbox:') !== 0 || !Array.isArray(value)) return;
    var channel = key.slice('inbox:'.length);
    for (var i = 0; i < value.length; i++) {
      var item = value[i];
      if (item && typeof item === 'object') noteSeenSeq(channel, item.seq);
    }
  }

  function dispatchAppEvent(payload) {
    var channel = payload && typeof payload.channel === 'string' ? payload.channel : '';
    if (!channel) return;
    // 原型键防御：与 pending 同理，'__proto__' 等在 null 原型对象上只是普通键，
    // 但仍显式拒绝，避免监听表被构造出意外分支。
    if (channel === '__proto__' || channel === 'constructor' || channel === 'prototype') return;
    var listeners = eventListeners[channel];
    if (!listeners) return;
    listeners = listeners.slice();
    var seq = payload && typeof payload.seq === 'number' ? payload.seq : 0;
    var seen = lastSeenSeq[channel];
    if (seq > 0 && typeof seen === 'number' && seq <= seen) return;
    var event = {
      channel: channel,
      seq: seq,
      ts: payload && typeof payload.ts === 'number' ? payload.ts : 0,
      payload: payload ? payload.payload : undefined
    };
    noteSeenSeq(channel, seq);
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](event); } catch (e) { /* listener errors are isolated */ }
    }
    try { window.dispatchEvent(new CustomEvent('papr-app-event', { detail: event })); } catch (e) { /* noop */ }
  }

  function applyTheme(payload) {
    // 协议 v2：{ theme: 'paper-dark', mode: 'dark', dark: true }
    // 协议 v1（向后兼容）：{ dark: true } → 深浅二元
    var themeId = payload && typeof payload.theme === 'string' && payload.theme ? payload.theme : null;
    var mode = payload && (payload.mode === 'dark' || payload.mode === 'light') ? payload.mode : null;
    var dark = payload ? !!payload.dark : false;
    var nextMode = mode || (dark ? 'dark' : 'light');
    var nextTheme = themeId || (nextMode === 'dark' ? 'paper-dark' : 'paper-light');
    var stateKey = nextTheme + '|' + nextMode;
    if (currentTheme === stateKey) return;
    currentTheme = stateKey;
    currentMode = nextMode;
    var root = document.documentElement;
    if (root) {
      root.setAttribute('data-theme', nextTheme);
      root.setAttribute('data-mode', nextMode);
      root.classList.toggle('dark', nextMode === 'dark');
      try { root.style.colorScheme = nextMode; } catch (e) { /* older engines */ }
    }
    var listeners = themeListeners.slice();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](nextMode); } catch (e) { /* listener errors are isolated */ }
    }
    try { window.dispatchEvent(new CustomEvent('papr-theme-change', { detail: { theme: nextTheme, mode: nextMode } })); } catch (e) { /* noop */ }
  }

  // Settle locally even when the parent has gone away. A cancellation at teardown
  // is one-way: it must not own another 5-minute timer.
  function abandon(reqId, entry, code, message) {
    if (entry !== pending[reqId]) return;
    delete pending[reqId];
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.type === 'papr://agent.run') {
      try {
        window.parent.postMessage({
          __papr: true, documentId: documentId, type: 'papr://agent.cancel',
          reqId: createId(), payload: { reqId: reqId }
        }, parentOrigin);
      } catch (e) { /* parent is unavailable */ }
    }
    var error = new Error(message);
    error.code = code;
    entry.reject(error);
  }

  window.addEventListener('pagehide', function () {
    Object.keys(pending).forEach(function (reqId) {
      abandon(reqId, pending[reqId], 'CANCELLED', 'Papr document was unloaded');
    });
  });

  function armIdleTimer(reqId) {
    var entry = pending[reqId];
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.waiting) {
      entry.timer = null;
      return;
    }
    entry.timer = setTimeout(function () {
      abandon(reqId, entry, 'TIMEOUT', 'Papr IPC timeout: ' + entry.type + ' (reqId=' + reqId + ')');
    }, entry.idleTimeoutMs);
  }

  function send(type, payload, onProgress) {
    var reqId = createId();

    var promise = new Promise(function (resolve, reject) {
      pending[reqId] = {
        resolve: resolve,
        reject: reject,
        onProgress: onProgress,
        type: type,
        idleTimeoutMs: IPC_IDLE_TIMEOUT_MS,
        waiting: false,
        timer: null
      };

      try {
        window.parent.postMessage({
          __papr: true,
          documentId: documentId,
          reqId: reqId,
          type: type,
          payload: payload
        }, parentOrigin);
      } catch (error) {
        delete pending[reqId];
        reject(error);
        return;
      }

      armIdleTimer(reqId);
    });

    promise.reqId = reqId;
    return promise;
  }

  // #26：与父侧 usePaprBridge 的 origin+source 双校验对等——只接受嵌入页
  // （window.parent）发来的消息。旧实现不校验来源：任何持有本窗口引用的
  // 页面（如恶意弹窗）都能伪造 papr 响应/主题消息。
  function isFromParent(event) {
    return event.source === window.parent;
  }

  window.addEventListener('message', function (event) {
    if (!isFromParent(event)) return;
    var data = event.data;
    if (!data || !data.__papr) return;
    if (data.documentId && data.documentId !== documentId) return;

    if (data.type === 'papr://agent.idle') {
      var idle = data.payload || {};
      var run = pending[idle.reqId];
      if (!run || run.type !== 'papr://agent.run') return;
      if (Number.isFinite(idle.idleTimeoutMs) && idle.idleTimeoutMs >= IPC_IDLE_TIMEOUT_MS) {
        run.idleTimeoutMs = Math.min(idle.idleTimeoutMs, 2147483647);
      }
      run.waiting = idle.waiting === true;
      armIdleTimer(idle.reqId);
      return;
    }

    if (data.type === 'papr://theme') {
      applyTheme(data.payload);
      return;
    }

    // app_publish 下行推送（无 reqId）：主窗口在事件落库后广播给已挂载的 iframe。
    // isFromParent 已校验来源，非父窗口的伪造事件到不了这里。
    if (data.type === 'papr://event') {
      dispatchAppEvent(data.payload);
      return;
    }

    if (data.type === 'papr://window.bounds') {
      var listeners = boundsListeners.slice();
      for (var bi = 0; bi < listeners.length; bi++) {
        try { listeners[bi](data.payload); } catch (e) { /* listener errors are isolated */ }
      }
      return;
    }

    var reqId = data.reqId;
    // 防御性校验（null 原型下本不必要）：拒绝原型相关键名，杜绝任何
    // 原型链访问路径。
    if (reqId === '__proto__' || reqId === 'constructor' || reqId === 'prototype') {
      return;
    }
    var p = pending[reqId];
    if (!p) return;

    if (data.type === 'stream') {
      armIdleTimer(reqId);
      if (p.onProgress) p.onProgress(data.event);
      return;
    }

    if (p.timer) clearTimeout(p.timer);
    delete pending[reqId];
    if (data.error) {
      var err = new Error(data.error.message || 'Papr IPC error');
      if (data.error.code) err.code = data.error.code;
      if (data.error.detail) err.detail = data.error.detail;
      p.reject(err);
    } else {
      p.resolve(data.result);
    }
  });

  window.papr = {
    db: {
      get: function (key) {
        return send('papr://db.get', { key: key }).then(function (raw) {
          if (raw === null || raw === undefined) return null;
          try {
            var parsed = JSON.parse(raw);
            trackInboxReplay(key, parsed);
            return parsed;
          } catch (e) {
            return raw;
          }
        });
      },
      set: function (key, value) {
        return send('papr://db.set', { key: key, value: value });
      },
      delete: function (key) {
        return send('papr://db.delete', { key: key });
      },
      keys: function () {
        return send('papr://db.keys');
      }
    },
    agent: {
      run: function (opts, onProgress) {
        return send('papr://agent.run', {
          agent: opts.agent,
          agentName: opts.agent,
          task: opts.task,
          model: opts.model
        }, onProgress);
      },
      cancel: function (reqId) {
        return send('papr://agent.cancel', { reqId: reqId });
      }
    },
    http: {
      request: function (opts) {
        opts = opts || {};
        return send('papr://http.request', {
          method: opts.method,
          url: opts.url,
          headers: opts.headers,
          body: opts.body,
          maxBytes: opts.maxBytes
        });
      },
      get: function (url, maxBytesOrOpts) {
        if (maxBytesOrOpts && typeof maxBytesOrOpts === 'object') {
          return send('papr://http.request', {
            method: 'GET',
            url: url,
            headers: maxBytesOrOpts.headers,
            maxBytes: maxBytesOrOpts.maxBytes
          });
        }
        return send('papr://http.get', { url: url, maxBytes: maxBytesOrOpts });
      },
      post: function (url, body, contentType) {
        return send('papr://http.post', {
          url: url,
          body: body,
          contentType: contentType
        });
      }
    },
    fs: {
      readFile: function (path, maxBytesOrOpts) {
        if (maxBytesOrOpts && typeof maxBytesOrOpts === 'object') {
          return send('papr://fs.read', {
            path: path,
            maxBytes: maxBytesOrOpts.maxBytes,
            encoding: maxBytesOrOpts.encoding
          });
        }
        return send('papr://fs.read', { path: path, maxBytes: maxBytesOrOpts });
      },
      writeFile: function (path, content, opts) {
        return send('papr://fs.write', {
          path: path,
          content: content,
          encoding: opts && opts.encoding
        });
      },
      exists: function (path) {
        return send('papr://fs.exists', { path: path });
      },
      list: function (path) {
        return send('papr://fs.list', { path: path });
      },
      delete: function (path) {
        return send('papr://fs.delete', { path: path });
      }
    },
    events: {
      // 订阅编程 Agent 经 app_publish 推送到本频道的事件（实时下行）。
      // 回调收到 { channel, seq, ts, payload }；返回取消订阅函数。
      // 历史事件用 papr.db.get('inbox:<channel>') 读取。
      on: function (channel, cb) {
        if (typeof channel !== 'string' || !channel || typeof cb !== 'function') {
          return function unsubscribe() {};
        }
        if (!eventListeners[channel]) eventListeners[channel] = [];
        return subscribe(eventListeners[channel], cb, function () { delete eventListeners[channel]; });
      }
    },
    window: {
      getBounds: function () {
        return send('papr://window.getBounds');
      },
      setSize: function (opts) {
        return send('papr://window.setSize', opts || {});
      },
      onBounds: function (cb) {
        if (typeof cb !== 'function') {
          return function unsubscribe() {};
        }
        return subscribe(boundsListeners, cb);
      }
    },
    app: {
      info: function () {
        return send('papr://app.info').then(function (info) {
          if (info && typeof info === 'object') {
            info.backendUrl = window.__PAPR_BACKEND_URL || info.backendUrl || null;
          }
          return info;
        });
      },
      backendUrl: function () {
        return window.__PAPR_BACKEND_URL || null;
      },
      theme: function () {
        return currentTheme;
      },
      onThemeChange: function (cb) {
        if (typeof cb !== 'function') return function unsubscribe() {};
        var unsubscribe = subscribe(themeListeners, cb);
        if (currentMode) {
          try { cb(currentMode); } catch (e) { /* listener errors are isolated */ }
        }
        return unsubscribe;
      }
    }
  };

  // 父窗口加载检测握手：SDK 执行即证明真实应用页面已渲染（协议层错误页
  // 404/403 不注入 SDK）。父侧 AppModal 以此区分「加载失败」与「页面正常」，
  // 因为 iframe 的 onLoad 对协议错误响应同样会触发。
  function announceReady(eventsReady) {
    try {
      var message = { __papr: true, documentId: documentId, type: 'papr://app-ready' };
      var backendUrl = typeof window.__PAPR_BACKEND_URL === 'string' ? window.__PAPR_BACKEND_URL : undefined;
      if (typeof eventsReady === 'boolean' || backendUrl) {
        message.payload = { eventsReady: eventsReady, backendUrl: backendUrl };
      }
      window.parent.postMessage(message, parentOrigin);
    } catch (e) { /* 跨源受限时忽略：父侧有超时兜底 */ }
  }
  // The injected SDK runs before the app's modules. Identify this document now
  // so requests work during startup, but let the host keep the first publication
  // queued until the app's scripts and DOMContentLoaded handlers have run.
  if (document.readyState === 'loading' || document.readyState === 'interactive') {
    announceReady(false);
    window.addEventListener('load', function () { announceReady(true); }, { once: true });
  } else {
    announceReady();
  }
  // Back/forward cache restores the SDK without executing this script again.
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) announceReady();
  });

  function emitConsole(level, args) {
    try {
      var parts = [];
      for (var i = 0; i < args.length; i++) {
        var value = args[i];
        if (typeof value === 'string') {
          parts.push(value);
        } else {
          try {
            parts.push(JSON.stringify(value));
          } catch (err) {
            parts.push(String(value));
          }
        }
      }
      window.parent.postMessage({
        __papr: true,
        documentId: documentId,
        type: 'papr://console',
        payload: { level: level, message: parts.join(' '), ts: Date.now() }
      }, parentOrigin);
    } catch (e) { /* 父窗口不可达时忽略 */ }
  }

  var nativeConsole = window.console || {};
  var levels = ['log', 'info', 'warn', 'error', 'debug'];
  for (var li = 0; li < levels.length; li++) {
    (function (level) {
      var orig = nativeConsole[level] ? nativeConsole[level].bind(nativeConsole) : function () {};
      nativeConsole[level] = function () {
        emitConsole(level, arguments);
        try { orig.apply(nativeConsole, arguments); } catch (e) { /* noop */ }
      };
    })(levels[li]);
  }

  window.addEventListener('error', function (event) {
    emitConsole('error', [event.message || 'Uncaught error', event.filename || '', event.lineno || '']);
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event && event.reason;
    emitConsole('error', ['Unhandled rejection', reason]);
  });
})();

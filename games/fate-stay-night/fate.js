/*!
 * Fate/stay night 한글판 — ONScripter Web shell
 *
 * Runs the original ONScripter game data (script + archives) in the browser through
 * the WebAssembly build of OnscripterYuri v0.7.7beta (GPL-2.0).
 *   Engine source: https://github.com/YuriSizuku/OnscripterYuri
 *
 * Compared with the upstream web sample this shell adds:
 *   - streaming lazyload of game data (single files or multi-part chunks) with progress UI
 *   - touch toolbar (game menu / skip / auto / save backup / fullscreen)
 *   - save backup (export / import .zip) on top of the engine's IndexedDB save directory
 *   - responsive layout and Korean UI
 */
(function () {
  'use strict';

  var metaIndex = document.querySelector('meta[onsyuri_index]');
  var metaJs = document.querySelector('meta[onsyuri_js]');
  var INDEX_URL = (metaIndex && (metaIndex.getAttribute('onsyuri_index') || metaIndex.content)) || 'onsyuri_index.json';
  var JS_URL = (metaJs && (metaJs.getAttribute('onsyuri_js') || metaJs.content)) || 'onsyuri.js';
  var SETTINGS_KEY = 'fate-stay-night:settings';

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  function $(id) { return document.getElementById(id); }
  var el = {
    body: document.body,
    stage: $('stage'),
    canvas: $('canvas'),
    video: $('video'),
    loader: $('loader'),
    barWrap: $('loader-bar-wrap'),
    loaderBar: $('loader-bar'),
    loaderMsg: $('loader-msg'),
    loaderPct: $('loader-pct'),
    loaderDetail: $('loader-detail'),
    loaderError: $('loader-error'),
    loaderErrorMsg: $('loader-error-msg'),
    loaderRetry: $('loader-retry'),
    touchbar: $('touchbar'),
    btnHelp: $('btn-help'),
    panelHelp: $('panel-help'),
    panelBackup: $('panel-backup'),
    backupStatus: $('backup-status'),
    btnExport: $('btn-export'),
    btnImport: $('btn-import'),
    importFile: $('import-file'),
    optStretch: $('opt-stretch'),
    toast: $('toast')
  };

  // ---------------------------------------------------------------------------
  // Globals the engine (onsyuri.wasm) talks to
  // ---------------------------------------------------------------------------
  window.g_onsyuri_index = {};
  window.g_onsyuri_filemap = {};
  window.g_onsyuri_module = {};
  window.g_screen_width = 640;
  window.g_screen_height = 480;

  var S = {
    engineReady: false,
    frameSeen: false,
    readyAt: 0,
    pending: 0,
    activeTask: null,
    error: null,
    loaderHidden: false,
    loaderHideTimer: 0,
    screenRatio: 4 / 3,
    stretch: false,
    skipOn: false,
    autoOn: false,
    persistAsked: false,
    toastTimer: 0
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  function fmtBytes(n) {
    if (!isFinite(n) || n < 0) return '';
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }
  function baseName(p) {
    var s = String(p).replace(/\\/g, '/');
    return s.substring(s.lastIndexOf('/') + 1);
  }
  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  function clampText(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

  function toast(message, ms) {
    if (!message) return;
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () { el.toast.classList.remove('show'); }, ms || 2400);
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('엔진 스크립트를 불러오지 못했습니다: ' + src)); };
      document.body.appendChild(s);
    });
  }

  function loadSettings() {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        var j = JSON.parse(raw);
        S.stretch = !!j.stretch;
      }
    } catch (e) { /* storage may be unavailable */ }
    if (el.optStretch) el.optStretch.checked = S.stretch;
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ stretch: S.stretch })); } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Layout: fit the canvas into #stage (contain, or stretch when opted in)
  // ---------------------------------------------------------------------------
  function layout() {
    var sw = window.g_screen_width || 640;
    var sh = window.g_screen_height || 480;
    var ratio = sw / sh;
    S.screenRatio = ratio;
    var cw = el.stage.clientWidth;
    var ch = el.stage.clientHeight;
    if (!cw || !ch) return;
    var w, h;
    if (S.stretch) {
      w = cw; h = ch;
    } else if (cw / ch > ratio) {
      h = ch; w = Math.round(ch * ratio);
    } else {
      w = cw; h = Math.round(cw / ratio);
    }
    el.canvas.style.width = w + 'px';
    el.canvas.style.height = h + 'px';
    el.video.style.width = w + 'px';
    el.video.style.height = h + 'px';
  }
  // Called by the wasm side (EM_ASM) right after the SDL window has been created.
  window.scale_full = function (docobj, ratio) {
    if (ratio > 0) S.screenRatio = ratio;
    layout();
    return { w: el.canvas.style.width, h: el.canvas.style.height };
  };
  window.addEventListener('resize', layout);
  window.addEventListener('orientationchange', function () { setTimeout(layout, 120); });
  if (window.visualViewport) window.visualViewport.addEventListener('resize', layout);

  // ---------------------------------------------------------------------------
  // Loader overlay
  // ---------------------------------------------------------------------------
  function showLoader(mode) {
    S.loaderHidden = false;
    clearTimeout(S.loaderHideTimer);
    el.loader.hidden = false;
    el.loader.classList.remove('is-hidden');
    el.loader.classList.toggle('is-fetch', mode === 'fetch');
  }
  function hideLoader() {
    if (S.loaderHidden || S.error) return;
    S.loaderHidden = true;
    el.loader.classList.add('is-hidden');
    clearTimeout(S.loaderHideTimer);
    S.loaderHideTimer = setTimeout(function () { if (S.loaderHidden) el.loader.hidden = true; }, 460);
  }
  function setLoaderBusy(msg) {
    el.barWrap.hidden = false;
    el.barWrap.classList.add('indeterminate');
    el.loaderMsg.textContent = msg;
    el.loaderPct.textContent = '';
    el.loaderDetail.textContent = '';
  }
  function setLoaderPercent(pct) {
    el.barWrap.classList.toggle('indeterminate', pct < 0);
    if (pct >= 0) el.loaderBar.style.width = pct + '%';
    el.loaderPct.textContent = pct >= 0 ? pct + '%' : '';
  }
  function showFatalError(message) {
    S.error = message || '알 수 없는 오류가 발생했습니다.';
    showLoader('boot');
    el.loader.classList.remove('is-fetch');
    el.barWrap.hidden = true;
    el.loaderError.hidden = false;
    el.loaderErrorMsg.textContent = S.error;
    el.loaderMsg.textContent = '문제가 발생했습니다.';
    el.loaderPct.textContent = '';
    el.loaderDetail.textContent = '';
    try { el.loaderRetry.focus(); } catch (e) { /* ignore */ }
  }
  function tryHideLoader() {
    if (S.error) return;
    if (!S.engineReady || S.pending > 0) return;
    if (S.frameSeen || Date.now() - S.readyAt > 1700) hideLoader();
  }
  function onCanvasFrame() {
    if (S.frameSeen) return;
    S.frameSeen = true;
    tryHideLoader();
  }

  // Detect the first presented frame on the 2D canvas (SDL software renderer presents
  // with putImageData). Keeps the loader up until the title screen is really drawn.
  var origPutImageData = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function () {
    var ret = origPutImageData.apply(this, arguments);
    if (this.canvas && this.canvas.id === 'canvas') onCanvasFrame();
    return ret;
  };

  // ---------------------------------------------------------------------------
  // Emscripten filesystem helpers (also used by the wasm side)
  // ---------------------------------------------------------------------------
  function em_mkdirs(_FS, path) {
    var tmp = '';
    var arr = String(path).split('/');
    for (var i = 0; i < arr.length; i++) {
      tmp += arr[i] + '/';
      if (arr[i] === '') continue;
      try { _FS.mkdir(tmp); } catch (e) { /* already exists */ }
    }
  }
  function em_lsfiles(_FS, top) {
    var files = [];
    var paths = _FS.readdir(top);
    for (var i = 0; i < paths.length; i++) paths[i] = top + '/' + paths[i];
    while (paths.length > 0) {
      var path = paths.pop();
      if (path.endsWith('.') || path.endsWith('..')) continue;
      var stat = _FS.stat(path);
      if (_FS.isDir(stat.mode)) {
        var child = _FS.readdir(path);
        for (var k = 0; k < child.length; k++) paths.push(path + '/' + child[k]);
      } else if (_FS.isFile(stat.mode)) {
        files.push(path);
      }
    }
    files.sort();
    return files;
  }
  window.em_mkdirs = em_mkdirs;
  window.em_lsfiles = em_lsfiles;

  // Mount the game data as lazy files. Nothing is fetched until the engine opens a file.
  window.mount_game = function (_FS, gamedir, files) {
    var filemap = {};
    gamedir = String(gamedir).replace(/\/+$/, '');
    (files || []).forEach(function (f) {
      var path = String(f.path).replace(/\\/g, '/');
      var j = path.lastIndexOf('/');
      var filename = path.substring(j + 1);
      var filedir = j >= 0 ? path.substring(0, j) : '';
      var basedir = gamedir + '/' + filedir;
      if (basedir.charAt(basedir.length - 1) !== '/') basedir += '/';
      em_mkdirs(_FS, basedir);
      var urls = [];
      if (Array.isArray(f.urls) && f.urls.length) {
        urls = f.urls.map(function (u) { return new URL(u, document.baseURI).href; });
      }
      var url = '';
      if (!urls.length && f.url) url = new URL(f.url, document.baseURI).href;
      else if (!urls.length && path) url = new URL('data/' + path, document.baseURI).href;
      filemap[(basedir + filename).toLowerCase()] = {
        path: path,
        url: url,
        urls: urls,
        size: +f.size || 0,
        loaded: false,
        failed: false,
        fetching: false
      };
    });
    return filemap;
  };

  window.mount_save = function (_FS, _IDBFS, savedir) {
    em_mkdirs(_FS, savedir);
    _FS.mount(_IDBFS, {}, savedir);
    _FS.syncfs(true, function (err) {
      if (err) console.warn('[fate] save sync (load) failed:', err);
    });
  };

  // Called by the engine every time a save file has been written into savedir.
  window.flush_save = function () {
    var mod = window.g_onsyuri_module;
    if (!mod || !mod.FS) return;
    mod.FS.syncfs(false, function (err) {
      if (err) {
        console.warn('[fate] save sync failed:', err);
        toast('세이브를 브라우저에 기록하지 못했습니다.');
      } else {
        toast('세이브를 브라우저에 저장했습니다.');
      }
    });
  };

  // ---------------------------------------------------------------------------
  // Lazyload fetch (streaming, multi-part aware, with progress)
  // ---------------------------------------------------------------------------
  function beginFetchTask(path, fnode) {
    var sources = (fnode.urls && fnode.urls.length) ? fnode.urls.slice() : (fnode.url ? [fnode.url] : []);
    var task = {
      path: path,
      name: baseName(path),
      sources: sources,
      index: 0,
      loadedBefore: 0,
      chunkLoaded: 0,
      loaded: 0,
      total: fnode.size || 0,
      lastRender: 0,
      timer: 0,
      closed: false
    };
    S.pending++;
    S.activeTask = task;
    if (S.loaderHidden) {
      // Fetching during play (e.g. a second archive): only pop the loader if it takes a moment.
      task.timer = setTimeout(function () {
        if (task.closed) return;
        showLoader('fetch');
        renderTask(task, true);
      }, 120);
    } else {
      renderTask(task, true);
    }
    return task;
  }

  function renderTask(task, force) {
    if (!task || task.closed || S.error) return;
    var now = performance.now();
    if (!force && now - task.lastRender < 90) return;
    task.lastRender = now;
    el.loaderError.hidden = true;
    el.barWrap.hidden = false;
    var pct = task.total > 0 ? Math.max(0, Math.min(100, Math.floor(task.loaded / task.total * 100))) : -1;
    setLoaderPercent(pct);
    el.loaderMsg.textContent = '게임 데이터를 불러오는 중… ' + clampText(task.name, 28);
    var detail = '';
    if (task.total > 0) detail = fmtBytes(task.loaded) + ' / ' + fmtBytes(task.total);
    else if (task.loaded > 0) detail = fmtBytes(task.loaded) + ' 불러옴';
    if (task.sources.length > 1) {
      detail += (detail ? ' · ' : '') + '파트 ' + (task.index + 1) + '/' + task.sources.length;
    }
    el.loaderDetail.textContent = detail;
  }

  function endFetchTask(task, ok) {
    if (!task || task.closed) return;
    task.closed = true;
    clearTimeout(task.timer);
    S.pending = Math.max(0, S.pending - 1);
    if (S.activeTask === task) S.activeTask = null;
    if (!ok) return;
    if (task.total && S.activeTask === null && S.pending === 0 && S.error) return;
    setTimeout(function () {
      if (S.pending > 0) return;
      if (!S.engineReady) {
        // Between two start-up files: keep showing the busy state rather than a stale 100%.
        if (S.activeTask === null) setLoaderBusy('엔진을 준비하는 중…');
      } else {
        tryHideLoader();
      }
    }, 40);
  }

  async function fetchWithRetry(url, onAttempt) {
    var lastErr = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await sleep(500 * attempt);
        var resp = await fetch(url);
        if (!resp.ok) {
          var httpErr = new Error('HTTP ' + resp.status);
          httpErr.retryable = resp.status >= 500 || resp.status === 429 || resp.status === 408;
          throw httpErr;
        }
        return resp;
      } catch (err) {
        lastErr = err;
        if (err && err.retryable === false) break;
      }
    }
    throw lastErr || new Error('요청 실패');
  }

  async function pumpResponse(resp, onChunk) {
    if (resp.body && typeof resp.body.getReader === 'function') {
      var reader = resp.body.getReader();
      for (;;) {
        var r = await reader.read();
        if (r.done) break;
        if (r.value && r.value.length) onChunk(r.value);
      }
    } else {
      var buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.length) onChunk(buf);
    }
  }

  // The engine calls this (via EM_ASM) the first time it opens a lazily mounted file,
  // then polls fnode.loaded / fnode.failed until we are done.
  window.fetch_file = async function (_FS, path, filemap) {
    var fnode = filemap[path];
    if (!fnode || fnode.loaded || fnode.failed || fnode.fetching) return;
    fnode.fetching = true;
    var task = beginFetchTask(path, fnode);
    var stream = 0;
    try {
      if (!task.sources.length) throw new Error('데이터 경로가 설정되지 않았습니다.');
      stream = _FS.open(path, 'w+');
      if (fnode.size > 0 && typeof _FS.ftruncate === 'function') {
        try { _FS.ftruncate(stream, fnode.size, 0); } catch (e) { /* the file grows on write instead */ }
      }
      var pos = 0;
      for (var i = 0; i < task.sources.length; i++) {
        task.index = i;
        var resp = await fetchWithRetry(task.sources[i]);
        task.chunkLoaded = 0;
        var declared = +(resp.headers.get('content-length') || 0);
        if (!task.total && task.sources.length === 1 && declared > 0) task.total = declared;
        await pumpResponse(resp, function (chunk) {
          _FS.write(stream, chunk, 0, chunk.length, pos);
          pos += chunk.length;
          task.chunkLoaded += chunk.length;
          task.loaded = task.loadedBefore + task.chunkLoaded;
          renderTask(task, false);
        });
        task.loadedBefore += task.chunkLoaded;
        task.chunkLoaded = 0;
        task.loaded = task.loadedBefore;
      }
      try { if (typeof _FS.ftruncate === 'function') _FS.ftruncate(stream, pos, 0); } catch (e) { /* ignore */ }
      _FS.close(stream);
      stream = 0;
      task.loaded = pos;
      if (!task.total) task.total = pos;
      renderTask(task, true);
      fnode.loaded = true;
      fnode.fetching = false;
      endFetchTask(task, true);
    } catch (err) {
      if (stream) { try { _FS.close(stream); } catch (e) { /* ignore */ } }
      try { _FS.unlink(path); } catch (e) { /* ignore */ }
      fnode.fetching = false;
      fnode.failed = true;
      endFetchTask(task, false);
      console.error('[fate] fetch_file failed:', path, err);
      showFatalError(
        '게임 데이터를 불러오지 못했습니다.\n' +
        baseName(path) + ' — ' + (err && err.message ? err.message : String(err)) +
        '\n네트워크 연결을 확인한 뒤 다시 시도해 주세요.'
      );
    }
  };

  // ---------------------------------------------------------------------------
  // Video pass-through (used by the engine for `.mp4` movies; mostly unused here)
  // ---------------------------------------------------------------------------
  window.videoEnded = function () {
    el.video.style.display = 'none';
    el.canvas.style.display = 'block';
    if (el.video.src && el.video.src.indexOf('blob:') === 0) {
      URL.revokeObjectURL(el.video.src);
      el.video.src = '';
    }
    window.g_onsyuri_module.wait_video = false;
  };
  window.playVideo = function (path, clickFlag, loopFlag) {
    var mod = window.g_onsyuri_module;
    mod.wait_video = true;
    var fileData;
    try {
      fileData = mod.FS.readFile(path, { encoding: 'binary' });
    } catch (e) {
      window.videoEnded();
      return;
    }
    var blob = new Blob([fileData.buffer], { type: 'video/mp4' });
    el.video.src = URL.createObjectURL(blob);
    el.canvas.style.display = 'none';
    el.video.style.display = 'block';
    el.video.onclick = clickFlag ? window.videoEnded : null;
    el.video.loop = !!loopFlag;
    el.video.muted = false;
    var p = el.video.play();
    if (p && p.catch) {
      p.catch(function () {
        // Autoplay with sound was blocked: retry muted, otherwise skip the movie so the story can go on.
        el.video.muted = true;
        var p2 = el.video.play();
        if (p2 && p2.catch) p2.catch(function () { window.videoEnded(); });
      });
    }
  };
  el.video.addEventListener('error', function () { window.videoEnded(); });

  // ---------------------------------------------------------------------------
  // Input helpers: synthetic key / mouse events into the SDL canvas
  // ---------------------------------------------------------------------------
  function dispatchKey(type, keyCode) {
    var ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, keyCode: keyCode, which: keyCode });
    el.canvas.dispatchEvent(ev);
  }
  function sendKeyTap(keyCode, holdMs) {
    dispatchKey('keydown', keyCode);
    setTimeout(function () { dispatchKey('keyup', keyCode); }, holdMs || 55);
  }
  function clickCanvasCenter() {
    var r = el.canvas.getBoundingClientRect();
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    var opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: x, clientY: y };
    el.canvas.dispatchEvent(new MouseEvent('mousedown', Object.assign({ buttons: 1 }, opts)));
    el.canvas.dispatchEvent(new MouseEvent('mouseup', Object.assign({ buttons: 0 }, opts)));
  }
  function openGameMenu() {
    // ONScripter opens its right-click menu (rmenu) centred on the game screen, and a
    // right click anywhere outside the menu cancels it again.  The toolbar button
    // therefore right-clicks a corner of the canvas: the same action opens the menu
    // when it is closed and closes it when it is already open.
    var r = el.canvas.getBoundingClientRect();
    var x = r.left + r.width * 0.04;
    var y = r.top + r.height * 0.95;
    var opts = { bubbles: true, cancelable: true, view: window, button: 2, clientX: x, clientY: y };
    el.canvas.dispatchEvent(new MouseEvent('mousedown', Object.assign({ buttons: 2 }, opts)));
    el.canvas.dispatchEvent(new MouseEvent('mouseup', Object.assign({ buttons: 0 }, opts)));
  }
  function setToggle(name, on) {
    if (name === 'skip') S.skipOn = !!on;
    if (name === 'auto') S.autoOn = !!on;
    var btn = el.touchbar.querySelector('button[data-act="' + name + '"]');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function stopSkip() {
    if (!S.skipOn) return;
    setToggle('skip', false);
    dispatchKey('keyup', 17); // Ctrl release
  }
  function unlockAudio() {
    try {
      var mod = window.g_onsyuri_module;
      var ac = mod && mod.SDL2 && mod.SDL2.audioContext;
      if (ac && ac.state === 'suspended' && ac.resume) ac.resume().catch(function () {});
    } catch (e) { /* ignore */ }
  }
  function requestPersistence() {
    if (S.persistAsked) return;
    S.persistAsked = true;
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    } catch (e) { /* ignore */ }
  }

  // ONScripter key codes used by the toolbar (see ONScripter_event.cpp)
  var KEY = { ESC: 27, CTRL: 17, A: 65, ENTER: 13 };

  var toolbarActions = {
    menu: function () { openGameMenu(); },
    skip: function () {
      if (S.skipOn) {
        stopSkip();
        toast('스킵을 멈췄습니다.', 1200);
      } else {
        setToggle('auto', false);
        setToggle('skip', true);
        dispatchKey('keydown', KEY.CTRL);
        toast('스킵 중… (다시 누르면 멈춥니다)', 1600);
      }
    },
    auto: function () {
      if (S.autoOn) {
        setToggle('auto', false);
        clickCanvasCenter(); // a click cancels auto mode inside ONScripter
        toast('자동 진행을 껐습니다.', 1200);
      } else {
        stopSkip();
        setToggle('auto', true);
        sendKeyTap(KEY.A);
        toast('자동 진행을 켰습니다. (화면을 누르면 해제)', 1600);
      }
    },
    backup: function () { openPanel('panel-backup'); },
    fullscreen: function () { toggleFullscreen(); }
  };

  // ---------------------------------------------------------------------------
  // Fullscreen
  // ---------------------------------------------------------------------------
  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }
  function toggleFullscreen() {
    if (fullscreenElement()) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) { try { exit.call(document); } catch (e) { /* ignore */ } }
      return;
    }
    var root = document.documentElement;
    var req = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!req) { toast('이 브라우저에서는 전체 화면을 사용할 수 없습니다.', 2000); return; }
    try {
      var p = req.call(root, { navigationUI: 'hide' });
      if (p && p.catch) p.catch(function () { toast('전체 화면을 시작하지 못했습니다.', 1800); });
    } catch (e) { toast('전체 화면을 시작하지 못했습니다.', 1800); }
  }
  ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (name) {
    document.addEventListener(name, function () {
      var on = !!fullscreenElement();
      el.body.classList.toggle('is-fullscreen', on);
      if (!on) stopSkipOnHide();
      setTimeout(layout, 80);
    });
  });
  function stopSkipOnHide() { /* keep toggles as-is; hooks for later use */ }

  // ---------------------------------------------------------------------------
  // Panels (help / save backup)
  // ---------------------------------------------------------------------------
  function anyPanelOpen() { return !el.panelHelp.hidden || !el.panelBackup.hidden; }
  function openPanel(id) {
    closePanels();
    var p = $(id);
    if (!p) return;
    p.hidden = false;
    if (id === 'panel-backup') refreshBackupStatus();
    var focusable = p.querySelector('button, input, a');
    if (focusable) { try { focusable.focus(); } catch (e) { /* ignore */ } }
  }
  function closePanels() {
    el.panelHelp.hidden = true;
    el.panelBackup.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Save backup (export / import .zip)
  // ---------------------------------------------------------------------------
  function saveDir() { return (window.g_onsyuri_index && window.g_onsyuri_index.savedir) || ''; }
  function listSaveFiles() {
    var mod = window.g_onsyuri_module;
    var dir = saveDir();
    if (!mod || !mod.FS || !dir) return [];
    try {
      if (mod.FS.analyzePath(dir).exists === false) return [];
      return em_lsfiles(mod.FS, dir);
    } catch (e) { return []; }
  }
  function stamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }
  function downloadBlob(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      try { URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ }
      a.remove();
    }, 1500);
  }
  function refreshBackupStatus() {
    if (!el.backupStatus) return;
    var mod = window.g_onsyuri_module;
    if (!mod || !mod.FS) {
      el.backupStatus.textContent = '게임이 시작되면 세이브 목록을 확인할 수 있습니다.';
      return;
    }
    var files = listSaveFiles();
    if (!files.length) {
      el.backupStatus.textContent = '아직 저장된 세이브가 없습니다. 게임 메뉴의 SAVE로 저장하면 여기에 표시됩니다.';
      return;
    }
    var names = files.map(function (p) { return baseName(p); });
    el.backupStatus.textContent = '저장된 파일 ' + files.length + '개: ' + names.slice(0, 8).join(', ') + (names.length > 8 ? ' …' : '');
  }
  async function exportSaves() {
    var mod = window.g_onsyuri_module;
    if (!mod || !mod.FS) { toast('게임이 시작된 뒤에 내보낼 수 있습니다.'); return; }
    var files = listSaveFiles();
    if (!files.length) { toast('내보낼 세이브가 없습니다. 게임 메뉴에서 먼저 저장해 주세요.'); return; }
    if (typeof window.JSZip !== 'function') { toast('백업 모듈을 불러오지 못했습니다.'); return; }
    try {
      el.btnExport.disabled = true;
      var zip = new window.JSZip();
      var dir = saveDir();
      files.forEach(function (p) {
        var rel = p.indexOf(dir) === 0 ? p.substring(dir.length).replace(/^\/+/, '') : baseName(p);
        zip.file(rel, mod.FS.readFile(p), { binary: true });
      });
      var blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      downloadBlob(blob, 'fate-stay-night-save-' + stamp() + '.zip');
      toast(files.length + '개의 세이브 파일을 내보냈습니다.');
    } catch (e) {
      console.error('[fate] export failed:', e);
      toast('세이브 내보내기에 실패했습니다.');
    } finally {
      el.btnExport.disabled = false;
    }
  }
  async function importSaves(file) {
    var mod = window.g_onsyuri_module;
    if (!mod || !mod.FS) { toast('게임이 시작된 뒤에 가져올 수 있습니다.'); return; }
    if (!file) return;
    if (typeof window.JSZip !== 'function') { toast('백업 모듈을 불러오지 못했습니다.'); return; }
    try {
      var zip = await window.JSZip.loadAsync(file);
      var names = Object.keys(zip.files).filter(function (n) { return !zip.files[n].dir && !/(^|\/)__MACOSX\//.test(n) && !/(^|\/)\._/.test(n); });
      if (!names.length) { toast('압축 파일 안에 세이브 파일이 없습니다.'); return; }
      var dir = saveDir();
      em_mkdirs(mod.FS, dir);
      var count = 0;
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        var base = baseName(n);
        if (!base || base === '.DS_Store' || base === 'Thumbs.db') continue;
        var data = await zip.files[n].async('uint8array');
        mod.FS.writeFile(dir + '/' + base, data);
        count++;
      }
      if (!count) { toast('압축 파일 안에 세이브 파일이 없습니다.'); return; }
      el.backupStatus.textContent = count + '개의 파일을 가져왔습니다. 게임을 다시 불러옵니다…';
      mod.FS.syncfs(false, function (err) {
        if (err) {
          console.warn('[fate] import sync failed:', err);
          toast('세이브를 저장소에 기록하지 못했습니다.');
          return;
        }
        setTimeout(function () { location.reload(); }, 500);
      });
    } catch (e) {
      console.error('[fate] import failed:', e);
      toast('세이브 가져오기에 실패했습니다. (.zip 백업 파일인지 확인해 주세요)');
    }
  }

  // ---------------------------------------------------------------------------
  // Engine boot
  // ---------------------------------------------------------------------------
  function onEngineInit() {
    if (S.engineReady) return;
    S.engineReady = true;
    S.readyAt = Date.now();
    if (!S.activeTask && !S.error) setLoaderBusy('첫 화면을 준비하는 중…');
    setTimeout(tryHideLoader, 1750);
    tryHideLoader();
  }

  async function boot() {
    loadSettings();
    layout();
    el.loader.hidden = false;
    el.loader.classList.remove('is-hidden');
    el.loaderError.hidden = true;
    el.barWrap.hidden = false;
    setLoaderBusy('엔진을 준비하는 중…');
    try {
      var resp = await fetch(INDEX_URL, { cache: 'no-store' });
      if (!resp.ok) throw new Error('게임 설정 파일을 불러오지 못했습니다. (HTTP ' + resp.status + ')');
      var index = await resp.json();
      window.g_onsyuri_index = index;
      if (index.title) document.title = index.title + ' — ONScripter Web';
      await loadScript(JS_URL);
      var mod = window.g_onsyuri_module;
      if (typeof window.onsyuri !== 'function') throw new Error('엔진을 초기화하지 못했습니다.');
      mod.canvas = el.canvas;
      mod.preRun = function () {
        window.g_onsyuri_filemap = window.mount_game(mod.FS, index.gamedir, index.files);
        window.mount_save(mod.FS, mod.IDBFS, index.savedir);
      };
      mod.onRuntimeInitialized = function () { /* engine ready; main is started below */ };
      await window.onsyuri(mod);
      var args = [
        '--root', index.gamedir,
        '--font', index.gamedir + '/default.ttf',
        '--save-dir', index.savedir
      ].concat(index.args || []);
      mod.callMain(args);
    } catch (err) {
      console.error('[fate] boot failed:', err);
      showFatalError((err && err.message ? err.message : String(err)) + '\n페이지를 새로고침한 뒤 다시 시도해 주세요.');
    }
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------
  el.touchbar.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('button[data-act]') : null;
    if (!btn) return;
    var fn = toolbarActions[btn.getAttribute('data-act')];
    if (fn) fn();
  });

  el.btnHelp.addEventListener('click', function () { openPanel('panel-help'); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (n) {
    n.addEventListener('click', closePanels);
  });
  el.optStretch.addEventListener('change', function () {
    S.stretch = !!el.optStretch.checked;
    saveSettings();
    layout();
  });
  el.btnExport.addEventListener('click', exportSaves);
  el.btnImport.addEventListener('click', function () { el.importFile.value = ''; el.importFile.click(); });
  el.importFile.addEventListener('change', function () {
    var f = el.importFile.files && el.importFile.files[0];
    if (f) importSaves(f);
  });
  el.loaderRetry.addEventListener('click', function () { location.reload(); });

  // The canvas needs a click to unlock WebAudio on mobile browsers, and any click cancels auto mode.
  el.canvas.addEventListener('pointerdown', function () {
    unlockAudio();
    requestPersistence();
    if (S.autoOn) setToggle('auto', false);
  }, true);
  window.addEventListener('keydown', function (ev) {
    unlockAudio();
    requestPersistence();
    if (anyPanelOpen()) {
      if (ev.key === 'Escape' || ev.keyCode === 27) closePanels();
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);
  window.addEventListener('keyup', function (ev) {
    if (anyPanelOpen()) { ev.preventDefault(); ev.stopPropagation(); }
  }, true);
  window.addEventListener('pointerdown', function () { unlockAudio(); requestPersistence(); }, true);

  // Emscripten engine posts "onsinit" once ONScripter is initialized.
  window.addEventListener('message', function (ev) {
    if (ev && ev.data === 'onsinit') onEngineInit();
  });

  // If the browser drops the 2D canvas (rare; mostly virtualised GPUs), nudge the engine to redraw.
  el.canvas.addEventListener('contextlost', function (ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
  });
  el.canvas.addEventListener('contextrestored', function () {
    try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignore */ }
    setTimeout(function () { try { window.dispatchEvent(new Event('resize')); } catch (e) { /* ignore */ } }, 250);
  });

  window.addEventListener('error', function (ev) {
    if (S.engineReady) return;
    var msg = ev && ev.message ? ev.message : '스크립트 오류';
    if (!S.error) showFatalError('게임을 시작하는 중 오류가 발생했습니다.\n' + msg);
  });
  window.addEventListener('unhandledrejection', function (ev) {
    if (S.engineReady) return;
    var r = ev && ev.reason;
    var msg = r && r.message ? r.message : String(r || '알 수 없는 오류');
    if (!S.error) showFatalError('게임을 시작하는 중 오류가 발생했습니다.\n' + msg);
  });

  // Expose a few internals for tests / debugging.
  window.FateWeb = {
    state: S,
    actions: toolbarActions,
    layout: layout
  };

  boot();
})();

// tree2 × Navidrome 自定义外观 v5
//   1) ±15s：固定浮层（不再依赖 Navi 的播放条 DOM）
//   2) 左下角宠物 gif，可拖动，idle/load/play 三态
//   3) 保留 Navidrome 分享页原有的封面和播放布局
//   4) 分享页自动起播（用户一操作就交还控制权）
//   5) 左上角「返回资料库」
//
// v5 关键修复（v4 为什么不工作）：
//   · Navidrome 0.64.2 里 "NDAudioPlayer" 只是 JSS 主题键，不是 DOM class；
//     播放条上的播放键是 <span class="player-icons">，不是 <button>；
//   · 音频由 Howler 用 new Audio() 创建，压根不在 DOM 里，
//     所以 document.querySelectorAll('audio') 是空的。
//   现在直接在 HTMLMediaElement.prototype.play/pause 上挂钩子，
//   任何方式创建的音频元素都能抓到，播放状态和 seek 目标都有了。
(function () {
  if (window.__musicND) return;
  window.__musicND = true;

  if (!window.tree2Theme && document.currentScript && document.currentScript.src) {
    var themeScript = document.createElement('script');
    themeScript.src = new URL('js/theme.js?v=20261116-theme', document.currentScript.src).href;
    document.head.appendChild(themeScript);
  }

  var STEP = 15;
  var ASSET = '/assets/';
  var FAVICON = '/assets/facivon.svg';
  // 桌宠可选：往 /assets/ 放一个 pet.gif 就会出现（可拖动），不放就完全没有、零流量。
  // 原来默认带的三个绝区零动图共 3.7 MB，已删。
  var PET_GIF = ASSET + 'pet.gif';
  // 点过桌宠右上角的 × 之后记在这里，之后就不再挂载；想恢复：控制台执行
  // localStorage.removeItem('musicPetOff') 再刷新。
  var PET_OFF_KEY = 'musicPetOff';
  var vinyl = /^\/api\/tree2\/vinyl\/(\d{4})\/([a-f0-9]{64}\.[a-z0-9]+)$/.exec(location.pathname);
  var IS_MUSIC = Boolean(vinyl) || location.pathname.indexOf('/music/') === 0;
  var IS_SHARE = Boolean(vinyl) || location.pathname.indexOf('/share/') !== -1;
  var parentOrigin = '';
  if (IS_SHARE && window.parent !== window && new URLSearchParams(location.search).has('musicEmbed')) {
    try { parentOrigin = new URL(document.referrer).origin; } catch (e) {}
  }

  function sendPlayerMessage(type, details) {
    if (parentOrigin) window.parent.postMessage(Object.assign({ tree2Player: type }, details), parentOrigin);
  }

  var lastAudio = null;
  var playing = false;

  /* ---------------- 抓音频元素 + 播放状态 ---------------- */

  function watch(a) {
    if (!a || a.__musicWatched) return;
    a.__musicWatched = true;
    ['play', 'pause', 'playing', 'ended', 'waiting', 'canplay'].forEach(function (t) {
      a.addEventListener(t, function () {
        playing = !a.paused;
        paint();
      });
    });
  }

  (function patchMedia() {
    var proto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (!proto || proto.__musicPatched) return;
    proto.__musicPatched = true;
    var origPlay = proto.play;
    var origPause = proto.pause;
    proto.play = function () {
      lastAudio = this;
      if (window.__musicRate && window.__musicRate !== 1) { try { this.playbackRate = window.__musicRate; } catch (e) {} }
      watch(this);
      var r = origPlay.apply(this, arguments);
      if (r && typeof r.then === 'function') {
        r.then(
          function () { playing = true; paint(); },
          function () { /* autoplay 被拦，保持原状态 */ },
        );
      } else {
        playing = true;
        paint();
      }
      return r;
    };
    proto.pause = function () {
      var r = origPause.apply(this, arguments);
      playing = false;
      paint();
      return r;
    };
  })();

  function audioEl() {
    if (lastAudio) {
      watch(lastAudio);
      return lastAudio;
    }
    var list = document.querySelectorAll('audio, video');
    for (var i = 0; i < list.length; i++) {
      watch(list[i]);
      if (!list[i].paused) return list[i];
    }
    return list[0] || null;
  }

  function isPlaying() {
    var a = audioEl();
    if (a) return !a.paused;
    return playing;
  }

  function seek(step) {
    var a = audioEl();
    if (!a) return;
    var d = isFinite(a.duration) ? a.duration : 0;
    var t = (a.currentTime || 0) + step;
    if (t < 0) t = 0;
    if (d && t > d) t = d;
    try {
      a.currentTime = t;
    } catch (e) {}
  }

  /* ---------------- 统一刷新视觉 ---------------- */

  var pet = null;
  var petClose = null;
  var reportedPlaying;
  var reportedTrack;

  function paint() {
    var on = isPlaying();
    var track = window.tree2VinylPlaylist?.current();
    var key = track ? track.id.slice(0, 2) + '/' + track.id : window.tree2VinylPlaylist ? null : favKeyFromLocation();
    if (parentOrigin && (on !== reportedPlaying || key !== reportedTrack) && document.querySelector('.react-jinke-music-player-mobile')) {
      reportedPlaying = on;
      reportedTrack = key;
      sendPlayerMessage('state', { playing: on, key: key, title: track?.title });
    }
    var favorite = document.querySelector('.music-fav');
    if (favorite && favorite.dataset.k !== (key || '')) updateFavorite(favorite, key);
    setPet(on ? 'play' : 'idle');
    var discs = document.querySelectorAll('.music-disc');
    for (var i = 0; i < discs.length; i++) discs[i].classList.toggle('is-playing', on);
  }

  /* ---------------- ±15s 嵌进播放条 ----------------
     Navidrome 桌面播放条的真实结构（0.64.2 打包产物里确认的）：
       <div class="player-content"><span class="group">
         <span class="group prev-audio" title="Previous track">…</span>
         <span class="group play-btn"   title="Click to play/pause">…</span>
         <span class="group next-audio" title="Next track">…</span>
       </span>…</div>
     目标：[−15s] 插到 prev-audio 前面，[+15s] 插到 next-audio 后面。 */

  /**
   * 关键：邻居是「span.group > svg」，文字直接放在 span 里会因为字体基线比 SVG 图形
   * 中心低而永远对不齐（试过 vertical-align / align-self / transform 都治标）。
   * 所以这里把文字画进 <svg><text>，元素类型和邻居一致，对齐规则就天然相同。
   */
  function makeSkipSpan(step) {
    var s = document.createElement('button');
    s.type = 'button';
    s.className = 'group music-ctrl music-skip';
    s.dataset.skip = String(step);
    s.title = (step < 0 ? '后退' : '前进') + STEP + '秒';
    s.setAttribute('aria-label', (step < 0 ? '后退' : '前进') + STEP + '秒');
    var label = (step < 0 ? '\u2212' : '+') + STEP + 's';
    s.innerHTML =
      '<svg width="40" height="22" viewBox="0 0 40 22" aria-hidden="true" focusable="false">' +
      '<text x="20" y="15" text-anchor="middle" font-size="12" font-weight="700" ' +
      'font-family="system-ui,-apple-system,Segoe UI,sans-serif" fill="currentColor" ' +
      'letter-spacing="-0.3">' +
      label +
      '</text></svg>';
    s.addEventListener('click', function (e) {
      e.stopPropagation();
      seek(step);
    });
    return s;
  }

  function integrateSkip() {
    var transport = document.querySelector('.react-jinke-music-player-mobile-toggle');
    if (transport) {
      var left = transport.querySelector('.prev-audio') || transport.querySelector('.play-btn');
      var right = transport.querySelector('.next-audio') || transport.querySelector('.play-btn');
      if (!left || !right) return;
      if (!transport.querySelector('[data-skip="-15"]')) left.before(makeSkipSpan(-STEP));
      if (!transport.querySelector('[data-skip="15"]')) right.after(makeSkipSpan(STEP));
      transport.classList.add('music-transport');
      return;
    }
    // 分享页的播放条异步挂载。等待真实控件，避免把顶栏的「收起播放器」误认成播放键。
    if (IS_SHARE) return;
    if (!document.querySelector('.music-skip')) {
      var prev = findControl('prev');
      var next = findControl('next');
      var plus = null;
      if (prev && next) {
        prev.parentElement.insertBefore(makeSkipSpan(-STEP), prev);
        plus = makeSkipSpan(STEP);
        next.parentElement.insertBefore(plus, next.nextSibling);
      } else {
        // 没有上一首/下一首（单曲分享页）：插在播放键两侧
        var play = findControl('play');
        if (play && play.parentElement) {
          play.parentElement.insertBefore(makeSkipSpan(-STEP), play);
          plus = makeSkipSpan(STEP);
          play.parentElement.insertBefore(plus, play.nextSibling);
        }
      }
      // 音量 + 倍速 + 收藏不塞这行：它们有自己的一行，放进度条上面（mountToolsRow）
    }
    alignSkips();
  }

  /* ---------------- 倍速 | 音量 | 收藏：进度条上方的一行 ---------------- */

  /** 资料库分享会传入存储键；本地示例也可以从分享 ID 还原。 */
  function favKeyFromLocation() {
    if (vinyl) return vinyl[2].slice(0, 2) + '/' + vinyl[2];
    var key = new URLSearchParams(location.search).get('musicFile');
    if (key && /^[a-f0-9]{2}\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(key) && key.slice(0, 2) === key.slice(3, 5)) return key;
    var m = /\/music\/share\/([^/?#]+)/.exec(location.pathname);
    var id = m && m[1];
    var mm = id && /^local-([0-9a-f]{64})(\.[a-z0-9]{1,8})$/i.exec(id);
    return mm ? mm[1].slice(0, 2) + '/' + mm[1] + mm[2] : null;
  }
  function favHas(k) {
    try {
      return (JSON.parse(localStorage.getItem('tree2.fav') || '[]')).indexOf(k) !== -1;
    } catch (e) { return false; }
  }
  function favToggle(k) {
    var arr = [];
    try { arr = JSON.parse(localStorage.getItem('tree2.fav') || '[]'); } catch (e) {}
    if (!Array.isArray(arr)) arr = [];
    var i = arr.indexOf(k);
    if (i === -1) arr.push(k);
    else arr.splice(i, 1);
    try { localStorage.setItem('tree2.fav', JSON.stringify(arr)); } catch (e) {}
    return i === -1;
  }

  /** 收藏：五角星（跟资料库里的 ★/☆ 同款语义），实心=已收藏；共用同一个 localStorage */
  function updateFavorite(button, key) {
    var on = Boolean(key && favHas(key));
    button.dataset.k = key || '';
    button.disabled = !key;
    button.title = on ? '已收藏，点按取消' : '收藏到本浏览器';
    button.setAttribute('aria-pressed', String(on));
    var path = button.querySelector('.music-fav-path');
    var fill = on ? '#e8a838' : 'none';
    if (path.getAttribute('fill') !== fill) path.setAttribute('fill', fill);
  }

  function makeFavSpan() {
    var k = favKeyFromLocation();
    if (!k) return null;
    var s = document.createElement('button');
    s.type = 'button';
    s.className = 'group music-ctrl music-fav';
    s.setAttribute('aria-label', '收藏');
    s.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path class="music-fav-path" ' +
      'd="M12 2.8l2.8 5.6 6.2.9-4.5 4.4 1.1 6.2L12 17l-5.6 2.9 1.1-6.2-4.5-4.4 6.2-.9z" ' +
      'stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>' +
      '</svg>';
    updateFavorite(s, k);
    s.addEventListener('click', function (e) {
      e.stopPropagation();
      var key = s.dataset.k;
      if (!key) return;
      var on = favToggle(key);
      updateFavorite(s, key);
      sendPlayerMessage('favorite', { key: key, on: on });
    });
    return s;
  }

  /**
   * 收藏 | 倍速 | 音量 一行，插在进度条上面。
   * 播放条就只剩 ±15s 和播放键，天然居中，不用再垫配重。
   */
  function mountToolsRow() {
    var player = document.querySelector('.react-jinke-music-player-mobile');
    var progress = player && player.querySelector('.react-jinke-music-player-mobile-progress');
    if (!progress || player.querySelector('.music-tools')) return;
    var row = document.createElement('div');
    row.className = 'music-tools';
    var fav = makeFavSpan();
    var rate = makeRateSpan();
    var vol = makeVolSpan();
    if (fav) row.appendChild(fav);
    if (rate) row.appendChild(rate);
    if (vol) row.appendChild(vol);
    progress.parentElement.insertBefore(row, progress);
  }

  /**
   * 垂直对齐：参照物取**图标自身的 <svg>**（glyph 的真实盒子），而不是外层 span。
   * 原因：span 可能被行盒撑高，盒子中心和图形中心不是一回事；
   * 按像素量过，图标 glyph 中心和它外层 span 中心能差十几像素。
   * 差值写成行内 transform，优先级最高，不受 Navi 样式影响。
   */
  function alignSkips() {
    // 只对齐播放条里的 ±15s（.music-skip）。倍速/音量/收藏另有自己的一行，
    // 不参与这套对齐——之前用 .music-ctrl 全量匹配，把它们拉去跟播放条
    // 图标对齐，表现成"图标飞出几百像素、每秒重算着飘"。
    var skips = document.querySelectorAll('.music-skip');
    if (!skips.length) return;
    var refSvg =
      document.querySelector('.prev-audio svg') ||
      document.querySelector('.next-audio svg') ||
      document.querySelector('.play-btn svg');
    if (!refSvg) return;
    var rr = refSvg.getBoundingClientRect();
    if (!rr.height) return;
    var refMid = rr.top + rr.height / 2;
    var last = 0;
    for (var i = 0; i < skips.length; i++) {
      var s = skips[i];
      s.style.transform = 'none';
      var svg = s.querySelector('svg');
      var box = (svg || s).getBoundingClientRect();
      if (!box.height) continue;
      var dy = Math.round((refMid - (box.top + box.height / 2)) * 10) / 10;
      last = dy;
      s.style.transform = dy ? 'translateY(' + dy + 'px)' : 'none';
    }
    window.__musicAlign = { dy: last, at: Date.now() };
  }

  /* ---- 控件查找：class / title / aria-label / 图标路径 四路兜底 ---- */

  var PREV_WORDS = ['previous', 'prev', '\u4e0a\u4e00\u9996'];
  var NEXT_WORDS = ['next', '\u4e0b\u4e00\u9996'];
  var PLAY_WORDS = ['play', 'pause', '\u64ad\u653e', '\u6682\u505c'];
  var ICON = { prev: 'M6 6h2v12H6', next: 'M6 18l8.5-6L6 6' };

  function labelOf(el) {
    if (!el || !el.getAttribute) return '';
    return ((el.getAttribute('title') || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
  }

  function isControl(el) {
    if (!el || !el.tagName) return false;
    var t = el.tagName.toLowerCase();
    return t === 'button' || t === 'a' || t === 'span' || t === 'div' || t === 'li';
  }

  function byWords(words, scope) {
    var list = (scope || document).querySelectorAll('[title],[aria-label]');
    for (var i = 0; i < list.length; i++) {
      if (!isControl(list[i])) continue;
      var l = labelOf(list[i]);
      for (var w = 0; w < words.length; w++) if (l.indexOf(words[w]) !== -1) return list[i];
    }
    return null;
  }

  function byIconPath(prefix) {
    var paths = document.querySelectorAll('svg path');
    for (var i = 0; i < paths.length; i++) {
      var d = paths[i].getAttribute('d') || '';
      if (d.indexOf(prefix) !== 0) continue;
      var host = paths[i];
      // 往上找一层"能点的壳"：优先带 audio/play 语义的类，其次 button / span.group
      var wrap = null;
      try {
        wrap = host.closest('.prev-audio, .next-audio, .play-btn, .player-icons, span.group, button, [role="button"]');
      } catch (e) {}
      return wrap || host.parentElement || null;
    }
    return null;
  }

  function findControl(kind) {
    if (kind === 'prev') {
      return document.querySelector('.prev-audio') || byIconPath(ICON.prev) || byWords(PREV_WORDS);
    }
    if (kind === 'next') {
      return document.querySelector('.next-audio') || byIconPath(ICON.next) || byWords(NEXT_WORDS);
    }
    return document.querySelector('.play-btn') || document.querySelector('.player-icons') || byWords(PLAY_WORDS);
  }

  /* ---------------- 一次性探针：把真实 DOM 结构打到 nginx 日志，便于无浏览器排查 ---------------- */
  function probe() {
    if (!IS_MUSIC) return;
    if (location.search.indexOf('musicProbe') === -1) return; // 需要显式带参数才发，平时不发
    try {
      var controls = [];
      var list = document.querySelectorAll('[title],[aria-label]');
      for (var i = 0; i < list.length && controls.length < 30; i++) {
        var el = list[i];
        var t = el.getAttribute('title');
        var a = el.getAttribute('aria-label');
        if (!t && !a) continue;
        controls.push(el.tagName.toLowerCase() + '|' + String(el.className).slice(0, 24) + '|' + (t || '') + '|' + (a || ''));
      }
      // 几何数据：父容器布局 + 各控件坐标，直接定位"高度不对"的真正原因
      var geo = null;
      try {
        var play = findControl('play');
        var prev = findControl('prev');
        var next = findControl('next');
        var skips = document.querySelectorAll('.music-ctrl');
        function box(el) {
          if (!el) return null;
          var r = el.getBoundingClientRect();
          return [Math.round(r.top), Math.round(r.height), Math.round(r.left), Math.round(r.width)];
        }
        var par = play && play.parentElement;
        var cs = par ? getComputedStyle(par) : null;
        geo = {
          v: 8,
          align: window.__musicAlign || null,
          parent: par ? par.tagName.toLowerCase() + '.' + String(par.className).slice(0, 30) : null,
          parentDisplay: cs ? cs.display + '/' + cs.alignItems + '/' + cs.flexWrap : null,
          play: box(play),
          prev: box(prev),
          next: box(next),
          skip0: box(skips[0]),
          skip1: box(skips[1]),
          skipTransform: skips[0] ? getComputedStyle(skips[0]).transform : null,
          skipSelfAlign: skips[0] ? getComputedStyle(skips[0]).alignSelf : null,
          skipDisplay: skips[0] ? getComputedStyle(skips[0]).display : null,
        };
      } catch (e) {
        geo = { err: String(e && e.message) };
      }

      var info = {
        p: location.pathname,
        pc: !!document.querySelector('.player-content'),
        pa: !!document.querySelector('.prev-audio'),
        na: !!document.querySelector('.next-audio'),
        pb: !!document.querySelector('.play-btn'),
        pi: document.querySelectorAll('.player-icons').length,
        jinke: !!document.querySelector('[class*="react-jinke"]'),
        audio: document.querySelectorAll('audio').length,
        g: geo,
        c: controls,
      };
      var url = '/musicProbe?d=' + encodeURIComponent(JSON.stringify(info));
      (window.fetch ? fetch(url, { mode: 'no-cors', cache: 'no-store' }) : null) || null;
    } catch (e) {}
  }

  /* ---------------- 音量：和 ±15s 同一行的单个图标，点开是竖直滑条 ---------------- */

  var volValue = 0.9;

  function readVol() {
    try {
      var v = parseFloat(localStorage.getItem('musicVol'));
      if (isFinite(v) && v >= 0 && v <= 1) return v;
    } catch (e) {}
    return 0.9;
  }

  function applyVol(v) {
    volValue = Math.max(0, Math.min(1, v));
    var a = audioEl();
    if (a) {
      try {
        a.muted = false;
        a.volume = volValue;
      } catch (e) {}
    }
    try {
      localStorage.setItem('musicVol', String(volValue));
    } catch (e) {}
    var range = document.querySelector('.music-vol-range');
    if (range && Math.abs(parseFloat(range.value) - volValue) > 0.005) range.value = String(volValue);
    var wave = document.querySelector('.music-vol-wave');
    if (wave) wave.style.display = volValue > 0.001 ? '' : 'none';
  }

  /** 音量：小喇叭图标，点开向右弹出横向滑条 */
  function makeVolSpan() {
    var s = document.createElement('span');
    s.className = 'group music-ctrl music-vol-inline';
    s.title = '音量';
    s.setAttribute('aria-label', '音量');
    s.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/>' +
      '<path class="music-vol-wave" d="M16 8.6a4.8 4.8 0 0 1 0 6.8M18.6 6a8.2 8.2 0 0 1 0 12" ' +
      'stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/>' +
      '</svg>' +
      '<div class="music-vol-pop" hidden>' +
      '<input class="music-vol-range" type="range" min="0" max="1" step="0.01" aria-label="音量">' +
      '<button type="button" class="music-vol-mute" aria-label="静音">' +
      '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">' +
      '<path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/>' +
      '<path class="music-vol-mute-wave" d="M16 8.6a4.8 4.8 0 0 1 0 6.8" stroke="currentColor" ' +
      'stroke-width="2" fill="none" stroke-linecap="round"/>' +
      '</svg></button>' +
      '</div>';

    var pop = s.querySelector('.music-vol-pop');
    var range = s.querySelector('.music-vol-range');
    var mute = s.querySelector('.music-vol-mute');

    range.value = String(readVol());
    range.addEventListener('input', function () {
      applyVol(parseFloat(range.value));
    });
    range.addEventListener('pointerdown', function (e) {
      e.stopPropagation();
    });
    range.addEventListener('click', function (e) {
      e.stopPropagation();
    });
    mute.addEventListener('click', function (e) {
      e.stopPropagation();
      applyVol(volValue > 0.001 ? 0 : 0.9);
    });
    s.addEventListener('click', function (e) {
      e.stopPropagation();
      pop.hidden = !pop.hidden;
      if (!pop.hidden) applyVol(readVol());
    });
    return s;
  }

    /* ---------------- 倍速（听力练习刚需） ----------------
       目标值存 localStorage，每 800ms 把所有媒体元素的倍速对齐一次
       （Howler 换轨或新元素出现也能跟上）。 */
    var musicRate = 1;
    try { musicRate = parseFloat(localStorage.getItem('musicRate')) || 1; } catch (e) {}
    window.__musicRate = musicRate;
    function applyRateToMedia(media) {
      if (media && media.playbackRate !== musicRate) {
        try { media.playbackRate = musicRate; } catch (e) {}
      }
    }
    function musicApplyRate() {
      window.__musicRate = musicRate;
      applyRateToMedia(lastAudio);
      document.querySelectorAll('audio, video').forEach(applyRateToMedia);
    }
    setInterval(musicApplyRate, 800);
    function musicCycleRate() {
      var steps = [1, 1.25, 1.5, 2, 0.75];
      musicRate = steps[(steps.indexOf(musicRate) + 1) % steps.length];
      try { localStorage.setItem('musicRate', String(musicRate)); } catch (e) {}
      musicApplyRate();
      var label = document.getElementById('music-rate-label');
      if (label) label.textContent = musicRate + 'x';
      var span = document.querySelector('.music-rate');
      if (span) span.title = '当前倍速 ' + musicRate + 'x，点按切换';
    }

    /** 倍速：跟 ±15s 同款的 span>svg 文字控件，点一下换下一档 */
    function makeRateSpan() {
      var s = document.createElement('span');
      s.className = 'group music-ctrl music-rate';
      s.title = '听力倍速：点按切换（0.75/1/1.25/1.5/2）';
      s.setAttribute('aria-label', '播放倍速');
      s.innerHTML =
        '<svg width="34" height="22" viewBox="0 0 34 22" aria-hidden="true" focusable="false">' +
        '<text id="music-rate-label" x="17" y="15" text-anchor="middle" font-size="12" font-weight="700" ' +
        'font-family="system-ui,-apple-system,Segoe UI,sans-serif" fill="currentColor" letter-spacing="-0.3">' +
        musicRate +
        'x</text></svg>';
      s.addEventListener('click', function (e) {
        e.stopPropagation();
        musicCycleRate();
      });
      return s;
    }

  /* ---------------- 返回资料库 ---------------- */

  // 返回和收起按钮位于右上角。
  function topBar() {
    var bar = document.querySelector('.music-top');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'music-top';
      document.body.appendChild(bar);
    }
    return bar;
  }

  function mountBack() {
    if (!IS_MUSIC) return;
    if (document.querySelector('.music-back')) return;
    var back = document.createElement(parentOrigin ? 'button' : 'a');
    back.className = 'music-back';
    if (parentOrigin) {
      back.type = 'button';
      back.classList.add('music-collapse');
      back.setAttribute('aria-label', '收起播放器');
      back.title = '收起播放器';
      back.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 6 6 6 6-6M6 13l6 6 6-6"/></svg>';
      back.addEventListener('click', function () { sendPlayerMessage('minimize'); });
    } else {
      back.href = vinyl ? '/?s=' + vinyl[1] : location.pathname.indexOf('/music/share/local-') === 0 ? '/tree2/index.html?api=reset' : '/';
      back.textContent = '\u2190 \u8d44\u6599\u5e93';
      back.setAttribute('aria-label', '返回资料库');
    }
    topBar().appendChild(back);
  }

  function mountFooter() {
    if (!IS_SHARE || parentOrigin) return;
    var player = document.querySelector('.react-jinke-music-player-mobile');
    if (!player || player.querySelector('.music-footer')) return;
    var footer = document.createElement('footer');
    footer.className = 'music-footer';
    footer.innerHTML = '<span>© 2026 备考资料导航</span><a class="music-icp" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer" hidden></a>';
    player.appendChild(footer);
    fillIcpLink(footer.querySelector('.music-icp'));
  }

  /* 备案号来自站点 API（服务端环境变量），仓库不存真实值 */
  function fillIcpLink(anchor) {
    if (!anchor) return;
    fetch('/api/tree2/site').then(function (r) { return r.ok ? r.json() : null; }).then(function (site) {
      if (site && site.icp) { anchor.textContent = site.icp; anchor.hidden = false; }
    }).catch(function () {});
  }

  /* ---------------- 宠物 gif（可拖动） ---------------- */

  function petPos() {
    try {
      var raw = localStorage.getItem('musicPetPos');
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return matchMedia('(max-width: 640px), (max-height: 500px)').matches
      ? { left: 8, bottom: Math.round(window.innerHeight * 0.37) }
      : { left: 16, bottom: 96 };
  }

  function savePetPos(p) {
    try {
      localStorage.setItem('musicPetPos', JSON.stringify(p));
    } catch (e) {}
  }

  function petOff() {
    try {
      return localStorage.getItem(PET_OFF_KEY) === '1';
    } catch (e) {
      return false;
    }
  }

  function removePet() {
    if (pet && pet.parentNode) pet.parentNode.removeChild(pet);
    if (petClose && petClose.parentNode) petClose.parentNode.removeChild(petClose);
    pet = null;
    petClose = null;
  }

  // 关闭按钮跟着宠物走（宠物可拖动）
  function placeClose() {
    if (!pet || !petClose) return;
    var r = pet.getBoundingClientRect();
    petClose.style.left = r.left + r.width - 14 + 'px';
    petClose.style.top = r.top - 6 + 'px';
  }

  function hidePet() {
    try {
      localStorage.setItem(PET_OFF_KEY, '1');
    } catch (e) {}
    removePet();
  }

  function mountPet() {
    if (pet || !document.body || !IS_MUSIC) return;
    if (petOff()) return;
    // 素材优先级：assets/pet.gif（自传的动图）> facivon.svg（页面自带的 1.6KB 图标，零额外流量）。
    // 以前默认带的三个绝区零动图共 3.7 MB，已删。
    var probe = new Image();
    probe.onload = function () { mountPetImg(PET_GIF); };
    probe.onerror = function () { mountPetImg(FAVICON); };
    probe.src = PET_GIF;
  }

  function mountPetImg(src) {
    if (pet || !document.body) return;
    if (petOff()) return;
    pet = document.createElement('img');
    pet.className = 'music-pet';
    pet.alt = '';
    pet.draggable = false;
    pet.src = src;
    document.body.appendChild(pet);
    var p = petPos();
    pet.style.left = p.left + 'px';
    pet.style.bottom = p.bottom + 'px';
    makeDraggable(pet);

    petClose = document.createElement('button');
    petClose.type = 'button';
    petClose.className = 'music-pet-close';
    petClose.textContent = '\u00d7';
    petClose.title = '\u9690\u85cf\u684c\u5ba0';
    petClose.setAttribute('aria-label', '\u9690\u85cf\u684c\u5ba0');
    petClose.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      hidePet();
    });
    document.body.appendChild(petClose);
    placeClose();
  }

  function makeDraggable(el) {
    var dragging = false;
    var sx = 0;
    var sy = 0;
    var ol = 0;
    var ob = 0;
    el.addEventListener('pointerdown', function (e) {
      dragging = true;
      el.classList.add('dragging');
      el.setPointerCapture && el.setPointerCapture(e.pointerId);
      sx = e.clientX;
      sy = e.clientY;
      var r = el.getBoundingClientRect();
      ol = r.left;
      ob = window.innerHeight - r.bottom;
      e.preventDefault();
    });
    el.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var left = ol + (e.clientX - sx);
      var bottom = ob - (e.clientY - sy);
      left = Math.max(4, Math.min(window.innerWidth - el.offsetWidth - 4, left));
      bottom = Math.max(4, Math.min(window.innerHeight - el.offsetHeight - 4, bottom));
      el.style.left = left + 'px';
      el.style.bottom = bottom + 'px';
      placeClose();
    });
    function end(e) {
      if (!dragging) return;
      dragging = false;
      el.classList.remove('dragging');
      var r = el.getBoundingClientRect();
      savePetPos({ left: Math.round(r.left), bottom: Math.round(window.innerHeight - r.bottom) });
      e.preventDefault();
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  function setPet(name) {
    if (!pet) return;
    pet.dataset.state = name; // 静态图没有分状态动图，src 由 mountPetImg 决定
  }

  /* ---------------- 分享页自动起播 ---------------- */

  function autoPlayOnShare() {
    if (!IS_SHARE) return;
    var done = false;
    var tries = 0;
    var timer = null;
    function stop() {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
    }
    ['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach(function (t) {
      document.addEventListener(t, stop, true);
    });
    timer = setInterval(function () {
      if (done) return;
      var a = audioEl();
      if (!a) {
        if (++tries > 40) stop();
        return;
      }
      if (!a.paused) return stop();
      var p;
      try {
        p = a.play();
      } catch (e) {
        return stop();
      }
      if (p && typeof p.then === 'function') {
        p.then(stop, function () {
          if (++tries > 3) stop();
        });
      } else stop();
    }, 400);
  }

  /* ---------------- 启动 ---------------- */

  function mountThemeToggle() {
    if (!IS_MUSIC || document.body.hasAttribute('data-file-preview') || document.querySelector('.music-theme')) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'music-back music-theme';
    button.setAttribute('data-theme-toggle', '');
    button.setAttribute('aria-label', '切换至暗色');
    button.innerHTML = '<svg class="music-theme-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/></svg><svg class="music-theme-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>';
    document.body.appendChild(button);
    if (window.tree2Theme) window.tree2Theme.refresh();
  }

  function boot() {
    mountBack();
    mountThemeToggle();
    integrateSkip();
    mountToolsRow();
    mountFooter();
    mountPet();
    autoPlayOnShare();
    paint();
    if (IS_SHARE && window.MutationObserver) {
      new MutationObserver(function () {
        if (document.querySelector('.react-jinke-music-player-mobile-toggle')) integrateSkip();
        mountToolsRow();
        mountFooter();
        paint();
      }).observe(document.body, { childList: true, subtree: true });
    }
    volValue = readVol();
    // 探测结构：播放条通常是异步渲染的，2s / 6s 各看一次
    setTimeout(probe, 2000);
    setTimeout(probe, 6000);
    window.addEventListener('resize', placeClose);
    // 兜底轮询：Navi 的播放条可能晚于脚本渲染，宠物/黑胶也可能被 React 重渲染冲掉
    setInterval(function () {
      mountBack();
      integrateSkip();
      mountToolsRow();
      mountFooter();
      mountPet();
      paint();
      // Howler 换曲时会重置元素音量，这里持续把用户设定的音量压回去
      var a = audioEl();
      if (a && Math.abs((a.volume || 0) - volValue) > 0.02) {
        try {
          a.volume = volValue;
        } catch (e) {}
      }
    }, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  document.addEventListener('keydown', function (e) {
    if (e.target && /input|textarea/i.test(e.target.tagName)) return;
    if (e.key === 'Escape') sendPlayerMessage('minimize');
    if (e.key === 'ArrowLeft') seek(-STEP);
    if (e.key === 'ArrowRight') seek(STEP);
  });
  if (parentOrigin) document.addEventListener('click', function (e) {
    var headerControl = e.target.closest?.('.react-jinke-music-player-mobile-header-right');
    if (!headerControl) return;
    e.preventDefault();
    e.stopPropagation();
    sendPlayerMessage('minimize');
  }, true);

  // 调试口：控制台执行 window.__musicDebug()
  window.__musicDebug = function () {
    var a = audioEl();
    var prev = findControl('prev');
    var next = findControl('next');
    var play = findControl('play');
    return {
      path: location.pathname,
      hasAudio: !!a,
      paused: a ? a.paused : null,
      currentTime: a ? a.currentTime : null,
      playingFlag: playing,
      isPlaying: isPlaying(),
      pet: !!pet,
      petOff: petOff(),
      skipInline: !!document.querySelector('.music-skip'),
      backBtn: !!document.querySelector('.music-back'),
      foundPrev: prev ? prev.tagName + '.' + String(prev.className).slice(0, 30) : null,
      foundNext: next ? next.tagName + '.' + String(next.className).slice(0, 30) : null,
      foundPlay: play ? play.tagName + '.' + String(play.className).slice(0, 30) : null,
    };
  };
})();

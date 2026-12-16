// User intent: wire the Blender-Bench bar (orbit/fly, reset to the hero camera, fullscreen) to the splat viewer's own
// controls, so the page keeps the viewer's behaviour but looks and reads like Blender-Bench. Offline, no requests.
(function () {
  var q = function (s, r) { return (r || document).querySelector(s); };
  function ready(sel, cb) {
    var el = q(sel);
    if (el) return cb(el);
    var mo = new MutationObserver(function () { var e = q(sel); if (e) { mo.disconnect(); cb(e); } });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }
  function mirror(src, fn) {
    fn();
    new MutationObserver(fn).observe(src, { attributes: true, attributeFilter: ['class'] });
  }
  ready('.sse-viewer .sse-flyCamera', function () {
    var root = q('.sse-viewer');
    var orbit = q('#bb-orbit'), fly = q('#bb-fly'), reset = q('#bb-reset'), full = q('#bb-full');
    var vOrbit = q('.sse-orbitCamera', root), vFly = q('.sse-flyCamera', root), vReset = q('.sse-reset', root);
    var vEnter = q('.sse-enterFullscreen', root), vExit = q('.sse-exitFullscreen', root);
    function press(btn, on) { btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    mirror(vOrbit, function () { press(orbit, vOrbit.classList.contains('sse-active')); });
    mirror(vFly, function () { press(fly, vFly.classList.contains('sse-active')); });
    var syncFull = function () { full.hidden = vEnter.classList.contains('sse-hidden') && vExit.classList.contains('sse-hidden'); };
    mirror(vEnter, syncFull); mirror(vExit, syncFull);
    function bind(btn, fn) { btn.addEventListener('click', function (e) { e.currentTarget.blur(); fn(); }); }
    bind(orbit, function () { vOrbit.click(); });
    bind(fly, function () { vFly.click(); });
    bind(reset, function () { if (vReset) vReset.click(); });
    bind(full, function () { (vEnter.classList.contains('sse-hidden') ? vExit : vEnter).click(); });
    var tag = document.createElement('span');
    tag.className = 'bb-tag';
    tag.textContent = 'Splat Viewport - ' + (q('#bb-bar .stats').textContent || '');
    var hint = document.createElement('span');
    hint.className = 'bb-hint';
    [['mouse', 'drag orbit · right-drag pan · wheel zoom · 1 orbit · 2 fly'], ['touch', 'drag orbit · two fingers pan/pinch']].forEach(function (p) {
      var s = document.createElement('span');
      s.className = p[0];
      s.textContent = p[1];
      hint.appendChild(s);
    });
    root.appendChild(tag);
    root.appendChild(hint);
    // the viewer opens its keyboard-help panel on load; it covers the scene (most on a phone), so start it closed.
    // The CONTROLS button still reopens it. The viewer may open it a moment after load, so keep closing it until the person touches that button.
    var help = q('.sse-controlsButton', root), touched = false;
    if (help) {
      help.addEventListener('pointerdown', function () { touched = true; }, true);
      var closeHelp = function () { if (!touched && help.classList.contains('sse-active')) help.click(); };
      closeHelp();
      var until = Date.now() + 20000;
      var mo = new MutationObserver(function () { if (Date.now() > until || touched) return mo.disconnect(); closeHelp(); });
      mo.observe(help, { attributes: true, attributeFilter: ['class'] });
    }
  });
})();

// ==UserScript==
// @name         Depth3D for Quest
// @namespace    depth3d
// @version      0.1.0
// @description  Send X / Reddit images to an on-device stereo 3D viewer (Depth Anything V2 + WebXR)
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://*.reddit.com/*
// @match        https://*.github.io/depth3d/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      pbs.twimg.com
// @connect      i.redd.it
// @connect      preview.redd.it
// @connect      external-preview.redd.it
// @connect      i.imgur.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '0.1.0';
  // Optional: hard-code your viewer address here. If left empty, the script learns it
  // the first time you open the viewer page with this script installed.
  const DEFAULT_VIEWER_URL = '';

  const K = {
    queue: 'd3d_queue', beat: 'd3d_viewerBeat', owner: 'd3d_viewerOwner', viewerUrl: 'd3d_viewerUrl',
    auto: 'd3d_auto', rightClick: 'd3d_rightClick',
  };
  const rid = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

  const isViewer = !!document.querySelector('meta[name="depth3d-viewer"]');
  if (isViewer) runBridge(); else runSite();

  // =====================================================================
  // Bridge: runs on the viewer page. Pulls queued URLs from userscript
  // storage, fetches bytes with GM_xmlhttpRequest (no CORS limits), and
  // hands them to the page with window.postMessage.
  // =====================================================================
  function runBridge() {
    const myId = rid();
    const bootTime = Date.now();
    const delivered = new Set();
    const waiting = [];
    let viewerReady = false;

    GM_setValue(K.viewerUrl, location.origin + location.pathname);
    const claim = () => GM_setValue(K.owner, myId); // the most recently opened/focused viewer receives images
    claim();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') claim(); });

    const beat = () => GM_setValue(K.beat, Date.now());
    beat();
    setInterval(beat, 5000);
    window.addEventListener('pagehide', () => GM_setValue(K.beat, 0));

    const post = (msg, transfer) => {
      if (!viewerReady) { waiting.push([msg, transfer]); return; }
      window.postMessage({ __d3d: 'toViewer', ...msg }, location.origin, transfer || []);
    };
    const hello = () => window.postMessage({ __d3d: 'toViewer', type: 'hello', version: VERSION }, location.origin);

    window.addEventListener('message', (e) => {
      if (e.source !== window || !e.data || e.data.__d3d !== 'fromViewer') return;
      if (e.data.type === 'viewer-ready' && !viewerReady) {
        viewerReady = true;
        hello();
        for (const [m, t] of waiting.splice(0)) window.postMessage({ __d3d: 'toViewer', ...m }, location.origin, t || []);
      }
    });
    hello(); // the viewer answers with viewer-ready if it has already loaded

    function fetchAndPost(item) {
      GM_xmlhttpRequest({
        method: 'GET',
        url: item.url,
        responseType: 'arraybuffer',
        timeout: 30000,
        onload(r) {
          if (r.status >= 200 && r.status < 300 && r.response) {
            const m = /content-type:\s*([^\r\n;]+)/i.exec(r.responseHeaders || '');
            post({ type: 'image', id: item.id, url: item.url, kind: item.kind, mime: m ? m[1].trim() : '', buffer: r.response }, [r.response]);
          } else {
            post({ type: 'error', id: item.id, url: item.url, message: 'HTTP ' + r.status });
          }
        },
        onerror() { post({ type: 'error', id: item.id, url: item.url, message: 'network error' }); },
        ontimeout() { post({ type: 'error', id: item.id, url: item.url, message: 'timeout' }); },
      });
    }

    function deliverNew(queue) {
      if (GM_getValue(K.owner) !== myId) return;
      for (const item of queue || []) {
        if (delivered.has(item.id)) continue;
        delivered.add(item.id);
        if (item.ts < bootTime - 120000) continue; // ignore stale items from earlier sessions
        fetchAndPost(item);
      }
    }

    deliverNew(GM_getValue(K.queue, []));
    GM_addValueChangeListener(K.queue, (_name, _old, next) => deliverNew(next));
  }

  // =====================================================================
  // Site mode: X / Reddit. Hover "3D" button, optional right-click,
  // optional auto mode that pre-converts images as you scroll.
  // =====================================================================
  function runSite() {
    const state = {
      auto: GM_getValue(K.auto, false),
      rightClick: GM_getValue(K.rightClick, true),
    };
    const sentAuto = new Set();
    const sentManual = new WeakSet();

    const HOST_RE = /^https:\/\/(pbs\.twimg\.com\/(media|ext_tw_video_thumb|amp_video_thumb|tweet_video_thumb|card_img)\/|i\.redd\.it\/|preview\.redd\.it\/|external-preview\.redd\.it\/|i\.imgur\.com\/)/;
    const SKIP_RE = /profile_images|profile_banners|\/emoji\/|avatar|snoovatar|communityIcon|styles\.redditmedia\.com|\/award_images\//i;

    // ---------- image detection ----------
    function bestUrl(img) {
      let url = img.currentSrc || img.src;
      let bestW = 0;
      if (img.srcset) {
        for (const part of img.srcset.split(/,\s+/)) {
          const [u, d] = part.trim().split(/\s+/);
          const w = parseInt(d, 10) || 0;
          if (u && w > bestW) { bestW = w; url = u; }
        }
      }
      try {
        const u = new URL(url, location.href);
        if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) u.searchParams.set('name', 'large');
        url = u.href;
      } catch { /* keep as is */ }
      return url;
    }

    function eligible(img) {
      if (!(img instanceof HTMLImageElement)) return false;
      const src = img.currentSrc || img.src || '';
      if (!src || src.startsWith('data:') || SKIP_RE.test(src)) return false;
      const r = img.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) return false;
      return HOST_RE.test(src) || img.naturalWidth >= 300;
    }

    function hitStack(x, y, root = document, depth = 0) {
      const out = [];
      for (const el of root.elementsFromPoint(x, y)) {
        if (el === uiHost) continue;
        out.push(el);
        if (el.shadowRoot && depth < 3) out.push(...hitStack(x, y, el.shadowRoot, depth + 1));
      }
      return out;
    }

    function imageAt(x, y) {
      const stack = hitStack(x, y);
      for (const el of stack) if (eligible(el)) return el;
      // X layers transparent divs over its <img>; look inside the top few elements
      for (const el of stack.slice(0, 6)) {
        for (const img of el.querySelectorAll ? el.querySelectorAll('img') : []) {
          if (!eligible(img)) continue;
          const r = img.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return img;
        }
      }
      return null;
    }

    // ---------- UI (shadow DOM so site CSS can't touch it) ----------
    const uiHost = document.createElement('div');
    uiHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
    const root = uiHost.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        * { font: 600 14px/1 system-ui, sans-serif; box-sizing: border-box; }
        button { cursor: pointer; border: 1px solid rgba(255,255,255,.25); color: #fff; background: rgba(20,22,28,.88); border-radius: 999px; padding: 9px 14px; }
        button:hover { background: rgba(60,90,160,.95); }
        .hover { position: fixed; display: none; padding: 10px 16px; font-size: 15px; box-shadow: 0 2px 10px rgba(0,0,0,.5); }
        .pill { position: fixed; left: 12px; bottom: 90px; display: flex; gap: 6px; align-items: center; }
        .pill .more { display: none; gap: 6px; }
        .pill.open .more { display: flex; }
        .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #666; margin-left: 6px; vertical-align: middle; }
        .dot.on { background: #5fd38d; }
        .toast { position: fixed; left: 50%; bottom: 150px; transform: translateX(-50%); padding: 10px 16px; border-radius: 10px; background: rgba(20,22,28,.92); color: #fff; display: none; max-width: 80vw; }
      </style>
      <button class="hover" title="View this image in stereo 3D">3D</button>
      <div class="pill">
        <button class="main">3D<span class="dot"></span></button>
        <span class="more">
          <button class="auto"></button>
          <button class="rc"></button>
          <button class="open">Viewer</button>
        </span>
      </div>
      <div class="toast"></div>`;
    document.documentElement.appendChild(uiHost);

    const $ = (s) => root.querySelector(s);
    const hoverBtn = $('.hover'), pill = $('.pill'), toastEl = $('.toast');

    let toastTimer = 0;
    function toast(msg, ms = 1800) {
      toastEl.textContent = msg; toastEl.style.display = 'block';
      clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, ms);
    }
    function renderPill() {
      $('.auto').textContent = `Auto: ${state.auto ? 'ON' : 'off'}`;
      $('.rc').textContent = `Right-click: ${state.rightClick ? 'ON' : 'off'}`;
      $('.dot').classList.toggle('on', state.auto);
    }
    renderPill();

    // Keep clicks on our UI from reaching the site (X/Reddit would open their lightbox)
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart']) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }
    $('.main').addEventListener('click', () => pill.classList.toggle('open'));
    $('.auto').addEventListener('click', () => setAuto(!state.auto));
    $('.rc').addEventListener('click', () => { state.rightClick = !state.rightClick; GM_setValue(K.rightClick, state.rightClick); renderPill(); });
    $('.open').addEventListener('click', () => openViewer(true));

    // ---------- hover button ----------
    let hoverImg = null, hideTimer = 0, rafPending = false, lastX = 0, lastY = 0;
    function placeHover() {
      if (!hoverImg || !hoverImg.isConnected) { hoverBtn.style.display = 'none'; return; }
      const r = hoverImg.getBoundingClientRect();
      hoverBtn.textContent = sentManual.has(hoverImg) ? '3D â' : '3D';
      hoverBtn.style.display = 'block';
      hoverBtn.style.left = Math.max(4, r.right - 78) + 'px';
      hoverBtn.style.top = Math.max(4, r.top + 10) + 'px';
    }
    document.addEventListener('pointermove', (e) => {
      lastX = e.clientX; lastY = e.clientY;
      if (e.composedPath().includes(uiHost)) { clearTimeout(hideTimer); return; }
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        const img = imageAt(lastX, lastY);
        if (img) { clearTimeout(hideTimer); hoverImg = img; placeHover(); }
        else if (hoverImg) {
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => { hoverImg = null; hoverBtn.style.display = 'none'; }, 500);
        }
      });
    }, { passive: true });
    window.addEventListener('scroll', () => { if (hoverImg) placeHover(); }, { passive: true, capture: true });
    hoverBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (hoverImg) send(hoverImg, 'manual');
    });

    // ---------- right-click ----------
    let lastContextImg = null;
    document.addEventListener('contextmenu', (e) => {
      const img = imageAt(e.clientX, e.clientY);
      lastContextImg = img;
      if (!img || !state.rightClick) return;
      e.preventDefault();
      e.stopPropagation();
      send(img, 'manual');
    }, true);

    // ---------- auto mode: pre-convert what you scroll past ----------
    const visible = new Set();
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (en.isIntersecting) visible.add(en.target); else visible.delete(en.target);
      }
    }, { threshold: 0.5 });
    const observed = new WeakSet();
    function scan() {
      for (const img of document.images) {
        if (observed.has(img)) continue;
        observed.add(img);
        io.observe(img);
      }
    }
    let scanTimer = 0;
    new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 300); })
      .observe(document.body, { childList: true, subtree: true });
    scan();

    setInterval(() => {
      if (!state.auto || document.visibilityState !== 'visible') return;
      // send the unsent visible image nearest the middle of the screen, one at a time
      const mid = innerHeight / 2;
      let best = null, bestD = Infinity;
      for (const img of visible) {
        if (!img.isConnected) { visible.delete(img); continue; }
        if (!eligible(img) || sentAuto.has(bestUrl(img))) continue;
        const r = img.getBoundingClientRect();
        const d = Math.abs(r.top + r.height / 2 - mid);
        if (d < bestD) { bestD = d; best = img; }
      }
      if (best) send(best, 'auto');
    }, 800);

    function setAuto(on) {
      state.auto = on; GM_setValue(K.auto, on); renderPill();
      toast(on ? 'Auto 3D on: images are converted as you scroll' : 'Auto 3D off');
      if (on) openViewer(false);
    }

    // ---------- sending ----------
    function send(img, kind) {
      const url = bestUrl(img);
      if (!url || /^(data|blob):/.test(url)) { toast("This image can't be fetched (inline data)."); return; }
      if (kind === 'auto') {
        if (sentAuto.has(url)) return;
        sentAuto.add(url);
      } else {
        sentManual.add(img);
        if (img === hoverImg) placeHover();
      }
      const q = GM_getValue(K.queue, []);
      q.push({ id: rid(), url, kind, ts: Date.now() });
      while (q.length > 60) q.shift();
      GM_setValue(K.queue, q);
      if (kind === 'manual') toast('Sent to the 3D viewer');
      ensureViewer(kind === 'manual');
    }

    function viewerUrl() { return GM_getValue(K.viewerUrl, '') || DEFAULT_VIEWER_URL; }
    function ensureViewer(activate) {
      if (Date.now() - GM_getValue(K.beat, 0) < 90000) return; // a viewer tab is alive
      openViewer(activate);
    }
    let lastOpenTap = 0;
    function openViewer(activate) {
      const url = viewerUrl();
      if (!url) { toast('Open your Depth3D viewer page once so this script learns its address.', 4000); return; }
      if (Date.now() - GM_getValue(K.beat, 0) < 90000) {
        if (!activate) return;
        if (Date.now() - lastOpenTap > 3000) {
          lastOpenTap = Date.now();
          toast('The viewer is already open in another tab or window. Tap again to open a new one.', 3000);
          return;
        }
      }
      GM_setValue(K.beat, Date.now()); // avoid opening twice
      GM_openInTab(url, { active: !!activate, insert: true });
    }

    // ---------- userscript-manager menu ----------
    GM_registerMenuCommand('Send right-clicked image to 3D', () => { if (lastContextImg) send(lastContextImg, 'manual'); else toast('Right-click an image first.'); });
    GM_registerMenuCommand('Toggle auto 3D while scrolling', () => setAuto(!state.auto));
    GM_registerMenuCommand('Open 3D viewer', () => openViewer(true));
    GM_registerMenuCommand('Set viewer URLâ¦', () => {
      const v = prompt('Depth3D viewer URL', viewerUrl());
      if (v) GM_setValue(K.viewerUrl, v.trim());
    });
  }
})();

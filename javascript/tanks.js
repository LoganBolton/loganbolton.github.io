/*
 * Tank Mode: turns the page into a top-down tank arena.
 * Every word and image on screen becomes a wall, and shells bank off them.
 * The page's own content is left alone: the game draws on canvases laid over it,
 * so leaving the game leaves the page as it was.
 */
(() => {
    'use strict';
    if (window.TankMode) return;

    const TAU = Math.PI * 2;
    const CELL = 2;      // collision grid resolution, px
    const NAV = 8;       // pathfinding grid cell, px
    const TANK_R = 11;   // tank collision radius, px
    const BAR_H = 0;     // space reserved at the top of the arena, px
    const EDGE = 4;      // arena frame thickness, px
    const TREAD_LIFE = 7; // seconds a track mark stays before it has faded away
    const AIM_HINT_AFTER = 7; // seconds of play without ever turning the gun before a reminder pops up by your tank
    const INK = '#1a1a1a';

    // elements that count as one solid block (their inner text is not split into words)
    const BOX_SEL = 'img, svg, video, canvas, iframe, button, input, .meta-tag, .btn, .new-banner, .social-icon-btn';

    const TYPES = {
        player: { name: 'You', body: '#4f7fd1', speed: 128, bSpeed: 290, bounces: 1, cooldown: 0.2 },
        gunner: { name: 'Gunner', body: '#d9a23a', speed: 66, bSpeed: 230, maxB: 1, bounces: 1, cooldown: 1.15, turn: 2.9, noise: 0.034, lead: 0.78, dodge: 0.68, read: 0.06, think: 0.2, band: [230, 430], los: 0, spray: true },
        hunter: { name: 'Hunter', body: '#d2553f', speed: 100, bSpeed: 268, maxB: 2, bounces: 1, cooldown: 0.68, turn: 4.4, noise: 0.03, lead: 0.95, dodge: 0.92, read: 0.16, think: 0.14, band: [160, 300], los: 1, spray: true },
        sniper: { name: 'Sniper', body: '#4c9a68', speed: 36, bSpeed: 410, maxB: 1, bounces: 2, cooldown: 2.0, turn: 2.4, noise: 0.012, lead: 1, dodge: 0.5, read: 0.05, think: 0.18, band: [420, 1000], los: -1, spray: false },
        ace: { name: 'Ace', body: '#3a3f44', speed: 108, bSpeed: 295, maxB: 3, bounces: 2, cooldown: 0.55, turn: 5, noise: 0.024, lead: 1, dodge: 0.97, read: 0.26, think: 0.11, band: [190, 340], los: 1, spray: true },
    };

    // who you face as you work down the page; stretched to fit however many rounds the page has
    const ROSTERS = [
        ['gunner'],
        ['gunner', 'hunter'],
        ['hunter', 'sniper'],
        ['gunner', 'gunner', 'hunter'],
        ['hunter', 'sniper', 'gunner'],
        ['ace', 'hunter', 'sniper'],
    ];

    // pick-ups for the player; they start appearing on the third round
    const POWERS = {
        triple: { name: 'Triple shot', tag: 'TRIPLE', color: '#e27832', time: 10 },
        rapid: { name: 'Rapid fire', tag: 'RAPID', color: '#c2459b', time: 8 },
        shield: { name: 'Shield', tag: 'SHIELD', color: '#2aa6b8', time: 0 }, // lasts until it soaks up one hit
    };
    const POWER_ROUND = 2;
    const randomPower = () => ['triple', 'rapid', 'shield'][(Math.random() * 3) | 0];

    let root, launch, G = null, AC = null, muted = false;

    /* ---------- small helpers ---------- */

    const rand = Math.random;
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const gauss = () => (rand() + rand() + rand() - 1.5) * 1.15;
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

    function angDiff(a, b) {
        let d = (b - a) % TAU;
        if (d > Math.PI) d -= TAU;
        if (d < -Math.PI) d += TAU;
        return d;
    }

    function shade(hex, f) {
        const n = parseInt(hex.slice(1), 16);
        let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
        if (f > 0) { r += (255 - r) * f; g += (255 - g) * f; b += (255 - b) * f; }
        else { r *= 1 + f; g *= 1 + f; b *= 1 + f; }
        return `rgb(${r | 0},${g | 0},${b | 0})`;
    }

    function el(tag, cls, html) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (html != null) e.innerHTML = html;
        return e;
    }

    function rr(c, x, y, w, h, r) {
        c.beginPath();
        c.moveTo(x + r, y);
        c.arcTo(x + w, y, x + w, y + h, r);
        c.arcTo(x + w, y + h, x, y + h, r);
        c.arcTo(x, y + h, x, y, r);
        c.arcTo(x, y, x + w, y, r);
        c.closePath();
    }

    /* ---------- sound (tiny synth, no assets) ---------- */

    function audioInit() {
        try {
            AC = AC || new (window.AudioContext || window.webkitAudioContext)();
            if (AC.state === 'suspended') AC.resume();
        } catch (err) { AC = null; }
    }

    function tone(f0, f1, dur, type, vol, delay) {
        if (!AC || muted) return;
        const t = AC.currentTime + (delay || 0);
        const o = AC.createOscillator(), g = AC.createGain();
        o.type = type;
        o.frequency.setValueAtTime(f0, t);
        o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g); g.connect(AC.destination);
        o.start(t); o.stop(t + dur + 0.02);
    }

    let noiseBuf = null;
    function noise(dur, vol, f0, f1) {
        if (!AC || muted) return;
        if (!noiseBuf) {
            noiseBuf = AC.createBuffer(1, AC.sampleRate, AC.sampleRate);
            const d = noiseBuf.getChannelData(0);
            for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
        }
        const t = AC.currentTime;
        const s = AC.createBufferSource(), f = AC.createBiquadFilter(), g = AC.createGain();
        s.buffer = noiseBuf;
        f.type = 'lowpass';
        f.frequency.setValueAtTime(f0, t);
        f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
        g.gain.setValueAtTime(vol, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        s.connect(f); f.connect(g); g.connect(AC.destination);
        s.start(t, rand() * 0.5); s.stop(t + dur + 0.02);
    }

    function sfx(name) {
        switch (name) {
            case 'shoot': tone(620, 180, 0.09, 'square', 0.045); noise(0.05, 0.05, 3000, 800); break;
            case 'eshoot': tone(430, 140, 0.1, 'square', 0.035); noise(0.05, 0.035, 2400, 700); break;
            case 'tick': tone(1400, 900, 0.035, 'triangle', 0.04); break;
            case 'pop': noise(0.05, 0.03, 2600, 1100); break;
            case 'boom': noise(0.55, 0.3, 900, 60); tone(120, 35, 0.4, 'sine', 0.25); break;
            case 'kill': noise(0.32, 0.22, 1300, 90); tone(210, 50, 0.26, 'sawtooth', 0.07); break;
            case 'go': tone(660, 880, 0.12, 'triangle', 0.06); break;
            case 'power': tone(523, 1047, 0.18, 'triangle', 0.08); tone(784, 1568, 0.2, 'triangle', 0.05, 0.08); break;
            case 'win': [523, 659, 784, 1047].forEach((f, i) => tone(f, f, 0.16, 'triangle', 0.07, i * 0.11)); break;
            case 'lose': [392, 330, 262, 196].forEach((f, i) => tone(f, f * 0.97, 0.2, 'triangle', 0.07, i * 0.15)); break;
        }
    }

    /* ---------- page chrome: launch button + styles ---------- */

    const CSS = `
#tm-root { font-family: 'Inter', system-ui, sans-serif; color: ${INK}; font-size: 14px; line-height: 1.5; }
#tm-root button { font-family: inherit; }
.tm-launch { position: relative; font-family: inherit; cursor: pointer; white-space: nowrap; }
.btn.tm-launch { display: inline-flex; align-items: center; justify-content: center; line-height: inherit; }
.tm-launch span { display: inline-block; white-space: pre; }
.tm-launch.tm-corner { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; padding: 9px 14px; background: #fff; color: ${INK};
  border: 1px solid ${INK}; font-size: 12px; font-weight: 600; letter-spacing: 1px; text-transform: uppercase; }
.btn.tm-launch:hover, .btn.tm-launch:focus-visible, .tm-launch.tm-corner:hover, .tm-launch.tm-corner:focus-visible {
  color: ${INK}; border-color: ${INK}; outline: none;
  background: linear-gradient(90deg, #ffd9e2, #ffe9cf, #fff7cc, #d9f7e3, #d4eeff, #e2dcff, #ffd9f3, #ffd9e2); background-size: 400% 100%;
  animation: tm-rainbow 3.5s linear infinite; box-shadow: 0 0 16px 2px rgba(150,170,255,.35); }
.tm-launch:hover span, .tm-launch:focus-visible span { animation: tm-hop 1.1s ease-in-out infinite; animation-delay: calc(var(--i) * -0.09s); }
@keyframes tm-rainbow { to { background-position: 400% 0; } }
@keyframes tm-hop { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
@media (prefers-reduced-motion: reduce) {
  .tm-launch:hover, .tm-launch:focus-visible { animation: tm-rainbow 6s linear infinite !important; }
  .tm-launch span { animation: none !important; } }
@media (max-width: 820px), (pointer: coarse), (hover: none) { .tm-launch { display: none !important; } }
html.tm-on { overflow: hidden !important; }
.tm-stage { position: fixed; inset: 0; z-index: 2147483001; cursor: default; user-select: none; -webkit-user-select: none; overflow: hidden; }
.tm-stage canvas { position: absolute; left: 0; top: 0; width: 100%; height: 100%; display: block; }
.tm-frame { position: absolute; inset: 0; border: ${EDGE - 1}px solid ${INK}; pointer-events: none; }
.tm-x { position: absolute; top: 12px; right: 12px; background: #fff; border: 1px solid ${INK}; color: ${INK}; font-size: 10px; font-weight: 600;
  letter-spacing: 1px; text-transform: uppercase; padding: 6px 10px; cursor: pointer; opacity: .75; }
.tm-x:hover { background: ${INK}; color: #fff; opacity: 1; }
.tm-help { position: absolute; left: 50%; bottom: 26px; transform: translateX(-50%); transform-origin: 50% 100%; display: flex; align-items: flex-end;
  gap: 34px; padding: 18px 30px 16px; background: #fff; border: 2px solid ${INK}; box-shadow: 0 14px 40px rgba(0,0,0,.16);
  pointer-events: none; white-space: nowrap; opacity: 1; transition: opacity .6s ease, transform .6s ease; }
.tm-help.tm-dim { transform: translateX(-50%) scale(.62); }
.tm-help.tm-hide { opacity: 0; }
.tm-help.tm-wait .tm-hg:first-child > span { animation: tm-blink 1s ease-in-out infinite; }
@keyframes tm-blink { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
.tm-hg { display: flex; flex-direction: column; align-items: center; gap: 9px; }
.tm-hg > span { font-size: 13px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase; color: ${INK}; }
.tm-pad { display: grid; grid-template-columns: repeat(3, 40px); grid-template-rows: repeat(2, 40px); gap: 5px; }
.tm-pad kbd:first-child { grid-column: 2; }
.tm-pad kbd:nth-child(2) { grid-column: 1; }
.tm-help kbd { display: flex; align-items: center; justify-content: center; height: 40px; min-width: 40px; box-sizing: border-box; padding: 0 12px;
  font: 700 16px/1 'Inter', system-ui, sans-serif; color: ${INK}; background: #fff; border: 2px solid ${INK}; border-bottom-width: 4px; border-radius: 6px; }
.tm-pad kbd { padding: 0; }
.tm-pad.tm-move kbd { background: ${TYPES.player.body}; color: #fff; }
.tm-row { display: flex; gap: 5px; }
.tm-help kbd.tm-space { min-width: 150px; }
.tm-veil { position: absolute; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(255,255,255,.88); cursor: default; }
.tm-veil.tm-show { display: flex; }
.tm-card { width: min(500px, calc(100vw - 48px)); box-sizing: border-box; background: #fff; border: 1px solid ${INK}; padding: 34px 38px 30px;
  box-shadow: 0 18px 50px rgba(0,0,0,.12); text-align: left; }
.tm-card h2 { font-family: 'Playfair Display', Georgia, serif; font-weight: 700; font-size: 40px; line-height: 1.1; margin: 0 0 10px; color: ${INK}; }
.tm-card p { margin: 0 0 16px; color: #636e72; font-size: 15px; }
.tm-actions { display: flex; gap: 10px; }
.tm-btn { padding: 10px 20px; background: #fff; color: ${INK}; border: 1px solid ${INK}; font-size: 12px; font-weight: 600; letter-spacing: 1px;
  text-transform: uppercase; cursor: pointer; transition: background .2s ease, color .2s ease; }
.tm-btn:hover { background: ${INK}; color: #fff; }
.tm-btn.tm-primary { background: ${INK}; color: #fff; }
.tm-btn.tm-primary:hover { background: #fff; color: ${INK}; }
`;

    function mount() {
        const s = document.createElement('style');
        s.textContent = CSS;
        document.head.appendChild(s);

        // lives outside <body> so the page's own zoom and styles don't apply to it
        root = el('div');
        root.id = 'tm-root';
        document.documentElement.appendChild(root);

        // the button goes next to the resume button; if the page has no such row, it floats in the corner
        const host = document.querySelector('.about-buttons');
        const letters = Array.from('Click Me').map((ch, i) => `<span style="--i:${i}">${ch}</span>`).join('');
        launch = el('button', host ? 'btn btn-outline tm-launch' : 'tm-launch tm-corner', letters);
        launch.id = 'tm-launch';
        launch.type = 'button';
        launch.setAttribute('aria-label', 'Click me: turn this page into a tank game');
        launch.addEventListener('click', start);
        (host || root).appendChild(launch);

        // keep it exactly the size of the resume button beside it, however that ends up being laid out
        const twin = host && host.querySelector('a.btn');
        if (twin) {
            const match = () => {
                const cs = getComputedStyle(twin);
                launch.style.width = cs.width;
                launch.style.height = cs.height;
                launch.style.padding = '0';
            };
            match();
            window.addEventListener('load', match);
            window.addEventListener('resize', match);
            if (document.fonts && document.fonts.ready) document.fonts.ready.then(match);
        }
    }

    /* ---------- game lifecycle ---------- */

    function start() {
        if (G) return;
        const stage = el('div', 'tm-stage');
        const decal = el('canvas'), cv = el('canvas');
        const frame = el('div', 'tm-frame');
        const help = el('div', 'tm-help tm-hide',
            '<div class="tm-hg"><div class="tm-pad tm-move"><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd></div><span>Move</span></div>' +
            '<div class="tm-hg"><div class="tm-row"><kbd>&larr;</kbd><kbd>&rarr;</kbd></div><span>Turn the gun</span></div>' +
            '<div class="tm-hg"><kbd class="tm-space">Space</kbd><span>Shoot</span></div>' +
            '<div class="tm-hg"><kbd>Esc</kbd><span>Exit</span></div>');
        const exit = el('button', 'tm-x', 'Exit &#10005;');
        exit.type = 'button';
        exit.title = 'Exit (Esc)';
        const veil = el('div', 'tm-veil');
        stage.append(decal, cv, frame, help, exit, veil);
        root.appendChild(stage);
        launch.blur();
        if (launch.classList.contains('tm-corner')) launch.style.display = 'none';
        document.documentElement.classList.add('tm-on');

        G = {
            stage, decal, cv, veil, help,
            dx: decal.getContext('2d'), cx: cv.getContext('2d'),
            abort: new AbortController(),
            restoreY: window.scrollY,
            state: 'title', stateT: 0, t: 0, last: 0,
            W: 0, H: 0, rounds: [0], round: 0,
            keys: {}, aimHeld: 0, aimIdle: 0, aimFade: 0, moved: false, used: { move: false, shoot: false, aim: false },
            obs: [], bullets: [], parts: [], treads: [], pickups: [], puT: 0, enemies: [], player: null,
            bid: 0, shake: 0, grace: 0, pulse: 0, scroll: null, primary: null,
            stats: { shots: 0, kills: 0, deaths: 0, time: 0 },
        };

        const sig = { signal: G.abort.signal };
        window.addEventListener('keydown', (e) => onKey(e, true), sig);
        window.addEventListener('keyup', (e) => onKey(e, false), sig);
        window.addEventListener('blur', () => { if (G) G.keys = {}; }, sig);
        window.addEventListener('resize', onResize, sig);
        stage.addEventListener('mousedown', (e) => { if (!e.target.closest('button')) e.preventDefault(); }, sig);
        stage.addEventListener('contextmenu', (e) => e.preventDefault(), sig);
        stage.addEventListener('wheel', (e) => e.preventDefault(), { signal: G.abort.signal, passive: false });
        exit.addEventListener('click', stop, sig);

        audioInit();
        measure();
        G.state = 'loading';
        preloadImages().then(() => { if (G) { measure(); beginRound(0, true); } });
        G.raf = requestAnimationFrame(loop);
    }

    function stop() {
        if (!G) return;
        cancelAnimationFrame(G.raf);
        clearTimeout(G.resizeTimer);
        G.abort.abort();
        G.stage.remove();
        document.documentElement.classList.remove('tm-on');
        window.scrollTo({ top: G.restoreY, behavior: 'instant' });
        G = null;
        launch.style.display = '';
    }

    // below-the-fold images are lazy; load them up front so the layout doesn't shift mid-game
    function preloadImages() {
        const waits = Array.from(document.body.querySelectorAll('img')).map((im) => {
            im.loading = 'eager';
            if (im.complete) return null;
            return new Promise((res) => {
                im.addEventListener('load', res, { once: true });
                im.addEventListener('error', res, { once: true });
            });
        });
        return Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 3000))]);
    }

    function measure() {
        const de = document.documentElement;
        G.W = de.clientWidth; G.H = de.clientHeight;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        for (const c of [G.decal, G.cv]) { c.width = Math.round(G.W * dpr); c.height = Math.round(G.H * dpr); }
        G.dx.setTransform(dpr, 0, 0, dpr, 0, 0);
        G.cx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // one round per screenful of page, spaced evenly from the top to the bottom
        const maxScroll = Math.max(0, de.scrollHeight - G.H);
        const step = (G.H - BAR_H) * 0.9;
        const segs = maxScroll < 40 ? 0 : Math.max(1, Math.ceil(maxScroll / step - 0.35));
        G.rounds = [];
        for (let i = 0; i <= segs; i++) G.rounds.push(segs ? Math.round((maxScroll * i) / segs) : 0);
    }

    function onResize() {
        if (!G) return;
        clearTimeout(G.resizeTimer);
        G.resizeTimer = setTimeout(() => {
            if (!G) return;
            const playing = ['play', 'ready', 'dead', 'clear', 'scroll'].includes(G.state);
            measure();
            G.round = Math.min(G.round, G.rounds.length - 1);
            if (playing) beginRound(G.round, G.enemies.length === 0);
        }, 200);
    }

    const MOVE_KEYS = { w: 'up', a: 'left', s: 'down', d: 'right' };

    function onKey(e, down) {
        if (!G || e.metaKey || e.ctrlKey || e.altKey) return;
        const k = e.key.toLowerCase();
        if (k === 'escape') { if (down) stop(); return; }
        if (MOVE_KEYS[k]) {
            G.keys[MOVE_KEYS[k]] = down;
            if (down && !e.repeat) G.moved = true; // a fresh press, not a key still held from the last round
            e.preventDefault();
        } else if (k === 'arrowleft' || k === 'arrowright') {
            G.keys[k === 'arrowleft' ? 'aleft' : 'aright'] = down;
            e.preventDefault();
        } else if (k === ' ') {
            e.preventDefault();
            if (G.primary) { if (down && !e.repeat) G.primary(); } else G.keys.fire = down;
        } else if (k === 'enter') {
            if (down && G.primary) { e.preventDefault(); G.primary(); }
        } else if (k === 'm' && down) {
            muted = !muted;
        } else if (['arrowup', 'arrowdown', 'pageup', 'pagedown', 'home', 'end', 'tab'].includes(k)) {
            e.preventDefault();
        }
    }

    /* ---------- overlay UI ---------- */

    function card(html, actions) {
        G.veil.innerHTML = `<div class="tm-card">${html}<div class="tm-actions"></div></div>`;
        const row = G.veil.querySelector('.tm-actions');
        G.primary = null;
        actions.forEach(([label, fn, primary]) => {
            const b = el('button', primary ? 'tm-btn tm-primary' : 'tm-btn');
            b.type = 'button';
            b.textContent = label;
            b.addEventListener('click', fn);
            row.appendChild(b);
            if (primary) G.primary = fn;
        });
        G.veil.classList.add('tm-show');
        G.help.classList.add('tm-hide');
    }

    function hideCard() {
        G.veil.classList.remove('tm-show');
        G.veil.innerHTML = '';
        G.primary = null;
    }

    /* ---------- reading the page into walls ---------- */

    // CSS zoom on <body>: browsers disagree on whether client rects come back zoomed or not, so measure it
    function rectScale() {
        const zoom = parseFloat(getComputedStyle(document.body).zoom) || 1;
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:1px;visibility:hidden;pointer-events:none;';
        document.body.appendChild(probe);
        const w = probe.getBoundingClientRect().width || 1000;
        probe.remove();
        return { zoom, s: (1000 * zoom) / w };
    }

    function hidden(cs) {
        return cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0;
    }

    function gather() {
        const { zoom, s } = rectScale();
        const W = G.W, H = G.H, top = BAR_H;
        const obs = [];
        const inView = (x, y, w, h) => w > 1 && h > 1 && x < W && x + w > 0 && y < H && y + h > top;

        document.body.querySelectorAll(BOX_SEL).forEach((node) => {
            if (node.parentElement && node.parentElement.closest(BOX_SEL)) return;
            const r = node.getBoundingClientRect();
            const x = r.left * s, y = r.top * s, w = r.width * s, h = r.height * s;
            if (!inView(x, y, w, h) || hidden(getComputedStyle(node))) return;
            obs.push({ x, y, w, h });
        });

        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
            acceptNode(n) {
                if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                const pe = n.parentElement;
                if (!pe || pe.closest(BOX_SEL + ', script, style, noscript, template')) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        const range = document.createRange();
        let node;
        while ((node = walker.nextNode())) {
            const pe = node.parentElement;
            const pr = pe.getBoundingClientRect();
            if (pr.bottom * s < top || pr.top * s > H || pr.width === 0) continue;
            const cs = getComputedStyle(pe);
            if (hidden(cs)) continue;
            const fs = parseFloat(cs.fontSize) * zoom;
            let lh = parseFloat(cs.lineHeight);
            lh = isNaN(lh) ? fs * 1.2 : lh * zoom;
            const display = fs >= 26 || /playfair/i.test(cs.fontFamily);
            const text = node.nodeValue;
            const re = /\S+/g;
            let m;
            while ((m = re.exec(text))) {
                range.setStart(node, m.index);
                range.setEnd(node, m.index + m[0].length);
                for (const r of range.getClientRects()) {
                    const x = r.left * s, y = r.top * s, w = r.width * s, h = r.height * s;
                    if (!inView(x, y, w, h)) continue;
                    // grow each word to fill its line so a paragraph is one solid block, not a sieve;
                    // big display type gets trimmed instead, since its box is much taller than its letters
                    const pad = Math.max(0, (lh - h) / 2);
                    let y0 = y - pad, y1 = y + h + pad;
                    if (display) { y0 = y + h * 0.2; y1 = y + h * 0.9; }
                    obs.push({ x: x - 3, y: y0, w: w + 6, h: y1 - y0 });
                }
            }
        }
        range.detach && range.detach();
        G.obs = obs;
    }

    /* ---------- collision + navigation grids ---------- */

    function gfill(g, x0, y0, x1, y1) {
        const gw = G.gw, gh = G.gh;
        const cx0 = Math.max(0, Math.floor(x0 / CELL)), cx1 = Math.min(gw - 1, Math.floor(x1 / CELL));
        const cy0 = Math.max(0, Math.floor(y0 / CELL)), cy1 = Math.min(gh - 1, Math.floor(y1 / CELL));
        if (cx1 < cx0) return;
        for (let cy = cy0; cy <= cy1; cy++) g.fill(1, cy * gw + cx0, cy * gw + cx1 + 1);
    }

    function buildGrids() {
        const W = G.W, H = G.H;
        const gw = (G.gw = Math.ceil(W / CELL)), gh = (G.gh = Math.ceil(H / CELL));
        const bg = (G.bg = new Uint8Array(gw * gh)); // where a bullet can't be
        const tg = (G.tg = new Uint8Array(gw * gh)); // where a tank's center can't be
        gfill(bg, 0, 0, W, BAR_H + EDGE); gfill(bg, 0, H - EDGE, W, H);
        gfill(bg, 0, 0, EDGE, H); gfill(bg, W - EDGE, 0, W, H);
        const m = EDGE + TANK_R;
        gfill(tg, 0, 0, W, BAR_H + m); gfill(tg, 0, H - m, W, H);
        gfill(tg, 0, 0, m, H); gfill(tg, W - m, 0, W, H);
        for (const o of G.obs) {
            gfill(bg, o.x - 2, o.y - 2, o.x + o.w + 2, o.y + o.h + 2);
            gfill(tg, o.x - TANK_R, o.y - TANK_R, o.x + o.w + TANK_R, o.y + o.h + TANK_R);
        }
        const nw = (G.nw = Math.floor(W / NAV)), nh = (G.nh = Math.floor(H / NAV));
        const nav = (G.nav = new Uint8Array(nw * nh));
        for (let y = 0; y < nh; y++) {
            for (let x = 0; x < nw; x++) {
                nav[y * nw + x] = tg[Math.floor(((y + 0.5) * NAV) / CELL) * gw + Math.floor(((x + 0.5) * NAV) / CELL)] ? 0 : 1;
            }
        }
        G.queue = new Int32Array(nw * nh);
        G.prev = new Int32Array(nw * nh);
    }

    function solidB(x, y) {
        if (x < 0 || y < 0 || x >= G.W || y >= G.H) return 1;
        return G.bg[((y / CELL) | 0) * G.gw + ((x / CELL) | 0)];
    }

    function solidT(x, y) {
        if (x < 0 || y < 0 || x >= G.W || y >= G.H) return 1;
        return G.tg[((y / CELL) | 0) * G.gw + ((x / CELL) | 0)];
    }

    function los(ax, ay, bx, by) {
        const d = Math.hypot(bx - ax, by - ay), n = Math.ceil(d / 4);
        for (let i = 1; i < n; i++) {
            if (solidB(ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n)) return false;
        }
        return true;
    }

    function lineFreeT(ax, ay, bx, by) {
        const d = Math.hypot(bx - ax, by - ay), n = Math.ceil(d / 3);
        for (let i = 1; i <= n; i++) {
            if (solidT(ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n)) return false;
        }
        return true;
    }

    function nearestFree(x, y) {
        const nw = G.nw, nh = G.nh, nav = G.nav;
        const cx = clamp((x / NAV) | 0, 0, nw - 1), cy = clamp((y / NAV) | 0, 0, nh - 1);
        if (nav[cy * nw + cx]) return cy * nw + cx;
        for (let r = 1; r < 40; r++) {
            let best = -1, bd = 1e9;
            for (let dy = -r; dy <= r; dy++) {
                for (let dx = -r; dx <= r; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                    const nx = cx + dx, ny = cy + dy;
                    if (nx < 0 || ny < 0 || nx >= nw || ny >= nh || !nav[ny * nw + nx]) continue;
                    const d = dx * dx + dy * dy;
                    if (d < bd) { bd = d; best = ny * nw + nx; }
                }
            }
            if (best >= 0) return best;
        }
        return -1;
    }

    const cellX = (c) => ((c % G.nw) + 0.5) * NAV;
    const cellY = (c) => (((c / G.nw) | 0) + 0.5) * NAV;

    // connected regions of drivable floor; returns the id of the biggest one
    function labelComponents() {
        const nw = G.nw, nh = G.nh, nav = G.nav, q = G.queue;
        const comp = (G.comp = new Int32Array(nw * nh));
        let id = 0, bestId = 0, bestN = 0;
        for (let s = 0; s < nav.length; s++) {
            if (!nav[s] || comp[s]) continue;
            id++;
            let h = 0, t = 0;
            q[t++] = s; comp[s] = id;
            while (h < t) {
                const c = q[h++], x = c % nw, y = (c / nw) | 0;
                if (x > 0 && nav[c - 1] && !comp[c - 1]) { comp[c - 1] = id; q[t++] = c - 1; }
                if (x < nw - 1 && nav[c + 1] && !comp[c + 1]) { comp[c + 1] = id; q[t++] = c + 1; }
                if (y > 0 && nav[c - nw] && !comp[c - nw]) { comp[c - nw] = id; q[t++] = c - nw; }
                if (y < nh - 1 && nav[c + nw] && !comp[c + nw]) { comp[c + nw] = id; q[t++] = c + nw; }
            }
            if (t > bestN) { bestN = t; bestId = id; }
        }
        return bestId;
    }

    function setReach(compId) {
        const list = [];
        for (let i = 0; i < G.comp.length; i++) if (G.comp[i] === compId) list.push(i);
        G.reachList = list;
    }

    function findPath(sx, sy, tx, ty) {
        const nw = G.nw, nh = G.nh, nav = G.nav, q = G.queue, prev = G.prev;
        const s = nearestFree(sx, sy), t = nearestFree(tx, ty);
        if (s < 0 || t < 0) return null;
        prev.fill(-1);
        let h = 0, n = 0;
        q[n++] = s; prev[s] = s;
        while (h < n) {
            const c = q[h++];
            if (c === t) break;
            const x = c % nw, y = (c / nw) | 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= nw || ny >= nh) continue;
                    const k = ny * nw + nx;
                    if (!nav[k] || prev[k] >= 0) continue;
                    if (dx && dy && (!nav[y * nw + nx] || !nav[ny * nw + x])) continue; // no cutting corners
                    prev[k] = c; q[n++] = k;
                }
            }
        }
        if (prev[t] < 0) return null;
        const cells = [];
        for (let c = t; c !== s; c = prev[c]) cells.push(c);
        cells.reverse();
        // string-pull: skip waypoints we can drive straight past
        const pts = [];
        let ax = sx, ay = sy, i = 0;
        while (i < cells.length) {
            let j = Math.min(cells.length - 1, i + 14);
            while (j > i && !lineFreeT(ax, ay, cellX(cells[j]), cellY(cells[j]))) j--;
            ax = cellX(cells[j]); ay = cellY(cells[j]);
            pts.push({ x: ax, y: ay });
            i = j + 1;
        }
        return pts;
    }

    /* ---------- rounds ---------- */

    function makeTank(type) {
        return {
            T: TYPES[type], type, isPlayer: type === 'player', alive: true,
            x: 0, y: 0, vx: 0, vy: 0, hull: 0, turret: 0, cool: 0, recoil: 0, odo: 0, treadAcc: 0, power: null, shield: false,
            sol: null, thinkT: rand() * 0.3, threatT: 0, dodgeT: 0, ddx: 0, ddy: 0,
            path: null, pi: 0, repathT: 0, waitT: 0, stuck: 0, sinceShot: 0, seen: new Map(),
        };
    }

    function beginRound(k, fresh) {
        G.round = k;
        G.state = 'scroll';
        G.bullets = []; G.parts = []; G.treads = []; G.pickups = [];
        if (fresh) G.enemies = [];
        G.player = null;
        G.dx.clearRect(0, 0, G.W, G.H);
        const from = window.scrollY, to = G.rounds[k];
        G.scroll = {
            from, to, t: 0, dur: clamp(Math.abs(to - from) / 1300, 0.3, 1.1),
            done: () => {
                gather();
                buildGrids();
                spawnAll(fresh);
                G.pulse = 0;
                waitForMove();
            },
        };
    }

    function rosterIndex(k) {
        const n = G.rounds.length;
        return n <= 1 ? 0 : Math.round((k * (ROSTERS.length - 1)) / (n - 1));
    }

    function spawnAll(fresh) {
        const W = G.W, H = G.H;
        const main = labelComponents();
        setReach(main);
        const list = G.reachList;

        // you always start on the left, at whichever open spot is nearest the middle of that edge
        const tx = W * 0.1, ty = (BAR_H + H) / 2;
        let pc = list[0] || 0, pd = 1e12;
        for (const c of list) {
            const d = (cellX(c) - tx) ** 2 + (cellY(c) - ty) ** 2;
            if (d < pd) { pd = d; pc = c; }
        }
        const p = (G.player = makeTank('player'));
        p.x = cellX(pc); p.y = cellY(pc);
        p.hull = p.turret = 0;

        if (fresh) G.enemies = ROSTERS[rosterIndex(G.round)].map(makeTank);
        const placed = [];
        for (const e of G.enemies) {
            if (!e.alive) continue;
            let best = pc, bs = -1e9;
            for (let i = 0; i < 400 && list.length; i++) {
                const c = list[(rand() * list.length) | 0];
                const x = cellX(c), y = cellY(c);
                const d = Math.hypot(x - p.x, y - p.y);
                let sc = Math.min(d, 800);
                if (d < 260) sc -= 600;
                if (los(x, y, p.x, p.y)) sc -= 260; // don't open the round staring down a barrel
                let near = 300;
                for (const q of placed) near = Math.min(near, Math.hypot(x - q.x, y - q.y));
                sc += near * 0.6;
                if (sc > bs) { bs = sc; best = c; }
            }
            e.x = cellX(best); e.y = cellY(best);
            e.hull = e.turret = Math.atan2(p.y - e.y, p.x - e.x);
            e.path = null; e.sol = null; e.cool = 0.6 + rand() * 0.6; e.dodgeT = 0; e.waitT = 0; e.repathT = 0;
            e.sinceShot = 0; e.seen.clear();
            placed.push(e);
        }
        G.bullets = [];

        // from the third round on there are power-ups, and one always waits within a short drive of where you start:
        // a head start the bots don't get
        if (G.round >= POWER_ROUND) {
            if (fresh) G.puT = 9;
            if (!G.pickups.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 170)) placePickup(fresh ? 'triple' : randomPower(), true);
        }
    }

    function placePickup(type, near) {
        const p = G.player, list = G.reachList;
        if (!list || !list.length) return;
        let best = -1, bs = -1e9;
        const n = near ? list.length : 300;
        for (let i = 0; i < n; i++) {
            const c = near ? list[i] : list[(rand() * list.length) | 0];
            const x = cellX(c), y = cellY(c), d = Math.hypot(x - p.x, y - p.y);
            let sc;
            if (near) {
                if (d < 55 || d > 150 || !lineFreeT(p.x, p.y, x, y)) continue; // close, and a straight drive away
                sc = rand() * 30 - Math.abs(d - 95);
            } else {
                if (d < 150) continue;
                sc = rand() * 100;
                for (const q of G.pickups) if (Math.hypot(x - q.x, y - q.y) < 220) sc -= 200;
            }
            if (sc > bs) { bs = sc; best = c; }
        }
        if (best >= 0) G.pickups.push({ type, x: cellX(best), y: cellY(best), born: G.t });
    }

    function grantPower(t, type) {
        const P = POWERS[type];
        if (type === 'shield') t.shield = true;
        else t.power = { type, t: P.time, max: P.time };
        sfx('power');
        G.parts.push({ kind: 'ring', x: t.x, y: t.y, r: 10, vr: 120, life: 0.3, max: 0.3, color: P.color });
        G.parts.push({ kind: 'text', text: P.name, color: P.color, x: t.x, y: t.y - 34, vx: 0, vy: -70, life: 1.4, max: 1.4 });
    }

    function roundCleared() {
        G.state = 'clear';
        G.stateT = 1.6;
        for (const b of G.bullets) puff(b.x, b.y, 4);
        G.bullets = [];
        sfx('win');
    }

    // no lives to run out of: you just go again, against whoever is still standing
    function afterDeath() {
        G.stats.deaths++;
        G.bullets = [];
        spawnAll(false);
        if (!G.enemies.some((e) => e.alive)) { roundCleared(); return; }
        waitForMove();
    }

    // every round (and every retry) holds still until you drive: the bots don't move or shoot before you do
    function waitForMove() {
        G.state = 'ready';
        G.stateT = 0.35;
        G.moved = false;
        // the full-size controls panel is for the first round only; after that it stays as the small faint reminder
        const learned = G.round > 0 || (G.used.move && G.used.shoot);
        G.help.classList.remove('tm-hide');
        G.help.classList.toggle('tm-dim', learned);
        G.help.classList.add('tm-wait');
        G.help.querySelector('.tm-hg > span').textContent = 'Move to start';
    }

    function nextRound() {
        if (G.round + 1 >= G.rounds.length) {
            G.state = 'won';
            const s = G.stats;
            card(
                '<h2>Page cleared</h2>' +
                `<p>${s.kills} tanks destroyed with ${s.shots} shells in ${Math.round(s.time)}s.</p>`,
                [['Back to the site', stop, true], ['Play again', () => { hideCard(); G.stats = { shots: 0, kills: 0, deaths: 0, time: 0 }; beginRound(0, true); }, false]]
            );
            return;
        }
        beginRound(G.round + 1, true);
    }

    /* ---------- tanks ---------- */

    function tanks() {
        return G.player ? [G.player, ...G.enemies] : G.enemies;
    }

    function moveTank(t, dx, dy, dt) {
        const ox = t.x, oy = t.y;
        if (dx) {
            const nx = t.x + dx;
            if (!solidT(nx, t.y)) t.x = nx;
            else {
                // blocked: slide around the corner if there is open floor just beside it
                for (let k = 2; k <= 8; k += 2) {
                    if (!solidT(nx, t.y - k)) { t.y -= Math.min(Math.abs(dx), k); break; }
                    if (!solidT(nx, t.y + k)) { t.y += Math.min(Math.abs(dx), k); break; }
                }
            }
        }
        if (dy) {
            const ny = t.y + dy;
            if (!solidT(t.x, ny)) t.y = ny;
            else {
                for (let k = 2; k <= 8; k += 2) {
                    if (!solidT(t.x - k, ny)) { t.x -= Math.min(Math.abs(dy), k); break; }
                    if (!solidT(t.x + k, ny)) { t.x += Math.min(Math.abs(dy), k); break; }
                }
            }
        }
        const mx = t.x - ox, my = t.y - oy, d = Math.hypot(mx, my);
        t.vx += (mx / dt - t.vx) * 0.35;
        t.vy += (my / dt - t.vy) * 0.35;
        t.odo += d;
        t.treadAcc += d;
        if (t.treadAcc > 5) { t.treadAcc = 0; treadMark(t); }
        return d;
    }

    function steerHull(t, mx, my, dt) {
        const want = Math.atan2(my, mx);
        let d = angDiff(t.hull, want);
        if (Math.abs(d) > Math.PI / 2) d = angDiff(t.hull + Math.PI, want); // hulls drive either way round
        t.hull += clamp(d, -8 * dt, 8 * dt);
    }

    function separate() {
        const all = tanks().filter((t) => t.alive);
        for (let i = 0; i < all.length; i++) {
            for (let j = i + 1; j < all.length; j++) {
                const a = all[i], b = all[j];
                const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 0.01;
                const over = TANK_R * 2 - d;
                if (over <= 0) continue;
                const px = (dx / d) * over * 0.5, py = (dy / d) * over * 0.5;
                if (!solidT(a.x - px, a.y - py)) { a.x -= px; a.y -= py; }
                if (!solidT(b.x + px, b.y + py)) { b.x += px; b.y += py; }
            }
        }
    }

    function countBullets(t) {
        let n = 0;
        for (const b of G.bullets) if (b.owner === t) n++;
        return n;
    }

    function updatePlayer(dt) {
        const p = G.player, T = p.T, k = G.keys;
        if (!p.alive) return;
        let ix = (k.right ? 1 : 0) - (k.left ? 1 : 0), iy = (k.down ? 1 : 0) - (k.up ? 1 : 0);
        if (ix || iy) {
            const l = Math.hypot(ix, iy);
            ix /= l; iy /= l;
            steerHull(p, ix, iy, dt);
            moveTank(p, ix * T.speed * dt, iy * T.speed * dt, dt);
            G.used.move = true;
        } else { p.vx *= 0.6; p.vy *= 0.6; }
        // arrows swing the gun: gently at first for fine aim, quicker if held
        const turn = (k.aright ? 1 : 0) - (k.aleft ? 1 : 0);
        G.aimHeld = turn ? G.aimHeld + dt : 0;
        if (turn) {
            p.turret += turn * (0.9 + Math.min(1.3, G.aimHeld * 2)) * dt;
            // if the reminder is up, it lingers about two seconds after they start aiming, then fades out
            if (!G.used.aim && G.aimIdle > AIM_HINT_AFTER) G.aimFade = 2.5;
            G.used.aim = true;
        }
        else if (!G.used.aim) G.aimIdle += dt;
        for (let i = G.pickups.length - 1; i >= 0; i--) {
            const q = G.pickups[i];
            if (Math.hypot(q.x - p.x, q.y - p.y) < TANK_R + 11) { G.pickups.splice(i, 1); grantPower(p, q.type); }
        }
        if (p.power && (p.power.t -= dt) <= 0) p.power = null;
        const rapid = !!p.power && p.power.type === 'rapid';
        p.cool -= dt;
        // no limit on your shells in the air: the only wait is the short gap between shots
        if (k.fire && p.cool <= 0) {
            fire(p, p.turret);
            p.cool = rapid ? 0.085 : T.cooldown;
            G.stats.shots++;
            G.used.shoot = true;
        }
        if (G.used.move && G.used.shoot) G.help.classList.add('tm-dim');
    }

    function killTank(t, by) {
        if (!t.alive) return;
        if (t.shield) {
            t.shield = false;
            sfx('pop');
            G.parts.push({ kind: 'ring', x: t.x, y: t.y, r: 17, vr: 140, life: 0.3, max: 0.3, color: POWERS.shield.color });
            return;
        }
        t.alive = false;
        sfx('kill');
        G.shake = Math.max(G.shake, 7);
        burst(t.x, t.y, t.T.body, 18);
        scorch(t.x, t.y, 26);
        wreck(t);
        if (!t.isPlayer && by === G.player) G.stats.kills++;
    }

    /* ---------- bullets ---------- */

    function fire(t, ang) {
        t.recoil = 1;
        sfx(t.isPlayer ? 'shoot' : 'eshoot');
        if (t.power && t.power.type === 'triple') { shell(t, ang - 0.2); shell(t, ang + 0.2); }
        shell(t, ang);
    }

    function shell(t, ang) {
        const T = t.T;
        const b = {
            id: ++G.bid, x: t.x, y: t.y, dx: Math.cos(ang), dy: Math.sin(ang),
            speed: T.bSpeed, maxB: T.bounces, bounces: 0, travel: 0, owner: t, dead: false, smoke: 0,
        };
        advance(b, 16, true); // carry it to the muzzle through the same physics, so it can't spawn inside a wall
        if (b.dead) { puff(b.x, b.y, 5); return; }
        G.parts.push({ kind: 'ring', x: b.x, y: b.y, r: 3, vr: 60, life: 0.12, max: 0.12, color: 'rgba(255,190,90,0.9)' });
        G.bullets.push(b);
    }

    function advance(b, dist, quiet) {
        while (dist > 0 && !b.dead) {
            const d = Math.min(CELL, dist);
            dist -= d;
            const nx = b.x + b.dx * d, ny = b.y + b.dy * d;
            let hx = solidB(nx, b.y), hy = solidB(b.x, ny);
            if (!hx && !hy && solidB(nx, ny)) hx = hy = 1;
            if (hx) b.dx = -b.dx; else b.x = nx;
            if (hy) b.dy = -b.dy; else b.y = ny;
            b.travel += d;
            if (hx || hy) {
                if (++b.bounces > b.maxB) { b.dead = true; if (!quiet) { puff(b.x, b.y, 5); sfx('pop'); } }
                else if (!quiet) { spark(b.x, b.y); sfx('tick'); }
            }
        }
    }

    function updateBullets(dt) {
        const bs = G.bullets, all = tanks();
        for (const b of bs) {
            advance(b, b.speed * dt);
            if (b.dead) continue;
            b.smoke -= dt;
            if (b.smoke <= 0) {
                b.smoke = 0.035;
                G.parts.push({ kind: 'dot', x: b.x, y: b.y, vx: 0, vy: 0, size: b.maxB > 1 ? 2.6 : 2, life: 0.32, max: 0.32, color: b.maxB > 1 ? 'rgba(226,120,50,' : 'rgba(26,26,26,' });
            }
            for (const t of all) {
                if (!t.alive || (t === b.owner && b.travel < 34)) continue;
                const dx = t.x - b.x, dy = t.y - b.y;
                if (dx * dx + dy * dy < (TANK_R + 1.5) * (TANK_R + 1.5)) { killTank(t, b.owner); b.dead = true; break; }
            }
        }
        for (let i = 0; i < bs.length; i++) {
            for (let j = i + 1; j < bs.length; j++) {
                const a = bs[i], b = bs[j];
                // shells cancel each other out, but never a tank's own: a triple shot leaves the barrel almost touching
                if (a.dead || b.dead || a.owner === b.owner) continue;
                if ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 < 36) { a.dead = b.dead = true; puff(a.x, a.y, 6); sfx('pop'); }
            }
        }
        G.bullets = bs.filter((b) => !b.dead);
    }

    /* ---------- enemy AI ---------- */

    const S = { best: 0, L: 0, bad: false };

    // fly an imaginary shell with the real bullet physics and report how close it gets to where the target will be
    function simShot(e, ang, tgt, maxLen) {
        const T = e.T, sp = T.bSpeed, lead = T.lead / sp;
        let x = e.x, y = e.y, dx = Math.cos(ang), dy = Math.sin(ang), bounces = 0, L = 0;
        let best = 1e12, bestL = 0;
        S.bad = false;
        while (L < maxLen) {
            const nx = x + dx * CELL, ny = y + dy * CELL;
            let hx = solidB(nx, y), hy = solidB(x, ny);
            if (!hx && !hy && solidB(nx, ny)) hx = hy = 1;
            if (hx) dx = -dx; else x = nx;
            if (hy) dy = -dy; else y = ny;
            L += CELL;
            if ((hx || hy) && ++bounces > T.bounces) break;
            const px = tgt.x + tgt.vx * L * lead, py = tgt.y + tgt.vy * L * lead;
            const d2 = (x - px) * (x - px) + (y - py) * (y - py);
            if (d2 < best) { best = d2; bestL = L; }
            if (d2 < 49) break;
            if (L > 34 && (x - e.x) * (x - e.x) + (y - e.y) * (y - e.y) < 324) { S.bad = true; break; }
            for (const o of G.enemies) {
                if (o !== e && o.alive && (x - o.x) * (x - o.x) + (y - o.y) * (y - o.y) < 289) { S.bad = true; break; }
            }
            if (S.bad) break;
        }
        S.best = Math.sqrt(best);
        S.L = bestL;
    }

    function botThink(e) {
        const p = G.player, T = e.T;
        const direct = Math.atan2(p.y - e.y, p.x - e.x);
        const N = 150, off = (rand() * TAU) / N, maxLen = Math.hypot(G.W, G.H) * (T.bounces > 1 ? 1.8 : 1.3);
        let hitA = 0, hitL = 1e9, nearA = 0, nearD = 1e9;
        for (let i = -3; i < N; i++) {
            const a = i < 0 ? direct + (i + 2) * 0.012 : off + (i * TAU) / N;
            simShot(e, a, p, maxLen);
            if (S.bad) continue;
            if (S.best < 8) { if (S.L < hitL) { hitL = S.L; hitA = a; } }
            else if (S.best < nearD) { nearD = S.best; nearA = a; }
        }
        if (hitL < 1e9) e.sol = { ang: hitA, sure: true };
        else if (nearD < 46) e.sol = { ang: nearA, sure: false };
        else e.sol = null;
    }

    // where the player's gun points right now: sampled x,y pairs along the path a shell would take, bank included
    function aimLine() {
        const p = G.player, pts = [];
        let x = p.x, y = p.y, dx = Math.cos(p.turret), dy = Math.sin(p.turret), bo = 0, L = 0;
        while (L < 900) {
            const nx = x + dx * CELL, ny = y + dy * CELL;
            let hx = solidB(nx, y), hy = solidB(x, ny);
            if (!hx && !hy && solidB(nx, ny)) hx = hy = 1;
            if (hx) dx = -dx; else x = nx;
            if (hy) dy = -dy; else y = ny;
            L += CELL;
            if ((hx || hy) && ++bo > p.T.bounces) break;
            if (L % 10 === 0) pts.push(x, y, dx, dy);
        }
        return pts;
    }

    // is a shell about to hit me, or is the player lining one up? if I noticed, sidestep out of the path
    function botThreat(e) {
        let eta = 1e9, tx = 0, ty = 0, cx = 0, cy = 0;
        const R2 = (TANK_R + 8) * (TANK_R + 8);
        for (const b of G.bullets) {
            if (b.owner === e && b.travel < 50) continue;
            const key = b.id * 8 + b.bounces;
            let seen = e.seen.get(key);
            if (seen === undefined) { seen = rand() < e.T.dodge; e.seen.set(key, seen); }
            if (!seen) continue;
            let x = b.x, y = b.y, dx = b.dx, dy = b.dy, bo = b.bounces, L = 0;
            const maxL = b.speed * 1.15;
            while (L < maxL) {
                const nx = x + dx * CELL, ny = y + dy * CELL;
                let hx = solidB(nx, y), hy = solidB(x, ny);
                if (!hx && !hy && solidB(nx, ny)) hx = hy = 1;
                if (hx) dx = -dx; else x = nx;
                if (hy) dy = -dy; else y = ny;
                L += CELL;
                if ((hx || hy) && ++bo > b.maxB) break;
                if ((x - e.x) * (x - e.x) + (y - e.y) * (y - e.y) < R2) {
                    const t = L / b.speed;
                    if (t < eta) { eta = t; tx = dx; ty = dy; cx = x; cy = y; }
                    break;
                }
            }
        }
        if (eta === 1e9) {
            // no shell inbound; the sharper bots also won't sit still in front of your barrel
            const p = G.player;
            if (!p || !p.alive || G.state !== 'play' || e.dodgeT > -0.4 || rand() > e.T.read) return;
            const aim = aimLine(), r2 = (TANK_R + 5) * (TANK_R + 5);
            for (let i = 0; i < aim.length; i += 4) {
                if ((aim[i] - e.x) * (aim[i] - e.x) + (aim[i + 1] - e.y) * (aim[i + 1] - e.y) < r2) {
                    eta = 1; cx = aim[i]; cy = aim[i + 1]; tx = aim[i + 2]; ty = aim[i + 3];
                    break;
                }
            }
            if (eta === 1e9) return;
        }
        const nx = -ty, ny = tx;
        let side = (e.x - cx) * nx + (e.y - cy) * ny;
        side = side > 0 ? 1 : side < 0 ? -1 : rand() < 0.5 ? 1 : -1;
        const open = (sx, sy) => !solidT(e.x + sx * 22, e.y + sy * 22);
        if (open(nx * side, ny * side)) { e.ddx = nx * side; e.ddy = ny * side; }
        else if (eta > 0.25 && open(-nx * side, -ny * side)) { e.ddx = -nx * side; e.ddy = -ny * side; }
        else if (open(tx, ty)) { e.ddx = tx; e.ddy = ty; }
        else return;
        e.dodgeT = eta === 1 ? 0.32 : 0.2;
        e.path = null;
    }

    function pickGoal(e) {
        const p = G.player, T = e.T, list = G.reachList;
        if (!list || !list.length) return;
        let gx = e.x, gy = e.y, bs = 1e9;
        const aim = aimLine();
        for (let i = 0; i < 36; i++) {
            const c = list[(rand() * list.length) | 0];
            const x = cellX(c), y = cellY(c);
            const d = Math.hypot(x - p.x, y - p.y);
            let s = d < T.band[0] ? (T.band[0] - d) * 2.2 : d > T.band[1] ? d - T.band[1] : 0;
            s += Math.hypot(x - e.x, y - e.y) * 0.3 + rand() * 70;
            if (T.los) s += (los(x, y, p.x, p.y) ? -1 : 1) * T.los * 60;
            for (const o of G.enemies) if (o !== e && o.alive && Math.hypot(x - o.x, y - o.y) < 60) s += 80;
            for (let j = 0; j < aim.length; j += 4) {
                if ((aim[j] - x) * (aim[j] - x) + (aim[j + 1] - y) * (aim[j + 1] - y) < 1300) { s += 110; break; }
            }
            if (s < bs) { bs = s; gx = x; gy = y; }
        }
        e.path = findPath(e.x, e.y, gx, gy);
        e.pi = 0;
        e.repathT = 1.4 + rand() * 1.8;
    }

    function updateBot(e, dt) {
        if (!e.alive) return;
        const T = e.T, p = G.player, hunting = p && p.alive;
        e.cool -= dt; e.sinceShot += dt; e.thinkT -= dt; e.threatT -= dt; e.dodgeT -= dt; e.repathT -= dt; e.waitT -= dt;

        if (e.thinkT <= 0) {
            e.thinkT = T.think * (0.8 + rand() * 0.4);
            if (hunting) botThink(e); else e.sol = null;
        }
        if (e.threatT <= 0) { e.threatT = 0.07; botThreat(e); }

        const want = e.sol ? e.sol.ang : hunting ? Math.atan2(p.y - e.y, p.x - e.x) : e.turret;
        const d = angDiff(e.turret, want), step = T.turn * dt;
        e.turret += clamp(d, -step, step);
        if (e.sol && G.grace <= 0 && e.cool <= 0 && Math.abs(d) < 0.035 && countBullets(e) < T.maxB &&
            (e.sol.sure || (T.spray && e.sinceShot > 2.4))) {
            fire(e, e.turret + gauss() * T.noise);
            e.cool = T.cooldown * (0.85 + rand() * 0.4);
            e.sinceShot = 0;
            e.sol = null;
        }

        let mx = 0, my = 0;
        if (e.dodgeT > 0) { mx = e.ddx; my = e.ddy; }
        else if (hunting) {
            if ((!e.path || e.pi >= e.path.length || e.repathT <= 0) && e.waitT <= 0) pickGoal(e);
            if (e.path && e.pi < e.path.length) {
                const w = e.path[e.pi], dx = w.x - e.x, dy = w.y - e.y, l = Math.hypot(dx, dy);
                if (l < 5) {
                    e.pi++;
                    if (e.pi >= e.path.length) e.waitT = T.speed < 40 ? 2 + rand() * 2 : rand() * 0.25;
                } else { mx = dx / l; my = dy / l; }
            }
        }
        if (mx || my) {
            steerHull(e, mx, my, dt);
            const moved = moveTank(e, mx * T.speed * dt, my * T.speed * dt, dt);
            e.stuck = moved < T.speed * dt * 0.3 ? e.stuck + dt : 0;
            if (e.stuck > 0.45) { e.stuck = 0; e.path = null; e.repathT = 0; e.dodgeT = 0; }
        } else { e.vx *= 0.6; e.vy *= 0.6; }
    }

    /* ---------- effects ---------- */

    function puff(x, y, n) {
        for (let i = 0; i < n; i++) {
            const a = rand() * TAU, sp = 20 + rand() * 50;
            G.parts.push({ kind: 'dot', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, size: 1.5 + rand() * 2, life: 0.3, max: 0.3, color: 'rgba(26,26,26,' });
        }
    }

    function spark(x, y) {
        for (let i = 0; i < 4; i++) {
            const a = rand() * TAU, sp = 40 + rand() * 80;
            G.parts.push({ kind: 'dot', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, size: 1.6, life: 0.2, max: 0.2, color: 'rgba(226,150,50,' });
        }
    }

    function burst(x, y, col, n) {
        const m = /^#/.test(col) ? parseInt(col.slice(1), 16) : 0x1a1a1a;
        const rgb = `rgba(${m >> 16},${(m >> 8) & 255},${m & 255},`;
        for (let i = 0; i < n; i++) {
            const a = rand() * TAU, sp = 40 + rand() * 190;
            G.parts.push({
                kind: 'dot', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, size: 2 + rand() * 3.5,
                life: 0.35 + rand() * 0.4, max: 0.75, color: i % 3 ? rgb : 'rgba(26,26,26,',
            });
        }
        G.parts.push({ kind: 'ring', x, y, r: 6, vr: 150, life: 0.22, max: 0.22, color: 'rgba(26,26,26,0.7)' });
    }

    function updateParts(dt) {
        const ps = G.parts;
        for (const p of ps) {
            p.life -= dt;
            if (p.kind === 'ring') p.r += p.vr * dt;
            else {
                p.x += p.vx * dt; p.y += p.vy * dt;
                const f = Math.pow(0.04, dt);
                p.vx *= f; p.vy *= f;
            }
        }
        if (ps.length > 700) ps.splice(0, ps.length - 700);
        G.parts = ps.filter((p) => p.life > 0);
        G.shake = Math.max(0, G.shake - dt * 40);
        G.aimFade = Math.max(0, G.aimFade - dt);
        const tr = G.treads;
        if (tr.length && G.t - tr[0].t > TREAD_LIFE) G.treads = tr.filter((m) => G.t - m.t <= TREAD_LIFE);
    }

    function treadMark(t) {
        G.treads.push({ x: t.x, y: t.y, a: t.hull, t: G.t });
    }

    function scorch(x, y, r) {
        const c = G.dx;
        const g = c.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(26,26,26,0.42)');
        g.addColorStop(0.45, 'rgba(26,26,26,0.14)');
        g.addColorStop(1, 'rgba(26,26,26,0)');
        c.fillStyle = g;
        c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill();
        c.fillStyle = 'rgba(26,26,26,0.22)';
        for (let i = 0; i < 9; i++) {
            const a = rand() * TAU, d = r * (0.3 + rand() * 0.6);
            c.beginPath(); c.arc(x + Math.cos(a) * d, y + Math.sin(a) * d, 1 + rand() * 2.6, 0, TAU); c.fill();
        }
    }

    function wreck(t) {
        const c = G.dx;
        c.save();
        c.globalAlpha = 0.5;
        drawTank(c, t, true);
        c.restore();
    }

    /* ---------- drawing ---------- */

    function drawTank(c, t, dead) {
        const col = dead ? '#9aa0a3' : t.T.body;
        c.save();
        c.translate(t.x, t.y);
        if (!dead) {
            c.fillStyle = 'rgba(0,0,0,0.13)';
            c.beginPath(); c.ellipse(1.5, 3, 14, 12, 0, 0, TAU); c.fill();
        }
        c.rotate(t.hull);
        c.lineJoin = 'round';
        c.fillStyle = '#34383b';
        rr(c, -13, -11, 26, 6, 2); c.fill();
        rr(c, -13, 5, 26, 6, 2); c.fill();
        c.strokeStyle = 'rgba(255,255,255,0.35)';
        c.lineWidth = 1;
        const off = ((t.odo % 5) + 5) % 5;
        c.beginPath();
        for (let x = -11.5 + off; x < 12; x += 5) {
            c.moveTo(x, -10.2); c.lineTo(x, -5.8);
            c.moveTo(x, 5.8); c.lineTo(x, 10.2);
        }
        c.stroke();
        c.strokeStyle = INK;
        c.lineWidth = 1.4;
        c.fillStyle = col;
        rr(c, -11, -8, 22, 16, 3.5); c.fill(); c.stroke();
        c.rotate(t.turret - t.hull);
        const rc = (t.recoil || 0) * 3;
        c.fillStyle = shade(col, -0.25);
        rr(c, 3 - rc, -2.4, 15, 4.8, 1.5); c.fill(); c.stroke();
        c.fillStyle = shade(col, 0.3);
        c.beginPath(); c.arc(0, 0, 6, 0, TAU); c.fill(); c.stroke();
        c.restore();
    }

    function render() {
        const c = G.cx, W = G.W, H = G.H;
        c.clearRect(0, 0, W, H);
        if (!G.player) return;
        c.save();
        if (G.shake > 0.3 && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            c.translate((rand() - 0.5) * G.shake, (rand() - 0.5) * G.shake);
        }

        // round intro: a sweep that lights up everything solid
        if (G.state === 'ready' && G.pulse < 1.2) {
            for (const o of G.obs) {
                const a = 1 - Math.abs(G.pulse - 0.15 - (o.x / W) * 0.6) / 0.28;
                if (a <= 0) continue;
                c.fillStyle = `rgba(79,127,209,${0.3 * a})`;
                c.fillRect(o.x, o.y, o.w, o.h);
            }
        }

        c.fillStyle = INK;
        for (const m of G.treads) {
            c.globalAlpha = 0.085 * Math.max(0, 1 - (G.t - m.t) / TREAD_LIFE);
            c.save();
            c.translate(m.x, m.y);
            c.rotate(m.a);
            c.fillRect(-1.5, -11, 3, 5);
            c.fillRect(-1.5, 6, 3, 5);
            c.restore();
        }
        c.globalAlpha = 1;

        for (const p of G.parts) {
            if (p.kind !== 'dot') continue;
            const a = clamp(p.life / p.max, 0, 1);
            c.fillStyle = p.color + (a * 0.6).toFixed(3) + ')';
            c.beginPath(); c.arc(p.x, p.y, p.size * (0.4 + a * 0.6), 0, TAU); c.fill();
        }

        for (const q of G.pickups) {
            const P = POWERS[q.type], y = q.y + Math.sin((G.t - q.born) * 4) * 2;
            c.strokeStyle = P.color; c.lineWidth = 1.5; c.globalAlpha = 0.55;
            c.setLineDash([4, 4]); c.lineDashOffset = -G.t * 14;
            c.beginPath(); c.arc(q.x, y, 15, 0, TAU); c.stroke();
            c.setLineDash([]); c.lineDashOffset = 0; c.globalAlpha = 1;
            c.fillStyle = P.color; c.strokeStyle = INK; c.lineWidth = 1.4;
            c.beginPath(); c.arc(q.x, y, 10, 0, TAU); c.fill(); c.stroke();
            c.fillStyle = c.strokeStyle = '#fff';
            c.lineWidth = 1.8; c.lineCap = 'round'; c.lineJoin = 'round';
            c.beginPath();
            if (q.type === 'triple') {
                for (const [ox, oy] of [[-4.5, 2.5], [0, -3.5], [4.5, 2.5]]) { c.moveTo(q.x + ox + 2, y + oy); c.arc(q.x + ox, y + oy, 2, 0, TAU); }
                c.fill();
            } else if (q.type === 'rapid') {
                for (const ox of [-4, 1]) { c.moveTo(q.x + ox, y - 4); c.lineTo(q.x + ox + 4, y); c.lineTo(q.x + ox, y + 4); }
                c.stroke();
            } else {
                c.arc(q.x, y, 5, 0, TAU);
                c.stroke();
            }
            c.lineCap = 'butt';
            c.font = '700 9px Inter, sans-serif';
            c.textAlign = 'center'; c.textBaseline = 'alphabetic';
            c.lineWidth = 3; c.strokeStyle = '#fff'; c.fillStyle = P.color;
            c.strokeText(P.tag, q.x, y - 19); c.fillText(P.tag, q.x, y - 19);
        }

        for (const t of tanks()) if (t.alive) drawTank(c, t, false);

        for (const b of G.bullets) {
            c.save();
            c.translate(b.x, b.y);
            c.rotate(Math.atan2(b.dy, b.dx));
            c.fillStyle = INK;
            rr(c, -4.5, -2.2, 8, 4.4, 2.2); c.fill();
            c.fillStyle = b.owner.T.body;
            c.fillRect(-3.5, -1.2, 2.6, 2.4);
            c.restore();
        }

        for (const p of G.parts) {
            if (p.kind === 'ring') {
                c.globalAlpha = clamp(p.life / p.max, 0, 1);
                c.strokeStyle = p.color; c.lineWidth = 2;
                c.beginPath(); c.arc(p.x, p.y, p.r, 0, TAU); c.stroke();
            } else if (p.kind === 'text') {
                c.globalAlpha = clamp((p.life / p.max) * 2.5, 0, 1);
                c.font = '800 13px Inter, sans-serif';
                c.textAlign = 'center'; c.textBaseline = 'alphabetic';
                c.lineWidth = 4; c.strokeStyle = '#fff'; c.fillStyle = p.color;
                c.strokeText(p.text.toUpperCase(), p.x, p.y); c.fillText(p.text.toUpperCase(), p.x, p.y);
            }
            c.globalAlpha = 1;
        }

        const pl = G.player;
        if (pl.alive && (G.state === 'play' || G.state === 'ready')) {
            c.font = '700 10px Inter, sans-serif';
            c.textAlign = 'center'; c.textBaseline = 'alphabetic';
            c.lineWidth = 3; c.strokeStyle = '#fff'; c.fillStyle = pl.T.body;
            const by = pl.y - 22 - (G.state === 'ready' ? Math.abs(Math.sin(G.t * 5)) * 4 : 0);
            c.strokeText('YOU', pl.x, by); c.fillText('YOU', pl.x, by);
            if (pl.shield) {
                c.strokeStyle = POWERS.shield.color; c.lineWidth = 2; c.globalAlpha = 0.6 + Math.sin(G.t * 6) * 0.2;
                c.beginPath(); c.arc(pl.x, pl.y, 17, 0, TAU); c.stroke();
                c.globalAlpha = 1;
            }
            if (pl.power) {
                // a ring that drains as the power-up runs out, plus the extra barrels' aim for a triple shot
                c.strokeStyle = POWERS[pl.power.type].color; c.lineWidth = 2.5;
                c.beginPath(); c.arc(pl.x, pl.y, 21, -Math.PI / 2, -Math.PI / 2 + TAU * (pl.power.t / pl.power.max)); c.stroke();
                if (pl.power.type === 'triple') {
                    c.lineWidth = 1.2; c.globalAlpha = 0.55; c.setLineDash([3, 5]);
                    c.beginPath();
                    for (const d of [-0.2, 0.2]) {
                        const a = pl.turret + d;
                        c.moveTo(pl.x + Math.cos(a) * 22, pl.y + Math.sin(a) * 22);
                        c.lineTo(pl.x + Math.cos(a) * 110, pl.y + Math.sin(a) * 110);
                    }
                    c.stroke();
                    c.setLineDash([]); c.globalAlpha = 1;
                }
            }
            if (G.aimFade > 0 || (!G.used.aim && G.aimIdle > AIM_HINT_AFTER)) {
                // they've been playing a while and never turned the gun: say how, right by the tank
                const label = 'Aim with the  \u2190  \u2192  arrow keys';
                c.font = '700 12px Inter, sans-serif';
                const w = c.measureText(label).width + 24, h = 28;
                const bx = clamp(pl.x - w / 2, 8, W - w - 8);
                let top = pl.y + 26 + Math.sin(G.t * 4) * 2;
                if (top + h > H - 8) top = pl.y - 40 - h; // no room underneath, so it goes above the YOU tag
                c.globalAlpha = G.used.aim ? clamp(G.aimFade / 0.5, 0, 1) : clamp((G.aimIdle - AIM_HINT_AFTER) / 0.35, 0, 1);
                c.fillStyle = '#fff'; c.strokeStyle = INK; c.lineWidth = 1.5;
                rr(c, bx, top, w, h, 6); c.fill(); c.stroke();
                c.fillStyle = INK; c.textAlign = 'center'; c.textBaseline = 'middle';
                c.fillText(label, bx + w / 2, top + h / 2 + 0.5);
                c.globalAlpha = 1;
            }
            const ux = Math.cos(pl.turret), uy = Math.sin(pl.turret);
            c.strokeStyle = 'rgba(79,127,209,0.6)';
            c.lineWidth = 1.3;
            c.setLineDash([3, 5]);
            c.beginPath();
            c.moveTo(pl.x + ux * 22, pl.y + uy * 22);
            c.lineTo(pl.x + ux * 150, pl.y + uy * 150);
            c.stroke();
            c.setLineDash([]);
        }
        c.restore();
    }

    /* ---------- main loop ---------- */

    function simulate(dt, active) {
        if (active) updatePlayer(dt);
        for (const e of G.enemies) updateBot(e, dt);
        separate();
        updateBullets(dt);
        for (const t of tanks()) t.recoil = Math.max(0, t.recoil - dt * 6);
    }

    function update(dt) {
        G.t += dt;
        switch (G.state) {
            case 'scroll': {
                const s = G.scroll;
                s.t += dt / s.dur;
                window.scrollTo({ top: s.from + (s.to - s.from) * ease(Math.min(1, s.t)), behavior: 'instant' });
                if (s.t >= 1) { G.scroll = null; s.done(); }
                break;
            }
            case 'ready':
                G.stateT -= dt;
                G.pulse += dt;
                if (G.stateT <= 0 && G.moved) {
                    G.state = 'play';
                    G.grace = 0.8;
                    G.help.classList.remove('tm-wait');
                    G.help.querySelector('.tm-hg > span').textContent = 'Move';
                    sfx('go');
                }
                break;
            case 'play':
                G.stats.time += dt;
                G.grace -= dt;
                if (G.round >= POWER_ROUND && (G.puT -= dt) <= 0) {
                    G.puT = 9 + rand() * 5;
                    if (G.pickups.length < 2) placePickup(randomPower(), false);
                }
                simulate(dt, true);
                if (!G.player.alive) { G.state = 'dead'; G.stateT = 1.3; G.grace = 99; }
                else if (!G.enemies.some((e) => e.alive)) roundCleared();
                break;
            case 'dead':
                G.stateT -= dt;
                simulate(dt, false);
                if (G.stateT <= 0) afterDeath();
                break;
            case 'clear':
                G.stateT -= dt;
                simulate(dt, true);
                if (G.stateT <= 0) nextRound();
                break;
        }
        updateParts(dt);
    }

    function loop(ts) {
        if (!G) return;
        const dt = Math.min(0.033, (ts - (G.last || ts)) / 1000);
        G.last = ts;
        update(dt);
        if (G) { render(); G.raf = requestAnimationFrame(loop); }
    }

    window.TankMode = { start, stop, state: () => G };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();

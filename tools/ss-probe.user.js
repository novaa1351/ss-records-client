// ==UserScript==
// @name         SS Records – engine probe (dev)
// @namespace    https://github.com/novaa1351/ss-records-client
// @version      0.4.0
// @description  Dev only. Logs what the new Rust engine tells the page, so ss-records-client can be built against facts. Turn the parkour mod OFF while this is on.
// @match        https://shellshock.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * Normal pages (public/private games): passive only. Watches the engine worker's
 * messages (a copy; nothing is changed or sent) and logs our spawn/kill/death events.
 *
 * Offline test page: open
 *   https://shellshock.io/?testMap=1&probeMap=parkour1&x=16&y=1.37&z=0&pitch=0&yaw=0
 * Add &probeLocal=1 to run the engine on the page instead of in its worker (it lets the
 * probe reach the wasm Game object; F2/F3/F4 experiments need it). Add &probeStep=1
 * as well to step the physics one tick at a time.
 *
 * Offline hotkeys (with &probeLocal=1, while playing):
 *   F2  restart try A: command removeFromPlay + respawn
 *   F3  restart try B: play_offline() again where you stand, yaw 0
 *   F4  the same with yaw π/2 (compare the look direction after F3 and F4)
 *   F9  (offline, any mode) hide the loading spinner and do what Play does
 *
 * A small badge (bottom left) shows the probe is running; its "Save report" button
 * (or __probe.save() in the console) downloads ss-probe-<mode>.json.
 */
(() => {
    'use strict';
    const TAG = '[SS Probe]';
    const TICK = 1000 / 30;
    const q = new URLSearchParams(location.search);
    const OFFLINE = q.has('testMap') && q.has('probeMap');
    const LOCAL = OFFLINE && q.get('probeLocal') === '1';
    const STEP = LOCAL && q.get('probeStep') === '1';

    const P = window.__probe = {
        mode: STEP ? 'offline-local-step' : LOCAL ? 'offline-local' : OFFLINE ? 'offline-worker' : 'online',
        url: location.href.replace(/[?#].*/, '') + (OFFLINE ? location.search : ''),
        msgTypes: {}, hudKeys: new Set(), hudSample: null,
        frames: [],        // one per frame message (worker) or per frame() call (local)
        steps: [],         // probeStep: one per single-tick frame() call
        events: [],        // non-sound engine events
        experiments: [],   // F2/F3/F4 results
        notes: [],
        errors: [],        // console.error / console.warn / uncaught errors (the page's, passed through untouched)
        game: null,
    };
    const now = () => performance.now();
    const push = (arr, v, max) => { arr.push(v); if (arr.length > max) arr.splice(0, arr.length - max); };
    const note = msg => { console.log(TAG, msg); P.notes.push(`${now().toFixed(1)} ${msg}`); };
    const str = v => { try { return v instanceof Error ? `${v.name}: ${v.message}\n${(v.stack || '').slice(0, 600)}` : typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); } };
    const keepError = (kind, args) => push(P.errors, { t: +now().toFixed(1), kind, msg: args.map(str).join(' ').slice(0, 1500) }, 300);
    for (const kind of ['error', 'warn']) {
        const orig = console[kind];
        console[kind] = function (...args) { try { keepError(kind, args); } catch {} return orig.apply(this, args); };
    }
    window.addEventListener('error', e => keepError('uncaught', [e.error || e.message, `${e.filename}:${e.lineno}`]));
    window.addEventListener('unhandledrejection', e => keepError('rejection', [e.reason]));

    // Our own [x, y, z] from hud.positions (flat [id, x, y, z, id, x, y, z, …]).
    function myPos(hud) {
        if (hud && Array.isArray(hud.pos)) return hud.pos;
        const p = hud && hud.positions, me = hud && hud.me;
        if (me === null || me === undefined || !Array.isArray(p)) return null;
        for (let i = 0; i + 3 < p.length; i += 4) if (p[i] === me) return [p[i + 1], p[i + 2], p[i + 3]];
        return null;
    }
    // The audio listener = the camera: { pos: [x, y, z], dir: [x, y, z] }.
    const lis = hud => hud && hud.listener ? { pos: hud.listener.pos, dir: hud.listener.dir, look: hud.look } : null;
    // Test mode never removes the site's startup loading screen (its startup check waits for
    // the menu paper doll, which test mode skips, and returns early for test mode anyway).
    let loaderHidden = false;
    function keepHud(hud) {
        if (OFFLINE && !loaderHidden && hud.ready) {
            loaderHidden = true;
            setTimeout(() => {
                try { window.Loader && Loader.hide(); note('Loader.hide() called'); } catch (err) { note('Loader.hide threw: ' + str(err)); }
                try { window.vueApp && vueApp.hideSpinner(); } catch {}
            }, 0);
        }
        Object.keys(hud).forEach(k => P.hudKeys.add(k));
        if (!P.hudSample || (P.hudSample.me == null && hud.me != null) || (!P.hudSample.inPlay && hud.inPlay)) {
            // Keep only our own entry in positions: other players' positions aren't ours to log.
            const own = myPos(hud);
            P.hudSample = { ...hud, positions: own ? [hud.me, ...own] : `(${Array.isArray(hud.positions) ? hud.positions.length / 4 : '?'} players, omitted)` };
        }
    }
    function onEvents(json, src) {
        if (!json || json === '[]') return;
        let list; try { list = JSON.parse(json); } catch { return; }
        const t = now();
        for (const e of list) {
            if (e.t === 'sound') continue;
            push(P.events, { t, src, e }, 1500);
            if (['killed', 'respawned', 'shellStreak', 'paused'].includes(e.t)) console.log(TAG, t.toFixed(1), e.t, JSON.stringify(e));
        }
    }

    // ---- Passive: watch the engine worker's messages ---------------------------
    const OrigWorker = window.Worker;
    if (typeof OrigWorker === 'function') {
        window.Worker = class extends OrigWorker {
            constructor(url, opts) {
                super(url, opts);
                if (!/rust\/worker\.js/.test(String(url))) return;
                note(`watching engine worker ${url}`);
                this.addEventListener('message', ev => {
                    const d = ev.data;
                    if (!Array.isArray(d)) return;
                    P.msgTypes[d[0]] = (P.msgTypes[d[0]] || 0) + 1;
                    if (d[0] !== 'frame') return;
                    // ["frame", matchId, dtMs, eventsJson, hudJson, rosterJson, renderFrames]
                    let hud; try { hud = JSON.parse(d[4]); } catch { return; }
                    keepHud(hud);
                    push(P.frames, { t: now(), dt: d[2], n: d[6], pos: myPos(hud), lis: lis(hud), inPlay: hud.inPlay }, 4000);
                    onEvents(d[3], 'worker');
                });
            }
        };
    }

    // ---- Offline test page --------------------------------------------------
    if (OFFLINE) {
        const file = q.get('probeMap');
        const urls = { mapBackup: `maps/${file}.json`, lightmap: `maps/${file}.lightmap` };
        const cache = {};
        const get = (url, binary) => {
            const x = new XMLHttpRequest();
            x.open('GET', url, false);
            if (binary) x.overrideMimeType('text/plain; charset=x-user-defined');
            x.send();
            if (x.status !== 200) throw new Error(`${TAG} ${url} -> ${x.status}`);
            if (!binary) return x.responseText;
            const s = x.responseText, out = new Array(s.length);
            for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
            return '[' + out.join(',') + ']';
        };
        const origGetItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
            if (this === window.localStorage && key in urls) {
                if (!(key in cache)) { cache[key] = get(urls[key], key === 'lightmap'); note(`served ${key} (${cache[key].length} chars)`); }
                return cache[key];
            }
            return origGetItem.call(this, key);
        };
    }

    if (LOCAL) {
        // Take the engine's own no-worker path.
        try { delete HTMLCanvasElement.prototype.transferControlToOffscreen; } catch (e) { note('could not remove transferControlToOffscreen: ' + e); }
        note('transferControlToOffscreen present after delete: ' + ('transferControlToOffscreen' in HTMLCanvasElement.prototype));
        // wasm-bindgen registers each Game with a FinalizationRegistry in its constructor.
        const origRegister = FinalizationRegistry.prototype.register;
        FinalizationRegistry.prototype.register = function (target) {
            try { if (target && target.constructor && target.constructor.name === 'Game' && typeof target.hud === 'function') capture(target); } catch {}
            return origRegister.apply(this, arguments);
        };
    }

    function capture(game) {
        P.game = game;
        note('captured wasm Game');
        const proto = Object.getPrototypeOf(game);
        if (proto.__probed) return;
        proto.__probed = true;
        const origFrame = proto.frame, origPlayOffline = proto.play_offline;
        let last = null;   // probeStep: engine time already stepped to
        proto.play_offline = function () {
            note(`play_offline(${[...arguments].join(', ')})`);
            return origPlayOffline.apply(this, arguments);
        };
        proto.frame = function (nowMs, w, h) {
            if (STEP && nowMs > 0) {
                if (last === null || nowMs - last > 1000) last = nowMs;   // first call / after a long stall
                while (nowMs - last >= TICK) {
                    last += TICK;
                    origFrame.call(this, last, 0, 0);
                    try { const hud = JSON.parse(this.hud()); push(P.steps, { at: last, pos: myPos(hud), lis: lis(hud), inPlay: hud.inPlay }, 4000); } catch {}
                }
            }
            const r = origFrame.apply(this, arguments);
            try {
                const hud = JSON.parse(this.hud());
                keepHud(hud);
                push(P.frames, { t: now(), now: nowMs, draw: w > 0, pos: myPos(hud), lis: lis(hud), inPlay: hud.inPlay }, 4000);
            } catch {}
            return r;
        };
    }

    // ---- Offline experiments (need the Game object) -------------------------
    function hudNow() { try { return JSON.parse(P.game.hud()); } catch { return null; } }
    function watch(name, extra) {
        const rec = { name, t: now(), ...extra, samples: [] };
        P.experiments.push(rec);
        for (const ms of [0, 50, 150, 400, 1000, 2000]) {
            setTimeout(() => { const h = hudNow(); rec.samples.push({ ms, inPlay: h && h.inPlay, pos: myPos(h), lis: lis(h), paused: !!document.querySelector('.is-paused'), locked: !!document.pointerLockElement }); }, ms);
        }
        setTimeout(() => console.log(TAG, name, JSON.stringify(rec)), 2100);
    }
    window.addEventListener('keydown', e => {
        if (!OFFLINE || !['F2', 'F3', 'F4', 'F9'].includes(e.key)) return;
        note(`${e.key} pressed`);
        if (e.key === 'F9') {
            e.preventDefault(); e.stopPropagation();
            try { window.vueApp && vueApp.hideSpinner(); note('hideSpinner ok'); } catch (err) { note('hideSpinner threw: ' + str(err)); }
            try { window.extern && extern.respawn(); note('extern.respawn ok'); } catch (err) { note('extern.respawn threw: ' + str(err)); }
            return;
        }
        e.preventDefault(); e.stopPropagation();
        const g = P.game;
        if (!g) { note('no Game object: open the offline page with &probeLocal=1'); return; }
        const h = hudNow(), l = lis(h), pos = myPos(h) || (l && l.pos);
        try {
            if (e.key === 'F2') {
                watch('F2 removeFromPlay+respawn', { before: pos });
                g.command(JSON.stringify({ t: 'removeFromPlay' }));
                g.command(JSON.stringify({ t: 'respawn' }));
            } else {
                // F3 yaw 0, F4 yaw π/2. pos may be the camera rather than the feet; the
                // samples show where we actually end up.
                if (!pos) { note(`${e.key}: no position yet`); return; }
                const yaw = e.key === 'F3' ? 0 : Math.PI / 2;
                const args = [pos[0] - 0.5, pos[1], pos[2] - 0.5, yaw, 0, 0];
                watch(`${e.key} play_offline here, yaw ${yaw.toFixed(3)}`, { before: pos, beforeLis: l, args });
                if (typeof g.play_offline !== 'function') { note('play_offline is gone'); return; }
                g.play_offline(...args);
            }
        } catch (err) { note(`${e.key} threw: ${err}`); }
    }, true);

    // ---- Report -------------------------------------------------------------
    function cadence(frames) {
        const gaps = [];
        for (let i = 1; i < frames.length; i++) gaps.push(frames[i].t - frames[i - 1].t);
        gaps.sort((a, b) => a - b);
        // Position changes while moving: does pos change every frame (interpolated) or ~30 Hz (ticks)?
        let moving = 0, same = 0; const changeGaps = []; let lastChange = null;
        for (let i = 1; i < frames.length; i++) {
            const a = frames[i - 1].pos, b = frames[i].pos;
            if (!a || !b) continue;
            const changed = a.some((v, k) => v !== b[k]);
            if (changed) { moving++; if (lastChange !== null) changeGaps.push(frames[i].t - lastChange); lastChange = frames[i].t; } else same++;
        }
        changeGaps.sort((a, b) => a - b);
        const med = a => a.length ? +a[a.length >> 1].toFixed(2) : null;
        return { frames: frames.length, medianGapMs: med(gaps), framesPosChanged: moving, framesPosSame: same, medianGapBetweenPosChangesMs: med(changeGaps) };
    }
    P.report = () => JSON.stringify({
        engineScripts: performance.getEntriesByType('resource').map(r => r.name).filter(n => /shellshock\.js|rust\//.test(n)),
        mode: P.mode, url: P.url, ua: navigator.userAgent, when: new Date().toISOString(),
        msgTypes: P.msgTypes, hudKeys: [...P.hudKeys].sort(), hudSample: P.hudSample,
        cadence: cadence(P.frames),
        lastFrames: P.frames.slice(-240),
        steps: P.steps.slice(-600),
        events: P.events.slice(-400),
        experiments: P.experiments, notes: P.notes, errors: P.errors,
        screen: screenNow(),
    }, null, 1);
    // What's visibly on screen: large or loading-looking elements, by id/class.
    function screenNow() {
        const out = { showScreen: null, visible: [] };
        try { out.showScreen = window.vueApp ? vueApp.showScreen : null; } catch {}
        try {
            for (const el of document.querySelectorAll('body *')) {
                if (!el.id && !/load|spin|screen|popup|menu/i.test(el.className && el.className.baseVal === undefined ? el.className : '')) continue;
                const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
                if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
                const big = r.width * r.height > innerWidth * innerHeight * 0.25;
                if (big || /load|spin/i.test(el.id + ' ' + el.className)) out.visible.push(`${el.tagName.toLowerCase()}#${el.id}.${String(el.className).trim().replace(/\s+/g, '.')} ${Math.round(r.width)}x${Math.round(r.height)}`);
                if (out.visible.length >= 80) break;
            }
        } catch (err) { out.error = str(err); }
        return out;
    }
    P.save = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([P.report()], { type: 'application/json' }));
        a.download = `ss-probe-${P.mode}.json`;
        document.body.appendChild(a); a.click(); a.remove();
        return a.download;
    };
    // Visible badge, so it's obvious the probe is running, with a save button.
    function badge() {
        if (!document.body) { setTimeout(badge, 200); return; }
        const el = document.createElement('div');
        el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;background:rgba(0,0,0,.8);color:#fff;' +
            'font:600 12px/1.4 sans-serif;padding:4px 8px;border-radius:6px;display:flex;gap:8px;align-items:center';
        const txt = document.createElement('span');
        const btn = document.createElement('button');
        btn.textContent = 'Save report';
        btn.style.cssText = 'font:inherit;cursor:pointer;pointer-events:auto';
        btn.onclick = e => { e.stopPropagation(); P.save(); };
        el.append(txt, btn);
        document.body.appendChild(el);
        setInterval(() => {
            txt.textContent = `SS Probe ${P.mode} · frames ${P.frames.length} · events ${P.events.length}` +
                (OFFLINE ? ` · Game ${P.game ? 'yes' : 'no'}` : '');
        }, 500);
    }
    badge();
    note(`mode ${P.mode}`);
})();

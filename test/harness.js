// Shared test harness: loads ss-records-client.user.js with stubbed browser globals,
// a fake wasm Game (30 Hz tick clock, like the real engine) and a fake engine Worker.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'ss-records-client.user.js'), 'utf8');
const MAP_DIR = path.join(__dirname, '.maps');
const TICK = 1000 / 30;

let failed = 0;
const assert = (c, m) => { if (!c) { console.error('FAIL', m); failed++; } else console.log('ok  ', m); };
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const done = () => {
    console.log(failed ? `\n${failed} FAILED` : '\nall passed');
    process.exitCode = failed ? 1 : 0;
};

async function mapJson(name) {
    const f = path.join(MAP_DIR, `${name}.json`);
    if (!fs.existsSync(f)) {
        fs.mkdirSync(MAP_DIR, { recursive: true });
        const res = await fetch(`https://shellshock.io/maps/${name}.json`);
        if (!res.ok) throw new Error(`download ${name}: ${res.status}`);
        fs.writeFileSync(f, await res.text());
    }
    return fs.readFileSync(f, 'utf8');
}

// Loads the script. `search` is the page's query string; `map` the offline map's JSON.
function load({ search = '', store = {}, map = '', globals = {} } = {}) {
    class Storage { getItem(k) { return k in store ? store[k] : null; } setItem(k, v) { store[k] = String(v); } removeItem(k) { delete store[k]; } }
    const localStorage = new Storage();
    const elements = {};
    const rect = { left: 15, top: 9, bottom: 39, right: 175, width: 160, height: 30 };
    const mkEl = id => ({
        id, children: [], style: {}, className: '', textContent: '', innerHTML: '', parentElement: null,
        classList: { toggle() {}, contains: () => false }, addEventListener() {}, getBoundingClientRect: () => rect,
        click() { if (this.download) downloads.push({ name: this.download, blob: blobs.get(this.href) }); },
        play: () => Promise.resolve(), getContext: () => ({ fillRect() {}, drawImage() {} }),
        captureStream: () => ({ getVideoTracks: () => [{ kind: 'video' }] }),
        appendChild(c) { c.parentNode = this; this.children.push(c); if (c.id) elements[c.id] = c; return c; },
    });
    elements.shellStreakContainer = mkEl('shellStreakContainer');
    const listeners = {};
    const document = {
        getElementById: id => elements[id] || null, createElement: () => mkEl(''), querySelector: () => null, querySelectorAll: () => [],
        addEventListener: (t, f) => (listeners['doc:' + t] ??= []).push(f),
        head: mkEl('head'), documentElement: mkEl('html'), body: mkEl('body'), pointerLockElement: null, activeElement: null,
    };
    let now = 0;
    const performance = { now: () => now };

    class FinalizationRegistry { register() {} unregister() {} }
    function HTMLCanvasElement() {}
    HTMLCanvasElement.prototype = { transferControlToOffscreen() {} };
    const workers = [];
    class Worker {
        constructor(url) { this.url = String(url); this.ls = []; workers.push(this); }
        addEventListener(t, f) { if (t === 'message') this.ls.push(f); }
        emit(data) { for (const f of this.ls) f({ data }); }
    }

    const intervals = [], timeouts = [], downloads = [], blobs = new Map();
    // Fake tab capture + MediaRecorder: each recorder hands over one chunk when stopped.
    const recorders = [];
    const media = {
        navigator: { mediaDevices: { getDisplayMedia: async opts => { media.lastOpts = opts; return { getVideoTracks: () => [{ readyState: 'live', addEventListener() {} }], getAudioTracks: () => [] }; } } },
        MediaRecorder: class {
            static isTypeSupported(m) { return m === 'video/webm;codecs=vp9,opus'; }
            constructor(stream, opts) { this.stream = stream; this.mimeType = opts.mimeType || ''; this.state = 'inactive'; recorders.push(this); }
            start() { this.state = 'recording'; }
            stop() { this.state = 'inactive'; if (this.ondataavailable) this.ondataavailable({ data: new Blob(['video']) }); if (this.onstop) this.onstop(); }
        },
    };
    const win = {
        ...globals,
        localStorage, document, location: { search, pathname: '/', assign() {} },
        addEventListener: (t, f) => (listeners[t] ??= []).push(f), confirm: () => true,
        FinalizationRegistry, Worker, HTMLCanvasElement, innerWidth: 1920, innerHeight: 1080,
    };
    win.window = win;
    const sandbox = {
        window: win, document, localStorage, Storage, location: win.location, performance,
        FinalizationRegistry, HTMLCanvasElement, XMLHttpRequest: class {},
        fetch: () => Promise.resolve({ text: () => Promise.resolve(map), arrayBuffer: () => Promise.resolve(new ArrayBuffer(3)), json: () => Promise.resolve(JSON.parse(map || '{}')) }),
        setInterval: f => intervals.push(f), setTimeout: f => timeouts.push(f), clearTimeout() {}, clearInterval: id => { intervals[id - 1] = null; },
        navigator: media.navigator, MediaRecorder: media.MediaRecorder,
        MediaStream: class { constructor(tracks) { this.tracks = tracks; } getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); } getAudioTracks() { return []; } },
        requestAnimationFrame: () => 1, cancelAnimationFrame() {},
        URL: { createObjectURL: b => { const u = 'blob:' + blobs.size; blobs.set(u, b); return u; }, revokeObjectURL() {} },
        extern: globals.extern, vueData: globals.vueData, BAWK: { play() {} },
        console: { log() {}, warn: (...a) => warnings.push(a.join(' ')), error: console.error }, confirm: () => true, innerWidth: 1920,
    };
    const warnings = [];
    new Function(...Object.keys(sandbox), SRC)(...Object.values(sandbox));

    const fire = (type, ev) => (listeners[type] || []).forEach(f => f({ preventDefault() {}, stopPropagation() {}, repeat: false, ...ev }));
    const panel = () => elements.ssoSplits ? elements.ssoSplits.innerHTML : '';
    const rows = () => [...panel().matchAll(/sso-n">([^<]*)<\/span><span class="sso-d ([^"]*)">([^<]*)<\/span><span class="sso-t ?([^"]*)">([^<]*)/g)]
        .map(m => ({ name: m[1], cls: m[2].trim(), delta: m[3], tcls: m[4].trim(), time: m[5] }));
    const sob = () => (/Sum of Best<\/span><span>([^<]*)/.exec(panel()) || [])[1];
    return {
        win, store, elements, document, fire, rows, sob, panel, warnings, workers, FinalizationRegistry,
        time: () => now, setTime: t => { now = t; },
        // Runs every setInterval callback once (the script polls for the game's UI).
        runIntervals: () => intervals.slice().forEach(f => f && f()),
        // Runs pending setTimeout callbacks (and what they schedule), letting promises settle.
        runTimeouts: async (rounds = 6) => {
            for (let k = 0; k < rounds; k++) {
                timeouts.splice(0).forEach(f => f && f());
                await new Promise(r => setTimeout(r, 5));   // real time: hashing (crypto.subtle) runs off-thread
            }
        },
        downloads, recorders, media,
    };
}

// A fake wasm Game. Its tick clock starts at its first frame() call (+ `phase` ms, to
// test re-aligning); each tick moves the egg one step along `mover` while in play.
class FakeGame {
    // lazy: like the real engine (probe 0.4.0): from the menu (out of play), a respawn
    // shows as `inPlay` only from the next tick; removeFromPlay + respawn while in play
    // (Reset Run) puts us at the spawn at once and we stay in play.
    constructor(env, { phase = 0, lazy = true } = {}) {
        this.env = env;
        this.phase = phase;
        this.lazy = lazy;
        this.pending = false;
        this.t0 = null; this.ran = 0;
        this.inPlay = false; this.pos = [0, 0, 0]; this.look = [0, 0];
        this.start = null; this.ev = []; this.mover = [];
        this.calls = [];
        new env.win.FinalizationRegistry().register(this, 1, this);
    }
    frame(now) {
        if (this.t0 === null) this.t0 = now + this.phase;
        const due = Math.floor((now - this.t0) / TICK);
        while (this.ran < due) {
            this.ran++;
            if (this.removing) { this.removing = false; this.inPlay = false; }
            if (this.pending) { this.pos = this.pending; this.pending = false; this.inPlay = true; continue; }
            if (this.inPlay && this.mover.length) this.pos = this.mover.shift();
        }
    }
    hud() { return JSON.stringify({ ready: true, me: 0, inPlay: this.inPlay, pos: this.pos, look: this.look, game: { private: true } }); }
    command(json) {
        const t = JSON.parse(json).t;
        this.calls.push(t);
        if (t === 'respawn' && this.start) {
            this.removing = false;
            const s = this.start;
            const spawnPos = [s.x + 0.5, +(s.y - 0.32).toFixed(6), s.z + 0.5];
            // From the menu (out of play) the respawn lands on the next tick: until then
            // the HUD still has where we were. In play (Reset Run) it's immediate.
            if (this.lazy && !this.inPlay) { this.pending = spawnPos; }
            else { this.inPlay = true; this.pos = spawnPos; }
            this.look = [s.yaw, 0];
            this.mover = [];
        } else if (t === 'removeFromPlay') {
            if (this.lazy) this.removing = true; else this.inPlay = false;
        }
    }
    play_offline(x, y, z, yaw, pitch, cls) {
        this.start = { x, y, z, yaw, pitch, cls };
        this.ev.push({ t: 'joined', meId: 0 }, { t: 'playerAdded', id: 0, me: true }, { t: 'ready' });
    }
    events() { const s = JSON.stringify(this.ev); this.ev = []; return s; }
    // Queue one position per tick along straight legs, `step` blocks apart (like walking).
    walk(legs, step = 0.1) {
        let from = this.mover.length ? this.mover[this.mover.length - 1] : (this.pending || this.pos);
        for (const [x, y, z] of legs) {
            const d = Math.hypot(x - from[0], y - from[1], z - from[2]), n = Math.max(1, Math.ceil(d / step));
            for (let i = 1; i <= n; i++) this.mover.push([from[0] + (x - from[0]) * i / n, from[1] + (y - from[1]) * i / n, from[2] + (z - from[2]) * i / n]);
            from = [x, y, z];
        }
    }
}

// A fresh Game class per loaded script (the script hooks the class prototype once).
const newGame = (env, opts) => new (class Game extends FakeGame {})(env, opts);

// Drives the page's animation frames: ~60 Hz, the host draining events after each.
function frames(env, game, ms, until) {
    const end = env.time() + ms;
    while (env.time() < end) {
        env.setTime(env.time() + 1000 / 60);
        game.frame(env.time(), 100, 100);
        game.lastEvents = game.events();
        if (until && until()) return true;
    }
    return false;
}

module.exports = { load, FakeGame, newGame, frames, mapJson, assert, close, done, TICK };

// Headless tests for the run timer / splits / facing / reset logic.
// Loads ss-parkour-mod.user.js with stubbed browser globals and the real map JSON,
// then drives window.__sso through synthetic runs.   Run: node test/splits.test.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'ss-parkour-mod.user.js'), 'utf8');
const MAP_DIR = path.join(__dirname, '.maps');

let failed = 0;
const assert = (c, m) => { if (!c) { console.error('FAIL', m); failed++; } else console.log('ok  ', m); };
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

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

async function load(map, store = {}) {
    const MAP = await mapJson(map);
    class Storage { getItem(k) { return k in store ? store[k] : null; } setItem(k, v) { store[k] = String(v); } removeItem(k) { delete store[k]; } }
    const localStorage = new Storage();
    const elements = {};
    const rect = { left: 15, top: 9, bottom: 39, width: 160, height: 30 };
    const mkEl = id => ({ id, children: [], style: {}, className: '', textContent: '', innerHTML: '',
        classList: { toggle() {}, contains: () => false }, addEventListener() {}, getBoundingClientRect: () => rect,
        appendChild(c) { c.parentNode = this; this.children.push(c); elements[c.id] = c; return c; } });
    elements.shellStreakContainer = mkEl('shellStreakContainer');
    const listeners = {};
    const document = {
        getElementById: id => elements[id] || null, createElement: () => mkEl(''),
        addEventListener: (t, f) => (listeners['doc:' + t] ??= []).push(f),
        head: mkEl('head'), documentElement: mkEl('html'), body: mkEl('body'), pointerLockElement: null, activeElement: null,
    };
    const win = { localStorage, document, location: { search: `?testMap=1&sso=${map}&ssoHash=x`, pathname: '/' },
        addEventListener: (t, f) => (listeners[t] ??= []).push(f), confirm: () => true };
    win.window = win;
    const sandbox = {
        window: win, document, localStorage, Storage, location: win.location,
        Node: { prototype: Object.create(null, { textContent: { get() {}, set() {}, configurable: true } }) },
        HTMLScriptElement: { prototype: {} }, XMLHttpRequest: class {},
        fetch: () => Promise.resolve({ text: () => Promise.resolve(MAP), arrayBuffer: () => Promise.resolve(new ArrayBuffer(3)) }),
        setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
        console: { log() {}, warn: console.warn, error: console.error }, confirm: () => true,
    };
    new Function(...Object.keys(sandbox), SRC)(...Object.values(sandbox));

    // Fake WASM look: reset picks a random yaw (like the real one); mouse movement adds to it.
    const wasm = { yaw: 0 };
    win.get_yaw_pitch = () => ({ yaw: wasm.yaw, pitch: 0, coords: 'x' });
    win.reset_yaw_pitch = () => { wasm.yaw = Math.random() * Math.PI * 2; };
    const player = { UY: 0, GY: 0, JY: 0, mY: 0,
        respawn(x, y, z) { win.reset_yaw_pitch(); this.mY = win.get_yaw_pitch().yaw; this.UY = x; this.GY = y; this.JY = z; } };
    const fire = (type, ev) => (listeners[type] || []).forEach(f => f({ preventDefault() {}, stopPropagation() {}, repeat: false, ...ev }));
    await new Promise(r => setTimeout(r, 10));   // let the map "fetch" resolve
    const sso = win.__sso;
    sso.posKeys = ['UY', 'GY', 'JY'];
    const panel = () => elements.ssoSplits ? elements.ssoSplits.innerHTML : '';
    const rows = () => [...panel().matchAll(/sso-n">([^<]*)<\/span><span class="sso-d ([^"]*)">([^<]*)<\/span><span class="sso-t">([^<]*)/g)]
        .map(m => ({ name: m[1], cls: m[2].trim(), delta: m[3], time: m[4] }));
    const sob = () => (/Sum of Best<\/span><span>([^<]*)/.exec(panel()) || [])[1];
    return { sso, win, player, wasm, store, elements, document, fire, rows, sob };
}

// Moves the player along straight legs, ticking every `step` blocks.
function walk(sso, player, legs, step = 0.1) {
    for (const [x, y, z] of legs) {
        const from = [player.UY, player.GY, player.JY], d = Math.hypot(x - from[0], y - from[1], z - from[2]);
        const n = Math.max(1, Math.ceil(d / step));
        for (let i = 1; i <= n; i++) {
            player.UY = from[0] + (x - from[0]) * i / n; player.GY = from[1] + (y - from[1]) * i / n; player.JY = from[2] + (z - from[2]) * i / n;
            sso.tick();
            if (sso.run.state === 'finished') return;
        }
    }
}

const EASY_SPAWN = { x: 16, y: 1, z: 2 };
const easyRun = (t, speed, untilZ = 35.5) => {
    t.sso.respawn(t.player, EASY_SPAWN); t.sso.tick();
    walk(t.sso, t.player, [[16.5, 1.05, untilZ]], speed);
    if (untilZ >= 35.5) walk(t.sso, t.player, [[1.5, 5.05, 35.5], [1.5, 7.43, 35.5]], 0.09);
};

(async () => {
    // ---------------- Easy: facing, splits, reset key, practice
    {
        const t = await load('parkour1');
        const { sso, player, wasm, store, fire, document, win } = t;
        sso.respawn(player, EASY_SPAWN);
        assert(close(player.mY, Math.PI / 2), `Easy spawn faces −x (mY=${player.mY.toFixed(4)})`);
        assert(sso.finish.type === 'plane' && sso.finish.x0 === 1 && sso.finish.z0 === 35 && close(sso.finish.y, 7.4), 'Easy finish: tube at (1,35)');
        const yaw0 = player.mY; wasm.yaw += 0.1;
        assert(close(win.get_yaw_pitch().yaw - yaw0, 0.1, 1e-9), 'mouse movement continues from the forced facing');
        easyRun(t, 0.1);
        const r = sso.run;
        assert(sso.route.names.join(',') === 'Blocks,Boxes,Invis,Bouncers,Walls,Ladders,Crates,Triple,End', 'Easy segment names');
        assert(r.state === 'finished' && r.splits.length === 9 && r.splits.every(x => x !== null), 'Easy run: all 9 splits');
        assert(close(r.splits[0], 500), `Blocks split = 500ms (z 2.5→4 at 0.1/tick), got ${r.splits[0]}`);

        const attempts = JSON.parse(store['ssoSplits:parkour1']).attempts;
        fire('keydown', { code: 'Backspace', key: 'Backspace' });
        assert(sso.run.state === 'finished', 'reset key ignored without pointer lock');
        document.pointerLockElement = {};
        player.UY = 9; player.JY = 20;
        fire('keydown', { code: 'Backspace', key: 'Backspace' });
        assert(sso.run.state === 'armed' && player.UY === 16.5 && player.JY === 2.5, 'Backspace restarts at spawn');
        assert(close(player.mY, Math.PI / 2), 'reset keeps the spawn facing');
        assert(JSON.parse(store['ssoSplits:parkour1']).attempts === attempts + 1, 'reset counts an attempt');
        store.ssoResetKey = JSON.stringify({ code: 'KeyT', label: 'T' });
        player.JY = 20; fire('keydown', { code: 'Backspace' });
        assert(player.JY === 20, 'old key no longer resets after rebinding');
        fire('keydown', { code: 'KeyT' });
        assert(player.JY === 2.5, 'rebound key resets');
        store.ssoResetKey = JSON.stringify({ code: 'MOUSE 3', label: 'MOUSE 3' });
        player.JY = 20; fire('mousedown', { button: 3 });
        assert(player.JY === 2.5, 'mouse-button reset works');
        player.UY = 5.5; player.GY = 1; player.JY = 9.5; player.mY = 1.0;
        fire('keydown', { key: 'F7', code: 'F7' });
        assert(sso.practice && close(sso.practiceYaw, 1.0), 'F7 stores practice spawn + facing');
        fire('mousedown', { button: 3 });
        assert(close(player.mY, 1.0) && sso.run.practice, 'practice restart faces the stored direction');
        fire('keydown', { key: 'F6', code: 'F6' });
        assert(!sso.practice && close(player.mY, Math.PI / 2) && player.UY === 16.5, 'F6 back to real start + map facing');
    }

    // ---------------- Golds from unfinished runs + best-segments view
    {
        const t = await load('parkour1', {});
        const { sso, player, store, fire, rows, sob } = t;
        easyRun(t, 0.1, 15);                       // never finished: Blocks, Boxes, Invis
        sso.abandonRun();
        let st = JSON.parse(store['ssoSplits:parkour1']);
        assert(st.pb === null && st.best.slice(0, 3).every(b => b !== null) && st.best[3] === null,
            'unfinished run saves its 3 best segments (no PB yet)');
        assert(sob() === '-', 'Sum of Best stays "-" while segments are missing');

        fire('keydown', { key: 'F8', code: 'F8' });
        assert(t.win.localStorage.getItem('ssoBestView') === '1', 'F8 switches to best segments');
        let rs = rows();
        assert(rs[0].time === '0.500' && rs[1].time !== '-' && rs[3].time === '-', `idle best view shows best segment times (${rs.slice(0, 4).map(r => r.time)})`);
        assert(/BEST SEGS/.test(t.elements.ssoSplits.innerHTML), 'panel header shows the view');

        easyRun(t, 0.1);                          // first full run → PB, golds for the rest
        const bestBlocks = JSON.parse(store['ssoSplits:parkour1']).best[0];
        // Faster Blocks lane (0.2) then reset mid-Boxes.
        sso.respawn(player, EASY_SPAWN); sso.tick();
        walk(sso, player, [[16.5, 1.05, 6.5]], 0.2);   // 4 blocks = 20 steps of exactly 0.2
        rs = rows();
        assert(rs[0].cls === 'gold' && rs[0].delta.startsWith('−') && rs[0].time === '0.250', `gold segment shown with −delta (${JSON.stringify(rs[0])})`);
        sso.abandonRun();
        st = JSON.parse(store['ssoSplits:parkour1']);
        assert(st.best[0] < bestBlocks && close(st.best[0], 250), 'gold from the reset run is saved');
        const sumBest = st.best.reduce((a, b) => a + b, 0);
        assert(sob() === (sumBest / 1000).toFixed(3), `Sum of Best includes it (${sob()})`);

        // Slower Blocks: red delta vs best; live delta once the current segment runs over.
        sso.respawn(player, EASY_SPAWN); sso.tick();
        walk(sso, player, [[16.5, 1.05, 4.5]], 0.05);
        rs = rows();
        assert(rs[0].cls === 'behind-lose' && rs[0].delta.startsWith('+'), `slower segment is red (+) (${JSON.stringify(rs[0])})`);
        walk(sso, player, [[16.5, 1.05, 8]], 0.02);   // crawl through Boxes until it's over its best
        rs = rows();
        assert(rs[1].cls === 'behind-lose' && rs[1].delta.startsWith('+'), `live delta on the current segment (${JSON.stringify(rs[1])})`);

        fire('keydown', { key: 'F8', code: 'F8' });
        rs = rows();
        assert(t.win.localStorage.getItem('ssoBestView') === '0' && !/BEST SEGS/.test(t.elements.ssoSplits.innerHTML), 'F8 back to PB view');
        const pb = JSON.parse(store['ssoSplits:parkour1']).pb;
        assert(rs[8].time === (pb[8] / 1000).toFixed(3), 'PB view shows cumulative PB split for End');

        // Practice segments display in best view but are never saved.
        fire('keydown', { key: 'F8', code: 'F8' });
        const before = JSON.parse(store['ssoSplits:parkour1']).best.slice();
        sso.practice = true; sso.practiceYaw = 0;
        sso.respawn(player, { x: 16, y: 1, z: 2 }); sso.tick();
        walk(sso, player, [[16.5, 1.05, 15]], 0.4);
        assert(rows()[1].time !== '-' && JSON.stringify(JSON.parse(store['ssoSplits:parkour1']).best) === JSON.stringify(before),
            'practice segments shown, not saved');
    }

    // ---------------- Medium: floors
    {
        const { sso, player } = await load('parkour2');
        sso.respawn(player, { x: 6, y: 3, z: 7 });
        assert(close(player.mY, 0), 'Medium spawn faces −z');
        assert(sso.finish.type === 'plane' && sso.finish.x0 === 4 && sso.finish.z0 === 4 && close(sso.finish.y, 32.4), 'Medium finish: tube at (4,4)');
        sso.tick();
        walk(sso, player, [[4.5, 3.05, 4.5], [4.5, 33.5, 4.5]], 0.15);
        const r = sso.run;
        assert(sso.route.names.join(',') === 'Lucky Block,Aztec,Castle,Boxes,Crates,Ladders,End', 'Medium segment names');
        assert(r.state === 'finished' && r.splits.every(x => x !== null), 'Medium run: all 7 splits');
        const flat = Math.ceil(Math.hypot(2, 0, 3) / 0.15), climbPer = (33.5 - 3.05) / Math.ceil((33.5 - 3.05) / 0.15);
        const expect = (flat + (5 - 3.05) / climbPer) * 1000 / 30;
        assert(close(r.splits[0], expect), `Lucky Block split interpolated (${r.splits[0].toFixed(3)} vs ${expect.toFixed(3)})`);
        assert(r.splits.every((x, i) => i === 0 || x > r.splits[i - 1]), 'Medium splits increasing');
    }

    // ---------------- Hard: coins + tube, practice skip
    {
        const { sso, player } = await load('parkour3');
        sso.respawn(player, { x: 1, y: 2, z: 11 });
        assert(close(player.mY, 0), 'Hard spawn faces −z');
        const f = sso.finish;
        assert(f && f.type === 'plane' && f.x0 === 6 && f.z0 === 7 && close(f.y, 9.4), 'Hard finish: tube above pad (6,6,7)');
        sso.tick();
        walk(sso, player, [[1.5, 3, 0.5], [3.5, 3, 0.5], [7.5, 3, 6.5], [6.5, 7.05, 7.5], [6.5, 9.74, 7.5]]);
        const r = sso.run;
        assert(sso.route.names.join(',') === 'no-clip,Neo,shroom', 'Hard segment names');
        assert(r.state === 'finished' && r.splits.length === 3 && r.splits.every(x => x !== null), 'Hard run: coin, coin, tube');
        const leg1 = Math.ceil(Math.hypot(0, 0.95, 11) / 0.1), per = 2 / Math.ceil(2 / 0.1);
        const expect = (leg1 + (2.75 - 1.5) / per) * 1000 / 30;
        assert(close(r.splits[0], expect), `no-clip split at coin 1 (${r.splits[0].toFixed(3)} vs ${expect.toFixed(3)})`);
        sso.practice = true; sso.practiceYaw = 0;
        sso.respawn(player, { x: 5, y: 3, z: 3 });
        sso.tick();
        walk(sso, player, [[7.5, 3, 6.5], [6.5, 7.05, 7.5], [6.5, 9.74, 7.5]]);
        const rp = sso.run;
        assert(rp.practice && rp.splits[0] === null && rp.splits[1] !== null && rp.state === 'finished', 'practice run skips coin 1, records Neo');
    }

    console.log(failed ? `\n${failed} FAILED` : '\nall passed');
    process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });

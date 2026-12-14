// Offline parkour: tick stepping, timer, splits, golds, reset key, practice spawns.
// Drives the real script against a fake wasm Game and the real map JSON.
//   Run: node test/splits.test.js
const { load, newGame, frames, mapJson, assert, close, done, TICK } = require('./harness');

const FACE = { parkour1: Math.PI / 2, parkour2: 0, parkour3: 0 };

// The offline page for `map`, the page's own start at spawn cell `s`, before Play.
async function offline(map, s, { store = {}, phase = 0 } = {}) {
    const MAP = await mapJson(map);
    const env = load({ search: `?testMap=1&sso=${map}&ssoHash=x`, store, map: MAP });
    await new Promise(r => setTimeout(r, 10));   // the map "fetch" resolves
    const g = newGame(env, { phase });
    const { pk, eng } = env.win.__ssr;
    frames(env, g, 100);
    g.play_offline(s.x, s.y + 0.37, s.z, FACE[map], 0, 3);   // what the page does at match start
    frames(env, g, 100);
    return { env, g, pk, eng, store, MAP };
}
const play = t => t.g.command(JSON.stringify({ t: 'respawn' }));   // the Play button
const finishedOrIdle = t => () => { const r = t.pk.sp.run; return !r || r.state === 'finished' || !t.g.mover.length; };
// Play, then walk the legs (one step per tick) until the run ends or the path does.
function run(t, legs, step = 0.1, { respawn = true } = {}) {
    if (respawn) play(t);
    for (const [l, st] of legs) t.g.walk(l, st ?? step);
    frames(t.env, t.g, 120000, finishedOrIdle(t));
    frames(t.env, t.g, 50);
    return t.pk.sp.run;
}
const EASY = { x: 16, y: 1, z: 2 };
const easyLegs = (speed, untilZ = 35.5) => untilZ >= 35.5
    ? [[[[16.5, 1.05, untilZ]], speed], [[[1.5, 5.05, 35.5], [1.5, 7.43, 35.5]], 0.09]]
    : [[[[16.5, 1.05, untilZ]], speed]];
const saved = (t, k = 'ssoSplits:parkour1') => JSON.parse(t.store[k]);

(async () => {
    // ---------------- Launch URL: spawn height and facing
    {
        const MAP = await mapJson('parkour1');
        const env = load({ search: '', map: MAP });
        let url = null;
        env.win.location.assign = u => { url = u; };
        // launchOffline reads the map list and picks a random spawn of the map.
        await env.win.__ssr.launchOffline([{ filename: 'parkour1', hash: 'h' }], 0);
        const q = new URLSearchParams(url.split('?')[1]);
        assert(q.get('sso') === 'parkour1' && q.get('testMap') === '1', `launch URL names the map (${url})`);
        assert(close(+q.get('yaw'), Math.PI / 2) && q.get('y') === '1.37' && q.get('x') === '16', 'Easy launches facing −x, feet at the spawn cell + 0.05');
    }

    // ---------------- Easy: tick stepping, splits, reset key, practice
    {
        const t = await offline('parkour1', EASY);
        const { g, pk, eng, env, store } = t;
        assert(/"ready"/.test(g.lastEvents) || g.ev.length === 0, "the page's own start isn't filtered");
        assert(eng.home && eng.home[0] === 16 && close(eng.home[3], Math.PI / 2), 'real start captured from the page');
        assert(pk.finish.type === 'plane' && pk.finish.x0 === 1 && pk.finish.z0 === 35 && close(pk.finish.y, 7.4), 'Easy finish: tube at (1,35)');
        play(t);
        assert(pk.sp.run && pk.sp.run.state === 'armed' && saved(t).attempts === 1, 'Play from the menu: run armed, attempt counted');
        frames(env, g, 1000, () => pk.sp.run.state === 'running');
        assert(pk.sp.run.state === 'running' && pk.sp.run.ticks === 0 && g.inPlay, 'timer starts on the first tick in play (t = 0 at the spawn)');
        const r = run(t, easyLegs(0.1), 0.1, { respawn: false });
        assert(pk.route.names.join(',') === 'Blocks,Boxes,Invis,Bouncers,Walls,Ladders,Crates,Triple,End', 'Easy segment names');
        assert(r.state === 'finished' && r.splits.length === 9 && r.splits.every(x => x !== null), 'Easy run: all 9 splits');
        assert(close(r.splits[0], 500), `Blocks split = 500ms (z 2.5→4 at 0.1/tick), got ${r.splits[0]}`);
        assert(eng.ticks === g.ran && eng.resyncs === 0, `every tick ran in our steps (${eng.ticks}/${g.ran}, resyncs ${eng.resyncs})`);
        const runs = JSON.parse(store['ssrRuns:parkour1']);
        const lg = runs[runs.length - 1];
        assert(lg.result === 'finished' && lg.splits.length === 9 && lg.v === env.win.__ssr.VERSION && lg.ticks === r.ticks && lg.start.pos[2] === 2.5,
            'run log saved (version, start, 9 splits, ticks)');
        assert(close(lg.splits[0][1], 15) && close(lg.splits[0][2], 500), 'log has the split tick (15) and time');
        assert(saved(t).pbLog && saved(t).pbLog.result === 'finished', 'PB run log kept with the PB');

        const attempts = saved(t).attempts;
        t.env.fire('keydown', { code: 'Backspace', key: 'Backspace' });
        assert(pk.sp.run.state === 'finished', 'reset key ignored without pointer lock');
        env.document.pointerLockElement = {};
        g.pos = [9, 1, 20];
        env.fire('keydown', { code: 'Backspace', key: 'Backspace' });
        assert(pk.sp.run.state === 'running' && pk.sp.run.ticks === 0 && g.pos[0] === 16.5 && g.pos[2] === 2.5, 'Backspace restarts at spawn');
        assert(g.calls.slice(-2).join() === 'removeFromPlay,respawn', 'restart = removeFromPlay + respawn');
        assert(close(g.look[0], Math.PI / 2), 'reset keeps the spawn facing');
        assert(saved(t).attempts === attempts + 1, 'reset counts an attempt');
        store.ssoResetKey = JSON.stringify({ code: 'KeyT', label: 'T' });
        g.pos = [9, 1, 20]; env.fire('keydown', { code: 'Backspace' });
        assert(g.pos[2] === 20, 'old key no longer resets after rebinding');
        env.fire('keydown', { code: 'KeyT' });
        assert(g.pos[2] === 2.5, 'rebound key resets');
        store.ssoResetKey = JSON.stringify({ code: 'MOUSE 3', label: 'MOUSE 3' });
        g.pos = [9, 1, 20]; env.fire('mousedown', { button: 3 });
        assert(g.pos[2] === 2.5, 'mouse-button reset works');

        // F7 where we stand (after a tick there), facing yaw 1.0.
        g.mover = [[5.5, 1.001, 9.5]]; g.look = [1.0, 0];
        frames(env, g, 50);
        env.fire('keydown', { key: 'F7', code: 'F7' });
        assert(pk.practice && close(g.start.x, 5) && close(g.start.y, 1.001 + 0.37) && close(g.start.z, 9) && close(g.start.yaw, 1.0) && g.start.cls === 3,
            `F7 moves the start here, feet + 0.05, same facing and class (${JSON.stringify(g.start)})`);
        frames(env, g, 20);
        assert(!/ready|joined|playerAdded/.test(g.lastEvents), "F7's re-join events are hidden from the page");
        env.fire('mousedown', { button: 3 });
        assert(pk.sp.run.practice && close(g.pos[0], 5.5) && close(g.pos[1], 1.051) && close(g.look[0], 1.0), 'practice restart: there, same facing, marked practice');
        env.fire('keydown', { key: 'F6', code: 'F6' });
        assert(!pk.practice && !pk.sp.run.practice && g.pos[0] === 16.5 && close(g.look[0], Math.PI / 2), 'F6 back to the real start + map facing');

        // Despawning offline (out of play, mouse still captured) ends the run too.
        g.walk([[16.5, 1.05, 3.5]]); frames(env, g, 200);
        g.command(JSON.stringify({ t: 'removeFromPlay' }));     // what the despawn key does
        frames(env, g, 100);
        const runs1 = JSON.parse(store['ssrRuns:parkour1']);
        assert(pk.sp.run === null && runs1[runs1.length - 1].result === 'left play', 'despawning ends (invalidates) the parkour run');
        g.command(JSON.stringify({ t: 'respawn' }));
        frames(env, g, 100);

        // Esc abandons and logs the run.
        g.walk([[16.5, 1.05, 3.5]]); frames(env, g, 200);
        env.document.pointerLockElement = null;
        env.fire('doc:pointerlockchange', {});
        const runs2 = JSON.parse(store['ssrRuns:parkour1']);
        assert(pk.sp.run === null && runs2[runs2.length - 1].result === 'esc', 'Esc abandons the run and logs it');
    }

    // ---------------- Golds from unfinished runs + best-segments view
    {
        const t = await offline('parkour1', EASY);
        const { pk, env, rows, sob } = { ...t, rows: t.env.rows, sob: t.env.sob };
        run(t, easyLegs(0.1, 15));                    // never finished: Blocks, Boxes, Invis
        pk.abandon('esc');
        let st = saved(t);
        assert(st.pb === null && st.best.slice(0, 3).every(b => b !== null) && st.best[3] === null,
            'unfinished run saves its 3 best segments (no PB yet)');
        assert(sob() === '-', 'Sum of Best stays "-" while segments are missing');

        env.fire('keydown', { key: 'F8', code: 'F8' });
        assert(env.win.localStorage.getItem('ssoBestView') === '1', 'F8 switches to best segments');
        let rs = rows();
        assert(rs[0].time === '0.500' && rs[1].time !== '-' && rs[3].time === '-', `idle best view shows best segment times (${rs.slice(0, 4).map(r => r.time)})`);
        assert(/BEST SEGS/.test(env.panel()), 'panel header shows the view');

        run(t, easyLegs(0.1));                          // first full run → PB, golds for the rest
        const bestBlocks = saved(t).best[0];
        // Faster Blocks lane (0.2) then reset mid-Boxes.
        run(t, [[[[16.5, 1.05, 6.5]], 0.2]]);          // 4 blocks = 20 steps of exactly 0.2
        rs = rows();
        assert(rs[0].cls === 'gold' && rs[0].delta.startsWith('−') && rs[0].time === '0.250', `gold segment shown with −delta (${JSON.stringify(rs[0])})`);
        pk.abandon('esc');
        st = saved(t);
        assert(st.best[0] < bestBlocks && close(st.best[0], 250), 'gold from the reset run is saved');
        const sumBest = st.best.reduce((a, b) => a + b, 0);
        assert(sob() === (sumBest / 1000).toFixed(3), `Sum of Best includes it (${sob()})`);

        // Slower Blocks: red delta vs best; live delta once the current segment runs over.
        run(t, [[[[16.5, 1.05, 4.5]], 0.05]]);
        rs = rows();
        assert(rs[0].cls === 'behind-lose' && rs[0].delta.startsWith('+'), `slower segment is red (+) (${JSON.stringify(rs[0])})`);
        run(t, [[[[16.5, 1.05, 8]], 0.02]], 0.02, { respawn: false });   // crawl through Boxes past its best
        rs = rows();
        assert(rs[1].cls === 'behind-lose' && rs[1].delta.startsWith('+'), `live delta on the current segment (${JSON.stringify(rs[1])})`);

        env.fire('keydown', { key: 'F8', code: 'F8' });
        rs = rows();
        assert(env.win.localStorage.getItem('ssoBestView') === '0' && !/BEST SEGS/.test(env.panel()), 'F8 back to PB view');
        const pb = saved(t).pb;
        assert(rs[8].time === (pb[8] / 1000).toFixed(3), 'PB view shows cumulative PB split for End');

        // Practice segments display in best view but are never saved.
        env.fire('keydown', { key: 'F8', code: 'F8' });
        const before = saved(t).best.slice();
        pk.practice = true;
        run(t, [[[[16.5, 1.05, 15]], 0.4]]);
        assert(rows()[1].time !== '-' && JSON.stringify(saved(t).best) === JSON.stringify(before), 'practice segments shown, not saved');
        pk.practice = false;
    }

    // ---------------- Medium: floors
    {
        const t = await offline('parkour2', { x: 6, y: 3, z: 7 });
        const { pk } = t;
        assert(pk.finish.type === 'plane' && pk.finish.x0 === 4 && pk.finish.z0 === 4 && close(pk.finish.y, 32.4), 'Medium finish: tube at (4,4)');
        const r = run(t, [[[[4.5, 3.05, 4.5], [4.5, 33.5, 4.5]], 0.15]]);
        assert(pk.route.names.join(',') === 'Lucky Block,Aztec,Castle,Boxes,Crates,Ladders,End', 'Medium segment names');
        assert(r.state === 'finished' && r.splits.every(x => x !== null), 'Medium run: all 7 splits');
        const flat = Math.ceil(Math.hypot(2, 0, 3) / 0.15), climbPer = (33.5 - 3.05) / Math.ceil((33.5 - 3.05) / 0.15);
        const expect = (flat + (5 - 3.05) / climbPer) * TICK;
        assert(close(r.splits[0], expect), `Lucky Block split interpolated (${r.splits[0].toFixed(3)} vs ${expect.toFixed(3)})`);
        assert(r.splits.every((x, i) => i === 0 || x > r.splits[i - 1]), 'Medium splits increasing');
    }

    // ---------------- Hard: coins + tube, practice skip
    {
        const t = await offline('parkour3', { x: 1, y: 2, z: 11 });
        const { pk, g, env } = t;
        const f = pk.finish;
        assert(f && f.type === 'plane' && f.x0 === 6 && f.z0 === 7 && close(f.y, 9.4), 'Hard finish: tube above pad (6,6,7)');
        const legs = [[[[1.5, 3, 0.5], [3.5, 3, 0.5], [7.5, 3, 6.5], [6.5, 7.05, 7.5], [6.5, 9.74, 7.5]], 0.1]];
        const r = run(t, legs);
        assert(pk.route.names.join(',') === 'no-clip,Neo,shroom', 'Hard segment names');
        assert(r.state === 'finished' && r.splits.length === 3 && r.splits.every(x => x !== null), 'Hard run: coin, coin, tube');
        const leg1 = Math.ceil(Math.hypot(0, 0.95, 11) / 0.1), per = 2 / Math.ceil(2 / 0.1);
        const expect = (leg1 + (2.75 - 1.5) / per) * TICK;
        assert(close(r.splits[0], expect), `no-clip split at coin 1 (${r.splits[0].toFixed(3)} vs ${expect.toFixed(3)})`);

        play(t);
        g.mover = [[5.5, 3, 3.5]]; frames(env, g, 50);
        env.fire('keydown', { key: 'F7', code: 'F7' });
        assert(!pk.practice, 'Practice Spawn needs the mouse captured (playing)');
        env.document.pointerLockElement = {};
        env.fire('keydown', { key: 'F7', code: 'F7' });
        env.fire('keydown', { code: 'Backspace' });
        const rp = run(t, [[[[7.5, 3, 6.5], [6.5, 7.05, 7.5], [6.5, 9.74, 7.5]], 0.1]], 0.1, { respawn: false });
        assert(rp.practice && rp.splits[0] === null && rp.splits[1] !== null && rp.state === 'finished', 'practice run skips coin 1, records Neo');
    }

    // ---------------- Esc far into the course, then Play: no splits skipped (bug in 3.0–3.5)
    {
        const t = await offline('parkour1', EASY);
        const { pk, g, env } = t;
        play(t);
        g.walk([[16.5, 1.05, 30]], 0.5); frames(env, g, 5000, () => !g.mover.length);
        env.document.pointerLockElement = null;
        env.fire('doc:pointerlockchange', {});
        g.command(JSON.stringify({ t: 'removeFromPlay' }));
        frames(env, g, 100);
        assert(!g.inPlay && g.pos[2] === 30, 'out of play at z = 30 (past six lane walls)');
        const r = run(t, easyLegs(0.1));      // Play from the menu: the HUD still says z = 30 until the next tick
        assert(r.state === 'finished' && r.splits.every(x => x !== null) && close(r.splits[0], 500),
            `every split recorded, Blocks = 0.500 (${r.splits.map(x => x === null ? '-' : (x / 1000).toFixed(3)).join(', ')})`);
        assert(saved(t).pb.every(x => x !== null), 'the PB keeps all nine splits');
    }

    // ---------------- Average of 3 completions in a row (Parkour - Easy)
    {
        const t = await offline('parkour1', EASY);
        const { pk, env, store } = t;
        run(t, easyLegs(0.1));
        run(t, easyLegs(0.1, 15)); pk.abandon('reset');            // an unfinished run breaks the chain
        assert(pk.chain.length === 0, 'an unfinished run breaks "in a row"');
        const times = [];
        for (const sp of [0.1, 0.2, 0.15]) times.push(run(t, easyLegs(sp)).time);
        const avg = (times[0] + times[1] + times[2]) / 3;
        const saved3 = JSON.parse(store['ssrAvg3:parkour1']);
        assert(close(saved3.best, avg, 1e-6) && saved3.runs.length === 3, `avg of 3 in a row saved (${(avg / 1000).toFixed(3)})`);
        assert(env.win.__ssr.pbFor(env.win.__ssr.records.defs.find(d => d.id === 'pk-easy-avg3')) === saved3.best, 'the World Records PB reads it');
        assert(/Avg of 3 in a row/.test(env.panel()), 'the offline panel shows the average line');
        run(t, easyLegs(0.05));
        assert(JSON.parse(store['ssrAvg3:parkour1']).best === saved3.best, 'a slower average does not replace the best');
        pk.practice = true; run(t, easyLegs(0.1)); pk.practice = false;
        assert(pk.chain.length === 0, 'a practice run breaks it too');
    }

    // ---------------- Tick clock out of phase: the safety net re-aligns
    for (const phase of [10, -10]) {
        const t = await offline('parkour1', EASY, { phase });
        const r = run(t, easyLegs(0.1));
        assert(t.eng.resyncs === 1 && Math.abs(t.eng.ticks - t.g.ran) <= 1, `phase ${phase} ms: re-aligned once (${t.eng.resyncs}x), tick count within one (${t.eng.ticks}/${t.g.ran})`);
        assert(r.state === 'finished' && Math.abs(r.splits[0] - 500) <= TICK + 1e-6, `phase ${phase} ms: Blocks within a tick of 500 (${r.splits[0].toFixed(1)})`);
        const before = t.eng.resyncs;
        const r2 = run(t, easyLegs(0.1));
        assert(t.eng.resyncs === before && close(r2.splits[0], 500), `phase ${phase} ms: once re-aligned, the next run is exact (${r2.splits[0].toFixed(3)})`);
    }

    done();
})().catch(e => { console.error(e); process.exitCode = 1; });

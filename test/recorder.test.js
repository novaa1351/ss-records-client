// Recording prototype: clips start with a life / run and are kept only when a tracked
// record was completed. Fake tab capture and MediaRecorder (see harness).
//   Run: node test/recorder.test.js
const { load, newGame, frames, mapJson, assert, done } = require('./harness');

function lobby(store) {
    const env = load({ search: '', store });
    const w = new env.win.Worker('https://shellshock.io/rust/worker.js?x', { type: 'module' });
    const game = { gameType: 0, mapIdx: 3, private: false };
    const frame = (t, events = []) => { env.setTime(t); w.emit(['frame', 1, 16.7, JSON.stringify(events), JSON.stringify({ me: 12, inPlay: true, game }), '', 1]); };
    const lock = on => { env.document.pointerLockElement = on ? {} : null; env.fire('doc:pointerlockchange', {}); };
    const spawn = t => frame(t, [{ t: 'respawned', id: 12, me: true }]);
    const kill = (t, n) => frame(t, [{ t: 'killed', killed: 5, killer: 12, isMeKiller: true, isMeVictim: false, killerStreak: n, killerDmgType: 2, victimDmgType: 2 }]);
    const die = t => frame(t, [{ t: 'killed', killed: 12, killer: 7, isMeKiller: false, isMeVictim: true }]);
    const life = (t0, kills, gap = 300) => { lock(true); spawn(t0); for (let n = 1; n <= kills; n++) kill(t0 + gap * n, n); die(t0 + gap * kills + 500); lock(false); };
    return { env, frame, lock, spawn, kill, die, life, rec: env.win.__ssr.recorder, names: () => env.downloads.map(d => d.name) };
}

(async () => {
    // ---------------- Off by default; arming asks to share the tab
    {
        const L = lobby({ ssrTracked: JSON.stringify(['ks5']) });
        L.frame(100);
        L.life(1000, 5);
        await L.env.runTimeouts();
        assert(L.env.recorders.length === 0 && L.env.downloads.length === 0, 'auto-record is off by default: nothing recorded');
        assert(await L.rec.arm() && L.rec.armed() && L.env.media.lastOpts.preferCurrentTab === true && L.env.media.lastOpts.video.frameRate.max === 30,
            'arming shares this tab (720p / 30 fps by default)');
    }

    // ---------------- Kept when a tracked record completes; scrapped otherwise
    {
        const L = lobby({ ssrTracked: JSON.stringify(['ks5']), ssrRec: JSON.stringify({ enabled: true, log: true }) });
        L.frame(100);
        await L.rec.arm();
        L.life(1000, 5);
        assert(L.env.recorders.length === 1, 'going back into play started one clip, used for the life');
        assert(L.env.recorders[0].stream === L.rec.recordStream && L.rec.canvas && L.rec.canvas.width === 1280 && L.rec.canvas.height === 720,
            'clips record a fixed-size 1280×720 canvas (steady through fullscreen / resizing)');
        await L.env.runTimeouts();
        const names = L.names();
        assert(names.length === 2 && /^SSR_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_5-Killstreak_1\.500s\.webm$/.test(names[0]) && names[1] === names[0].replace('.webm', '.json'),
            `5 Killstreak completed: clip + run log saved (${names.join(', ')})`);
        const side = JSON.parse(await L.env.downloads[1].blob.text());
        assert(side.version === L.env.win.__ssr.VERSION && side.completed[0].id === 'ks5' && side.completed[0].value === 1500 && side.log.kills.length === 5 && side.kind === 'public',
            'the run log has the version, what was completed, and every kill');
        assert(typeof side.video.runStartsAtMs === 'number' && side.video.runStartsAtMs >= 0, `it says where in the video the life starts (${side.video.runStartsAtMs} ms)`);

        // The seal: the checker passes the untouched log and its video, and catches changes.
        const { verifyRun } = L.env.win.__ssr;
        const text = await L.env.downloads[1].blob.text();
        const video = L.env.downloads[0].blob;
        let v = await verifyRun(text, video);
        assert(side.integrity && side.integrity.algorithm === 'SHA-256' && v.lines.length === 2 && v.lines.every(([ok]) => ok),
            `untouched log + its video: both check out (${v.lines.map(l => l[1]).join(' / ')})`);
        assert(/5 Killstreak|Fastest 5/.test(v.summary) && /1s 500ms/.test(v.summary), `the checker shows what the run did (${v.summary.replace(/\n/g, ' | ')})`);
        v = await verifyRun(text.replace('"value": 1500', '"value": 1400'), video);
        assert(!v.lines[0][0] && /changed after/.test(v.lines[0][1]), 'an edited time breaks the seal');
        v = await verifyRun(text, new Blob(['a different video']));
        assert(v.lines[0][0] && !v.lines[1][0], 'a different / cut video does not match the log');
        const { integrity, ...noSeal } = JSON.parse(text);
        v = await verifyRun(JSON.stringify(noSeal), null);
        assert(!v.lines[0][0] && /no seal/.test(v.lines[0][1]), 'a log with its seal removed is flagged');

        L.life(5000, 3);
        await L.env.runTimeouts();
        assert(L.env.recorders.length === 2 && L.env.downloads.length === 2, 'a life without a completed tracked record is thrown away');

        L.env.store.ssrTracked = JSON.stringify([]);
        L.env.win.__ssr.setTracked('ks5', false);
        L.life(9000, 5, 100);
        await L.env.runTimeouts();
        assert(L.env.downloads.length === 2, 'an untracked record does not keep a clip');
        L.env.win.__ssr.setTracked('ks5', true);

        // Spectating: in play (mouse captured) but no spawn: thrown away after 15 s.
        L.lock(true);
        await L.env.runTimeouts();
        assert(!L.rec.pending && L.env.downloads.length === 2, 'going into play without spawning: the clip is dropped');
        L.lock(false);
    }

    // ---------------- Run logs without recording; PB-only logs
    {
        const L = lobby({ ssrTracked: JSON.stringify(['ks5']), ssrRec: JSON.stringify({ log: true, logOnlyPB: true }) });
        L.frame(100);
        L.life(1000, 5, 300);
        await L.env.runTimeouts();
        assert(L.env.recorders.length === 0 && L.names().length === 1 && /5-Killstreak_1\.500s\.json$/.test(L.names()[0]), `not recording: the run log alone is saved (${L.names()})`);
        const side = JSON.parse(await L.env.downloads[0].blob.text());
        assert(side.video === null && side.integrity && side.log.kills.length === 5, 'it has no video part, and is sealed');
        L.life(5000, 5, 400);     // slower: not a PB
        await L.env.runTimeouts();
        assert(L.names().length === 1, 'Only save PB logs: a slower completion saves nothing');
        L.life(9000, 3);
        await L.env.runTimeouts();
        assert(L.names().length === 1, 'nothing completed: no log');
    }

    // ---------------- Only save PBs
    {
        const L = lobby({ ssrTracked: JSON.stringify(['ks5']), ssrRec: JSON.stringify({ enabled: true, onlyPB: true, log: false }) });
        L.frame(100);
        await L.rec.arm();
        L.life(1000, 5, 300);
        await L.env.runTimeouts();
        L.life(5000, 5, 400);     // slower: not a PB
        await L.env.runTimeouts();
        L.life(9000, 5, 200);     // faster: new PB
        await L.env.runTimeouts();
        const names = L.names();
        assert(names.length === 2 && /1\.500s/.test(names[0]) && /1\.000s/.test(names[1]) && !names.some(n => n.endsWith('.json')),
            `only PBs kept, no run logs (${names.join(', ')})`);
    }

    // ---------------- Offline parkour: finished runs kept, resets and practice not recorded / scrapped
    {
        const MAP = await mapJson('parkour1');
        const env = load({ search: '?testMap=1&sso=parkour1&ssoHash=x', map: MAP, store: { ssrRec: JSON.stringify({ enabled: true, log: true }) } });
        await new Promise(r => setTimeout(r, 10));
        const g = newGame(env);
        const { pk, recorder } = env.win.__ssr;
        frames(env, g, 50);
        g.play_offline(16, 1.37, 2, Math.PI / 2, 0, 0);
        frames(env, g, 50);
        await recorder.arm();
        const run = legs => { g.command(JSON.stringify({ t: 'respawn' })); for (const [l, st] of legs) g.walk(l, st); frames(env, g, 120000, () => !pk.sp.run || pk.sp.run.state === 'finished' || !g.mover.length); };
        run([[[[16.5, 1.05, 35.5]], 0.1], [[[1.5, 5.05, 35.5], [1.5, 7.43, 35.5]], 0.09]]);
        await env.runTimeouts();
        assert(env.downloads.length === 2 && /Parkour-Easy_(\d+m)?\d+\.\d{3}s\.webm$/.test(env.downloads[0].name), `finished run saved (${env.downloads.map(d => d.name)})`);
        const side = JSON.parse(await env.downloads[1].blob.text());
        assert(side.kind === 'parkour' && side.log.splits.length === 9 && side.log.result === 'finished' && side.completed[0].offline, 'its run log has the splits (ticks and times)');
        run([[[[16.5, 1.05, 10]], 0.1]]);
        env.document.pointerLockElement = {};
        env.fire('keydown', { code: 'Backspace', key: 'Backspace' });    // reset mid-run
        await env.runTimeouts();
        assert(env.downloads.length === 2 && env.recorders.length === 3, 'a reset run is thrown away (and the next one is already recording)');
        pk.practice = true;
        const before = env.recorders.length;
        g.command(JSON.stringify({ t: 'respawn' }));
        assert(env.recorders.length === before, 'practice runs are not recorded');
    }

    done();
})().catch(e => { console.error(e); process.exitCode = 1; });

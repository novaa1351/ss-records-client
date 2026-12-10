// Public-lobby killstreak records: driven by fake engine-worker messages.
//   Run: node test/records.test.js
const { load, assert, close, done } = require('./harness');

// A home-page script with the engine worker created (as shellshock.js does).
function lobby(store = {}) {
    const env = load({ search: '', store });
    const W = env.win.Worker;
    const w = new W('https://shellshock.io/rust/worker.js?315bed863', { type: 'module' });
    const pub = env.win.__ssr.pub;
    let inPlay = true, game = { team: 0, gameType: 0, mapIdx: 3, playerLimit: 18, owner: false, private: false };
    // One frame message at time `t` carrying `events`.
    const frame = (t, events = [], hud = {}) => {
        env.setTime(t);
        w.emit(['frame', 1, 16.7, JSON.stringify(events), JSON.stringify({ me: 12, inPlay, game, rtt: 9, ...hud }), '', 1]);
    };
    const spawn = t => frame(t, [{ t: 'respawned', id: 12, me: true }]);
    const kill = (t, streak, extra = {}) => frame(t, [{ t: 'killed', killed: 5, killer: 12, killedName: 'x', killerName: 'me', killerDmgType: 2, victimDmgType: 2, respawnSeconds: 8, isMeKiller: true, isMeVictim: false, killerStreak: streak, ...extra }]);
    const die = t => frame(t, [{ t: 'killed', killed: 12, killer: 7, isMeKiller: false, isMeVictim: true, killerStreak: 3 }]);
    return {
        env, w, pub, frame, spawn, kill, die, store,
        set inPlay(v) { inPlay = v; }, setGame: g => { game = { ...game, ...g }; },
        rec: id => pub.recs.find(r => r.def.id === id),
        saved: id => JSON.parse(store['ssrRecord:' + id]),
        lives: () => JSON.parse(store['ssrRuns:public'] || '[]'),
    };
}

(() => {
    // ---------------- One life: 12 kills then death
    {
        const L = lobby();
        assert(L.w.ls.length === 1, 'watches the engine worker (one listener added)');
        L.frame(500);
        assert(L.pub.active && !L.pub.life, 'public game detected, no life before the spawn');
        L.spawn(1000);
        assert(L.pub.life && L.saved('ks10').attempts === 1 && L.saved('ks20').attempts === 1, 'spawn = one attempt for each record');
        L.frame(1100, [{ t: 'killed', killed: 3, killer: 2, isMeKiller: false, isMeVictim: false, killerStreak: 1 }]);
        assert(L.pub.life.kills.length === 0, "other players' kills are ignored");
        for (let k = 1; k <= 12; k++) L.kill(1000 + 500 * k, k);
        const r10 = L.rec('ks10').sp.run, r20 = L.rec('ks20').sp.run;
        assert(r10.state === 'finished' && close(r10.time, 5000) && r10.splits.length === 10, `Fastest 10 finishes on kill 10 at 5.000 (${r10.time})`);
        assert(close(r10.splits[0], 500) && close(r10.splits[9], 5000), 'every kill is a split (Kill 1 = 0.500, Kill 10 = 5.000)');
        assert(close(L.saved('ks10').pb[9], 5000) && L.saved('ks10').completed === 1, 'Fastest 10 PB saved');
        assert(L.saved('ks10').pbLog && L.saved('ks10').pbLog.kills.length === 10, 'PB keeps its life log (10 kills)');
        assert(r20.state === 'running' && r20.splits.length === 12, 'Fastest 20 still running after 12 kills');
        assert(L.saved('ks20').best.slice(0, 12).every(b => close(b, 500)) && L.saved('ks20').best[12] === null, 'golds saved as you go (12 segments)');

        L.die(8000);
        assert(r20.state === 'stopped' && close(r20.time, 7000), `death ends the life: Fastest 20 stopped at 7.000 (${r20.time})`);
        L.kill(8067, 0);
        assert(L.pub.life.kills.length === 12, 'a kill after our death (posthumous) does not count');
        const lv = L.lives();
        assert(lv.length === 1 && lv[0].kills.length === 12 && lv[0].end[1] === 'died' && close(lv[0].end[0], 7000) && lv[0].v === '3.0.0' &&
            lv[0].mode === 0 && lv[0].mapIdx === 3 && lv[0].clock === 'receipt', 'life log: 12 kills, died at 7.000, version, mode, map, clock');
        assert(lv[0].kills[0][0] === 500 && lv[0].kills[0][1] === 1, 'each kill logged with its time and the server streak');

        // Second life: faster on Fastest 10.
        L.spawn(10000);
        assert(L.saved('ks10').attempts === 2 && L.saved('ks20').attempts === 2, 'every life is an attempt');
        for (let k = 1; k <= 10; k++) L.kill(10000 + 400 * k, k);
        assert(close(L.saved('ks10').pb[9], 4000) && L.saved('ks10').completed === 2, 'faster life = new PB (4.000)');
        assert(L.rec('ks10').sp.run.golds[0], 'faster segments are gold');
    }

    // ---------------- Pausing ends the life; respawn starts a new one
    {
        const L = lobby();
        L.spawn(1000);
        L.kill(1500, 1);
        L.inPlay = false;
        L.frame(2000);
        assert(L.pub.life.end && L.pub.life.end[1] === 'left play', 'pausing (out of play) ends the life');
        L.inPlay = true;
        L.kill(2100, 2);
        assert(L.pub.life.kills.length === 1, 'no kills count while out of play');
        L.spawn(9000);
        assert(L.pub.life.kills.length === 0 && !L.pub.life.end && L.saved('ks10').attempts === 2, 'Play again = a new life');
        L.spawn(9500);
        assert(L.lives().slice(-1)[0].end[1] === 'respawned', 'a respawn without a death closes the old life');
    }

    // ---------------- Private games and the menus: nothing recorded
    {
        const L = lobby();
        L.setGame({ private: true });
        L.spawn(1000); L.kill(1500, 1);
        assert(!L.pub.active && !L.pub.life && !L.store['ssrRecord:ks10'], 'private online games are ignored');
        L.setGame({ private: false });
        L.spawn(2000);
        L.setGame({ private: true });
        L.frame(2100);
        assert(!L.pub.active && L.pub.life.end && L.pub.life.end[1] === 'left game', 'leaving the public game ends the life');
    }

    // ---------------- Mode filter (future gamemode records)
    {
        const L = lobby();
        L.rec('ks20').def.modes = [2];
        L.spawn(1000);
        assert(L.rec('ks10').on && !L.rec('ks20').on && !L.store['ssrRecord:ks20'], 'a record limited to other modes does not count this life');
        L.rec('ks20').def.modes = null;
    }

    // ---------------- Panel: window of rows, record switch, read-only keys
    {
        const L = lobby();
        L.spawn(1000);
        for (let k = 1; k <= 12; k++) L.kill(1000 + 500 * k, k);
        L.env.fire('keydown', { key: 'F7', code: 'F7' });
        assert(L.pub.rec().def.id === 'ks20' && L.store.ssrRecord === 'ks20', 'F7 switches to Fastest 20 (remembered)');
        L.pub.render();
        const names = L.env.rows().map(r => r.name);
        assert(names.length === 10 && names[names.length - 1] === 'Kill 20' && names.includes('Kill 13') && names.includes('Kill 12'),
            `20 splits shown as a 10-row window around the current kill, plus Kill 20 (${names.join(', ')})`);
        assert(/sso-timer/.test(L.env.panel()) && /Fastest 20 killstreak/.test(L.env.panel()), 'panel has the record name and a live timer');
        L.env.setTime(1000 + 60000);
        L.pub.render();
        assert(L.env.elements.ssoSplits.style.display === 'none', 'panel hides when no game frames arrive (left the match)');
        assert(L.env.warnings.length === 0, `no warnings (${L.env.warnings.join(' | ')})`);
    }

    done();
})();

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
        assert(r10.state === 'finished' && close(r10.time, 5000) && r10.splits.length === 1, `Fastest 10 finishes on kill 10 at 5.000 (${r10.time})`);
        assert(close(L.saved('ks10').pb[0], 5000) && L.saved('ks10').completed === 1, 'Fastest 10 PB saved');
        assert(L.saved('ks10').pbLog && L.saved('ks10').pbLog.kills.length === 10 && !('spawnT' in L.saved('ks10').pbLog), 'PB keeps its life log (10 kills)');
        assert(r20.state === 'running' && r20.splits.length === 0, 'Fastest 20 still running after 12 kills');

        // The panel: one row per record; Fastest 10 stopped at 5.000, Fastest 20 and the life timer run on.
        L.env.setTime(7600);    // 6.600 after the spawn: a whole number of ticks (198)
        L.pub.render();
        let rs = L.env.rows();
        assert(rs.length === 2 && rs[0].name === '10 Killstreak' && rs[1].name === '20 Killstreak', `two rows, one per record (${rs.map(r => r.name)})`);
        assert(rs[0].time === '5.000' && rs[0].tcls === 'gold' && rs[1].time === '6.600', `Fastest 10 frozen at 5.000, Fastest 20 live at 6.600 (${JSON.stringify(rs)})`);
        assert(/sso-timer[^"]*"><span class="sso-kills">12 kills<\/span>6\.600/.test(L.env.panel()), 'life timer runs on (6.600) with the kill count');
        assert(/sso-row sso-cur[^>]*><span class="sso-n">20 Killstreak/.test(L.env.panel()), 'the record still in play is highlighted');

        L.die(8000);
        assert(r20.state === 'stopped' && close(r20.time, 7000), `death ends the life: Fastest 20 stopped at 7.000 (${r20.time})`);
        L.kill(8067, 0);
        assert(L.pub.life.kills.length === 12, 'a kill after our death (posthumous) does not count');
        const lv = L.lives();
        assert(lv.length === 1 && lv[0].kills.length === 12 && lv[0].end[1] === 'died' && close(lv[0].end[0], 7000) && lv[0].v === L.env.win.__ssr.VERSION &&
            lv[0].mode === 0 && lv[0].mapIdx === 3 && lv[0].clock === 'receipt', 'life log: 12 kills, died at 7.000, version, mode, map, clock');
        assert(lv[0].kills[0][0] === 500 && lv[0].kills[0][1] === 1, 'each kill logged with its time and the server streak');

        // Second life: faster on Fastest 10.
        L.spawn(10000);
        assert(L.saved('ks10').attempts === 2 && L.saved('ks20').attempts === 2, 'every life is an attempt');
        for (let k = 1; k <= 10; k++) L.kill(10000 + 400 * k, k);
        assert(close(L.saved('ks10').pb[0], 4000) && L.saved('ks10').completed === 2, 'faster life = new PB (4.000)');
        L.pub.render();
        rs = L.env.rows();
        assert(rs[0].time === '4.000' && rs[0].cls === 'gold' && rs[0].delta === '−1.000', `new PB row is gold with −1.000 (${JSON.stringify(rs[0])})`);
        assert(rs[1].delta === '' && rs[1].time === '4.000', `Fastest 20 (no PB yet): live time, no delta (${JSON.stringify(rs[1])})`);
        L.die(15000);
        L.pub.render();
        rs = L.env.rows();
        assert(rs[0].time === '4.000' && rs[1].time === '-' && /sso-ended/.test(L.env.panel()), `after death: this life's Fastest 10 stays, Fastest 20 back to its PB (-), life timer stopped (${JSON.stringify(rs)})`);
        L.spawn(16000);
        L.pub.render();
        rs = L.env.rows();
        assert(rs[0].delta === '−4.000' && rs[0].cls === 'ahead-lose' && rs[0].time === '0.000', `new life: Fastest 10 counts against its 4.000 PB (${JSON.stringify(rs[0])})`);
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

    // ---------------- Panel: hides when we leave the match; F9; no warnings
    {
        const L = lobby();
        L.spawn(1000);
        L.pub.render();
        assert(L.env.elements.ssoSplits.style.display === '', 'panel shows in a public match');
        L.env.fire('keydown', { key: 'F9', code: 'F9' });
        assert(L.env.elements.ssoSplits.style.display === 'none' && L.store.ssoShowSplits === '0', 'F9 hides it');
        L.env.fire('keydown', { key: 'F9', code: 'F9' });
        L.env.setTime(1000 + 60000);
        L.pub.render();
        assert(L.env.elements.ssoSplits.style.display === 'none', 'panel hides when no game frames arrive (left the match)');
        assert(L.env.warnings.length === 0, `no warnings (${L.env.warnings.join(' | ')})`);
    }

    done();
})();

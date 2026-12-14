// Public-lobby killstreak records: driven by fake engine-worker messages.
//   Run: node test/records.test.js
const { load, assert, close, done } = require('./harness');

// A home-page script with the engine worker created (as shellshock.js does).
function lobby(store = { ssrTracked: JSON.stringify(['ks10', 'ks20']) }) {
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

    // ---------------- Despawning pauses the life; the next spawn carries on with it
    {
        const L = lobby();
        L.spawn(1000);
        L.kill(1500, 1);
        L.inPlay = false;
        L.frame(2000);
        assert(!L.pub.life.end && L.pub.life.pausedAt === 2000, 'despawning (out of play, not dead) pauses the life');
        L.kill(2100, 2);
        assert(L.pub.life.kills.length === 1, 'a kill landing while despawned does not count');
        L.env.setTime(5000);
        L.pub.render();
        assert(/sso-timer[^"]*"><span class="sso-kills">1 kill<\/span>1\.000/.test(L.env.panel()), 'the life timer stops at 1.000 while despawned');
        L.inPlay = true;
        L.spawn(9000);
        assert(L.pub.life.kills.length === 1 && L.pub.life.pausedAt === null && L.pub.life.pausedTotal === 7000 && L.saved('ks10').attempts === 1,
            'the next spawn picks the same life back up (not a new attempt)');
        for (let k = 2; k <= 10; k++) L.kill(9000 + 500 * (k - 1), k);
        assert(close(L.saved('ks10').pb[0], 5500), `Fastest 10 leaves out the 7 s despawned (5.500, got ${L.saved('ks10').pb[0]})`);
        L.die(15000);
        const last = L.lives().slice(-1)[0];
        assert(last.end[1] === 'died' && last.pauses.length === 1 && last.pauses[0][0] === 1000 && last.pauses[0][1] === 7000 && !('pausedAt' in last),
            'the life log keeps each pause (1.000 into the life, 7.000 long)');
        L.spawn(16000);
        assert(L.pub.life.kills.length === 0 && L.saved('ks10').attempts === 2, 'after a death, the next spawn is a new life');
        L.spawn(16500);
        assert(L.lives().slice(-1)[0].end[1] === 'respawned', 'a respawn without a death or despawn closes the old life');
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

    // ---------------- Tracking: the panel shows only tracked records; none = no panel
    {
        const L = lobby({});
        assert(L.pub.recs.length === 37 && !L.pub.recs.some(r => /^pk-|cts-score|oneshot/.test(r.def.id)),
            `37 records measured in public games; parkour, CTS score and one-shot are not (${L.pub.recs.length})`);
        assert(L.env.win.__ssr.records.defs.length === 45, 'all 45 records are listed');
        L.spawn(1000);
        for (let k = 1; k <= 5; k++) L.kill(1000 + 300 * k, k);
        L.pub.render();
        assert(!L.env.elements.ssoSplits || L.env.elements.ssoSplits.style.display === 'none', 'nothing tracked: no panel');
        assert(L.saved('ks5').pb[0] === 1500 && L.saved('ks5').attempts === 1, 'untracked records still get PBs (5 Killstreak 1.500)');
        L.env.win.__ssr.setTracked('ks5', true);
        L.env.win.__ssr.setTracked('ks50', true);
        L.pub.render();
        let rs = L.env.rows();
        assert(rs.map(r => r.name).join() === '5 Killstreak,50 Killstreak', `tracked 5 and 50 only, in list order (${rs.map(r => r.name)})`);
        assert(JSON.parse(L.store.ssrTracked).join() === 'ks5,ks50', 'tracking is saved');
        L.env.win.__ssr.setTracked('ks5', false);
        L.pub.render();
        assert(L.env.rows().map(r => r.name).join() === '50 Killstreak', 'unticking removes the row');
    }

    // ---------------- records.json: new list mid-game, bad entries, 'highest', old PBs kept
    {
        const L = lobby({
            ssrTracked: JSON.stringify(['ks10', 'hs']),
            'ssrRecord:ks10': JSON.stringify({ names: ['Fastest 10 killstreak'], attempts: 4, completed: 1, pb: [9000], best: [9000] }),
        });
        const { records, normalizeRecords, pbFor, fmtLong } = L.env.win.__ssr;
        assert(close(L.saved('ks10').pb[0], 9000) && L.rec('ks10').sp.store.attempts === 4, "3.1's PB survives the record's new name");
        const bad = normalizeRecords({ records: [{ id: 'x' }, { id: 'ok', type: 'killstreak', kills: 3 }, { id: 'ok', type: 'killstreak', kills: 4 }, { id: '<b>', type: 'killstreak', kills: 2 }, { id: 'big', type: 'killstreak', kills: 5000 }] });
        assert(bad.length === 1 && bad[0].id === 'ok' && bad[0].label === '3 Killstreak' && bad[0].holder === null, 'bad / duplicate entries are skipped, defaults filled in');
        assert(normalizeRecords({}) === null && normalizeRecords(null) === null, 'an unreadable records.json is ignored');
        L.spawn(1000);
        L.kill(1500, 1);
        const json = { format: 1, updated: '2027-01-01', records: [
            { id: 'ks10', category: 'Fastest Killstreak Records', name: 'Fastest 10 Killstreak', type: 'killstreak', kills: 10, holder: 'Someone', time: 20000, version: '1.1.0' },
            { id: 'hs', category: 'Highest Records', name: 'Highest Killstreak', type: 'highest', holder: 'Big', streak: 300, version: '1.0.0' },
        ] };
        assert(records.use(json, true) && JSON.parse(L.store.ssrWR).updated === '2027-01-01', 'a new records.json is used and cached');
        assert(L.pub.recs.map(r => r.def.id).join() === 'ks10,hs' && L.rec('ks10').sp.run.state === 'running', 'the running life carries on with the new list');
        L.spawn(3000);
        for (let k = 1; k <= 7; k++) L.kill(3000 + 100 * k, k);
        L.pub.render();
        const rs = L.env.rows();
        assert(rs[1].name === 'Highest Killstreak' && rs[1].time === '7' && rs[1].tcls === 'gold', `'highest' row counts this life's kills (${JSON.stringify(rs[1])})`);
        L.die(5000);
        assert(pbFor(records.defs[1]) === 7 && pbFor(records.defs[0]) === 9000, 'PBs for the World Records tab: best streak 7, Fastest 10 9.000');
        assert(fmtLong(7016) === '7s 16ms' && fmtLong(73160) === '1m 13s 160ms' && fmtLong(1073000) === '17m 53s' && fmtLong(350010) === '5m 50s 10ms' && fmtLong(null) === '-',
            'times in the records style (7s 16ms, 1m 13s 160ms, 17m 53s)');
    }

    // ---------------- Format 2: how records are measured; what's trackable; newer list wins
    {
        const L = lobby({ 'ssoSplits:parkour2': JSON.stringify({ names: ['a', 'b'], attempts: 3, completed: 1, pb: [1000, 52345], best: [1000, 51345] }) });
        const { records, normalizeRecords, pbFor } = L.env.win.__ssr;
        const d = id => records.defs.find(x => x.id === id);
        assert(d('ks10-nosec').weapons === 'noSecondary' && d('ks10-crackshot').weapons.join() === '6' && d('hks-still').condition === 'noMove',
            'weapon rules and conditions are read');
        assert(d('pu-eggbreaker').unit === 'time' && d('pu-eggbreaker').more && d('oneshot').unit === 'score' && d('pk-easy').unit === 'time' && !d('pk-easy').more,
            'units: power-up streaks are times where longer wins, one-shot kills are a score');
        assert(d('ks100-nosec').value === null && d('ks100-nosec').holder === null && d('oneshot').version === null, 'N/A entries stay empty');
        assert(pbFor(d('pk-medium')) === 52345, 'Parkour PB comes from the offline timer (Medium 52.345)');
        const odd = normalizeRecords({ records: [{ id: 'new', name: 'Something New', metric: { kind: 'futureKind' }, value: 3, unit: 'score' }] });
        assert(odd && odd[0].kind === 'futureKind' && odd[0].unit === 'score', "a kind this version doesn't know is still listed");
        const older = { format: 1, updated: '2026-12-11', records: [{ id: 'ks5', type: 'killstreak', kills: 5, time: 1 }] };
        const newer = { format: 2, updated: '2027-02-01', records: [{ id: 'ks5', name: 'Fastest 5', metric: { kind: 'killstreak', kills: 5 }, value: 6000, holder: 'X' }] };
        assert(lobby({ ssrWR: JSON.stringify(older) }).env.win.__ssr.records.defs.length === 45, "a saved list older than the built-in one (3.2.0's) is replaced");
        const N = lobby({ ssrWR: JSON.stringify(newer) }).env.win.__ssr.records;
        assert(N.defs.length === 1 && N.defs[0].value === 6000, 'a saved list newer than the built-in one is kept');
    }

    // ---------------- Tracking rules
    {
        const all = ['ks10-crackshot', 'ks5-nosec', 'ks5-sec', 'hks-still', 'hks-nodmg', 'hks-spatula', 'pu-eggbreaker', 'pu-mini', 'hks-cts', 'ks5'];
        const L = lobby({ ssrTracked: JSON.stringify(all) });
        const R = id => L.rec(id);
        const k = (t, dmg, n) => L.kill(t, n, { killerDmgType: 2, victimDmgType: dmg });
        const at = (t, hud, ev = []) => L.frame(t, ev, hud);
        const spawnAt = (t, pos = [10, 1.05, 10]) => { L.spawn(t); at(t + 10, { pos, hp: 100, slot: 0, streaks: 0 }); };

        // Weapon-exclusive: 10 Crackshot kills (the weapon is victimDmgType, not killerDmgType).
        spawnAt(1000);
        for (let n = 1; n <= 10; n++) k(1000 + 200 * n, 6, n);
        assert(R('ks10-crackshot').sp.run.state === 'finished' && close(R('ks10-crackshot').sp.run.time, 2000), '10 KS Crackshot: ten Crackshot kills (victimDmgType 6) finish it');
        assert(R('ks5-nosec').sp.run.state === 'finished' && R('ks5-sec').void === 'weapon', 'the same kills count for No Secondary and end Only Secondaries');
        L.die(4000);

        // Secondaries = pistol, grenade, melee.
        spawnAt(5000);
        [3, 8, 9, 3, 8].forEach((d, i) => k(5100 + 100 * i, d, i + 1));
        assert(R('ks5-sec').sp.run.state === 'finished' && R('ks5-nosec').void === 'weapon' && R('ks10-crackshot').void === 'weapon',
            'pistol + grenade + melee finish Only Secondaries, end No Secondary and Crackshot Only');
        L.die(6000);

        // No Secondary: switching to the pistol at all ends it.
        spawnAt(7000);
        k(7100, 0, 1);
        at(7200, { pos: [10, 1.05, 10], hp: 100, slot: 1, streaks: 0 });
        assert(R('ks5-nosec').void === 'pistol' && !R('ks5').void && R('ks5-nosec').sp.run.state === 'stopped', 'No Secondary ends when the pistol comes out; plain 5 KS carries on');
        L.die(7300);

        // Without Moving: settling onto the floor is fine; a jump ends it.
        spawnAt(8000, [10, 1.05, 10]);
        at(8100, { pos: [10, 1.02, 10], hp: 100, slot: 0, streaks: 0 });
        at(8300, { pos: [10, 1.001, 10], hp: 100, slot: 0, streaks: 0 });
        at(9000, { pos: [10, 1.001, 10], hp: 100, slot: 0, streaks: 0 });
        k(9100, 0, 1); k(9200, 0, 2);
        assert(!R('hks-still').void && R('hks-still').count === 2, 'Without Moving: settling at spawn is not moving; kills count');
        at(9300, { pos: [10, 1.2, 10], hp: 100, slot: 0, streaks: 0 });
        k(9400, 0, 3);
        assert(R('hks-still').void === 'moved' && R('hks-still').count === 2 && R('hks-still').st.best >= 2, 'a jump ends it; the streak stays at 2');
        assert(R('hks-nodmg').count === 3, 'Without Taking Damage counted all three');
        at(9500, { pos: [10, 1.2, 10], hp: 70, slot: 0, streaks: 0 });
        k(9600, 0, 4);
        assert(R('hks-nodmg').void === 'hit' && R('hks-nodmg').count === 3, 'losing health ends Without Taking Damage');
        L.die(9700);
        spawnAt(10000);
        at(10100, { pos: [10, 1.05, 10], hp: 100, slot: 0, streaks: 0 }, [{ t: 'hitMe' }]);
        assert(R('hks-nodmg').void === 'hit', 'a hit (e.g. on the shield) ends it too');
        L.die(10200);

        // With the Spatula: only kills while carrying; a new carry starts over.
        L.setGame({ gameType: 2 });
        spawnAt(11000);
        k(11100, 0, 1);
        L.frame(11200, [{ t: 'meta', kind: 'spatula', holder: 12, controlledByTeam: 1 }]);
        k(11300, 0, 2); k(11400, 0, 3); k(11500, 0, 4);
        L.frame(11600, [{ t: 'meta', kind: 'spatula', holder: 255, controlledByTeam: 1 }]);
        k(11700, 0, 5);
        L.frame(11800, [{ t: 'meta', kind: 'spatula', holder: 12, controlledByTeam: 1 }]);
        k(11900, 0, 6);
        assert(R('hks-spatula').st.best === 3 && R('hks-spatula').count === 1, 'Spatula: 3 kills in the first carry, the next carry starts over');
        assert(R('hks-cts').on && R('hks-cts').count === 6, 'Highest KS CTS counts in CTS games');
        L.die(12000);
        L.setGame({ gameType: 0 });
        spawnAt(13000);
        assert(!R('hks-cts').on, '…and not in FFA');

        // Power-ups: Egg Breaker on for 3.000 s; Mini Egg still on when we die.
        at(13500, { pos: [10, 1.05, 10], hp: 100, slot: 0, streaks: 2 });
        L.pub.render();
        assert(L.env.rows().find(r => r.name === 'Eggbreaker').time === '0.000', 'the Egg Breaker row starts timing');
        at(16500, { pos: [10, 1.05, 10], hp: 100, slot: 0, streaks: 32 });
        assert(close(R('pu-eggbreaker').st.best, 3000) && R('pu-mini').active === 16500, 'Egg Breaker lasted 3.000; Mini Egg started');
        L.die(18000);
        assert(close(R('pu-mini').st.best, 1500), 'dying ends the Mini Egg streak (1.500)');

        const lv = L.lives();
        const voided = lv.find(x => x.voids && x.voids['ks5-nosec'] && x.voids['ks5-nosec'][1] === 'pistol');
        assert(voided && lv.some(x => x.powerups && x.powerups.some(p => p[0] === 'eggBreaker' && p[2] === 3000)), 'life logs keep why records ended and the power-up times');
        L.pub.render();
        assert(L.env.rows().length === all.length, `every tracked record has a row (${L.env.rows().length})`);
    }

    done();
})();

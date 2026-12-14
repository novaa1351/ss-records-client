// This client's keybinds: saved binds and migration, one key = one action, when each
// action fires, and Confirm saving the Settings tab's draft.   Run: node test/keybinds.test.js
const { load, newGame, frames, mapJson, assert, done } = require('./harness');

(async () => {
    // ---------------- Saved binds: defaults, partial saves, v3.0 migration
    {
        const env = load({ store: { ssoResetKey: JSON.stringify({ code: 'MOUSE 4', label: 'MOUSE 4' }) } });
        const b = env.win.__ssr.savedBinds();
        assert(b.reset.code === 'MOUSE 4' && b.home.code === 'F6' && b.practice.code === 'F7' && b.bestView.code === 'F8' && b.panel.code === 'F9',
            'v3.0 Reset Run (MOUSE 4) carries over; the rest default to F6–F9');
        env.store.ssrKeys = JSON.stringify({ panel: { code: 'KeyH', label: 'H' }, reset: null });
        const b2 = env.win.__ssr.savedBinds();
        assert(b2.panel.code === 'KeyH' && b2.reset === null && b2.home.code === 'F6', 'saved binds win, unbound stays unbound, missing ones default');
    }

    // ---------------- One key, one action
    {
        const env = load();
        const { assignBind, dropGameConflicts, savedBinds } = env.win.__ssr;
        const game = [{ id: 'up', value: { code: 'KeyW', label: 'W' } }, { id: 'fire', value: { code: 'MOUSE 0', label: 'MOUSE 0' } }];
        const d = savedBinds();
        assignBind(d, game, 'reset', { code: 'KeyW', label: 'W' });
        assert(d.reset.code === 'KeyW' && game[0].value === null, "binding W here takes it from the game's Forward");
        assignBind(d, game, 'home', { code: 'KeyW', label: 'W' });
        assert(d.home.code === 'KeyW' && d.reset === null, 'and from our other actions');
        game[1].value = { code: 'F8', label: 'F8' };
        assert(dropGameConflicts(d, game) && d.bestView === null && d.panel.code === 'F9', 'a key the game binds afterwards is taken from us');
    }

    // ---------------- When actions fire (offline)
    {
        const MAP = await mapJson('parkour1');
        const env = load({ search: '?testMap=1&sso=parkour1&ssoHash=x', map: MAP, store: {
            ssrKeys: JSON.stringify({ practice: { code: 'KeyP', label: 'P' }, panel: { code: 'KeyH', label: 'H' }, bestView: { code: 'MOUSE 3', label: 'MOUSE 3' } }),
        } });
        await new Promise(r => setTimeout(r, 10));
        const g = newGame(env);
        const { pk } = env.win.__ssr;
        frames(env, g, 50);
        g.play_offline(16, 1.37, 2, Math.PI / 2, 0, 0);
        g.command(JSON.stringify({ t: 'respawn' }));
        g.mover = [[16.5, 1.05, 5]];
        frames(env, g, 200);
        env.fire('keydown', { code: 'KeyP', key: 'p' });
        assert(!pk.practice, 'Practice Spawn (P) does nothing in the menus');
        env.fire('keydown', { code: 'F7', key: 'F7' });
        assert(!pk.practice, 'the old F7 no longer sets a practice spawn');
        env.document.pointerLockElement = {};
        env.fire('keydown', { code: 'KeyP', key: 'p' });
        assert(pk.practice && g.start.z === 4.5, 'P sets the practice spawn while playing');
        env.fire('keydown', { code: 'KeyH', key: 'h' });
        assert(env.store.ssoShowSplits === '0', 'Show / Hide Splits on H while playing');
        env.document.pointerLockElement = null;
        env.fire('keydown', { code: 'KeyH', key: 'h' });
        assert(env.store.ssoShowSplits === '0', 'a letter key does nothing in the menus (could be typing)');
        env.fire('mousedown', { button: 3 });
        assert(env.store.ssoBestView === undefined, 'mouse binds only while playing');
        env.document.pointerLockElement = {};
        env.fire('mousedown', { button: 3 });
        assert(env.store.ssoBestView === '1', 'PB / Best Segments on MOUSE 3 while playing');
        env.document.activeElement = { tagName: 'INPUT' };
        env.fire('keydown', { code: 'KeyH', key: 'h' });
        assert(env.store.ssoShowSplits === '0', 'nothing fires while typing in a text box');
    }

    // ---------------- Settings: Confirm saves the tab's draft; v3.0's row leaves the game's list
    {
        const settingsUi = {
            togglers: { misc: [{ id: 'ssoOffline', locKey: 'sso_settings_offline', value: true }] },
            controls: { keyboard: { game: [{ id: 'up', side: 'left', value: { code: 'KeyW', label: 'W' } }, { id: 'ssoReset', side: 'left', value: { code: 'MOUSE 4', label: 'MOUSE 4' } }] } },
        };
        let applied = 0;
        const extern = { applyUiSettings() { applied++; }, play() {} };
        const vueData = { settingsUi, loc: {}, maps: [], playTypes: { createPrivate: 1 } };
        const env = load({ globals: { extern, vueData } });
        env.runIntervals();
        assert(!settingsUi.controls.keyboard.game.some(e => e.id === 'ssoReset'), "Reset Run is no longer in the game's Keybindings list");
        assert(!settingsUi.togglers.misc.some(e => e.id === 'ssoOffline'), '"Offline private games" left the game\'s More options (it is on our tab now)');
        const { bindTab } = env.win.__ssr;
        bindTab.draft = env.win.__ssr.savedBinds();
        bindTab.draft.reset = { code: 'KeyR', label: 'R' };
        extern.applyUiSettings(settingsUi, {});
        assert(applied === 1 && JSON.parse(env.store.ssrKeys).reset.code === 'KeyR', 'Confirm saves our keybinds along with the game settings');
        bindTab.uiDraft = { titleSize: 16, offline: false };
        extern.applyUiSettings(settingsUi, {});
        assert(env.store.ssoEnabled === '0' && JSON.parse(env.store.ssrUi).titleSize === 16 && !('offline' in JSON.parse(env.store.ssrUi)),
            'Confirm saves "Offline private games" (under its old key) and the split name size');
        bindTab.uiDraft = null;
        bindTab.draft = null;
        extern.applyUiSettings(settingsUi, {});
        assert(JSON.parse(env.store.ssrKeys).reset.code === 'KeyR', 'without the popup draft, nothing of ours changes');
    }

    done();
})().catch(e => { console.error(e); process.exitCode = 1; });

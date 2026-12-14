// ==UserScript==
// @name         SS Records Client
// @namespace    https://github.com/novaa1351/ss-records-client
// @version      3.5.0
// @description  Shell Shockers records tools: lag-free offline parkour with a tick-accurate timer and LiveSplit-style splits, and a killstreak records panel for public games.
// @match        https://shellshock.io/*
// @match        https://shellgame.me/*
// @homepageURL  https://github.com/novaa1351/ss-records-client
// @supportURL   https://github.com/novaa1351/ss-records-client/issues
// @updateURL    https://raw.githubusercontent.com/novaa1351/ss-records-client/main/ss-records-client.user.js
// @downloadURL  https://raw.githubusercontent.com/novaa1351/ss-records-client/main/ss-records-client.user.js
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * How it works (Rust/WASM engine, December 2026 – see docs/engine-notes.md)
 * --------------------------------------------------------------------------
 * The game runs in a Web Worker (rust/worker.js) holding a wasm `Game` object, and
 * the page only exchanges messages with it: each drawn frame the worker posts
 * ["frame", id, dtMs, eventsJson, hudJson, rosterJson, frames]. Nothing is patched in
 * the game's code.
 *
 * Offline parkour (Create Private Game, when Settings → stopwatch tab → "Offline private games" is on)
 *  - Create Private Game reloads into the map editor's test mode (?testMap&x&y&z&yaw),
 *    which never connects to a server. The map and lightmap are served to it in place
 *    of localStorage's `mapBackup` / `lightmap`, straight from the real map files.
 *  - On that page only, the engine is made to run on the page instead of in its worker
 *    (its own built-in fallback), so this script can hold the `Game` object. It steps
 *    physics one 30 Hz tick per `frame()` call and reads our feet position (`hud().pos`)
 *    after every tick: the run timer counts ticks (lag-proof), and splits and the finish
 *    are interpolated within the tick (millisecond-accurate).
 *  - Reset Run = the engine's own removeFromPlay + respawn commands (instant, no pause).
 *    Spawn facing and practice spawns (F7) go through `play_offline(x, y, z, yaw, …)`.
 *  - Test mode never removes the site's loading screen; this script does.
 *
 * Public-lobby records (read-only)
 *  - In public games the script only *watches* the worker's messages (a copy; nothing is
 *    changed, delayed or sent) and only uses our own spawn / kill / death events. No
 *    positions, nothing the player doesn't already see. Safe for real matches.
 *  - Each life is an attempt: the clock starts at the server's "you spawned" event. Each
 *    tracked record is one row whose time stops at the life's Nth kill; the life timer
 *    runs until the life ends. A death (or leaving play) ends the life; kills that land
 *    after our death don't count. The records come from records.json (see below) and
 *    are tracked from Profile → World Records.
 *  - Times are taken when the page receives the event. Spawn and kills come down the
 *    same path, so steady network delay cancels; jitter of roughly ±20–50 ms remains.
 *    Ping is saved with each life.
 *
 * Every life / run is saved with an event log (version, map, mode, ticks or times) for a
 * later verification tool. If a game update breaks a hook, that feature is switched off
 * with an "[SS Records]" console warning and everything else keeps working.
 *
 * Controls (rebind them in Settings → the stopwatch tab)
 *   Offline:  Reset Run (Backspace) · Real Start (F6) · Practice Spawn here (F7) ·
 *             PB / Best Segments (F8) · Show / Hide Splits (F9)
 *   Public:   Show / Hide Splits (F9)
 */

(() => {
    'use strict';

    const VERSION = '3.5.0';
    const TAG = '[SS Records]';
    const log = (...a) => console.log(TAG, ...a);
    const warned = new Set();
    // Once per key, so a broken hook doesn't flood the console.
    const warn = (key, ...a) => { if (warned.has(key)) return; warned.add(key); console.warn(TAG, ...a); };

    // Storage keys. The ss-parkour-mod names are kept so settings and PBs carry over.
    const PREF_ENABLED = 'ssoEnabled';
    const PREF_SPLITS = 'ssoShowSplits';
    const PREF_BEST_VIEW = 'ssoBestView';
    const PREF_RESET_KEY = 'ssoResetKey';   // the v2 / v3.0 reset key; migrated into PREF_KEYS
    const PREF_KEYS = 'ssrKeys';            // this client's keybinds: { actionId: {code, label} | null }
    const STORE_PREFIX = 'ssoSplits:';      // parkour PB / golds, per map file
    const REC_PREFIX = 'ssrRecord:';        // public PB / golds, per record id
    const RUNS_PREFIX = 'ssrRuns:';         // recent run logs, per map file / 'public'
    const RUNS_MAX = 100;

    const SETTING_ID = 'ssoOffline';         // v2–3.5's row in the game's Settings → More options (removed now)
    const RESET_ID = 'ssoReset';            // v3.0's row in the game's Keybindings list (removed now)

    // This client's keybinds (Settings → the stopwatch tab). `code` is KeyboardEvent.code or
    // "MOUSE n". `play`: only while playing (mouse captured); the others also work in the
    // menus when bound to an F-key.
    const ACTIONS = [
        { id: 'reset', label: 'Reset Run', def: { code: 'Backspace', label: 'BACKSPACE' }, play: true },
        { id: 'home', label: 'Real Start', def: { code: 'F6', label: 'F6' }, play: true },
        { id: 'practice', label: 'Practice Spawn', def: { code: 'F7', label: 'F7' }, play: true },
        { id: 'bestView', label: 'PB / Best Segments', def: { code: 'F8', label: 'F8' } },
        { id: 'panel', label: 'Show / Hide Splits', def: { code: 'F9', label: 'F9' } },
        { id: 'arm', label: 'Arm Recorder', def: { code: 'F4', label: 'F4' } },
    ];

    const TICK_MS = 1000 / 30;            // engine physics step
    const EGG = { half: 0.25, height: 0.6 }; // egg hitbox: 0.5 wide, 0.6 tall, from the feet
    const CAMERA_ABOVE_FEET = 0.32;       // play_offline's y is the editor camera: feet = y − 0.32
    const SPAWN_LIFT = 0.05;              // spawn a little above the floor
    const MAX_ROWS = 10;                  // panel rows shown at once (the last split always shows)

    // Split routes, keyed by map filename. Each split ends when the egg crosses its
    // zone: { plane: [axis, at] } – feet pass `at` going +axis (0=x, 1=y, 2=z) – or
    // { cell: [x, y, z] } – any part of the egg touches that block. The last
    // segment ends at the finish. `face` is the spawn yaw (0 = facing −z, π/2 = −x).
    // Maps without a route get one "Finish" segment and face −z.
    const ROUTES = {
        // Parkour - Easy: nine lanes along x, separated by blue walls at
        // z = 3, 8, 12, 16, 20, 24, 28, 32; a split is the far face of each wall.
        // Both spawns are at x = 16 and the course starts west, up the stairs at x = 12–13.
        parkour1: {
            face: Math.PI / 2,
            splits: [
                ['Blocks', { plane: [2, 4] }], ['Boxes', { plane: [2, 9] }],
                ['Invis', { plane: [2, 13] }], ['Bouncers', { plane: [2, 17] }],
                ['Walls', { plane: [2, 21] }], ['Ladders', { plane: [2, 25] }],
                ['Crates', { plane: [2, 29] }], ['Triple', { plane: [2, 33] }],
            ],
            last: 'End',
        },
        // Parkour - Medium: a tower with floor slabs at y = 4, 9, 12, 18, 22, 27; a
        // split is getting up onto the next slab. Spawns face the x = 6–7 corridor
        // (a wall at x = 5 blocks the other way).
        parkour2: {
            face: 0,
            splits: [
                ['Lucky Block', { plane: [1, 5] }], ['Aztec', { plane: [1, 10] }],
                ['Castle', { plane: [1, 13] }], ['Boxes', { plane: [1, 19] }],
                ['Crates', { plane: [1, 23] }], ['Ladders', { plane: [1, 28] }],
            ],
            last: 'End',
        },
        // Parkour - Hard: splits at the two Blue Wizard coins (scavenger.coin) on the
        // ground; the finish is the tetris-ringed tube above the pad at (6, 6, 7).
        // Spawns face the crate staircase (−z).
        parkour3: {
            face: 0,
            splits: [['no-clip', { cell: [3, 3, 0] }], ['Neo', { cell: [7, 3, 6] }]],
            last: 'shroom',
        },
    };

    // World records (Profile → World Records), which are also the records the public panel
    // can track. The list is records.json in this repo, fetched at startup and cached, so a
    // new record only needs that file edited; BUILTIN_RECORDS is the fallback copy.
    // Each record has `metric` = how it's measured (see KINDS), and `value` (the world
    // record: ms for times, else a count), `holder`, `version` (null = N/A).
    //   killstreak     { kills, weapons?, modes? }  fastest N kills in one life
    //   highestStreak  { weapons?, modes?, condition? } most kills in one life
    //   parkour        { map }            fastest offline completion
    //   parkourAvg     { map, runs }      average of `runs` completions
    //   ctsScore, powerup { powerup }, oneShot
    //   weapons: "noSecondary" | "secondaryOnly" | [damage types] (0 Egg47, 1 Scrambler,
    //            2 Free Ranger, 3 Pistol, 4 RPEGG, 5 Whipper, 6 Crackshot, 7 Trihard,
    //            8 Grenade, 9 Melee); modes: gameType numbers (0 FFA, 1 Teams, 2 CTS, 3 KOTC)
    const RECORDS_URL = 'https://raw.githubusercontent.com/novaa1351/ss-records-client/main/records.json';
    const PREF_WR = 'ssrWR';                // cached records.json
    const PREF_TRACKED = 'ssrTracked';      // ids of the records shown on the public panel
    const BUILTIN_RECORDS = {
        "format": 2,
        "updated": "2026-12-11",
        "source": "Shell Shockers Wiki records department",
        "records": [
            {
                "id": "ks5",
                "category": "Fastest Killstreak Records",
                "name": "Fastest 5 Killstreak",
                "metric": {
                    "kind": "killstreak",
                    "kills": 5
                },
                "value": 7016,
                "holder": "aim.b",
                "version": "1.0.29"
            },
            {
                "id": "ks10",
                "category": "Fastest Killstreak Records",
                "name": "Fastest 10 Killstreak",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10
                },
                "value": 31880,
                "holder": "<@1122726845171896360>",
                "version": "0.45.9"
            },
            {
                "id": "ks20",
                "category": "Fastest Killstreak Records",
                "name": "Fastest 20 Killstreak",
                "metric": {
                    "kind": "killstreak",
                    "kills": 20
                },
                "value": 73160,
                "holder": "Nova",
                "version": "0.43.4"
            },
            {
                "id": "ks50",
                "category": "Fastest Killstreak Records",
                "name": "Fastest 50 Killstreak",
                "metric": {
                    "kind": "killstreak",
                    "kills": 50
                },
                "value": 350010,
                "holder": "ZRAEL",
                "version": "1.0.28"
            },
            {
                "id": "ks100",
                "category": "Fastest Killstreak Records",
                "name": "Fastest 100 Killstreak",
                "metric": {
                    "kind": "killstreak",
                    "kills": 100
                },
                "value": 1073000,
                "holder": "<@1088477952108396725>",
                "version": "0.45.15"
            },
            {
                "id": "ks5-nosec",
                "category": "Fastest Killstreaks Without Secondaries",
                "name": "Fastest 5 Killstreak Without Secondaries",
                "label": "5 KS No Secondary",
                "metric": {
                    "kind": "killstreak",
                    "kills": 5,
                    "weapons": "noSecondary"
                },
                "value": 8230,
                "holder": "Nova",
                "version": "0.43.4"
            },
            {
                "id": "ks10-nosec",
                "category": "Fastest Killstreaks Without Secondaries",
                "name": "Fastest 10 Killstreak Without Secondaries",
                "label": "10 KS No Secondary",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": "noSecondary"
                },
                "value": 37270,
                "holder": "<@482559006225989652>",
                "version": "0.45.9"
            },
            {
                "id": "ks20-nosec",
                "category": "Fastest Killstreaks Without Secondaries",
                "name": "Fastest 20 Killstreak Without Secondaries",
                "label": "20 KS No Secondary",
                "metric": {
                    "kind": "killstreak",
                    "kills": 20,
                    "weapons": "noSecondary"
                },
                "value": 127498,
                "holder": "aim.b",
                "version": "1.0.13"
            },
            {
                "id": "ks50-nosec",
                "category": "Fastest Killstreaks Without Secondaries",
                "name": "Fastest 50 Killstreak Without Secondaries",
                "label": "50 KS No Secondary",
                "metric": {
                    "kind": "killstreak",
                    "kills": 50,
                    "weapons": "noSecondary"
                },
                "value": 576030,
                "holder": "Foroe",
                "version": "1.0.13"
            },
            {
                "id": "ks100-nosec",
                "category": "Fastest Killstreaks Without Secondaries",
                "name": "Fastest 100 Killstreak Without Secondaries",
                "label": "100 KS No Secondary",
                "metric": {
                    "kind": "killstreak",
                    "kills": 100,
                    "weapons": "noSecondary"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks5-sec",
                "category": "Fastest Killstreaks With Only Secondaries",
                "name": "Fastest 5 Killstreak With Only Secondaries",
                "label": "5 KS Secondary Only",
                "metric": {
                    "kind": "killstreak",
                    "kills": 5,
                    "weapons": "secondaryOnly"
                },
                "value": 20295,
                "holder": "godric",
                "version": "1.0.13"
            },
            {
                "id": "ks10-sec",
                "category": "Fastest Killstreaks With Only Secondaries",
                "name": "Fastest 10 Killstreak With Only Secondaries",
                "label": "10 KS Secondary Only",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": "secondaryOnly"
                },
                "value": 75150,
                "holder": "Foroe",
                "version": "1.0.25"
            },
            {
                "id": "ks20-sec",
                "category": "Fastest Killstreaks With Only Secondaries",
                "name": "Fastest 20 Killstreak With Only Secondaries",
                "label": "20 KS Secondary Only",
                "metric": {
                    "kind": "killstreak",
                    "kills": 20,
                    "weapons": "secondaryOnly"
                },
                "value": 267000,
                "holder": "Mafe",
                "version": "1.0.25"
            },
            {
                "id": "ks50-sec",
                "category": "Fastest Killstreaks With Only Secondaries",
                "name": "Fastest 50 Killstreak With Only Secondaries",
                "label": "50 KS Secondary Only",
                "metric": {
                    "kind": "killstreak",
                    "kills": 50,
                    "weapons": "secondaryOnly"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks100-sec",
                "category": "Fastest Killstreaks With Only Secondaries",
                "name": "Fastest 100 Killstreak With Only Secondaries",
                "label": "100 KS Secondary Only",
                "metric": {
                    "kind": "killstreak",
                    "kills": 100,
                    "weapons": "secondaryOnly"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-egg47",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Egg47 Only",
                "label": "10 KS Egg47",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        0
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-scrambler",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Scrambler Only",
                "label": "10 KS Scrambler",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        1
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-ranger",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Free Ranger Only",
                "label": "10 KS Free Ranger",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        2
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-rpegg",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak RPEGG Only",
                "label": "10 KS RPEGG",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        4
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-whipper",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Whipper Only",
                "label": "10 KS Whipper",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        5
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-crackshot",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Crackshot Only",
                "label": "10 KS Crackshot",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        6
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-trihard",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Trihard Only",
                "label": "10 KS Trihard",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        7
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-pistol",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Pistol Only",
                "label": "10 KS Pistol",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        3
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-grenade",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Grenade Only",
                "label": "10 KS Grenade",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        8
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "ks10-melee",
                "category": "Fastest Weapon Exclusive Killstreaks",
                "name": "10 Killstreak Melee Only",
                "label": "10 KS Melee",
                "metric": {
                    "kind": "killstreak",
                    "kills": 10,
                    "weapons": [
                        9
                    ]
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "hks",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak",
                "label": "Highest KS",
                "metric": {
                    "kind": "highestStreak"
                },
                "value": 209,
                "holder": "<@1088477952108396725>",
                "version": "0.45.14"
            },
            {
                "id": "hks-nosec",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak Without Secondaries",
                "label": "Highest KS No Secondary",
                "metric": {
                    "kind": "highestStreak",
                    "weapons": "noSecondary"
                },
                "value": 63,
                "holder": "Mafe",
                "version": "1.0.21"
            },
            {
                "id": "hks-sec",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak With Only Secondaries",
                "label": "Highest KS Secondary Only",
                "metric": {
                    "kind": "highestStreak",
                    "weapons": "secondaryOnly"
                },
                "value": 62,
                "holder": "Nova",
                "version": "0.28.5"
            },
            {
                "id": "hks-ffa",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak In FFA",
                "label": "Highest KS FFA",
                "metric": {
                    "kind": "highestStreak",
                    "modes": [
                        0
                    ]
                },
                "value": 136,
                "holder": "Golden Paradise",
                "version": "0.1.2"
            },
            {
                "id": "hks-teams",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak In Teams",
                "label": "Highest KS Teams",
                "metric": {
                    "kind": "highestStreak",
                    "modes": [
                        1
                    ]
                },
                "value": 54,
                "holder": "Foroe",
                "version": "1.0.13"
            },
            {
                "id": "hks-cts",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak In CTS",
                "label": "Highest KS CTS",
                "metric": {
                    "kind": "highestStreak",
                    "modes": [
                        2
                    ]
                },
                "value": 209,
                "holder": "<@1088477952108396725>",
                "version": "0.45.14"
            },
            {
                "id": "hks-kotc",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak In KOTC",
                "label": "Highest KS KOTC",
                "metric": {
                    "kind": "highestStreak",
                    "modes": [
                        3
                    ]
                },
                "value": 71,
                "holder": "Foroe",
                "version": "1.0.13"
            },
            {
                "id": "hks-still",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak Without Moving",
                "label": "Highest KS No Moving",
                "metric": {
                    "kind": "highestStreak",
                    "condition": "noMove"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "hks-spatula",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak With the Spatula",
                "label": "Highest KS Spatula",
                "metric": {
                    "kind": "highestStreak",
                    "condition": "spatula"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "hks-nodmg",
                "category": "Highest Killstreak Records",
                "name": "Highest Killstreak Without Taking Damage",
                "label": "Highest KS No Damage",
                "metric": {
                    "kind": "highestStreak",
                    "condition": "noDamage"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-easy",
                "category": "Parkour Records",
                "name": "Fastest time to complete Parkour - Easy map",
                "label": "Parkour Easy",
                "metric": {
                    "kind": "parkour",
                    "map": "parkour1"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-medium",
                "category": "Parkour Records",
                "name": "Fastest time to complete Parkour - Medium map",
                "label": "Parkour Medium",
                "metric": {
                    "kind": "parkour",
                    "map": "parkour2"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-hard",
                "category": "Parkour Records",
                "name": "Fastest time to complete Parkour - Hard map",
                "label": "Parkour Hard",
                "metric": {
                    "kind": "parkour",
                    "map": "parkour3"
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-easy-avg3",
                "category": "Parkour Records",
                "name": "Parkour Easy 3 Completions Average",
                "label": "Parkour Easy Avg of 3",
                "metric": {
                    "kind": "parkourAvg",
                    "map": "parkour1",
                    "runs": 3
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-medium-avg3",
                "category": "Parkour Records",
                "name": "Parkour Medium 3 Completions Average",
                "label": "Parkour Medium Avg of 3",
                "metric": {
                    "kind": "parkourAvg",
                    "map": "parkour2",
                    "runs": 3
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "pk-hard-avg3",
                "category": "Parkour Records",
                "name": "Parkour Hard 3 Completions Average",
                "label": "Parkour Hard Avg of 3",
                "metric": {
                    "kind": "parkourAvg",
                    "map": "parkour3",
                    "runs": 3
                },
                "value": null,
                "holder": null,
                "version": null
            },
            {
                "id": "cts-score",
                "category": "Other Records",
                "name": "Highest CTS Score",
                "label": "CTS Score",
                "metric": {
                    "kind": "ctsScore"
                },
                "value": 1527,
                "holder": "Sharkbucks",
                "version": "0.42.7"
            },
            {
                "id": "pu-eggbreaker",
                "category": "Other Records",
                "name": "Longest Eggbreaker Power Up Streak",
                "label": "Eggbreaker",
                "metric": {
                    "kind": "powerup",
                    "powerup": "eggBreaker"
                },
                "value": 81910,
                "holder": "Nova",
                "version": "1.0.13"
            },
            {
                "id": "pu-mini",
                "category": "Other Records",
                "name": "Longest Mini Egg Power Up Streak",
                "label": "Mini Egg",
                "metric": {
                    "kind": "powerup",
                    "powerup": "miniEgg"
                },
                "value": 42006,
                "holder": "bzzt",
                "version": "1.1"
            },
            {
                "id": "oneshot",
                "category": "Other Records",
                "name": "Highest Amount Of Kills In One Shot",
                "label": "Kills In One Shot",
                "metric": {
                    "kind": "oneShot"
                },
                "value": 6,
                "holder": "PismoPablo",
                "version": null
            }
        ]
    };

    // Where a public-lobby timestamp comes from. Swappable: one entry per source.
    const CLOCKS = {
        receipt: { id: 'receipt', now: () => performance.now() },   // the page receives the worker's frame message
    };
    const clock = CLOCKS.receipt;

    const PANEL_CSS = `
        /* LiveSplit-style splits panel. Hidden while the pause menu is open. */
        #ssoSplits {
            position: fixed; left: 15px; top: 52px; width: 270px; z-index: 50;
            background: linear-gradient(#2b2b2b, #0d0d0d); color: #fff;
            font: 600 15px/1.25 Nunito, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums;
            border-radius: 6px; overflow: hidden; box-shadow: 0 2px 10px rgba(0,0,0,.45);
            pointer-events: none; user-select: none;
        }
        #ssoSplits .sso-head { display: flex; justify-content: space-between; gap: 8px; padding: 6px 10px; background: #1a1a1a; font-size: 14px; }
        #ssoSplits .sso-title { font-weight: 800; }
        #ssoSplits .sso-att { color: #aaa; white-space: nowrap; }
        #ssoSplits .sso-mode { color: #d8af1f; font-size: 11px; letter-spacing: .04em; }
        #ssoSplits .sso-practice { padding: 3px 10px; background: #5a3d00; color: #ffd27a; font-size: 12px; }
        #ssoSplits .sso-row { display: grid; grid-template-columns: minmax(0, 1fr) 72px 80px; padding: 3px 10px; border-top: 1px solid #1f1f1f; }
        #ssoSplits .sso-n { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: var(--ssr-title-size, 13.5px); }
        /* Public panel: record names are long, so show them in full: a wider panel, a
           smaller font, wrapping onto a second line if needed, and the vs-PB column only
           as wide as what's in it. */
        #ssoSplits.sso-public { width: 320px; }
        #ssoSplits.sso-public .sso-row { grid-template-columns: minmax(0, 1fr) auto 70px; column-gap: 8px; align-items: center; }
        #ssoSplits.sso-public .sso-n { white-space: normal; overflow: visible; text-overflow: clip; font-size: var(--ssr-title-size, 13.5px); line-height: 1.15; }
        #ssoSplits .sso-gap { border-top: 2px solid #555; }
        #ssoSplits .sso-cur { background: linear-gradient(#3373f4, #153574); }
        #ssoSplits .sso-d, #ssoSplits .sso-t { text-align: right; }
        #ssoSplits .ahead-gain { color: #00cc36; }
        #ssoSplits .ahead-lose { color: #52cc73; }
        #ssoSplits .behind-gain { color: #cc5c52; }
        #ssoSplits .behind-lose { color: #cc1200; }
        #ssoSplits .gold { color: #d8af1f; }
        #ssoSplits .sso-timer { display: flex; justify-content: space-between; align-items: baseline; padding: 2px 10px; font: 800 30px/1.15 Nunito, "Segoe UI", sans-serif; border-top: 1px solid #333; }
        #ssoSplits .sso-kills { font-size: 14px; font-weight: 600; color: #aaa; }
        #ssoSplits .sso-pb { color: #999; }
        #ssoSplits .sso-timer.sso-ended { color: #aaa; }
        #ssoSplits .sso-timer.sso-finished { color: #5dff7a; }
        #ssoSplits .sso-foot { display: flex; justify-content: space-between; padding: 3px 10px; border-top: 1px solid #333; font-size: 14px; }
        #ssoSplits .sso-small { font-size: 11px; color: #888; }
        #ssoSplits .sso-reset { pointer-events: auto; cursor: pointer; text-decoration: underline; }
        body:has(.is-paused) #ssoSplits { display: none !important; }
    `;
    const OFFLINE_CSS = `
        /* Timer replaces the best-streak counter. */
        #shellStreakContainer > :not(#ssoTimer) { display: none !important; }
        #ssoTimer { font-variant-numeric: tabular-nums; letter-spacing: .02em; white-space: nowrap; }
        #ssoTimer.sso-finished { color: #5dff7a !important; }
        /* Meaningless offline: team scores, and Chick'n Winner. */
        #teamScores, #chw-home, #chw-game-screen { display: none !important; }
        /* The splits panel takes the leaderboard's place (kept in the layout, just invisible). */
        #playerList { visibility: hidden !important; }
    `;

    const params = new URLSearchParams(location.search);
    const IS_OFFLINE_PAGE = params.has('testMap') && params.has('sso');

    // ------------------------------------------------------------------ helpers

    const pref = (k, def) => {
        try { const v = localStorage.getItem(k); return v === null ? def : v === '1'; } catch { return def; }
    };
    const setPref = (k, v) => { try { localStorage.setItem(k, v ? '1' : '0'); } catch {} };
    const loadJSON = (k, def) => { try { const v = JSON.parse(localStorage.getItem(k)); return v === null ? def : v; } catch { return def; } };
    const saveJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { warn('save:' + k, `could not save ${k}`, e); } };
    const round1 = x => Math.round(x * 10) / 10;

    // ----------------------------------------------------------------- records

    // How each kind of record is shown and compared: unit, and whether more is better.
    const KINDS = {
        killstreak: { unit: 'time', more: false },
        highestStreak: { unit: 'streak', more: true },
        parkour: { unit: 'time', more: false },
        parkourAvg: { unit: 'time', more: false },
        ctsScore: { unit: 'score', more: true },
        powerup: { unit: 'time', more: true },
        oneShot: { unit: 'score', more: true },
    };
    const UNIT_LABEL = { time: 'Time', streak: 'Streak', score: 'Score' };
    // Kill weapons by damage type (killed event `victimDmgType`): 0 Egg47, 1 Scrambler,
    // 2 Free Ranger, 3 Pistol, 4 RPEGG, 5 Whipper, 6 Crackshot, 7 Trihard, 8 Grenade, 9 Melee.
    // "Secondaries" (records department rule): pistol, grenades and melee.
    const SECONDARIES = [3, 8, 9];
    const PISTOL_SLOT = 1;                            // hud.slot: 0 primary, 1 secondary (pistol)
    const POWERUP_BITS = { eggBreaker: 2, miniEgg: 32 };   // hud.streaks bits (32 = the shrink power-up)
    const CONDITIONS = ['noMove', 'spatula', 'noDamage'];
    function weaponAllowed(rule, dmg) {
        if (rule === 'any') return true;
        if (rule === 'noSecondary') return !SECONDARIES.includes(dmg);
        if (rule === 'secondaryOnly') return SECONDARIES.includes(dmg);
        return Array.isArray(rule) && rule.includes(dmg);
    }
    // How a record is followed: 'track' (public panel, Track box), 'offline' (the parkour
    // timer; no Track box), 'video' (verified from video only; not measured), 'soon'.
    function trackMode(d) {
        if (d.kind === 'killstreak' && d.weapons) return 'track';
        if (d.kind === 'highestStreak' && d.weapons && (!d.condition || CONDITIONS.includes(d.condition))) return 'track';
        if (d.kind === 'powerup' && d.powerup in POWERUP_BITS) return 'track';
        if (d.kind === 'parkour' || d.kind === 'parkourAvg') return 'offline';
        if (d.kind === 'ctsScore' || d.kind === 'oneShot') return 'video';
        return 'soon';
    }
    const canTrack = d => trackMode(d) === 'track';

    // records.json → a checked list of record definitions (bad entries are skipped; a kind
    // this version doesn't know is still listed, just not tracked). Reads format 1 too.
    function normalizeRecords(json) {
        if (!json || typeof json !== 'object' || !Array.isArray(json.records)) return null;
        const str = (v, n) => typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null;
        const num = v => typeof v === 'number' && isFinite(v) && v >= 0 ? v : null;
        const ints = (v, max) => Array.isArray(v) ? v.filter(x => Number.isInteger(x) && x >= 0 && x <= max) : null;
        const out = [], seen = new Set();
        for (const r of json.records) {
            if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !/^[\w-]{1,40}$/.test(r.id) || seen.has(r.id)) continue;
            let m = r.metric && typeof r.metric === 'object' ? r.metric : null, value = num(r.value);
            if (!m && r.type === 'killstreak') { m = { kind: 'killstreak', kills: r.kills, modes: r.modes }; value = num(r.time); }      // format 1
            if (!m && r.type === 'highest') { m = { kind: 'highestStreak', modes: r.modes }; value = num(r.streak); }
            const kind = m && typeof m.kind === 'string' ? m.kind : null;
            if (!kind) continue;
            const kills = Number(m.kills);
            if (kind === 'killstreak' && !(Number.isInteger(kills) && kills >= 1 && kills <= 1000)) continue;
            const known = KINDS[kind];
            const weapons = m.weapons === 'noSecondary' || m.weapons === 'secondaryOnly' ? m.weapons
                : Array.isArray(m.weapons) ? ints(m.weapons, 10) : 'any';
            seen.add(r.id);
            const name = str(r.name, 90) || r.id;
            out.push({
                id: r.id, name, kind,
                label: str(r.label, 30) || (kind === 'killstreak' && weapons === 'any' ? `${kills} Killstreak` : name),
                category: str(r.category, 80) || 'Records',
                kills: kind === 'killstreak' ? kills : null,
                weapons: weapons && (weapons === 'any' || typeof weapons === 'string' || weapons.length) ? weapons : null,
                modes: ints(m.modes, 20),
                condition: str(m.condition, 30),
                map: str(m.map, 40),
                runs: Number.isInteger(m.runs) && m.runs >= 1 && m.runs <= 20 ? m.runs : null,
                powerup: str(m.powerup, 30),
                unit: known ? known.unit : (UNIT_LABEL[r.unit] ? r.unit : 'score'),
                more: known ? known.more : r.more === true,
                value,
                holder: str(r.holder, 80),
                version: str(r.version, 24),
            });
        }
        return out.length ? out : null;
    }

    // Newer list wins: later `updated`, then higher `format`.
    const newerOrSame = (a, b) => !b || String(a.updated || '') > String(b.updated || '') ||
        (String(a.updated || '') === String(b.updated || '') && (a.format || 1) >= (b.format || 1));

    const records = {
        defs: null, updated: '', source: '', json: null,
        listeners: [],
        use(json, save) {
            const defs = normalizeRecords(json);
            if (!defs) return false;
            this.defs = defs;
            this.json = json;
            this.updated = typeof json.updated === 'string' ? json.updated.slice(0, 24) : '';
            this.source = typeof json.source === 'string' ? json.source.slice(0, 80) : '';
            if (save) saveJSON(PREF_WR, json);
            for (const f of this.listeners) { try { f(); } catch (e) { warn('records-listener', e); } }
            return true;
        },
        fetch() {
            if (typeof fetch !== 'function') return;
            fetch(RECORDS_URL, { cache: 'no-cache' })
                .then(r => (r.ok ? r.json() : null))
                .then(json => {
                    if (!json || !newerOrSame(json, this.json)) return;   // never step back to an older list
                    if (!this.use(json, true)) warn('records-bad', 'records.json not understood – keeping the saved list');
                })
                .catch(() => {});   // offline: the cached or built-in list stays
        },
    };
    {
        const cached = loadJSON(PREF_WR, null);
        if (!(cached && newerOrSame(cached, BUILTIN_RECORDS) && records.use(cached, false))) records.use(BUILTIN_RECORDS, false);
    }

    // Which records the public panel shows (Profile → World Records → Track).
    let trackedCache = null;
    const trackedIds = () => trackedCache ??= (a => (Array.isArray(a) ? a.filter(x => typeof x === 'string') : []))(loadJSON(PREF_TRACKED, []));
    function setTracked(id, on) {
        const now = trackedIds().filter(x => x !== id);
        if (on) now.push(id);
        trackedCache = now;
        saveJSON(PREF_TRACKED, now);
    }
    window.addEventListener('storage', e => { if (e.key === PREF_TRACKED) trackedCache = null; });

    // Parkour "N completions in a row" averages, per map: { best: ms }.
    const avgKey = (runs, map) => `ssrAvg${runs}:${map}`;

    // Your PB for a record, from what's saved (null = none yet / not measured).
    function pbFor(def) {
        if (def.kind === 'parkour') {
            const st = def.map ? loadJSON(STORE_PREFIX + def.map, null) : null;
            const t = st && Array.isArray(st.pb) ? st.pb[st.pb.length - 1] : null;
            return typeof t === 'number' ? t : null;
        }
        if (def.kind === 'parkourAvg') {
            const st = def.map && def.runs ? loadJSON(avgKey(def.runs, def.map), null) : null;
            return st && typeof st.best === 'number' ? st.best : null;
        }
        const st = loadJSON(REC_PREFIX + def.id, null);
        if (!st) return null;
        if (def.kind === 'highestStreak' || def.kind === 'powerup') return typeof st.best === 'number' ? st.best : null;
        if (def.kind === 'killstreak') return Array.isArray(st.pb) && typeof st.pb[0] === 'number' ? st.pb[0] : null;
        return null;
    }

    const whenReady = (test, cb, every = 100) => {
        const t = setInterval(() => { let ok = false; try { ok = test(); } catch {} if (ok) { clearInterval(t); cb(); } }, every);
    };

    const addStyle = (id, css) => {
        if (document.getElementById(id)) return;
        const s = document.createElement('style');
        s.id = id;
        s.textContent = css;
        (document.head || document.documentElement).appendChild(s);
    };

    let toastEl = null, toastTimer = 0;
    function toast(msg) {
        if (!document.body) return;
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.style.cssText = 'position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483647;' +
                'background:rgba(0,0,0,.75);color:#fff;font:600 14px/1.3 sans-serif;padding:6px 12px;border-radius:6px;' +
                'pointer-events:none;transition:opacity .2s';
            document.body.appendChild(toastEl);
        }
        toastEl.textContent = msg;
        toastEl.style.opacity = '1';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 1800);
    }

    function fmtTime(ms) {
        const total = Math.round(ms);
        const m = Math.floor(total / 60000), s = Math.floor(total / 1000) % 60, milli = total % 1000;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
    }
    function fmtSplit(ms) {
        const total = Math.round(ms);
        const m = Math.floor(total / 60000), s = Math.floor(total / 1000) % 60, milli = String(total % 1000).padStart(3, '0');
        return m ? `${m}:${String(s).padStart(2, '0')}.${milli}` : `${s}.${milli}`;
    }
    const fmtDelta = ms => (ms < 0 ? '−' : '+') + fmtSplit(Math.abs(ms));
    // The records department's style: "7s 16ms", "1m 13s 160ms", "17m 53s".
    function fmtLong(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return '-';
        const t = Math.round(ms);
        const h = Math.floor(t / 3600000), m = Math.floor(t / 60000) % 60, sec = Math.floor(t / 1000) % 60, x = t % 1000;
        const parts = [];
        if (h) parts.push(h + 'h');
        if (h || m) parts.push(m + 'm');
        parts.push(sec + 's');
        if (x) parts.push(x + 'ms');
        return parts.join(' ');
    }
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

    // Keeps the last RUNS_MAX run logs under one key.
    function appendRun(key, entry) {
        const list = loadJSON(RUNS_PREFIX + key, []);
        list.push(entry);
        if (list.length > RUNS_MAX) list.splice(0, list.length - RUNS_MAX);
        saveJSON(RUNS_PREFIX + key, list);
    }

    // ---------------------------------------------------------------- keybinds

    const defaultBinds = () => Object.fromEntries(ACTIONS.map(a => [a.id, { ...a.def }]));

    // The saved binds (read fresh each time, so another tab's change applies at once).
    // A missing action gets its default; v3.0's reset key carries over.
    function savedBinds() {
        const saved = loadJSON(PREF_KEYS, null);
        const b = defaultBinds();
        if (saved && typeof saved === 'object') {
            for (const a of ACTIONS) if (a.id in saved) b[a.id] = saved[a.id];
        } else {
            const old = loadJSON(PREF_RESET_KEY, undefined);
            if (old !== undefined) b.reset = old;
        }
        return b;
    }
    const saveBinds = b => saveJSON(PREF_KEYS, b);
    const bindLabel = id => { const b = savedBinds()[id]; return b ? b.label : 'unbound'; };

    // The action bound to `code` ("KeyR", "F7", "MOUSE 4" …), if any may fire now.
    function actionFor(code) {
        const b = savedBinds();
        const a = ACTIONS.find(x => b[x.id] && b[x.id].code === code);
        if (!a || typing()) return null;
        if (document.pointerLockElement) return a.id;
        return !a.play && /^F\d+$/.test(code) ? a.id : null;
    }

    // A key belongs to one action, like in the game's own binder: binding it here takes it
    // away from our other actions and from the game's keyboard binds (`gameList`).
    function assignBind(draft, gameList, id, value) {
        if (value) {
            for (const a of ACTIONS) if (a.id !== id && draft[a.id] && draft[a.id].code === value.code) draft[a.id] = null;
            for (const e of gameList || []) if (e.value && e.value.code === value.code) e.value = null;
        }
        draft[id] = value;
    }
    // …and a key the game binds afterwards is taken from us. Returns whether anything changed.
    function dropGameConflicts(draft, gameList) {
        let changed = false;
        for (const a of ACTIONS) {
            const v = draft[a.id];
            if (v && (gameList || []).some(e => e.value && e.value.code === v.code)) { draft[a.id] = null; changed = true; }
        }
        return changed;
    }

    const typing = () => {
        const ae = document.activeElement;
        return !!ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
    };

    // ------------------------------------------------------------ splits model

    function emptyStore(names) {
        return { names, attempts: 0, completed: 0, pb: null, best: names.map(() => null) };
    }

    // A changed set of segment names starts a fresh record rather than comparing
    // against the wrong splits.
    // `loose`: only the number of segments has to match (a record keeps its PB when its
    // name is reworded).
    function loadStore(key, names, loose = false) {
        const st = loadJSON(key, null);
        if (st && Array.isArray(st.names) && (loose ? st.names.length === names.length : JSON.stringify(st.names) === JSON.stringify(names))) {
            st.names = names;
            return st;
        }
        return emptyStore(names);
    }

    // PB, best segments and attempts for one set of splits, plus the run in progress.
    // Split times are ms from the run's start; null = skipped.
    class SplitSet {
        constructor(key, names, loose = false) {
            this.key = key;
            this.names = names;
            this.store = loadStore(key, names, loose);
            this.run = null;
        }
        save() { saveJSON(this.key, this.store); }

        start(practice = false, extra = {}) {
            this.run = { state: 'running', time: 0, splits: [], segs: [], prevBest: [], golds: {}, practice, ...extra };
            if (!practice) { this.store.attempts++; this.save(); }
            return this.run;
        }

        // Marks splits before `n` as skipped.
        skipTo(n) {
            while (this.run.splits.length < n) this.run.splits.push(null);
        }

        // Records the next split. A best segment ("gold") is saved at once.
        split(time) {
            const r = this.run, st = this.store, i = r.splits.length;
            const prev = i === 0 ? 0 : r.splits[i - 1];
            r.splits.push(time);
            const seg = prev === null ? null : time - prev;
            r.segs[i] = seg;
            r.prevBest[i] = st.best[i];
            if (r.practice || seg === null) return;   // segment not comparable
            if (st.best[i] === null || seg < st.best[i]) {
                st.best[i] = seg;
                r.golds[i] = true;
                this.save();
            }
        }

        // The final split. Returns { practice } or { pb, old } (old = previous PB time or null).
        finish(time) {
            const r = this.run, st = this.store;
            r.time = time;
            this.skipTo(this.names.length - 1);
            this.split(time);
            r.state = 'finished';
            if (r.practice) return { practice: true };
            st.completed++;
            const old = st.pb ? st.pb[st.pb.length - 1] : null;
            const pb = old === null || time < old;
            if (pb) st.pb = r.splits.slice();
            this.save();
            return { pb, old };
        }

        // The run stops but stays on the panel (public: the life ended).
        stop() { if (this.run && this.run.state === 'running') this.run.state = 'stopped'; }
        // The run is thrown away (parkour: reset / Esc).
        abandon() { if (this.run && this.run.state !== 'finished') this.run = null; }
        reset() { this.store = emptyStore(this.names); this.save(); }
    }

    // ------------------------------------------------------------------- panel

    // Which rows to draw when there are more than MAX_ROWS: a window around `focus`
    // (the current split, or where the run got to) with one row of lookahead, plus the
    // last split, always.
    function visibleRows(n, focus) {
        const all = [...Array(n).keys()];
        if (n <= MAX_ROWS) return all;
        const body = MAX_ROWS - 1;
        const start = Math.min(Math.max(focus - (body - 2), 0), n - 1 - body);
        return [...all.slice(start, start + body), n - 1];
    }

    // LiveSplit-style panel: segment | delta vs PB (or best segment) | split time.
    // p: { sp: SplitSet, title, place(el), hint, practice, timer, onReset, resetLabel,
    //      extra: [{ label, value, cls?, title? }] (more footer lines) }
    function renderPanel(p) {
        if (!document.body) return;
        addStyle('ssoPanelStyle', PANEL_CSS);
        let el = document.getElementById('ssoSplits');
        if (!el) {
            el = document.createElement('div');
            el.id = 'ssoSplits';
            el.addEventListener('click', e => {
                if (e.target.classList.contains('sso-reset') && el._onReset) el._onReset();
            });
            document.body.appendChild(el);
        }
        el._onReset = p.onReset;
        el.classList.toggle('sso-public', false);
        if (el.style.setProperty) el.style.setProperty('--ssr-title-size', uiSettings().titleSize + 'px');
        el.style.display = pref(PREF_SPLITS, true) ? '' : 'none';
        if (el.style.display) return;
        try { p.place(el); } catch {}

        const sp = p.sp, r = sp.run, st = sp.store, names = sp.names, pb = st.pb;
        const cur = r && r.state === 'running' ? r.splits.length : -1;
        const bestView = pref(PREF_BEST_VIEW, false);
        const live = r ? r.time : 0;
        let rows = '', prevIdx = -1;
        const focus = cur >= 0 ? cur : r ? Math.min(r.splits.length, names.length - 1) : 0;
        for (const i of visibleRows(names.length, focus)) {
            let delta = '', time = '', cls = '';
            const done = r && i < r.splits.length;
            if (bestView) {
                // Segment durations: this run's where done, otherwise your best.
                if (done) {
                    const seg = r.segs[i], was = r.prevBest[i];
                    time = seg === null || seg === undefined ? '-' : fmtSplit(seg);
                    if (seg !== null && seg !== undefined && was !== null && was !== undefined) {
                        delta = fmtDelta(seg - was);
                        cls = seg < was ? 'gold' : 'behind-lose';
                    }
                    if (r.golds[i]) cls = 'gold';
                } else {
                    time = st.best[i] !== null ? fmtSplit(st.best[i]) : '-';
                    const start = i === 0 ? 0 : r && r.splits[i - 1];
                    if (i === cur && st.best[i] !== null && start !== null && start !== undefined && live - start > st.best[i]) {
                        delta = fmtDelta(live - start - st.best[i]);
                        cls = 'behind-lose';
                    }
                }
            } else if (done) {
                const t = r.splits[i];
                time = t === null ? '-' : fmtSplit(t);
                if (t !== null && pb && pb[i] !== null) {
                    const d = t - pb[i];
                    const prevD = i > 0 && r.splits[i - 1] !== null && pb[i - 1] !== null ? r.splits[i - 1] - pb[i - 1] : 0;
                    const gaining = d < prevD;
                    cls = d < 0 ? (gaining ? 'ahead-gain' : 'ahead-lose') : (gaining ? 'behind-gain' : 'behind-lose');
                    delta = fmtDelta(d);
                }
                if (r.golds[i]) cls = 'gold';
            } else {
                time = pb && pb[i] !== null ? fmtSplit(pb[i]) : '-';
                // Live delta once the current segment is slower than the PB split.
                if (i === cur && pb && pb[i] !== null && live > pb[i]) {
                    delta = fmtDelta(live - pb[i]);
                    cls = 'behind-lose';
                }
            }
            const gap = prevIdx >= 0 && i !== prevIdx + 1 ? ' sso-gap' : '';
            prevIdx = i;
            rows += `<div class="sso-row${i === cur ? ' sso-cur' : ''}${gap}"><span class="sso-n">${esc(names[i])}</span>` +
                `<span class="sso-d ${cls}">${delta}</span><span class="sso-t">${time}</span></div>`;
        }
        const sob = st.best.every(b => b !== null) ? fmtSplit(st.best.reduce((a, b) => a + b, 0)) : '-';
        const timerCls = !r ? '' : r.state === 'finished' ? ' sso-finished' : r.state === 'stopped' ? ' sso-ended' : '';
        el.innerHTML =
            `<div class="sso-head"><span class="sso-title">${esc(p.title)}</span>` +
            `<span class="sso-att">${bestView ? '<span class="sso-mode">BEST SEGS</span> ' : ''}${st.attempts}</span></div>` +
            (p.practice ? `<div class="sso-practice">${esc(p.practice)}</div>` : '') +
            rows +
            (p.timer ? `<div class="sso-timer${timerCls}">${fmtSplit(live)}</div>` : '') +
            `<div class="sso-foot"><span>Sum of Best</span><span>${sob}</span></div>` +
            `<div class="sso-foot"><span>Personal Best</span><span>${pb ? fmtSplit(pb[pb.length - 1]) : '-'}</span></div>` +
            (p.extra || []).map(x => `<div class="sso-foot"${x.title ? ` title="${esc(x.title)}"` : ''}><span>${esc(x.label)}</span><span class="${x.cls || ''}">${esc(x.value)}</span></div>`).join('') +
            `<div class="sso-foot sso-small"><span>${esc(p.hint)} · ${st.completed}/${st.attempts} finished</span>` +
            `<span class="sso-reset" title="${esc(p.resetLabel || 'Reset these splits')}">reset</span></div>`;
    }

    // ------------------------------------------------------- settings checkbox

    // Settings → More options renders vueData.settingsUi.togglers.misc; each entry
    // is {id, locKey, value} labelled by vueData.loc[locKey]. Save calls
    // extern.applyUiSettings(settingsUi, original); Cancel restores a deep clone.
    function installSettingsToggle() {
        whenReady(() => window.extern && typeof extern.applyUiSettings === 'function' && window.vueData && vueData.settingsUi, () => {
            const ensure = () => {
                const ui = vueData.settingsUi;
                // Older versions put "Offline private games" in the game's More options and Reset
                // Run in its Keybindings; both live on our own tab now.
                const misc = ui && ui.togglers && ui.togglers.misc;
                const oldToggle = misc ? misc.findIndex(e => e.id === SETTING_ID) : -1;
                if (oldToggle >= 0) misc.splice(oldToggle, 1);
                const keys = ui && ui.controls && ui.controls.keyboard && ui.controls.keyboard.game;
                const old = keys ? keys.findIndex(e => e.id === RESET_ID) : -1;
                if (old >= 0) keys.splice(old, 1);
            };
            ensure();
            // settingsUi is replaced on Cancel and loc on language change – keep re-adding.
            setInterval(ensure, 1000);

            const origApply = extern.applyUiSettings;
            extern.applyUiSettings = function (settingsUi) {
                try {
                    if (bindTab.draft) saveBinds(bindTab.draft);   // Confirm saves our keybinds tab too
                    if (bindTab.recDraft) saveJSON(PREF_REC, bindTab.recDraft);   // …and its recording settings
                    if (bindTab.uiDraft) saveUi(bindTab.uiDraft);                 // …and the split timer / offline settings
                } catch (e) { warn('applyUi', 'could not read our settings', e); }
                return origApply.apply(this, arguments);
            };
        });
    }

    // ---------------------------------------------------------------- recording

    // Records each tracked life / parkour run straight from this tab and keeps the clip
    // only if a tracked record was completed (or beaten, with "Only save PBs"). Idea:
    // Sharkbucks' "Clip Recorder" userscript; this is our own implementation.
    // The browser lets a page record itself only after the player shares the tab: one
    // "Arm Recorder" (F4, or the button in Settings) per session. Clips go to Downloads,
    // or are written as they record into a folder the player picked (File System Access),
    // with an optional run log (.json) beside each one.
    // Split timer look (Settings → stopwatch tab): size of the split / record names on both panels.
    const PREF_UI = 'ssrUi';
    const UI_DEFAULTS = { titleSize: 13.5 };
    const TITLE_SIZE = { min: 8, max: 28 };
    function uiSettings() {
        const u = { ...UI_DEFAULTS, ...(loadJSON(PREF_UI, null) || {}) };
        const n = Number(u.titleSize);
        u.titleSize = isFinite(n) ? Math.min(TITLE_SIZE.max, Math.max(TITLE_SIZE.min, n)) : UI_DEFAULTS.titleSize;
        delete u.offline;
        return u;
    }
    // The Settings tab edits these together with "Offline private games" (kept under its
    // old key, so a player's choice carries over).
    const uiDraftNow = () => ({ ...uiSettings(), offline: pref(PREF_ENABLED, true) });
    function saveUi(d) {
        const { offline, ...ui } = d;
        saveJSON(PREF_UI, ui);
        setPref(PREF_ENABLED, offline !== false);
    }

    const PREF_REC = 'ssrRec';
    const REC_DEFAULTS = { enabled: false, onlyPB: false, log: false, logOnlyPB: false, quality: '720p30', target: 'downloads', folderName: '' };
    const QUALITY = {
        '720p30': { label: '720p · 30 fps', width: 1280, height: 720, fps: 30, bitrate: 2500000 },
        '1080p60': { label: '1080p · 60 fps', width: 1920, height: 1080, fps: 60, bitrate: 6000000 },
    };
    const MIME_TYPES = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const CLIP_TAIL_MS = 2000;          // kept clips run on a little (the finish / the death)
    const recSettings = () => ({ ...REC_DEFAULTS, ...(loadJSON(PREF_REC, null) || {}) });

    // A tiny IndexedDB key-value store, for the chosen folder (a handle can't go in localStorage).
    function kv(op, key, val) {
        return new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined') { reject(new Error('no IndexedDB')); return; }
            const req = indexedDB.open('ssr', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const tx = req.result.transaction('kv', op === 'get' ? 'readonly' : 'readwrite');
                const q = op === 'get' ? tx.objectStore('kv').get(key) : tx.objectStore('kv').put(val, key);
                q.onsuccess = () => resolve(q.result);
                q.onerror = () => reject(q.error);
            };
        });
    }

    const pad2 = n => String(n).padStart(2, '0');
    const fileStamp = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
    const fileSafe = x => String(x).replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    const fileTime = ms => fmtSplit(ms).replace(':', 'm') + 's';
    // "SSR_<date>_<record>_<result>", from the first completed record.
    function clipBase(meta) {
        const top = (meta.saves || [])[0];
        return `SSR_${fileStamp(meta.date || new Date())}` + (top ? `_${fileSafe(top.label || top.name)}_${top.unit === 'time' ? fileTime(top.value) : top.value}` : `_${meta.kind || 'run'}`);
    }

    // ---- Run log seal. A browser can't make a file read-only, but it can make changes
    // obvious: the log carries a SHA-256 fingerprint of its own contents, and checking it
    // (Profile → World Records → Verify a run log) shows whether anything was changed after
    // the client wrote it. (It stops edits, not someone who rebuilds the seal on purpose:
    // the script is public. Matching the log against the video covers more.)
    async function sha256(data) {
        const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        const h = await crypto.subtle.digest('SHA-256', buf);
        return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    const SEAL_NOTE = 'Sealed by SS Records Client: any change to this file breaks the seal. Check it in Profile → World Records → Verify a run log.';
    async function sealLog(doc) {
        return JSON.stringify({ ...doc, integrity: { algorithm: 'SHA-256', hash: await sha256(JSON.stringify(doc)), note: SEAL_NOTE } }, null, 2);
    }
    // The checker's verdict for a run log (and optionally its video): { lines: [[ok, text]], summary }.
    async function verifyRun(text, video) {
        const res = await checkLog(text);
        const lines = [[res.ok, res.ok ? 'Run log intact: nothing changed since the client saved it.' : `Run log not intact: ${res.reason}.`]];
        const d = res.doc || {};
        if (video) {
            const want = d.video && d.video.sha256;
            if (!want) lines.push([false, 'This run log has no video fingerprint to compare with.']);
            else {
                const got = await sha256(await video.arrayBuffer());
                lines.push(got === want ? [true, 'Video matches the run log: it is the original clip.']
                    : [false, 'Video does not match the run log (cut, re-encoded or a different file).']);
            }
        }
        const done = Array.isArray(d.completed) ? d.completed.map(x => `${x.name}: ${x.unit === 'time' ? fmtLong(x.value) : x.value}${x.pb ? ' (PB)' : ''}`) : [];
        const summary = res.doc ? [`SS Records Client ${d.version || '?'} · ${d.kind || '?'} · run started ${d.runStartedAt || '?'}`, ...done].join('\n') : '';
        return { lines, summary };
    }

    // → { ok, doc, reason }
    async function checkLog(text) {
        let doc;
        try { doc = JSON.parse(text); } catch { return { ok: false, reason: 'not a readable run log (the file is damaged or not JSON)' }; }
        if (!doc || typeof doc !== 'object' || !doc.integrity || typeof doc.integrity.hash !== 'string') return { ok: false, doc, reason: 'no seal: not written by SS Records Client 3.5+, or the seal was removed' };
        const { integrity, ...rest } = doc;
        const ok = (await sha256(JSON.stringify(rest))) === integrity.hash;
        return { ok, doc: rest, reason: ok ? '' : 'the contents were changed after the client saved it' };
    }

    // Which completed records keep a clip (or a run log): tracked ones (parkour always
    // counts), and with "only PBs", only new PBs. `settings.onlyPB` picks which.
    function clipKeeps(saves, settings, tracked) {
        return saves.filter(x => (x.offline || tracked.includes(x.id)) && (!settings.onlyPB || x.pb));
    }

    const recorder = {
        stream: null,       // the shared tab (getDisplayMedia)
        dir: null,          // folder handle, when saving to a folder
        clips: new Set(),   // recording now (a kept clip's tail can overlap the next clip)
        pending: null,      // public: started when we went back into play, waiting for the spawn
        mime: null,
        baseTitle: null,

        supported() { return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function' && typeof MediaRecorder === 'function'; },
        folderSupported() { return typeof window.showDirectoryPicker === 'function'; },
        armed() { return !!this.stream && this.stream.getVideoTracks().some(t => t.readyState === 'live'); },

        // Needs a click / key press (the browser's rule): share this tab, and allow the folder.
        async arm() {
            const s = recSettings();
            if (!this.supported()) { toast('Recording is not supported in this browser'); return false; }
            if (s.target === 'folder' && this.folderSupported()) await this.openFolder(true);
            if (this.armed()) { toast('Recorder already armed'); return true; }
            const q = QUALITY[s.quality] || QUALITY['720p30'];
            try {
                this.stream = await navigator.mediaDevices.getDisplayMedia({
                    video: { width: { max: q.width }, height: { max: q.height }, frameRate: { ideal: q.fps, max: q.fps } },
                    audio: true, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', systemAudio: 'exclude',
                });
            } catch (e) {
                warn('rec-arm', 'tab sharing refused or failed', e);
                toast(e && e.name === 'InvalidStateError' ? `Press ${bindLabel('arm')} again to share the tab` : 'Recorder not armed (tab sharing was cancelled)');
                return false;
            }
            const track = this.stream.getVideoTracks()[0];
            if (track && 'contentHint' in track) track.contentHint = 'motion';
            if (track) track.addEventListener('ended', () => { this.stream = null; this.recordStream = null; toast('Recorder disarmed (tab sharing stopped)'); this.title(); });
            this.setupCanvas(q);
            this.mime = MIME_TYPES.find(m => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
            log(`recorder armed (${this.mime || 'default format'}, ${q.label})`);
            toast(s.enabled ? 'Recorder armed – tracked runs will be recorded' : 'Recorder armed – turn on auto-record in Settings to use it');
            this.title();
            return true;
        },

        // The saved folder, with permission to write (asks if needed: `ask` must be a click).
        async openFolder(ask) {
            try {
                const h = this.dir || await kv('get', 'clipDir');
                if (!h) return null;
                let perm = await h.queryPermission({ mode: 'readwrite' });
                if (perm !== 'granted' && ask) perm = await h.requestPermission({ mode: 'readwrite' });
                this.dir = perm === 'granted' ? h : null;
            } catch (e) { warn('rec-folder', 'clip folder not available', e); this.dir = null; }
            if (!this.dir && ask) toast('No access to the clip folder – clips go to Downloads');
            return this.dir;
        },

        ext() { return /mp4/.test(this.mime || '') ? 'mp4' : 'webm'; },

        // Steady video size: the shared tab is drawn, letterboxed, onto a fixed-size canvas
        // and the canvas is recorded, so going fullscreen or resizing the window mid-clip
        // doesn't break the video (the tab's own size changes then). As in Sharkbucks' script.
        setupCanvas(q) {
            this.recordStream = this.stream;
            try {
                const video = document.createElement('video');
                video.srcObject = this.stream;
                video.muted = true;
                video.playsInline = true;
                video.autoplay = true;
                const p = video.play();
                if (p && p.catch) p.catch(() => {});
                const canvas = document.createElement('canvas');
                canvas.width = q.width;
                canvas.height = q.height;
                const ctx = canvas.getContext('2d', { alpha: false });
                if (!ctx || typeof canvas.captureStream !== 'function' || typeof MediaStream !== 'function') throw new Error('no canvas capture');
                const cs = canvas.captureStream(q.fps);
                const vt = cs.getVideoTracks()[0];
                if (vt && 'contentHint' in vt) vt.contentHint = 'motion';
                this.video = video;
                this.canvas = canvas;
                this.ctx = ctx;
                this.fps = q.fps;
                this.recordStream = new MediaStream([...cs.getVideoTracks(), ...this.stream.getAudioTracks()]);
            } catch (e) {
                warn('rec-canvas', 'steady-size recording not available – recording the tab directly (fullscreen changes may break a clip)', e);
            }
        },
        // Draws frames while a clip records (only then: no cost otherwise).
        draw(ts) {
            this.raf = 0;
            if (!this.clips.size || !this.ctx) return;
            if (!this.lastDraw || ts - this.lastDraw >= 1000 / this.fps - 1) {
                this.lastDraw = ts;
                const v = this.video, c = this.canvas, ctx = this.ctx;
                if (v && v.readyState >= 2 && v.videoWidth && v.videoHeight) {
                    const k = Math.min(c.width / v.videoWidth, c.height / v.videoHeight);
                    const w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
                    ctx.fillStyle = '#000';
                    ctx.fillRect(0, 0, c.width, c.height);
                    ctx.drawImage(v, Math.round((c.width - w) / 2), Math.round((c.height - h) / 2), w, h);
                }
            }
            this.loop();
        },
        loop() {
            if (this.raf || !this.ctx || !this.clips.size || typeof requestAnimationFrame !== 'function') return;
            this.raf = requestAnimationFrame(ts => this.draw(ts));
        },

        // Starts a clip now (if auto-record is on and the recorder is armed).
        start(kind) {
            const s = recSettings();
            if (!s.enabled || !this.armed()) return null;
            const q = QUALITY[s.quality] || QUALITY['720p30'];
            // A quality changed since arming: resize the canvas (between clips is fine).
            if (this.canvas && !this.clips.size && (this.canvas.width !== q.width || this.canvas.height !== q.height)) { this.canvas.width = q.width; this.canvas.height = q.height; }
            let mr;
            try {
                mr = new MediaRecorder(this.recordStream || this.stream, { ...(this.mime ? { mimeType: this.mime } : {}), videoBitsPerSecond: q.bitrate, audioBitsPerSecond: 96000 });
            } catch (e) { warn('rec-start', 'could not start recording', e); return null; }
            const clip = { kind, t0: performance.now(), date: new Date(), recorder: mr, chunks: [], file: null, writable: null, writes: Promise.resolve(), name: null, ending: false };
            const toFolder = s.target === 'folder' && this.dir;
            if (toFolder) {
                // Written to disk as it records (long runs don't fill memory); deleted if not kept.
                clip.name = `SSR_${fileStamp(clip.date)}_${kind}.${this.ext()}`;
                const dir = this.dir;
                clip.writes = dir.getFileHandle(clip.name, { create: true })
                    .then(fh => { clip.file = fh; clip.dir = dir; return fh.createWritable(); })
                    .then(w => { clip.writable = w; })
                    .catch(e => { warn('rec-file', 'could not write to the clip folder – keeping this clip in memory', e); clip.file = null; });
            }
            mr.ondataavailable = e => {
                if (!e.data || !e.data.size) return;
                if (toFolder) clip.writes = clip.writes.then(() => (clip.writable ? clip.writable.write(e.data) : clip.chunks.push(e.data))).catch(err => warn('rec-write', err));
                else clip.chunks.push(e.data);
            };
            mr.onerror = e => warn('rec-error', 'recording error – this clip may be incomplete', e && e.error);
            try { mr.start(1000); } catch (e) { warn('rec-start', 'could not start recording', e); return null; }
            this.clips.add(clip);
            this.loop();
            this.title();
            return clip;
        },

        // Ends a clip: kept → saved (after a short tail), else thrown away. Its run log is
        // saved too when `meta.withLog` (with the video's fingerprint if the clip is kept).
        // meta: { kind, date, saves, log, spawnAt (ms into the video where the run starts), withLog }
        end(clip, keep, meta = {}) {
            if (!clip || clip.ending) return;
            clip.ending = true;
            setTimeout(async () => {
                await new Promise(res => {
                    const mr = clip.recorder;
                    if (mr.state === 'inactive') { res(); return; }
                    mr.onstop = () => res();
                    try { mr.stop(); } catch { res(); }
                });
                try { await clip.writes; } catch {}
                this.clips.delete(clip);
                this.title();
                const m = { ...meta, kind: clip.kind, date: clip.date };
                if (!keep) {
                    if (clip.writable) { try { await clip.writable.abort(); } catch {} }
                    if (clip.file) { try { await clip.dir.removeEntry(clip.file.name); } catch {} }
                    if (m.withLog) await this.saveLog(m);
                    return;
                }
                const base = clipBase(m);
                try {
                    let file, blob;
                    if (clip.writable) {
                        await clip.writable.close();
                        file = clip.file.name;
                        try { if (typeof clip.file.move === 'function') { await clip.file.move(`${base}.${this.ext()}`); file = `${base}.${this.ext()}`; } } catch {}
                        if (m.withLog) blob = await clip.file.getFile();
                    } else {
                        file = `${base}.${this.ext()}`;
                        blob = new Blob(clip.chunks, { type: clip.recorder.mimeType || this.mime || 'video/webm' });
                        downloadBlob(blob, file);
                    }
                    toast(`Clip saved: ${file}`);
                    log('clip saved', file);
                    if (m.withLog) {
                        const video = { file, mimeType: clip.recorder.mimeType || this.mime || '', bytes: blob ? blob.size : null, sha256: null,
                            runStartsAtMs: m.spawnAt !== undefined ? Math.round(m.spawnAt) : null };
                        // The video's fingerprint goes in the sealed log: a cut or swapped video won't match.
                        if (blob && blob.size <= 1.5e9) { try { video.sha256 = await sha256(await blob.arrayBuffer()); } catch (e) { warn('rec-hash', e); } }
                        await this.saveLog({ ...m, video }, file.replace(/\.\w+$/, ''), clip.dir);
                    }
                } catch (e) { warn('rec-save', 'could not save the clip', e); toast('Clip could not be saved (see console)'); }
            }, keep ? CLIP_TAIL_MS : 0);
        },

        // Saves a sealed run log (.json): beside its clip, or on its own when not recording.
        async saveLog(meta, base = clipBase(meta), dir = null) {
            const doc = {
                client: 'SS Records Client', version: VERSION, kind: meta.kind,
                runStartedAt: (meta.date || new Date()).toISOString(),
                completed: meta.saves || [],
                video: meta.video || null,
                timing: 'Times are ms from the run start (spawn / first tick). In public games, time spent despawned is left out: see log.pauses. ' +
                    'With a video: a moment\'s place in the video = video.runStartsAtMs + its time + the pauses before it.',
                log: meta.log || null,
            };
            const name = `${base}.json`;
            try {
                const text = await sealLog(doc);
                const folder = dir || (recSettings().target === 'folder' ? (this.dir || await this.openFolder(false)) : null);
                if (folder) {
                    const fh = await folder.getFileHandle(name, { create: true });
                    const w = await fh.createWritable();
                    await w.write(text);
                    await w.close();
                } else {
                    setTimeout(() => downloadBlob(new Blob([text], { type: 'application/json' }), name), meta.video ? 400 : 0);
                }
                log('run log saved', name);
                if (!meta.video) toast(`Run log saved: ${name}`);
            } catch (e) { warn('rec-log', 'could not save the run log', e); }
        },

        // Tab title shows the state (it isn't part of the recording, unlike anything on the page).
        title() {
            const mark = this.clips.size ? '🔴 REC · ' : this.armed() && recSettings().enabled ? '⚪ ' : '';
            const cur = document.title || '';
            const plain = cur.replace(/^(🔴 REC · |⚪ )/, '');
            if (cur !== mark + plain) document.title = mark + plain;
        },
    };
    window.__ssrRecorder = recorder;

    function downloadBlob(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        if (a.remove) a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    // The Arm Recorder keybind (a key press counts as the click the browser needs).
    function installRecorderKeys() {
        // Fullscreen / resizing can pause the hidden video element that feeds the canvas.
        const wake = () => setTimeout(() => { const v = recorder.video; if (v && v.play) { const p = v.play(); if (p && p.catch) p.catch(() => {}); } }, 100);
        document.addEventListener('fullscreenchange', wake);
        window.addEventListener('resize', wake, { passive: true });
        const onBind = (code, e) => {
            if (actionFor(code) !== 'arm') return;
            e.preventDefault();
            e.stopPropagation();
            recorder.arm();
        };
        window.addEventListener('keydown', e => { if (!e.repeat) onBind(e.code, e); }, true);
        window.addEventListener('mousedown', e => onBind('MOUSE ' + e.button, e), true);
        setInterval(() => recorder.title(), 1000);
    }

    // ------------------------------------------------- settings: keybinds tab

    // A fourth tab in the game's Settings popup (stopwatch icon) with this client's
    // keybinds. The game's tabs are fixed in its template, so ours is added to the popup's
    // page elements, with the game's own classes. Changes are a draft until Confirm
    // (extern.applyUiSettings, wrapped above); Cancel drops them; Reset to Defaults resets
    // them at once, as the game does with its own settings.
    const bindTab = {
        draft: null,        // binds being edited while the popup is open
        recDraft: null,     // recording settings being edited
        uiDraft: null,      // split timer look being edited
        capturing: null,    // action id waiting for a key
        open: false,        // our tab is showing
    };
    const TAB_CSS = `
        #popupInnards:not(.ssr-open) > #settings_ssr { display: none !important; }
        #popupInnards.ssr-open > :not(#settings_ssr) { display: none !important; }
        #settings_ssr .ssr-list { display: flex; flex-direction: column; }
        #settings_ssr .settings-binding { display: flex; align-items: center; gap: .5em; }
        #settings_ssr .ssr-note { font-size: .85em; line-height: 1.35; margin: .6em 0 0; }
        #settings_ssr .ssr-rec { min-width: 0; }
        #settings_ssr .ssr-sub { margin-top: 1em; }
        #settings_ssr .ssr-ui-row { display: flex; align-items: center; gap: .6em; margin: .3em 0; }
        #settings_ssr .ssr-ui-row .label { margin: 0; }
        #settings_ssr .ssr-num { width: 4.5em; padding: .25em .5em; border: none; border-radius: .5em; background: #fff; color: var(--ss-blue8, #0b4f6c); font: inherit; font-weight: 700; text-align: center; }
        #settings_ssr .ssr-rec-body { display: flex; flex-direction: column; min-width: 0; }
        /* The game's checkbox is 1.9em tall: give each its own line with room between. */
        #settings_ssr .ssr-rec .ss_checkbox { min-height: 1.9em; margin: 0 0 .55em; padding-top: .3em; line-height: 1.25; }
        /* Label | dropdown, never wider than the column. */
        #settings_ssr .ssr-rec-grid { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: .55em .8em; margin: .35em 0 .8em; }
        #settings_ssr .ssr-rec-grid .label { margin: 0; white-space: nowrap; }
        #settings_ssr .ssr-rec-grid .ss_select { width: 100%; max-width: 100%; min-width: 0; margin: 0; box-sizing: border-box; font-size: .9em; }
        #settings_ssr .ssr-rec-folder { grid-column: 2; display: flex; align-items: center; gap: .5em; min-width: 0; }
        #settings_ssr .ssr-rec-folder .ssr-note { margin: 0; flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        #settings_ssr .ssr-sub-opts { margin: -.2em 0 .7em 1.1em; padding-left: 1em; border-left: 3px solid rgba(255, 255, 255, .55); }
        #settings_ssr .ssr-sub-opts .ssr-rec-grid { margin: .1em 0 .55em; }
        #settings_ssr .ssr-sub-opts .ssr-note { margin-top: .4em; }
        #settings_ssr .ssr-rec-arm { display: flex; align-items: center; gap: .6em; flex-wrap: wrap; }
        #settings_ssr .ssr-rec-arm .ssr-note { margin: 0; }
        #settings_ssr .ssr-rec .ss_button { margin: 0; flex: none; }
        #ssr_button svg { height: 2.1em; width: auto; color: #fff; }
    `;
    const STOPWATCH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 13.5V9.6M9.5 2.6h5M12 2.6v3.3M18.6 6.4l1.6-1.6"/></svg>';

    function installKeybindTab() {
        const gameList = () => { try { return vueData.settingsUi.controls.keyboard.game; } catch { return null; } };
        const sound = n => { try { BAWK.play(n); } catch {} };
        const shown = el => !!el && el.getClientRects().length > 0;
        // Other popups reuse the id popupInnards: always go through our own button.
        const innards = btn => btn && btn.parentElement && btn.parentElement.parentElement &&
            btn.parentElement.parentElement.querySelector('#popupInnards');
        let styled = null;   // the game's selected tab, restyled while ours shows: [el, saved inline style]

        function openTab() {
            const btn = document.getElementById('ssr_button'), inn = innards(btn);
            if (!btn || !inn) return;
            bindTab.open = true;
            inn.classList.add('ssr-open');
            btn.classList.add('selected');
            // The game's own selected tab keeps its class (Vue owns it): make it look unselected.
            const row = btn.parentElement;
            const sel = [...row.children].find(b => b !== btn && b.classList.contains('selected'));
            const plain = [...row.children].find(b => b !== btn && !b.classList.contains('selected'));
            if (sel && plain && !styled) {
                const cs = getComputedStyle(plain);
                styled = [sel, sel.getAttribute('style')];
                for (const k of ['background-color', 'background-image', 'border-color', 'box-shadow', 'color']) sel.style.setProperty(k, cs.getPropertyValue(k));
            }
            sound('ui_toggletab');
        }
        function closeTab() {
            bindTab.open = false;
            const btn = document.getElementById('ssr_button'), inn = innards(btn);
            if (inn) inn.classList.remove('ssr-open');
            if (btn) btn.classList.remove('selected');
            if (styled) {
                const [el, st] = styled;
                if (st === null) el.removeAttribute('style'); else el.setAttribute('style', st);
                styled = null;
            }
        }

        function renderRows() {
            const list = document.querySelector('#settings_ssr .ssr-list');
            if (!list || !bindTab.draft) return;
            const pressKey = (window.vueData && vueData.loc && vueData.loc.press_key) || 'Press a key';
            list.innerHTML = '';
            for (const a of ACTIONS) {
                const v = bindTab.draft[a.id], capturing = bindTab.capturing === a.id;
                const row = document.createElement('div');
                row.className = 'settings-binding settings-binding-left';
                const input = document.createElement('input');
                input.type = 'text';
                input.readOnly = true;
                input.className = 'ss_keybind clickme text_blue8' + (v || capturing ? '' : ' ss_keybind_undefined');
                input.value = capturing ? '' : v ? v.label : '';
                input.placeholder = capturing ? pressKey : '';
                input.dataset.action = a.id;
                const label = document.createElement('div');
                label.className = 'label';
                label.textContent = a.label;
                row.append(input, label);
                list.appendChild(row);

                // Like the game's binder: click to start, then a key (on release) or a mouse
                // button; Esc / Tab / Enter cancel.
                const capture = value => {
                    bindTab.capturing = null;
                    assignBind(bindTab.draft, gameList(), a.id, value);
                    sound('ui_onchange');
                    renderRows();
                };
                input.addEventListener('mousedown', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (bindTab.capturing === a.id) { capture({ code: 'MOUSE ' + e.button, label: 'MOUSE ' + e.button }); return; }
                    bindTab.capturing = a.id;
                    renderRows();
                    const again = document.querySelector(`#settings_ssr input[data-action="${a.id}"]`);
                    if (again) again.focus();
                });
                input.addEventListener('contextmenu', e => e.preventDefault());
                input.addEventListener('keydown', e => { e.preventDefault(); e.stopPropagation(); });
                input.addEventListener('keyup', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (bindTab.capturing !== a.id) return;
                    if (['Escape', 'Tab', 'Enter'].includes(e.key)) { bindTab.capturing = null; renderRows(); return; }
                    let label = e.key;
                    try { label = extern.keyToLabel(e.key); } catch { label = String(e.key).toUpperCase(); }
                    capture({ code: e.code, label });
                });
                input.addEventListener('blur', () => {
                    if (bindTab.capturing !== a.id) return;
                    setTimeout(() => { if (bindTab.capturing === a.id) { bindTab.capturing = null; renderRows(); } }, 0);
                });
            }
        }

        // ---- Recording settings (a draft too: Confirm saves, Cancel drops)
        function renderRec() {
            const body = document.querySelector('#settings_ssr .ssr-rec-body');
            const d = bindTab.recDraft;
            if (!body || !d) return;
            const canRecord = recorder.supported();
            const box = (k, text) => `<label class="ss_checkbox label">${esc(text)}<input type="checkbox" data-k="${k}"${d[k] ? ' checked' : ''}><span class="checkmark"></span></label>`;
            // Sub-settings show (indented) only under a main setting that's on.
            const sub = html => `<div class="ssr-sub-opts">${html}</div>`;
            const folderOk = recorder.folderSupported();
            const clips = canRecord && d.enabled, logs = d.log;
            const saveTo = !(clips || logs) ? '' :
                '<div class="ssr-rec-grid">' +
                `<span class="label">${clips && logs ? 'Save to' : clips ? 'Save clips to' : 'Save logs to'}</span><select class="ss_select" data-k="target">` +
                `<option value="downloads"${d.target !== 'folder' ? ' selected' : ''}>Downloads</option>` +
                `<option value="folder"${d.target === 'folder' ? ' selected' : ''}${folderOk ? '' : ' disabled'}>${folderOk ? 'A folder…' : 'A folder (not supported)'}</option></select>` +
                (folderOk ? '' : `<div class="ssr-rec-folder"><span class="ssr-note text_blue8" style="white-space:normal">${navigator.brave
                    ? 'Brave blocks this: open brave://flags/#file-system-access-api, set it to Enabled, then restart Brave.'
                    : 'This browser can\'t save to a chosen folder (Chrome and Edge can).'}</span></div>`) +
                (d.target === 'folder' ? `<div class="ssr-rec-folder"><span class="ssr-note text_blue8" title="${esc(d.folderName || '')}">${esc(d.folderName || 'No folder chosen')}</span><button type="button" class="ss_button btn_sm btn_blue bevel_blue" data-act="folder">Choose…</button></div>` : '') +
                '</div>';
            body.innerHTML =
                (canRecord ? box('enabled', 'Auto-record tracked runs') : '<p class="ssr-note text_blue8">Recording isn\'t supported in this browser.</p>') +
                (clips ? sub(
                    box('onlyPB', 'Only save PBs') +
                    '<div class="ssr-rec-grid"><span class="label">Quality</span><select class="ss_select" data-k="quality">' +
                    Object.entries(QUALITY).map(([k, q]) => `<option value="${k}"${d.quality === k ? ' selected' : ''}>${esc(q.label)}</option>`).join('') + '</select></div>' +
                    `<div class="ssr-rec-arm"><button type="button" class="ss_button btn_sm btn_yolk bevel_yolk" data-act="arm">Arm recorder</button><span class="ssr-note text_blue8 ssr-rec-status"></span></div>` +
                    '<p class="ssr-note text_blue8">Uses CPU: if the game slows down, use 720p. Idea: Sharkbucks\' Clip Recorder.</p>') : '') +
                box('log', 'Save run logs (.json)') +
                (logs ? sub(box('logOnlyPB', 'Only save PBs')) : '') +
                saveTo;
            renderRecStatus();
        }
        function renderUi() {
            const input = document.querySelector('#settings_ssr input[data-ui="titleSize"]');
            if (input && bindTab.uiDraft && document.activeElement !== input) input.value = bindTab.uiDraft.titleSize;
            const off = document.querySelector('#settings_ssr input[data-ui="offline"]');
            if (off && bindTab.uiDraft) off.checked = bindTab.uiDraft.offline !== false;
        }
        function renderRecStatus() {
            const el = document.querySelector('#settings_ssr .ssr-rec-status');
            if (!el) return;
            const text = recorder.armed() ? (recorder.clips.size ? '● Recording' : 'Armed · sharing this tab')
                : `Not armed · ${bindLabel('arm')} once per session`;
            if (el.textContent !== text) el.textContent = text;
        }
        async function pickFolder() {
            const d = bindTab.recDraft;
            try {
                const h = await window.showDirectoryPicker({ id: 'ssr-clips', mode: 'readwrite', startIn: 'videos' });
                await kv('put', 'clipDir', h);
                recorder.dir = h;
                if (d) { d.target = 'folder'; d.folderName = h.name; }
            } catch (e) {
                if (!(e && e.name === 'AbortError')) warn('rec-folder', 'could not use that folder', e);
                if (d && !d.folderName) d.target = 'downloads';
            }
            renderRec();
        }
        function onRecChange(e) {
            const u = e.target && e.target.dataset && e.target.dataset.ui;
            if (u === 'offline' && bindTab.uiDraft) { bindTab.uiDraft.offline = e.target.checked; sound('ui_onchange'); return; }
            if (u && bindTab.uiDraft) {
                const n = Number(e.target.value);
                bindTab.uiDraft[u] = isFinite(n) && e.target.value !== '' ? Math.min(TITLE_SIZE.max, Math.max(TITLE_SIZE.min, n)) : UI_DEFAULTS[u];
                e.target.value = bindTab.uiDraft[u];
                sound('ui_onchange');
                return;
            }
            const k = e.target && e.target.dataset && e.target.dataset.k, d = bindTab.recDraft;
            if (!k || !d) return;
            if (e.target.type === 'checkbox') d[k] = e.target.checked;
            else d[k] = e.target.value;
            sound('ui_onchange');
            if (k === 'target' && d.target === 'folder' && !d.folderName) { pickFolder(); return; }
            if (k === 'target' || k === 'enabled' || k === 'log') renderRec();   // shows / hides sub-settings
        }
        function onRecClick(e) {
            const act = e.target && e.target.dataset && e.target.dataset.act;
            if (act === 'folder') pickFolder();
            else if (act === 'arm') recorder.arm().then(renderRecStatus);
        }

        function inject(ctrl) {
            addStyle('ssrTabStyle', TAB_CSS);
            const row = ctrl.parentElement, popup = row && row.parentElement;
            const inn = popup && popup.querySelector('#popupInnards');
            if (!inn) { warn('tab', 'settings layout not recognised – keybinds tab not added'); return; }
            if (!document.getElementById('ssr_button')) {
                const btn = document.createElement('button');
                btn.id = 'ssr_button';
                btn.type = 'button';
                btn.title = 'SS Records Client';
                btn.className = ctrl.className.replace(/\bselected\b/g, ' ').trim();
                btn.innerHTML = STOPWATCH_SVG;
                btn.addEventListener('click', e => { e.preventDefault(); if (!bindTab.open) openTab(); });
                row.appendChild(btn);
                row.style.gridTemplateColumns = `repeat(${row.children.length}, minmax(0, 1fr))`;
            }
            for (const b of row.children) {
                if (b.id === 'ssr_button' || b.__ssr) continue;
                b.__ssr = true;
                b.addEventListener('click', closeTab, true);
            }
            if (!document.getElementById('settings_ssr')) {
                const sec = document.createElement('div');
                sec.id = 'settings_ssr';
                sec.className = 'settings-section settings-columns';
                sec.innerHTML =
                    '<div class="settings-span-2"><h3 class="h-short">Records Client</h3><div class="ssr-list"></div>' +
                    '<h3 class="h-short ssr-sub">Split Timer</h3><label class="ssr-ui-row"><span class="label">Split name size</span>' +
                    `<input type="number" class="ssr-num" data-ui="titleSize" min="${TITLE_SIZE.min}" max="${TITLE_SIZE.max}" step="0.5"><span class="label">px</span></label>` +
                    '<h3 class="h-short ssr-sub">Offline Parkour</h3>' +
                    '<label class="ss_checkbox label">Offline private games<input type="checkbox" data-ui="offline"><span class="checkmark"></span></label>' +
                    '<p class="ssr-note text_blue8">Create Private Game plays the map on your own computer: no server, no lag, with the run timer and splits.</p>' +
                    '<p class="ssr-note text_blue8"><b>Reset Run</b>, <b>Real Start</b> and <b>Practice Spawn</b> work in offline games while you play; the others work everywhere, and in the menus too on an F-key. ' +
                    'A key does one thing: binding it here takes it from the game\'s keybindings, and the other way round.</p></div>' +
                    '<div class="f_col ssr-rec"><h3 class="h-short">Recording</h3><div class="ssr-rec-body"></div></div>';
                sec.addEventListener('change', onRecChange);
                sec.addEventListener('keydown', e => { if (e.target && e.target.dataset && e.target.dataset.ui) e.stopPropagation(); });   // typing a number isn't a game key
                sec.addEventListener('click', onRecClick);
                inn.appendChild(sec);
                renderRows();
                renderRec();
                renderUi();
            }
            const reset = popup.querySelector('.btn_yolk');
            if (reset && !reset.__ssr) {
                reset.__ssr = true;
                reset.addEventListener('click', () => {
                    bindTab.capturing = null;
                    bindTab.draft = defaultBinds();
                    saveBinds(bindTab.draft);
                    bindTab.recDraft = { ...REC_DEFAULTS };
                    saveJSON(PREF_REC, bindTab.recDraft);
                    bindTab.uiDraft = { ...UI_DEFAULTS, offline: true };
                    saveUi(bindTab.uiDraft);
                    renderRows();
                    renderRec();
                    renderUi();
                }, true);
            }
        }

        setInterval(() => {
            const ctrl = document.getElementById('controller_button');
            if (!shown(ctrl)) {
                // Closed (Confirm already saved through applyUiSettings; Cancel drops the draft).
                if (bindTab.draft) { bindTab.draft = null; bindTab.recDraft = null; bindTab.uiDraft = null; bindTab.capturing = null; closeTab(); }
                return;
            }
            if (!bindTab.draft) {
                bindTab.draft = savedBinds();
                bindTab.recDraft = recSettings();
                bindTab.uiDraft = uiDraftNow();
                dropGameConflicts(bindTab.draft, gameList());
                renderRows();
                renderRec();
                renderUi();
            }
            renderRecStatus();
            if (!document.getElementById('ssr_button') || !document.getElementById('settings_ssr')) inject(ctrl);
            // The game's binder took a key one of ours had: ours lets go of it.
            if (bindTab.capturing === null && dropGameConflicts(bindTab.draft, gameList())) renderRows();
        }, 200);
    }

    // --------------------------------------------- profile: world records tab

    // Profile gets two tabs over its content: Statistics (the game's own stats, shown
    // first) and World Records: every record from records.json as a card with holder,
    // time (or streak), game version, your PB, and a Track box for the public panel.
    const WR_CSS = `
        /* The profile box has a fixed height, and our tab bar takes some of it. Lay the box
           out as a column (the game's own touch layout does the same) so whichever tab shows
           takes the rest of the height and scrolls inside it: Statistics with the game's
           touch-layout rules (full width, its list scrolling), World Records with ours. */
        .profile-page-content.ssr-tabs { display: flex; flex-direction: column; }
        .profile-page-content.ssr-tabs > * { flex: none; }
        .profile-page-content.ssr-tabs > .profile-stat-wrap { flex: 1 1 auto; min-height: 0; max-height: none; width: 100%; display: flex; flex-direction: column; }
        .profile-page-content.ssr-tabs > .profile-stat-wrap .stats-box,
        .profile-page-content.ssr-tabs > .profile-stat-wrap .stats-box > div { flex: 1; min-height: 0; width: 100%; display: flex; flex-direction: column; }
        .profile-page-content.ssr-tabs > .profile-stat-wrap .stats-container { flex: 1; min-height: 0; max-height: none; width: 100%; }
        .ssr-proftabs { display: flex; gap: .6em; padding: 1em 1.5em 0; }
        .ssr-proftabs .ss_button { margin: 0; min-width: 10em; }
        .profile-page-content.ssr-wr-open .profile-stat-wrap { display: none !important; }
        .profile-page-content:not(.ssr-wr-open) #ssr_wr { display: none !important; }
        .profile-page-content.ssr-wr-open > #ssr_wr { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; overflow-anchor: none; margin: 1em 1em 1em 1.5em; padding-right: .6em; }
        #ssr_wr .ssr-wr-cat + .ssr-wr-cat { margin-top: 1.4em; }
        #ssr_wr .ssr-wr-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16em, 1fr)); gap: .8em; margin-top: .6em; }
        #ssr_wr .ssr-wr-card { padding: .8em 1em .9em; }
        #ssr_wr .ssr-wr-head { display: flex; justify-content: space-between; align-items: flex-start; gap: .6em; margin-bottom: .55em; }
        #ssr_wr .ssr-wr-name { font-weight: 800; font-size: 1.05em; line-height: 1.2; }
        #ssr_wr .ssr-wr-head .ss_checkbox { flex: none; margin: 0; min-height: 1.9em; line-height: 1.9em; color: #fff; font-weight: 700; }
        #ssr_wr .ssr-wr-head .ss_checkbox input[disabled] ~ .checkmark { background-color: rgba(255, 255, 255, .35); }
        #ssr_wr .ssr-wr-soon { opacity: .6; cursor: not-allowed; }
        #ssr_wr .ssr-wr-tag { flex: none; font-size: .8em; font-weight: 700; padding: .15em .6em; border-radius: 1em; background: rgba(255, 255, 255, .2); white-space: nowrap; }
        #ssr_wr .ssr-wr-row { display: flex; justify-content: space-between; align-items: baseline; gap: .8em; padding: .12em 0; }
        #ssr_wr .ssr-wr-row > span { opacity: .8; }
        #ssr_wr .ssr-wr-row > b { font-weight: 700; text-align: right; overflow-wrap: anywhere; }
        #ssr_wr .ssr-wr-pb { border-top: 1px solid rgba(255, 255, 255, .3); margin-top: .3em; padding-top: .4em; }
        #ssr_wr .ssr-wr-beat { color: #ffd34d; }
        #ssr_wr .ssr-wr-foot { margin: 1.2em 0 0; font-size: .85em; opacity: .75; }
        #ssr_wr .ssr-wr-verify { margin-top: 1.2em; padding: .8em 1em; }
        #ssr_wr .ssr-wr-vhead { display: flex; justify-content: space-between; align-items: center; gap: 1em; }
        #ssr_wr .ssr-wr-vhead .ss_button { margin: 0; flex: none; }
        #ssr_wr .ssr-wr-vsub { font-size: .85em; opacity: .8; }
        #ssr_wr .ssr-wr-vres:not(:empty) { margin-top: .7em; }
        #ssr_wr .ssr-wr-v { font-weight: 800; font-size: 1.05em; margin: .2em 0; }
        #ssr_wr .ssr-wr-v.ok { color: #7dffa1; }
        #ssr_wr .ssr-wr-v.bad { color: #ff8a80; }
        #ssr_wr .ssr-wr-vsum { font-size: .85em; opacity: .85; margin-top: .3em; white-space: pre-line; }
    `;

    function installRecordsTab() {
        const ui = { tab: 'stats', wasShown: false, renderedAt: 0, html: '' };
        const shown = el => !!el && el.getClientRects().length > 0;
        const sound = n => { try { BAWK.play(n); } catch {} };
        const page = () => {
            const wrap = document.querySelector('.profile-content-wrap');
            return shown(wrap) ? wrap.querySelector('.profile-page-content') : null;
        };

        function select(tab) {
            ui.tab = tab;
            const pg = page() || document.querySelector('.profile-page-content');
            if (!pg) return;
            pg.classList.toggle('ssr-wr-open', tab === 'wr');
            for (const b of pg.querySelectorAll('.ssr-proftabs button')) {
                const on = b.dataset.tab === tab;
                b.className = `ss_button btn_md font-800 ${on ? 'btn_yolk bevel_yolk' : 'btn_blue bevel_blue'}`;
            }
            if (tab === 'wr') {
                render();
                const sec = document.getElementById('ssr_wr');
                if (sec) sec.scrollTop = 0;
            }
        }

        function render() {
            const sec = document.getElementById('ssr_wr');
            const list = sec && sec.querySelector('.ssr-wr-list');
            if (!list) return;
            ui.renderedAt = Date.now();
            const tracked = trackedIds();
            const cats = new Map();
            for (const def of records.defs) {
                if (!cats.has(def.category)) cats.set(def.category, []);
                cats.get(def.category).push(def);
            }
            let html = '';
            for (const [cat, defs] of cats) {
                html += `<section class="ssr-wr-cat"><h3 class="text-shadow-black-40 text_white nospace">${esc(cat)}</h3><div class="ssr-wr-grid">`;
                for (const def of defs) {
                    const wr = def.value, pb = pbFor(def);
                    const beat = pb !== null && wr !== null && (def.more ? pb > wr : pb < wr);
                    const show = (v, none) => v === null ? none : def.unit === 'time' ? fmtLong(v) : String(v);
                    const mode = trackMode(def);
                    const track = mode === 'track'
                        ? `<label class="ss_checkbox label">Track<input type="checkbox" data-id="${esc(def.id)}"${tracked.includes(def.id) ? ' checked' : ''}><span class="checkmark"></span></label>`
                        : mode === 'offline' ? '<span class="ssr-wr-tag" title="Measured by the offline parkour timer">Offline timer</span>'
                        : mode === 'video' ? '<span class="ssr-wr-tag" title="Verified from video only; the client doesn\'t measure it">Video only</span>'
                        : `<label class="ss_checkbox label ssr-wr-soon" title="Tracking for this record is coming soon">Track<input type="checkbox" disabled><span class="checkmark"></span></label>`;
                    html +=
                        `<div class="ssr-wr-card bg_blue3 roundme_lg text_white">` +
                        `<div class="ssr-wr-head"><span class="ssr-wr-name">${esc(def.name)}</span>${track}</div>` +
                        `<div class="ssr-wr-row"><span>Holder</span><b>${esc(def.holder ?? 'N/A')}</b></div>` +
                        `<div class="ssr-wr-row"><span>${UNIT_LABEL[def.unit]}</span><b>${esc(show(wr, 'N/A'))}</b></div>` +
                        `<div class="ssr-wr-row"><span>Version</span><b>${esc(def.version ?? 'N/A')}</b></div>` +
                        (mode === 'video' ? '' : `<div class="ssr-wr-row ssr-wr-pb"><span>PB</span><b${beat ? ' class="ssr-wr-beat" title="Better than the world record!"' : ''}>${esc(show(pb, '-'))}</b></div>`) + '</div>';
                }
                html += '</div></section>';
            }
            const info = [records.source, records.updated && `updated ${records.updated}`].filter(Boolean).join(' · ');
            html += `<p class="ssr-wr-foot text_white">${esc(info)}${info ? ' · ' : ''}Tracked records show on your split timer in public games.</p>`;
            // Refreshing every 2 s used to rebuild the cards inside the scrolling box, and
            // Chrome's scroll anchoring then moved the list each time. Only rebuild when
            // something changed, and keep the scroll position when it does.
            if (html === ui.html) return;
            ui.html = html;
            const top = sec.scrollTop;
            list.innerHTML = html;
            sec.scrollTop = top;
        }

        // Checks a run log's seal and, given its video too, that the video is the original.
        async function verifyFiles(files) {
            const out = document.querySelector('#ssr_wr .ssr-wr-vres');
            if (!out) return;
            const json = files.find(f => /\.json$/i.test(f.name) || f.type === 'application/json');
            const video = files.find(f => f !== json && (/^video\//.test(f.type) || /\.(webm|mp4)$/i.test(f.name)));
            const line = (ok, text) => `<div class="ssr-wr-v ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'} ${esc(text)}</div>`;
            if (!json) { out.innerHTML = line(false, 'Pick the run log (.json) too.'); return; }
            out.innerHTML = '<div class="ssr-wr-v">Checking…</div>';
            const res = await verifyRun(await json.text(), video || null);
            out.innerHTML = res.lines.map(([ok, text]) => line(ok, text)).join('') +
                (res.summary ? `<div class="ssr-wr-vsum">${esc(res.summary)}</div>` : '');
        }

        function inject(pg) {
            addStyle('ssrWrStyle', WR_CSS);
            const stats = pg.querySelector('.profile-stat-wrap');
            if (!stats) { warn('wr', 'profile layout not recognised – World Records tab not added'); return false; }
            pg.classList.add('ssr-tabs');
            if (!pg.querySelector('.ssr-proftabs')) {
                const bar = document.createElement('div');
                bar.className = 'ssr-proftabs';
                for (const [tab, label] of [['stats', 'Statistics'], ['wr', 'World Records']]) {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.dataset.tab = tab;
                    b.textContent = label;
                    b.addEventListener('click', () => { if (ui.tab !== tab) { sound('ui_toggletab'); select(tab); } });
                    bar.appendChild(b);
                }
                stats.parentElement.insertBefore(bar, stats);
            }
            if (!document.getElementById('ssr_wr')) {
                ui.html = '';
                const sec = document.createElement('section');
                sec.id = 'ssr_wr';
                // The cards (refreshed) and the run log checker (kept as is, with its result).
                sec.innerHTML =
                    '<div class="ssr-wr-list"></div>' +
                    '<div class="ssr-wr-verify bg_blue3 roundme_lg text_white">' +
                    '<div class="ssr-wr-vhead"><div><b>Verify a run log</b><div class="ssr-wr-vsub">Pick a run log (.json), and its video too to check it\'s the original.</div></div>' +
                    '<button type="button" class="ss_button btn_sm btn_yolk bevel_yolk" data-act="verify">Choose files…</button></div>' +
                    '<input type="file" class="ssr-wr-file" accept=".json,application/json,video/*,.webm,.mp4" multiple hidden>' +
                    '<div class="ssr-wr-vres"></div></div>';
                sec.addEventListener('change', e => {
                    if (e.target && e.target.classList && e.target.classList.contains('ssr-wr-file')) {
                        verifyFiles([...(e.target.files || [])]);
                        e.target.value = '';
                        return;
                    }
                    const id = e.target && e.target.dataset && e.target.dataset.id;
                    if (!id) return;
                    setTracked(id, e.target.checked);
                    sound('ui_onchange');
                });
                sec.addEventListener('click', e => {
                    if (e.target && e.target.dataset && e.target.dataset.act === 'verify') sec.querySelector('.ssr-wr-file').click();
                });
                stats.parentElement.insertBefore(sec, stats.nextSibling);
            }
            return true;
        }

        records.listeners.push(() => { if (ui.tab === 'wr') render(); });
        setInterval(() => {
            const pg = page();
            if (!pg) { ui.wasShown = false; return; }
            const fresh = !pg.querySelector('.ssr-proftabs') || !document.getElementById('ssr_wr');
            if (fresh && !inject(pg)) return;
            // The profile always opens on Statistics.
            if (!ui.wasShown || fresh) { ui.wasShown = true; select('stats'); }
            else if (ui.tab === 'wr' && Date.now() - ui.renderedAt > 2000) render();   // PBs may have changed
        }, 250);
    }

    // ---------------------------------------------------------------- home page

    function homePage() {
        whenReady(() => window.extern && typeof extern.play === 'function' && window.vueData && vueData.maps && vueData.playTypes, () => {
            const origPlay = extern.play;
            extern.play = function (opts) {
                if (pref(PREF_ENABLED, true) && opts && opts.playType === vueData.playTypes.createPrivate) {
                    launchOffline(vueData.maps, opts.mapIdx).catch(e => {
                        console.error(TAG, 'offline launch failed, falling back to online', e);
                        origPlay.apply(this, arguments);
                    });
                    return;
                }
                return origPlay.apply(this, arguments);
            };
            log(`v${VERSION} ready – offline private games ${pref(PREF_ENABLED, true) ? 'ON' : 'OFF'} (Settings → stopwatch tab)`);
        });
    }

    async function launchOffline(maps, mapIdx) {
        const map = maps[mapIdx] || maps[Math.floor(Math.random() * maps.length)];
        const json = await fetch(`maps/${map.filename}.json?${map.hash}`).then(r => r.json());

        const spawns = Object.keys(json.data)
            .filter(k => /^SPECIAL\.spawn/i.test(k))
            .flatMap(k => json.data[k]);
        const s = spawns.length
            ? spawns[Math.floor(Math.random() * spawns.length)]
            : { x: json.width / 2 | 0, y: json.height, z: json.depth / 2 | 0 };
        const route = ROUTES[map.filename];

        // x, y, z are the editor camera in cells: the feet land centred in the cell,
        // CAMERA_ABOVE_FEET below y.
        const q = new URLSearchParams({
            testMap: '1', sso: map.filename, ssoHash: map.hash,
            x: s.x, y: +(+s.y + CAMERA_ABOVE_FEET + SPAWN_LIFT).toFixed(3), z: s.z,
            pitch: 0, yaw: route ? route.face : 0,
        });
        location.assign(`${location.pathname}?${q}`);
    }

    // ------------------------------------------------------------- offline page

    function offlinePage() {
        const file = params.get('sso');
        const hash = params.get('ssoHash') || '';
        const mapUrl = `maps/${file}.json?${hash}`;
        const lightUrl = `maps/${file}.lightmap?${hash}`;

        // --- Serve the map files in place of localStorage --------------------
        const cache = {};
        const toJsonArray = bytes => '[' + Array.prototype.join.call(bytes, ',') + ']';
        fetch(mapUrl).then(r => r.text()).then(t => { cache.mapBackup ??= t; }).catch(() => {});
        fetch(lightUrl).then(r => r.arrayBuffer()).then(b => { cache.lightmap ??= toJsonArray(new Uint8Array(b)); }).catch(() => {});

        // Sync fallback in case the engine asks before the prefetch lands.
        const syncGet = (url, binary) => {
            const x = new XMLHttpRequest();
            x.open('GET', url, false);
            if (binary) x.overrideMimeType('text/plain; charset=x-user-defined');
            x.send();
            if (x.status !== 200) throw new Error(`${TAG} ${url} -> ${x.status}`);
            if (!binary) return x.responseText;
            const s = x.responseText, out = new Uint8Array(s.length);
            for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
            return toJsonArray(out);
        };

        const origGetItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
            if (this === window.localStorage) {
                if (key === 'mapBackup') return cache.mapBackup ??= syncGet(mapUrl, false);
                if (key === 'lightmap') return cache.lightmap ??= syncGet(lightUrl, true);
            }
            return origGetItem.call(this, key);
        };

        // --- Engine hooks -------------------------------------------------------
        const EPS = 0.01;                     // ms past a tick boundary that we step at
        const MAX_CATCHUP = 3000;             // ticks stepped in one frame before giving up
        const REJOIN_EVENTS = new Set(['joined', 'playerAdded', 'ready']);
        const eng = {
            game: null,
            next: null,         // engine time of the next tick step (latest possible boundary + EPS)
            slack: 0,           // how much earlier than `next − EPS` that boundary might be
            lastCall: null,     // engine time of the last frame() call
            stepPos: null,      // feet after the last tick we stepped
            hud: null,          // HUD after the last tick
            home: null,         // the page's own play_offline(...) arguments: the map's real start
            suppress: 0,        // until this time, hide re-join events (our own play_offline)
            ready: false,
            ticks: 0,           // ticks stepped (debug)
            resyncs: 0,         // times a tick ran outside our steps and we re-aligned (debug)
        };

        // Make the engine use its own no-worker path, so the Game object lives on this page.
        try { delete HTMLCanvasElement.prototype.transferControlToOffscreen; } catch {}
        if (typeof HTMLCanvasElement !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype) {
            warn('worker', 'could not keep the engine on the page – the run timer is off');
        }

        // wasm-bindgen registers each Game with a FinalizationRegistry in its constructor.
        const FR = window.FinalizationRegistry;
        if (typeof FR === 'function' && FR.prototype && typeof FR.prototype.register === 'function') {
            const origRegister = FR.prototype.register;
            FR.prototype.register = function (target) {
                try {
                    if (target && typeof target.hud === 'function' && typeof target.frame === 'function' &&
                        typeof target.play_offline === 'function' && typeof target.command === 'function') onGame(target);
                } catch (e) { warn('hook', 'engine hook failed – the run timer is off', e); }
                return origRegister.apply(this, arguments);
            };
        } else {
            warn('fr', 'FinalizationRegistry not found – the run timer is off');
        }

        const wrap = (obj, name, make) => {
            const orig = obj[name];
            if (typeof orig !== 'function') { warn('wrap:' + name, `Game.${name} not found (game updated?)`); return; }
            obj[name] = make(orig);
        };

        function onGame(game) {
            eng.game = game;
            eng.next = null;
            eng.slack = 0;
            eng.lastCall = null;
            const proto = Object.getPrototypeOf(game);
            if (proto.__ssrHooked) return;
            proto.__ssrHooked = true;
            wrap(proto, 'frame', orig => function (now, w, h) {
                return this === eng.game ? engineFrame(this, orig, now, w, h) : orig.apply(this, arguments);
            });
            wrap(proto, 'command', orig => function (json) {
                const r = orig.apply(this, arguments);
                if (this === eng.game) { try { onCommand(json); } catch (e) { warn('command', 'command hook failed', e); } }
                return r;
            });
            wrap(proto, 'play_offline', orig => function () {
                if (this === eng.game && !eng.home) eng.home = [...arguments];
                return orig.apply(this, arguments);
            });
            wrap(proto, 'events', orig => function () {
                const s = orig.apply(this, arguments);
                return this === eng.game ? filterEvents(s) : s;
            });
            log('engine hooked (runs on the page)');
        }

        const readHud = game => {
            try { return JSON.parse(game.hud()); } catch (e) { warn('hud', 'could not read the HUD', e); return null; }
        };
        const samePos = (a, b) => !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

        // `frame(now)` runs every tick due by `now`. We run them ourselves, one per call
        // and just past each 33.3 ms boundary of the engine's tick clock (which starts at
        // its first frame), reading the HUD after each. Then the real call draws, kept
        // short of the next boundary so it never runs a tick itself.
        function engineFrame(game, orig, now, w, h) {
            if (typeof now !== 'number' || !isFinite(now)) return orig.call(game, now, w, h);
            if (eng.next === null) eng.next = now + TICK_MS + EPS;
            let n = 0;
            while (eng.next <= now && n < MAX_CATCHUP) {
                orig.call(game, eng.next, 0, 0);
                eng.lastCall = eng.next;
                eng.next += TICK_MS;
                n++;
                eng.ticks++;
                try { onTick(game); } catch (e) { warn('tick', 'tick handler failed', e); }
            }
            if (eng.next <= now) {
                // Stalled for minutes: let the engine catch up alone and start over.
                warn('stall', 'long stall – run abandoned');
                pk.abandon('stall');
                eng.next = now + TICK_MS + EPS;
                eng.slack = 0;
                eng.lastCall = now;
                return orig.call(game, now, w, h);
            }
            const prevCall = eng.lastCall;
            const drawAt = Math.max(prevCall ?? now, Math.min(now, eng.next - eng.slack - 2 * EPS));
            const r = orig.call(game, drawAt, w, h);
            eng.lastCall = drawAt;
            // Safety net: if a tick ran inside the drawing call anyway (we moved without a
            // step), the engine's tick clock isn't where we assumed. Its boundary lies
            // between the previous call and this one: step after that window from now on,
            // and draw before it.
            if (eng.stepPos && pk.running() && prevCall !== null) {
                const hud = readHud(game);
                if (hud && hud.inPlay && Array.isArray(hud.pos) && !samePos(hud.pos, eng.stepPos)) {
                    eng.resyncs++;
                    eng.next = drawAt + TICK_MS + EPS;
                    eng.slack = Math.min(drawAt - prevCall, TICK_MS / 2);
                    warn('resync', 'tick clock re-aligned (one split may be off by up to a tick)');
                    eng.ticks++;
                    try { onTick(game); } catch (e) { warn('tick', 'tick handler failed', e); }   // count the tick that slipped through
                }
            }
            return r;
        }

        function onTick(game) {
            const hud = readHud(game);
            if (!hud) return;
            eng.hud = hud;
            eng.stepPos = hud.pos;
            if (!eng.ready && hud.ready) { eng.ready = true; onReady(); }
            pk.tick(hud);
        }

        function onCommand(json) {
            let t = null;
            try { t = JSON.parse(json).t; } catch {}
            if (t === 'respawn') {
                // The respawn happens inside command(): the HUD already has the spawn.
                const hud = readHud(eng.game);
                if (hud && hud.pos) eng.stepPos = hud.pos;
                pk.onRespawn(hud);
            } else if (t === 'removeFromPlay') {
                pk.abandon('left play');
            }
        }

        // play_offline() again (F6 / F7) re-joins: the page would answer the new `ready`
        // with its pause menu. Hide those events for a moment.
        function filterEvents(s) {
            if (!eng.suppress || s === '[]' || typeof s !== 'string') return s;
            if (performance.now() > eng.suppress) { eng.suppress = 0; return s; }
            let list;
            try { list = JSON.parse(s); } catch { return s; }
            const kept = list.filter(e => !(e && REJOIN_EVENTS.has(e.t)));
            if (list.some(e => e && e.t === 'ready')) eng.suppress = 0;
            return kept.length === list.length ? s : JSON.stringify(kept);
        }

        function playOffline(args) {
            eng.suppress = performance.now() + 3000;
            eng.game.play_offline(...args);
        }

        // Test mode never takes down the site's loading screen (its startup check waits
        // for the menu's paper doll, which test mode doesn't load).
        let loaderHidden = false;
        function hideLoader() {
            if (loaderHidden) return;
            loaderHidden = true;
            try { if (window.Loader && typeof Loader.hide === 'function') Loader.hide(); } catch (e) { warn('loader', 'Loader.hide failed', e); }
            try { if (window.vueApp && typeof vueApp.hideSpinner === 'function') vueApp.hideSpinner(); } catch {}
        }
        function onReady() {
            hideLoader();
            pk.setup();
            pk.render();
        }
        // Without the engine hook: hide it once the game canvas shows.
        whenReady(() => {
            const c = document.getElementById('rustCanvas');
            return !!c && c.style.display !== 'none' && performance.now() > 4000;
        }, () => setTimeout(hideLoader, 1500), 500);

        // --- Run timer & splits ------------------------------------------------
        const pk = window.__ssrParkour = {
            setupDone: false,
            chain: [],          // times of the real runs finished in a row (for "average of N")
            route: null,        // { face, zones, names }
            finish: null,
            sp: null,           // SplitSet
            mapName: file,
            practice: false,    // started at a practice spawn (F7)

            setup() {
                if (this.setupDone) return true;
                if (!cache.mapBackup) return false;
                this.finish = computeFinish(cache.mapBackup);
                try { this.mapName = JSON.parse(cache.mapBackup).name || file; } catch {}
                const def = ROUTES[file];
                this.route = def
                    ? { face: def.face, zones: def.splits.map(([, z]) => compileZone(z)), names: [...def.splits.map(s => s[0]), def.last] }
                    : { zones: [], names: ['Finish'] };
                this.sp = new SplitSet(STORE_PREFIX + file, this.route.names);
                this.setupDone = true;
                return true;
            },

            running() { const r = this.sp && this.sp.run; return !!r && (r.state === 'armed' || r.state === 'running'); },

            // How many plane splits lie behind `pos` (a practice spawn past some lane walls).
            skipBehind(pos) {
                const zones = this.route.zones;
                let n = 0;
                while (n < zones.length && zones[n].type === 'axis' && pos[zones[n].axis] >= zones[n].at) n++;
                return n;
            },

            // After every respawn (Play, Reset Run, F6): a fresh run from where we stand.
            onRespawn(hud) {
                if (!this.setup()) return;
                this.abandon('respawn');
                if (this.practice) this.chain = [];        // a practice run breaks "in a row"
                const pos = hud && Array.isArray(hud.pos) ? hud.pos : null;
                // If the engine already has us in play at the spawn (Reset Run), that's t = 0 and
                // the first tick's movement counts. From the menu (Play) it puts us there on the
                // next tick: the run is "armed" until then (the HUD still has where we were), and
                // that first in-play tick is t = 0.
                const live = !!pos && !!hud && hud.inPlay === true;
                // Plane splits already behind a practice spawn are skipped up front, judged from
                // the spawn itself: now if we're there, else at the first in-play tick.
                const next = live ? this.skipBehind(pos) : 0;
                const r = this.sp.start(this.practice, {
                    state: live ? 'running' : 'armed', ticks: 0, prev: live ? [+pos[0], +pos[1], +pos[2]] : null, next, armedTicks: 0,
                    t0Perf: live ? performance.now() : null,
                    log: {
                        v: VERSION, kind: 'parkour', map: file, hash, when: Date.now(), practice: this.practice,
                        start: pos ? { pos, yaw: hud.look ? hud.look[0] : null } : null,
                        splits: [], result: null,
                    },
                });
                this.sp.skipTo(next);
                r.time = 0;
                // Record real runs (not practice): kept if finished, thrown away otherwise.
                if (!this.practice) this.clip = recorder.start('parkour');
                this.render();
            },

            abandon(why) {
                const r = this.sp && this.sp.run;
                if (!r || r.state === 'finished') return;
                if (r.state === 'running' && r.log) this.saveLog(r, why);
                if (r.state === 'running' && !r.practice) this.chain = [];   // an unfinished run breaks "in a row"
                if (this.clip) { recorder.end(this.clip, false); this.clip = null; }
                this.sp.abandon();
                this.render();
            },

            saveLog(r, result) {
                r.log.result = result;
                r.log.ticks = r.ticks;
                r.log.time = Math.round(r.time * 1000) / 1000;
                appendRun(file, r.log);
            },

            // Once per physics tick, after it ran: hud.pos is our feet.
            tick(hud) {
                const r = this.sp && this.sp.run;
                if (!r || (r.state !== 'armed' && r.state !== 'running')) return;
                const p = hud.pos;
                if (!Array.isArray(p)) { warn('pos', 'the HUD has no position – the run timer is off'); return; }
                const cur = [+p[0], +p[1], +p[2]];
                if (r.state === 'armed') {
                    if (!hud.inPlay) {
                        // Waiting for the respawn to land; give up after 3 s.
                        if (++r.armedTicks > 90) { warn('armed', 'respawn never put us in play – run dropped'); this.sp.abandon(); this.render(); }
                        return;
                    }
                    // First tick in play since the respawn: this is t = 0.
                    r.state = 'running';
                    r.prev = cur;
                    r.t0Perf = performance.now();
                    r.next = this.skipBehind(cur);
                    this.sp.skipTo(r.next);
                    r.log.start = { pos: cur, yaw: hud.look ? hud.look[0] : null };
                    this.renderTimer();
                    return;
                }
                if (!hud.inPlay) { this.abandon('left play'); return; }
                r.ticks++;
                const at = t => (r.ticks - 1 + t) * TICK_MS;
                if (r.ticks === 1 && Math.hypot(cur[0] - r.prev[0], cur[1] - r.prev[1], cur[2] - r.prev[2]) > 2) {
                    // The respawn landed a tick late (we started from where we were before it).
                    r.prev = cur;
                    r.time = TICK_MS;
                    this.renderTimer();
                    return;
                }

                // Checkpoints: the first remaining zone crossed this step counts, and any
                // before it are recorded as skipped (several can fall in one step).
                const zones = this.route.zones;
                for (let n = r.next; n < zones.length;) {
                    const t = crossing(zones[n], r.prev, cur);
                    if (t === null) { n++; continue; }
                    this.sp.skipTo(n);
                    this.split(at(t), r.ticks - 1 + t);
                    n = r.next;
                }

                const f = this.finish && crossing(this.finish, r.prev, cur);
                if (f !== null && f !== undefined) {
                    const time = at(f);
                    r.log.splits.push([this.route.names.length - 1, +(r.ticks - 1 + f).toFixed(4), +time.toFixed(3)]);
                    const res = this.sp.finish(time);
                    r.next = this.route.names.length;
                    this.finished(r, res);
                } else {
                    r.time = r.ticks * TICK_MS;
                }
                r.prev = cur;
                this.renderTimer();
            },

            split(time, tick) {
                const r = this.sp.run, i = r.splits.length;
                r.log.splits.push([i, +tick.toFixed(4), +time.toFixed(3)]);
                this.sp.split(time);
                r.next = Math.max(r.next, i + 1);
            },

            finished(r, res) {
                this.saveLog(r, 'finished');
                {
                    const saves = res.practice ? [] : [{ id: file, name: this.mapName, label: this.mapName, value: Math.round(r.time * 1000) / 1000, unit: 'time', pb: !!res.pb, offline: true }];
                    const rs = recSettings();
                    const withLog = rs.log && clipKeeps(saves, { onlyPB: rs.logOnlyPB }, []).length > 0;
                    const meta = { kind: 'parkour', date: new Date(r.log.when), saves, log: r.log, withLog };
                    if (this.clip) {
                        recorder.end(this.clip, clipKeeps(saves, { onlyPB: rs.onlyPB }, []).length > 0, { ...meta, spawnAt: r.t0Perf !== null ? r.t0Perf - this.clip.t0 : undefined });
                        this.clip = null;
                    } else if (withLog) recorder.saveLog(meta);
                }
                const names = this.route.names;
                log(`run finished${r.practice ? ' (practice)' : ''}: ${fmtTime(r.time)} (${r.ticks} ticks)`,
                    r.splits.map((t, i) => `${names[i]} ${t === null ? '-' : fmtSplit(t)}`).join(' | '));
                if (res.practice) { toast(`Practice – ${fmtTime(r.time)}`); return; }
                let msg;
                if (res.pb) {
                    this.sp.store.pbLog = r.log;
                    this.sp.save();
                    msg = res.old !== null ? `New PB! ${fmtTime(r.time)} (−${fmtSplit(res.old - r.time)})` : `First PB: ${fmtTime(r.time)}`;
                } else {
                    msg = `Finished – ${fmtTime(r.time)}`;
                }
                // Averages of N completions in a row.
                this.chain.push(r.time);
                if (this.chain.length > 20) this.chain.shift();
                for (const n of this.avgRuns()) {
                    const avg = this.chainAvg(n);
                    if (avg === null) continue;
                    const st = loadJSON(avgKey(n, file), null) || { best: null };
                    if (st.best === null || avg < st.best) {
                        saveJSON(avgKey(n, file), { best: avg, runs: this.chain.slice(-n), when: Date.now(), v: VERSION });
                        msg += ` · New avg of ${n}: ${fmtTime(avg)}`;
                    } else msg += ` · Avg of ${n}: ${fmtTime(avg)}`;
                }
                toast(msg);
                this.render();
            },

            // "N completions in a row" records for this map (records.json), e.g. [3].
            avgRuns() {
                const set = new Set(records.defs.filter(d => d.kind === 'parkourAvg' && d.map === file && d.runs).map(d => d.runs));
                return [...set].sort((a, b) => a - b);
            },
            chainAvg(n) {
                if (this.chain.length < n) return null;
                return this.chain.slice(-n).reduce((a, b) => a + b, 0) / n;
            },

            // Reset Run / F6: back to the start with a fresh run, without pausing.
            restart() {
                const g = eng.game;
                if (!g || !this.setup()) return false;
                this.abandon('reset');
                g.command(JSON.stringify({ t: 'removeFromPlay' }));
                g.command(JSON.stringify({ t: 'respawn' }));
                return true;
            },

            // F7: the start moves to where we stand, facing where we look.
            setPractice() {
                const h = eng.hud;
                if (!eng.game || !h || !h.inPlay || !Array.isArray(h.pos)) return false;
                const [x, y, z] = h.pos;
                const yaw = h.look ? +h.look[0] : 0;
                const cls = eng.home ? eng.home[5] : 0;
                playOffline([x - 0.5, y + CAMERA_ABOVE_FEET + SPAWN_LIFT, z - 0.5, yaw, 0, cls]);
                this.practice = true;
                return true;
            },

            // F6: the map's real start.
            goHome() {
                if (!eng.game) return false;
                if (this.practice && eng.home) playOffline(eng.home);
                this.practice = false;
                return this.restart();
            },

            resetSplits() {
                if (!this.setup()) return;
                this.sp.reset();
                this.render();
            },

            renderTimer() {
                const box = document.getElementById('shellStreakContainer');
                if (box) {
                    addStyle('ssoOfflineStyle', OFFLINE_CSS);
                    let el = document.getElementById('ssoTimer');
                    if (!el || el.parentNode !== box) {
                        el = el || document.createElement('span');
                        el.id = 'ssoTimer';
                        el.className = 'h1 text_yellow';
                        box.appendChild(el);
                    }
                    const r = this.sp && this.sp.run;
                    el.textContent = fmtTime(r ? r.time : 0);
                    el.classList.toggle('sso-finished', !!r && r.state === 'finished');
                }
                this.render();
            },

            render() {
                if (!this.setupDone) return;
                const r = this.sp.run;
                renderPanel({
                    sp: this.sp,
                    title: this.mapName,
                    practice: r && r.practice ? `PRACTICE – ${bindLabel('home')} for real start` : (this.practice ? `Practice spawn set – ${bindLabel('reset')} to use it` : ''),
                    hint: `${bindLabel('bestView')} ${pref(PREF_BEST_VIEW, false) ? 'PB' : 'best segs'} · ${bindLabel('panel')} hide`,
                    extra: this.avgRuns().map(n => {
                        const best = (loadJSON(avgKey(n, file), null) || {}).best ?? null, avg = this.chainAvg(n);
                        return {
                            label: `Avg of ${n} in a row`,
                            value: avg !== null ? fmtSplit(avg) : `${this.chain.length}/${n}`,
                            cls: avg !== null && best !== null && avg <= best ? 'gold' : '',
                            title: `Best average of ${n}: ${best !== null ? fmtSplit(best) : '-'}`,
                        };
                    }),
                    resetLabel: "Reset this map's splits",
                    onReset: () => { if (confirm(`Reset PB, best segments and attempts for ${this.mapName}?`)) this.resetSplits(); },
                    place: el => {
                        // In the leaderboard's spot (top left). The pause menu moves the
                        // leaderboard, so only measure it while playing.
                        if (document.querySelector('.is-paused')) return;
                        const list = document.getElementById('playerList');
                        const lb = list && list.getBoundingClientRect();
                        if (lb && lb.width && lb.height) {
                            el.style.left = Math.round(lb.left) + 'px';
                            el.style.top = Math.round(lb.top) + 'px';
                        }
                    },
                });
            },
        };
        window.__ssr = { VERSION, eng, pk, SplitSet, crossing, computeFinish, visibleRows, savedBinds, pbFor, records, recorder };

        // Draw 00:00.000 and the splits as soon as the game screen exists, and keep the panel
        // in place between runs (during a run it redraws every tick).
        whenReady(() => document.getElementById('shellStreakContainer') && cache.mapBackup, () => {
            pk.setup();
            pk.renderTimer();
            setInterval(() => { if (!pk.running()) pk.render(); }, 500);
        }, 250);

        // Losing mouse capture (Esc, alt-tab) abandons the run; Play starts a new one.
        document.addEventListener('pointerlockchange', () => {
            if (!document.pointerLockElement) pk.abandon('esc');
        });

        // Leaving goes back to the plain home page (test mode would stay on ?testMap).
        whenReady(() => window.extern && typeof extern.leaveGame === 'function', () => {
            extern.leaveGame = () => location.assign(location.pathname);
        });

        // Our keybinds (Settings → the stopwatch tab); mouse buttons count too ("MOUSE n").
        const onBind = (code, e) => {
            const id = actionFor(code);
            if (!id || id === 'arm') return;   // arm: the recorder's own key handler
            e.preventDefault();
            e.stopPropagation();
            if (id === 'panel') {
                setPref(PREF_SPLITS, !pref(PREF_SPLITS, true));
                pk.render();
                return;
            }
            if (id === 'bestView') {
                setPref(PREF_BEST_VIEW, !pref(PREF_BEST_VIEW, false));
                pk.render();
                toast(pref(PREF_BEST_VIEW, false) ? 'Splits: best segments' : 'Splits: PB');
                return;
            }
            if (!eng.game) { toast('The run timer is off (engine hook not found)'); return; }
            if (id === 'reset') {
                if (pk.restart()) toast(pk.practice ? 'Run restarted (practice spawn)' : 'Run restarted');
            } else if (id === 'practice') {
                if (!pk.setPractice()) { toast('Click Play first'); return; }
                toast(`Practice spawn set here – ${bindLabel('reset')} to use it, ${bindLabel('home')} for the real start`);
                pk.render();
            } else if (id === 'home') {
                if (pk.goHome()) toast('Back to the real start');
            }
        };
        window.addEventListener('mousedown', e => onBind('MOUSE ' + e.button, e), true);
        window.addEventListener('keydown', e => { if (!e.repeat) onBind(e.code, e); }, true);

        log(`v${VERSION} offline map: ${file}`);
    }

    // ------------------------------------------------------------------ public

    // Public lobbies, read-only: watch the engine worker's messages and use only our
    // own spawn / kill / death events.
    function publicRecords() {
        const pub = window.__ssrPublic = {
            active: false,      // in a public match (hud.game.private === false)
            game: null,         // hud.game: { gameType, mapIdx, private, … }
            lastFrameAt: -1e9,
            life: null,         // the current life's log
            // Every trackable record is measured in every life (PBs build up whether or not
            // it's tracked); the panel shows only the tracked ones.
            //   killstreak:    a one-split SplitSet; its time = the life's Nth allowed kill
            //   highestStreak: { best, attempts } + this life's count
            //   powerup:       { best } (ms) + the running activation
            // A record's attempt ends ("void") when its rule is broken, until the next spawn.
            recs: [],

            makeRec(def) {
                const key = REC_PREFIX + def.id;
                if (def.kind === 'killstreak') return { def, key, sp: new SplitSet(key, [def.id], true), on: false, void: null, count: 0 };
                const st = loadJSON(key, null);
                return { def, key, st: st && typeof st === 'object' ? st : { best: null, attempts: 0 }, on: false, void: null, count: 0, lifeBest: false, active: null, last: null };
            },

            setRecords(defs) {
                const old = new Map(this.recs.map(r => [r.def.id, r]));
                this.recs = defs.filter(canTrack).map(def => {
                    const o = old.get(def.id);
                    if (o && o.def.kind === def.kind && o.def.kills === def.kills) { o.def = def; return o; }
                    return this.makeRec(def);
                });
            },

            onFrame(d, t) {
                let hud;
                try { hud = JSON.parse(d[4]); } catch { return; }
                if (!hud || typeof hud !== 'object') return;
                this.lastFrameAt = t;
                const g = hud.game;
                if (!g || g.private !== false) {
                    if (this.active) { this.endLife(t, 'left game'); this.active = false; this.render(); }
                    return;
                }
                this.active = true;
                this.game = g;
                if (this.life && !this.life.end) this.onHud(t, hud);
                if (d[3] && d[3] !== '[]') {
                    let list = [];
                    try { list = JSON.parse(d[3]); } catch {}
                    for (const e of list) {
                        if (!e) continue;
                        if (e.t === 'respawned' && e.me) this.onSpawn(t, hud);
                        else if (e.t === 'killed' && e.isMeVictim) this.endLife(t, 'died');
                        else if (e.t === 'killed' && e.isMeKiller) this.onKill(t, e);
                        else if (e.t === 'hitMe') this.breakRule(t, r => r.def.condition === 'noDamage', 'hit');
                        else if (e.t === 'meta' && e.kind === 'spatula') this.onSpatula(t, e);
                        else if (e.t === 'ping' && this.life && !this.life.end && typeof e.ms === 'number') this.life.pings.push(Math.round(e.ms));
                    }
                }
                const life = this.life;
                if (life && !life.end) {
                    if (hud.inPlay) { life.seenInPlay = true; if (life.pausedAt !== null) this.resume(t); }
                    else if (life.seenInPlay && life.pausedAt === null) this.pause(t);   // despawned / paused: not a death
                }
            },

            // Time into the life, leaving out time spent despawned.
            lifeTime(t, life = this.life) {
                if (!life) return 0;
                return t - life.spawnT - life.pausedTotal - (life.pausedAt !== null ? t - life.pausedAt : 0);
            },
            // Despawning (or pausing) without dying doesn't end the life: its clocks stop until
            // the next spawn picks it back up.
            pause(t) {
                const life = this.life;
                if (!life || life.end || life.pausedAt !== null) return;
                life.pausedAt = t;
                this.render();
            },
            resume(t) {
                const life = this.life;
                if (!life || life.end || life.pausedAt === null) return;
                const d = t - life.pausedAt;
                life.pauses.push([round1(life.pausedAt - life.spawnT - life.pausedTotal), round1(d)]);
                life.pausedTotal += d;
                life.pausedAt = null;
                life.base = null;       // a new spawn point is not "moving"
                life.hp = null;
                this.render();
            },

            onSpawn(t, hud) {
                if (this.life && !this.life.end && this.life.pausedAt !== null) { this.resume(t); return; }   // back from a despawn
                this.endLife(t, 'respawned');
                const g = this.game || {};
                const maps = window.vueData && vueData.maps;
                this.life = {
                    v: VERSION, kind: 'life', when: Date.now(), clock: clock.id,
                    mode: g.gameType, mapIdx: g.mapIdx, map: maps && maps[g.mapIdx] ? maps[g.mapIdx].name : null,
                    spawnT: t, kills: [], pings: [], end: null, seenInPlay: false,
                    voids: {}, powerups: [],
                    pauses: [], pausedTotal: 0,     // [time into the life, how long] per despawn
                    saves: [],      // records completed (fastest) or beaten (highest, power-ups) this life
                    // live state (not saved)
                    me: hud && hud.me, base: null, baseAt: 0, hp: null, carrying: false, pausedAt: null,
                };
                for (const rec of this.recs) {
                    const def = rec.def;
                    rec.on = !def.modes || def.modes.includes(g.gameType);
                    rec.void = null;
                    rec.count = 0;
                    if (!rec.on) continue;
                    if (rec.sp) rec.sp.start(false, { log: this.life });
                    else if (def.kind === 'highestStreak') {
                        rec.st.attempts = (rec.st.attempts || 0) + 1;
                        rec.lifeBest = false;
                        rec.log = this.life;
                        saveJSON(rec.key, rec.st);
                    } else { rec.active = null; rec.last = null; rec.lifeBest = false; rec.log = this.life; }
                }
                // The clip that started when we went back into play, or one from now.
                this.clip = recorder.pending || recorder.start('public');
                recorder.pending = null;
                this.render();
            },

            // Our own HUD each frame: movement, health, weapon slot, power-ups.
            onHud(t, hud) {
                const life = this.life;
                if (hud.me !== undefined && hud.me !== null) life.me = hud.me;
                // Without Moving: the egg may settle straight down onto the floor in its first
                // half second; after that any change of position counts as moving.
                const p = Array.isArray(hud.pos) ? hud.pos : null;
                if (p && hud.inPlay) {
                    const b = life.base;
                    if (!b) { life.base = p.slice(); life.baseAt = t; }
                    else {
                        const eps = 0.005;
                        const same = Math.abs(p[0] - b[0]) <= eps && Math.abs(p[2] - b[2]) <= eps;
                        if (same && p[1] <= b[1] + eps && t - life.baseAt < 600) life.base = p.slice();
                        else if (!same || Math.abs(p[1] - b[1]) > eps) this.breakRule(t, r => r.def.condition === 'noMove', 'moved');
                    }
                }
                // Without Taking Damage: health going down (a hit, a fall); "hitMe" events too.
                if (typeof hud.hp === 'number') {
                    if (life.hp !== null && hud.hp < life.hp) this.breakRule(t, r => r.def.condition === 'noDamage', 'hit');
                    life.hp = hud.hp;
                }
                // Without Secondaries: holding the pistol at all ends it.
                if (hud.slot === PISTOL_SLOT) this.breakRule(t, r => r.def.weapons === 'noSecondary', 'pistol');
                // Power-up streaks: how long each stays on.
                if (typeof hud.streaks === 'number') {
                    for (const rec of this.recs) {
                        if (rec.def.kind !== 'powerup' || !rec.on) continue;
                        const on = (hud.streaks & POWERUP_BITS[rec.def.powerup]) !== 0;
                        if (on && rec.active === null) rec.active = t;
                        else if (!on && rec.active !== null) this.closePowerup(rec, t);
                    }
                }
            },

            // A record's rule is broken: its attempt ends for this life.
            breakRule(t, match, why) {
                const life = this.life;
                if (!life || life.end) return;
                for (const rec of this.recs) {
                    if (!rec.on || rec.void || !match(rec)) continue;
                    rec.void = why;
                    life.voids[rec.def.id] = [round1(this.lifeTime(t)), why];
                    const r = rec.sp && rec.sp.run;
                    if (r && r.state === 'running') { r.time = this.lifeTime(t); r.voided = why; rec.sp.stop(); }
                }
            },

            onSpatula(t, e) {
                const life = this.life;
                if (!life || life.end) return;
                const carrying = life.me !== null && life.me !== undefined && e.holder === life.me;
                if (life.carrying && !carrying) {
                    // A carry ended: the spatula streak starts over with the next one.
                    for (const rec of this.recs) if (rec.on && rec.def.condition === 'spatula') rec.count = 0;
                }
                life.carrying = carrying;
            },

            closePowerup(rec, t) {
                const dur = t - rec.active;
                const life = this.life;
                if (life) life.powerups.push([rec.def.powerup, round1(this.lifeTime(rec.active)), round1(dur)]);
                rec.active = null;
                rec.last = dur;
                if (rec.st.best === null || rec.st.best === undefined || dur > rec.st.best) {
                    const old = rec.st.best;
                    rec.st.best = dur;
                    rec.lifeBest = true;
                    saveJSON(rec.key, rec.st);
                    if (life) life.saves.push({ id: rec.def.id, name: rec.def.name, label: rec.def.label, value: Math.round(dur), unit: 'time', pb: true });
                    toast(`${rec.def.name}: ${fmtTime(dur)}${old !== null && old !== undefined ? ' – New PB!' : ' – First PB!'}`);
                }
            },

            onKill(t, e) {
                const life = this.life;
                if (!life || life.end || life.pausedAt !== null) return;   // after our death, or while despawned: doesn't count
                const time = this.lifeTime(t);
                const dmg = typeof e.victimDmgType === 'number' ? e.victimDmgType : e.killerDmgType;
                life.kills.push([round1(time), e.killerStreak, dmg]);
                for (const rec of this.recs) {
                    if (!rec.on || rec.void) continue;
                    const def = rec.def;
                    if (def.kind === 'powerup') continue;
                    if (!weaponAllowed(def.weapons, dmg)) { this.breakRule(t, r => r === rec, 'weapon'); continue; }
                    if (def.kind === 'highestStreak') {
                        if (def.condition === 'spatula' && !life.carrying) continue;
                        rec.count++;
                        if (rec.st.best === null || rec.st.best === undefined || rec.count > rec.st.best) { rec.st.best = rec.count; rec.lifeBest = true; saveJSON(rec.key, rec.st); }
                        continue;
                    }
                    // killstreak
                    rec.count++;
                    if (rec.sp.run.state !== 'running' || rec.count !== def.kills) continue;
                    const res = rec.sp.finish(time);
                    rec.sp.run.oldPb = res.old;
                    life.saves.push({ id: def.id, name: def.name, label: def.label, value: Math.round(time), unit: 'time', pb: !!res.pb });
                    if (res.pb) { const { seenInPlay, spawnT, me, base, baseAt, hp, carrying, pausedAt, ...lg } = life; rec.sp.store.pbLog = { ...lg, kills: life.kills.slice() }; rec.sp.save(); }
                    toast(`${def.name}: ${fmtTime(time)}${res.pb ? (res.old !== null ? ` – New PB! (−${fmtSplit(res.old - time)})` : ' – First PB!') : ''}`);
                }
                this.render();
            },

            endLife(t, why) {
                const life = this.life;
                if (!life || life.end) return;
                life.end = [round1(this.lifeTime(t)), why];
                for (const rec of this.recs) {
                    if (!rec.on) continue;
                    const r = rec.sp && rec.sp.run;
                    if (r && r.state === 'running') { r.time = this.lifeTime(t); rec.sp.stop(); }
                    if (rec.def.kind === 'powerup' && rec.active !== null) this.closePowerup(rec, t);
                    if (rec.def.kind === 'highestStreak' && rec.lifeBest) life.saves.push({ id: rec.def.id, name: rec.def.name, label: rec.def.label, value: rec.st.best, unit: 'streak', pb: true });
                }
                const { seenInPlay, spawnT, me, base, baseAt, hp, carrying, pausedAt, ...saved } = life;
                appendRun('public', saved);
                // The clip and run log of this life: kept if it completed (or beat) a tracked record.
                {
                    const rs = recSettings(), tracked = trackedIds();
                    const clipKept = clipKeeps(life.saves, { onlyPB: rs.onlyPB }, tracked);
                    const logKept = rs.log ? clipKeeps(life.saves, { onlyPB: rs.logOnlyPB }, tracked) : [];
                    const first = clipKept.length ? clipKept : logKept;
                    const meta = { kind: 'public', date: new Date(life.when), saves: [...first, ...life.saves.filter(x => !first.includes(x))], log: saved, withLog: logKept.length > 0 };
                    if (this.clip) { recorder.end(this.clip, clipKept.length > 0, { ...meta, spawnAt: life.spawnT - this.clip.t0 }); this.clip = null; }
                    else if (meta.withLog) recorder.saveLog(meta);
                }
                this.render();
            },

            visible() { return this.active && clock.now() - this.lastFrameAt < 2000; },

            // Tracked records, one row each: name | vs PB | value. In a life a fastest-
            // killstreak row runs until its Nth kill and then stops, a highest-streak row
            // counts kills, a power-up row times the power-up; the big timer is the life
            // itself. A row whose rule broke leaves the panel for the rest of the life.
            // Between lives rows show PBs.
            shownRecs() {
                const ids = trackedIds();
                return this.recs.filter(r => ids.includes(r.def.id));
            },

            render() {
                let el = document.getElementById('ssoSplits');
                const recs = this.shownRecs();
                if (!this.visible() || !recs.length) { if (el) el.style.display = 'none'; return; }
                if (!document.body) return;
                addStyle('ssoPanelStyle', PANEL_CSS);
                if (!el) {
                    el = document.createElement('div');
                    el.id = 'ssoSplits';
                    el.addEventListener('click', e => {
                        if (e.target.classList.contains('sso-reset') && el._onReset) el._onReset();
                    });
                    document.body.appendChild(el);
                }
                el.classList.toggle('sso-public', true);
                if (el.style.setProperty) el.style.setProperty('--ssr-title-size', uiSettings().titleSize + 'px');
                el._onReset = () => {
                    if (!confirm('Reset your PBs and attempts for the records on this panel?')) return;
                    for (const rec of this.shownRecs()) {
                        if (rec.sp) rec.sp.reset();
                        else { rec.st = { best: null, attempts: 0 }; saveJSON(rec.key, rec.st); }
                    }
                    this.render();
                };
                el.style.display = pref(PREF_SPLITS, true) ? '' : 'none';
                if (el.style.display) return;
                this.place(el);

                const now = clock.now();
                const tick = ms => Math.floor(ms / TICK_MS + 1e-9) * TICK_MS;
                const life = this.life, alive = !!life && !life.end;
                // While running, clocks count up in whole game ticks (33.3 ms) like the
                // offline timer; recorded times stay exact.
                const lifeTime = !life ? 0 : alive ? tick(this.lifeTime(now)) : life.end[0];
                const kills = life ? life.kills.length : 0;
                let rows = '', att = 0;
                for (const rec of recs) {
                    const def = rec.def, mine = !!life && rec.on && (rec.sp ? rec.sp.run && rec.sp.run.log === life : rec.log === life);
                    // A record whose rule broke this life can't count any more: off the panel
                    // until the next spawn.
                    if (rec.void && mine) continue;
                    let delta = '', dcls = '', time, tcls = '', row = '', title;
                    if (def.kind === 'killstreak') {
                        const st = rec.sp.store, pb = st.pb ? st.pb[0] : null;
                        const r = mine ? rec.sp.run : null;
                        att = Math.max(att, st.attempts);
                        title = `PB ${pb !== null ? fmtSplit(pb) : '-'} · ${st.completed}/${st.attempts} lives`;
                        if (r && r.state === 'finished') {
                            time = fmtSplit(r.time);
                            tcls = r.oldPb === null || r.time < r.oldPb ? 'gold' : '';
                            if (r.oldPb !== null) { delta = fmtDelta(r.time - r.oldPb); dcls = r.time < r.oldPb ? 'gold' : 'behind-lose'; }
                        } else if (r && r.state === 'running' && alive) {
                            row = ' sso-cur';
                            time = fmtSplit(lifeTime);
                            if (pb !== null) { delta = fmtDelta(lifeTime - pb); dcls = lifeTime < pb ? 'ahead-lose' : 'behind-lose'; }
                        } else if (r && r.voided) {
                            time = fmtSplit(r.time);
                            tcls = 'sso-pb';
                        } else {
                            time = pb !== null ? fmtSplit(pb) : '-';
                            tcls = 'sso-pb';
                        }
                    } else if (def.kind === 'highestStreak') {
                        const best = rec.st.best ?? null;
                        att = Math.max(att, rec.st.attempts || 0);
                        title = `Best ${best ?? '-'} · ${rec.st.attempts || 0} lives`;
                        if (mine && (alive || rec.lifeBest || rec.void)) {
                            row = alive && !rec.void ? ' sso-cur' : '';
                            time = String(rec.count);
                            tcls = rec.lifeBest ? 'gold' : rec.void ? 'sso-pb' : '';
                        } else {
                            time = best !== null ? String(best) : '-';
                            tcls = 'sso-pb';
                        }
                    } else {
                        // power-up streak
                        const best = rec.st.best ?? null;
                        title = `Best ${best !== null ? fmtSplit(best) : '-'}`;
                        if (mine && rec.active !== null && alive) {
                            row = ' sso-cur';
                            const dur = tick(now - rec.active);
                            time = fmtSplit(dur);
                            if (best !== null) { delta = fmtDelta(dur - best); dcls = dur > best ? 'gold' : 'ahead-lose'; }
                        } else if (mine && rec.last !== null) {
                            time = fmtSplit(rec.last);
                            tcls = rec.lifeBest ? 'gold' : '';
                        } else {
                            time = best !== null ? fmtSplit(best) : '-';
                            tcls = 'sso-pb';
                        }
                    }
                    rows += `<div class="sso-row${row}" title="${esc(title)}"><span class="sso-n">${esc(def.label)}</span>` +
                        `<span class="sso-d ${dcls}">${delta}</span><span class="sso-t ${tcls}">${time}</span></div>`;
                }
                el.innerHTML =
                    `<div class="sso-head"><span class="sso-title">Records</span><span class="sso-att">${att}</span></div>` +
                    rows +
                    `<div class="sso-timer${life && !alive ? ' sso-ended' : ''}"><span class="sso-kills">${life ? `${kills} kill${kills === 1 ? '' : 's'}` : ''}</span>${fmtSplit(lifeTime)}</div>` +
                    `<div class="sso-foot sso-small"><span>${esc(bindLabel('panel'))} hide · ${att} li${att === 1 ? 'fe' : 'ves'}</span>` +
                    `<span class="sso-reset" title="Reset your PBs for the records on this panel">reset</span></div>`;
            },

            // Top right, under the FPS / ping box (the largest ancestor of #FPS that is
            // still box-sized).
            place(el) {
                let box = null;
                for (let n = document.getElementById('FPS'), k = 0; n && n !== document.body && k < 4; n = n.parentElement, k++) {
                    const nb = n.getBoundingClientRect();
                    if (nb.width && nb.width < 400 && nb.height < 300) box = n;
                }
                const b = box && box.getBoundingClientRect();
                el.style.left = 'auto';
                el.style.right = b && b.width ? Math.max(8, Math.round(innerWidth - b.right)) + 'px' : '15px';
                el.style.top = b && b.height ? Math.round(b.bottom + 8) + 'px' : '150px';
            },
        };

        pub.setRecords(records.defs);
        records.listeners.push(() => { pub.setRecords(records.defs); pub.render(); });

        // Recording: going back into play (the Play click) starts the clip, so the spawn is
        // in it. No spawn within 15 s (spectating, say): thrown away.
        document.addEventListener('pointerlockchange', () => {
            if (!document.pointerLockElement || !pub.active || pub.clip || recorder.pending) return;
            const clip = recorder.pending = recorder.start('public');
            if (clip) setTimeout(() => { if (recorder.pending === clip) { recorder.pending = null; recorder.end(clip, false); } }, 15000);
        });

        // Watch the engine worker: our listener gets a copy of each message; the page's
        // own handler and the messages themselves are untouched.
        const OrigWorker = window.Worker;
        if (typeof OrigWorker !== 'function') { warn('noworker', 'no Worker – public records are off'); return pub; }
        let watching = false;
        window.Worker = class extends OrigWorker {
            constructor(url, opts) {
                super(url, opts);
                try {
                    if (/rust\/worker\.js/.test(String(url))) {
                        watching = true;
                        this.addEventListener('message', ev => {
                            const t = clock.now();
                            const d = ev.data;
                            if (!Array.isArray(d) || d[0] !== 'frame') return;
                            try { pub.onFrame(d, t); } catch (e) { warn('frame', 'public records: frame handler failed', e); }
                        });
                    }
                } catch (e) { warn('watch', 'could not watch the engine worker', e); }
            }
        };
        setTimeout(() => { if (!watching) warn('noworker2', 'engine worker not seen – public records are off'); }, 60000);

        // Live timer.
        setInterval(() => { if (pub.active || document.getElementById('ssoSplits')) pub.render(); }, TICK_MS);

        // Show / hide the panel (our keybind, F9 by default).
        const onBind = (code, e) => {
            if (!pub.visible() || actionFor(code) !== 'panel') return;
            e.preventDefault();
            e.stopPropagation();
            setPref(PREF_SPLITS, !pref(PREF_SPLITS, true));
            pub.render();
        };
        window.addEventListener('keydown', e => { if (!e.repeat) onBind(e.code, e); }, true);
        window.addEventListener('mousedown', e => onBind('MOUSE ' + e.button, e), true);
        return pub;
    }

    // ------------------------------------------------------------ geometry

    // ROUTES zone → the shape crossing() understands.
    function compileZone(z) {
        if (z.plane) return { type: 'axis', axis: z.plane[0], at: z.plane[1] };
        const [x, y, zz] = z.cell;   // touching the block = feet inside it grown by the egg's hitbox
        return { type: 'box', min: [x - EGG.half, y - EGG.height, zz - EGG.half], max: [x + 1 + EGG.half, y + 1, zz + 1 + EGG.half] };
    }

    // Finish line, in feet-position space:
    //  - 'plane': the rim of the launch tube above the jump pad nearest the
    //    spatula. Crossed when the top of the egg breaks through the rim inside
    //    the hole. (A pad launch peaks with the feet ~0.26 below the rim on
    //    Parkour Easy, so the whole egg never clears the tube.)
    //  - 'box': no tube near the spatula – touching the spatula's block with any
    //    part of the egg (block grown by the egg's hitbox).
    function computeFinish(mapText) {
        let json;
        try { json = JSON.parse(mapText); } catch { return null; }
        const data = json.data || {};
        const keyOf = re => Object.keys(data).find(k => re.test(k));
        const spKey = keyOf(/^SPECIAL\.spatula/i);
        const sp = spKey && data[spKey][0];
        if (!sp) { log('no spatula on this map – timer has no finish'); return null; }

        // "category.name.collider[.softness]" – collider "none" doesn't block players.
        const solid = new Set();
        for (const [k, cells] of Object.entries(data)) {
            const collider = k.split('.')[2];
            if (!collider || collider === 'none') continue;
            for (const c of cells) solid.add(`${c.x},${c.y},${c.z}`);
        }
        const isSolid = (x, y, z) => solid.has(`${x},${y},${z}`);
        const enclosed = (x, y, z) => !isSolid(x, y, z) &&
            [isSolid(x + 1, y, z), isSolid(x - 1, y, z), isSolid(x, y, z + 1), isSolid(x, y, z - 1)].filter(Boolean).length >= 3;

        const pads = Object.keys(data).filter(k => /jump-pad/i.test(k)).flatMap(k => data[k])
            // Within 6 blocks: Hard's tube (pad 6,6,7) is 5 from its spatula. Nearest
            // pad that actually forms a tube wins, so Easy/Medium are unaffected.
            .filter(p => Math.abs(p.x - sp.x) <= 6 && Math.abs(p.z - sp.z) <= 6 && p.y < sp.y && sp.y - p.y <= 16)
            .sort((a, b) => Math.hypot(a.x - sp.x, a.y - sp.y, a.z - sp.z) - Math.hypot(b.x - sp.x, b.y - sp.y, b.z - sp.z));

        for (const pad of pads) {
            let top = null;
            for (let y = pad.y + 1; y <= sp.y + 2; y++) {
                if (enclosed(pad.x, y, pad.z)) top = y;
                else if (top !== null) break;   // end of the first enclosed run
            }
            if (top !== null) {
                log(`finish: rim of launch tube at (${pad.x}, ${top + 1}, ${pad.z})`);
                return { type: 'plane', y: top + 1 - EGG.height, x0: pad.x, x1: pad.x + 1, z0: pad.z, z1: pad.z + 1 };
            }
        }
        log(`finish: spatula block at (${sp.x}, ${sp.y}, ${sp.z})`);
        return {
            type: 'box',
            min: [sp.x - EGG.half, sp.y - EGG.height, sp.z - EGG.half],
            max: [sp.x + 1 + EGG.half, sp.y + 1, sp.z + 1 + EGG.half],
        };
    }

    // Fraction (0..1) along the step a→b at which the zone is crossed, or null.
    function crossing(f, a, b) {
        if (f.type === 'axis') {
            // `axis` passes `at` going positive.
            if (!(a[f.axis] < f.at && b[f.axis] >= f.at)) return null;
            return (f.at - a[f.axis]) / (b[f.axis] - a[f.axis]);
        }
        if (f.type === 'plane') {
            if (!(a[1] < f.y && b[1] >= f.y)) return null;
            const t = (f.y - a[1]) / (b[1] - a[1]);
            const x = a[0] + t * (b[0] - a[0]), z = a[2] + t * (b[2] - a[2]);
            return x >= f.x0 && x <= f.x1 && z >= f.z0 && z <= f.z1 ? t : null;
        }
        // Segment vs AABB (slab method); only entries from outside count.
        const inside = p => p.every((v, i) => v >= f.min[i] && v <= f.max[i]);
        if (inside(a)) return null;
        let t0 = 0, t1 = 1;
        for (let i = 0; i < 3; i++) {
            const d = b[i] - a[i];
            if (Math.abs(d) < 1e-12) {
                if (a[i] < f.min[i] || a[i] > f.max[i]) return null;
                continue;
            }
            let ta = (f.min[i] - a[i]) / d, tb = (f.max[i] - a[i]) / d;
            if (ta > tb) [ta, tb] = [tb, ta];
            t0 = Math.max(t0, ta);
            t1 = Math.min(t1, tb);
            if (t0 > t1) return null;
        }
        return t0;
    }

    // ------------------------------------------------------------------- start

    installSettingsToggle();
    installKeybindTab();
    installRecorderKeys();
    installRecordsTab();
    records.fetch();
    if (IS_OFFLINE_PAGE) {
        offlinePage();
    } else {
        homePage();
        const pub = publicRecords();
        window.__ssr = { VERSION, pub, SplitSet, visibleRows, launchOffline, savedBinds, assignBind, dropGameConflicts, bindTab, records, normalizeRecords, setTracked, trackedIds, pbFor, fmtLong, recorder, clipKeeps, sealLog, checkLog, verifyRun };
    }
})();

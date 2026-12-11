# Engine notes: the Rust/WASM client (December 2026)

Findings from reading the live client on 2026-12-09: `js/shellshock.js?1796325239`
(892 KB, client version `4c1ea8c4e`), `rust/worker.js` (22 KB), `rust/pkg/render.js`
(the wasm-bindgen glue, 90 KB, unminified with Rust doc comments) and `js/home.js`
(Vue UI). This was **static reading only**: nothing was run. Items marked
**[verify]** still need a live check (see `tools/ss-probe.user.js`).

**Hotfix, 2026-12-10** (`shellshock.js?1796924576`, client version `315bed863`): the test-mode,
worker, event and UI facts below all still hold. Changes to the wasm `Game` API:
`set_look`, `set_controls`, `set_camera_mode`, `press`, `throw_grenade` were **removed**;
`touch_*` and `set_frame_divisor` were added. **`hud().positions` was cut down on purpose**
(see the hud row below). The page now gets player positions only for players a sound is
following. Our own position and facing come from `hud().listener` (the audio listener,
i.e. the camera).

Minified names (`Oe`, `ge`, `ir` …) change with every build. Never match on them;
match on string literals, message names and the wasm-bindgen method names, which
are stable API.

## Big picture

```
page (shellshock.js)                     rust/worker.js (Web Worker, module)
────────────────────                     ───────────────────────────────────
Match UI class  "Oe"  ──postMessage──▶   Engine host "ge"/Engine
  (HUD, kill feed, pause menu,              owns the WebGL2 OffscreenCanvas,
   pointer lock, key/mouse input)           the game WebSocket, and the wasm
                       ◀──postMessage──     `Game` object (render.js)
       ["frame", id, dt, eventsJSON, hudJSON, rosterJSON, frames]
```

- The page creates `new Worker("rust/worker.js?<ver>", {type:"module"})`, transfers a
  canvas to it, and from then on only exchanges messages.
- **Fallback:** if `Worker`, `OffscreenCanvas` or `HTMLCanvasElement.prototype.transferControlToOffscreen`
  is missing, or the worker reports `noGl`/`noWasm`, the same host class runs **on the
  page** (`startLocal`). That path is real, shipped code.
- The old `script.textContent` interception is useless now: `shellshock.js` is a plain
  `<script>` added by `Loader.loadJS`, and all physics lives in wasm. **No source
  patching.** Everything below is done by observing messages or calling public
  wasm-bindgen methods.

## The wasm `Game` object (render.js)

Created by the host as `new Game(gl, mapJson, mapGlb, lightmap, catalogJson, itemsJson, eggGlb)`.
Relevant methods (names are stable, from wasm-bindgen):

| Method | What its doc comment says |
| --- | --- |
| `frame(now_ms, w, h)` | "Runs the ticks due by `now_ms`, then draws (at a width or height of 0, doesn't)." |
| `hud()` | HUD JSON every frame; `me` is our id. Since the hotfix: "`positions` is `[id, x, y, z]`, flat, of the players a sound is following … Not every player's: the page (and so anything added to it) gets no more of where players are than it hears." **`listener: {pos, dir}`** is the audio listener (the camera): our eye position and look direction in first person. |
| `events()` | JSON array of `{t: …}` events since the last call. **Draining**: only the host may call it. |
| `roster()` / `roster_version()` | player list, kill feed, chat |
| `play_offline(x, y, z, yaw, pitch, class)` | map-editor test: one-player FFA, spawned at the editor camera (`x,y,z` in map cells; **feet 0.32 below**, centred in the cell). "A respawn request puts us back there looking where the camera looked." `yaw`/`pitch` = editor camera `rotation.y`/`.x`. |
| ~~`set_look(yaw, pitch)`~~ | removed in the hotfix. Facing can only be set through `play_offline`'s `yaw` **[verify: does calling it again work?]** |
| `command(json)` | UI requests: `{"t":"respawn"}`, `{"t":"pause"}`, `{"t":"removeFromPlay"}`, … |
| `request_respawn()`, `set_auto_respawn(on)` | respawn control (the page turns auto-respawn off) |
| `set_pointer_lock(b)`, `pointer_locked()` | input counts only while locked |
| `key_down/key_up/mouse_*/set_controls/press` | input |

`GameFinalization.register(this, ptr, this)` runs in the constructor, so wrapping
`FinalizationRegistry.prototype.register` before render.js loads hands us every `Game`
object **if the engine runs on the page** (not inside the worker).

`globalThis.testHooks`: both host copies answer `["ask", reqId, hookName, …args]` with
`testHooks[hookName](host, …args)`. It's a dev hook. We can't define globals inside
the stock worker, so it's only useful on the page or in a worker we load ourselves.

## Ticks and timing

- The page constant `we = 1e3/30` still exists, so **ticks are still 30 Hz** (used by
  the page for King-of-the-Coop progress and streak badge timers).
- Ticks run inside `Game.frame(now_ms)`, called from the host's `requestAnimationFrame`
  loop (or a 1 s idle timer). Several ticks can run in one call after a stall.
- After each `frame()` the host calls `events()` and posts a `frame` message with
  `hud()`. Only **one frame message is in flight**: the next is posted when the page
  replies `frameSeen`. So the page sees the HUD **once per render frame at best,
  never once per tick**.
- **[verify]** Is `hud().listener.pos` the last tick's camera position or a render-interpolated one?
  Is the eye height above the feet constant (crouching / scoping)?
  Does the HUD include a tick counter or game clock? If yes, we get tick timing for free
  even in worker mode.

### Getting tick-accurate positions offline (options)

1. **Run the engine on the page** for offline games only: delete
   `HTMLCanvasElement.prototype.transferControlToOffscreen` at document-start on the
   offline page, so the engine takes its built-in `startLocal` path. Capture `Game`
   through `FinalizationRegistry.register`, and wrap `Game.prototype.frame`: step
   `frame(t, 0, 0)` one tick period at a time (no drawing), read `hud()` after each step,
   then make the real `frame(now, w, h)` call to draw. Tick-exact, lag-proof, simple.
   Cost: rendering moves to the main thread (FPS **[verify]**).
2. **Load the worker ourselves**: replace `new Worker(url)` with a module worker
   from a Blob that installs the same `Game.prototype.frame` wrapper, then
   `import()`s the real `worker.js`. Keeps the game off the main thread. More moving
   parts (CSP on blob workers **[verify]**, custom messages back to the page).
3. **Per-frame HUD only** (no engine changes): interpolate between frame samples.
   Accuracy limited to the render frame unless the HUD has a tick/clock field.

Recommendation: option 1 for offline parkour, keeping option 3 as the fallback when
a hook is missing.

## Offline test mode (`?testMap`)

`parsedUrl.query.testMap` still sets the test flag. Then the page:

```js
Ta.x/y/z/pitch/yaw = query.x/y/z/pitch/yaw;  vueApp.gameJoined(0,0); vueApp.setInGame(true);
const stubSocket = {readyState: OPEN, send(){}, close(){}, …};
let lm = []; try { lm = JSON.parse(localStorage.getItem("lightmap")) || [] } catch {}
ir = new Oe(host, stubSocket, {
  mapJson: localStore.getItem("mapBackup"),
  lightmap: new Uint8Array(lm),
  start: [x, y, z, yaw, pitch].map(Number),
});
```

- **The `mapBackup` / `lightmap` trick still works unchanged**: `localStore` is a wrapper
  over `localStorage` (`storageFactory(() => localStorage)` in index.html), and the lightmap
  is still a JSON byte array. Our `Storage.prototype.getItem` hook serves both.
- The start reaches the wasm as `play_offline(x, y, z, yaw, pitch, classIdx)`. **Spawn facing is
  now a real parameter**, so the old `get_yaw_pitch`/`reset_yaw_pitch` wrapping is obsolete.
  Feet = `y − 0.32`, so to stand at `cell.y + 0.05` pass `y = cell.y + 0.37`. The yaw
  convention (which way `yaw = 0` faces) is **[verify]**.
- Play → `extern.respawn` → `requestRespawn()`: sends `{"t":"respawn"}`, requests pointer
  lock (**with the NotSupportedError retry built in now**) and calls `vueApp.setPause(false)`.
  Both old fixes (Linux pointer lock, menu left over the game) look **fixed upstream** **[verify]**.
- Esc (pointer lock lost) → `removePlayerFromGame()`: `{"t":"pause"}` after 100 ms, a respawn
  countdown of **5 s (10 s if the ad-blocker check trips)**, and `removeFromPlay` after 3 s.
  So after Esc, Play may be greyed out for 5–10 s offline. **[verify]**
- `extern.leaveGame` in test mode now closes the stub socket fine (it has `close()`) and goes
  back to the home UI, but the URL keeps `?testMap…`. Keep our override that reloads the plain page.
- Restarting without the menu and moving the spawn (F7) have no obvious API. Candidates
  **[verify]**: `command({"t":"removeFromPlay"})` + `command({"t":"respawn"})`; calling
  `play_offline()` again with a new position; `set_look()` for facing after respawn.

## Pause, pointer lock, respawn (online and offline)

- `pointerlockchange` → `Game.set_pointer_lock(locked)`. Losing the lock while in play
  pauses as above. The page tracks paused state via `vueApp.setPause(bool)`; `body:has(.is-paused)`
  still exists in home.js.
- `respawned` events with `me: true` call `onRespawnMe()` → `resumeGame()`.
- Death (`killed` with `isMeVictim`) → `setPaused(true)` and a respawn countdown.

## Old UI hooks: still present

| Hook | Status |
| --- | --- |
| `extern.play(opts)` with `opts.playType`, `opts.mapIdx` | present (`window.extern = {play: …}`) |
| `vueApp.playTypes` / `vueData.playTypes` `{joinPublic, createPrivate, joinPrivate}` | present |
| `vueData.maps` (`filename`, `hash`) | present |
| `extern.applyUiSettings(settingsUi, original)` | present; it now writes every `controls.keyboard.game` entry into the saved controls, our extra `ssoReset` row included (harmless, as before) |
| `vueData.settingsUi.togglers.misc` (`{id, locKey, value}`), `controls.keyboard.game` (`{id, side, locKey, value:{code,label}}`) | present, same shape |
| `vueApp.setPause` | present |
| `extern.leaveGame`, `extern.respawn` | present |
| `#shellStreakContainer` (+ `#shellStreakCaptionStreak`), `#playerList`, `#teamScores`, `#chw-home`, `#chw-game-screen` | present in home.js templates |
| `hands.setEnabled` patch, tick patch, respawn patch, pointer-lock patch | **gone** (engine is wasm) |

## Public lobbies: what the page learns, and when

Everything arrives in `frame` messages from the worker (or the local host), as the
events JSON (`events()`), parsed by the page with a key-renaming reviver
(`players→roster`, `playing→inPlay`, `score→points`, … see the `Ce` map). Event fields
used by the page:

| Event `t` | Fields | Meaning |
| --- | --- | --- |
| `respawned` | `me` (bool), … | a player (us when `me`) spawned. Server-confirmed. |
| `killed` | `killer`, `killed` (ids), `isMeKiller`, `isMeVictim`, `killerStreak`, `victimDmgType`, `respawnSeconds`, `killerName`, `killedName` | a kill. `killerStreak` is the server's streak count after this kill. |
| `shellStreak` | `me`, `streak` (reward id), `on` | streak reward on/off |
| `paused`, `playerAdded`, `playerRemoved`, `teamChanged`, `gameReset`, `forcePause`, `chat`, `ping` (`ms`), … | | |

The HUD JSON also has `me`, `inPlay`, `ready`, `hp`, `teamScore`, `streaks`, `spectating`,
`positions` (sound-following players only), `listener`, … (full key list **[verify]**).

**How we'd observe it (read-only):** wrap the `Worker` constructor at document-start; for
the `rust/worker.js` instance, add our own `message` listener. The page's handler and
every message stay untouched and in order; we parse a copy of the events string. Only
our own `respawned` (`me`) and `killed` (`isMeKiller` / `isMeVictim`) events are used.
`positions` and `listener` are never read in online games. The devs explicitly limit what the
page learns about player positions, and the records tool stays well inside that. If the engine fell back to the page (no
worker), there's no message to observe. Fallback: wrap `vueApp.shellIngameNotification`
(type 0 = we killed someone, type 1 = we died) and `vueApp.bestStreakUpdate`.

### Latency of kill timestamps

A kill timestamp is `performance.now()` on the page when the `frame` message carrying the
`killed` event arrives. Path: server decides the kill → WebSocket (into the worker) →
`Game.receive` → the next `frame()`/`events()` on the worker's animation frame (≤ 1 render
frame, ~7–17 ms) → `postMessage` to the page (< 1 ms, but the page must have replied
`frameSeen`, so a busy main thread can add a frame). The spawn (`respawned`) goes through
the **same path**, so the constant part of the network delay cancels between spawn and
Nth kill; what's left is network **jitter** plus up to ~1–2 render frames on each end. Expect
roughly ±20–50 ms on a decent connection, more on a bad one. Record ping (`ping` events)
in the run log so a verifier can judge.

The timing source should stay swappable: worker message arrival (default), `vueApp`
notification hooks (fallback), or a future server-time field if the HUD has one.

## Physics facts to re-verify

Old engine: position = feet; egg hitbox 0.5 wide × 0.6 tall; spawn cells → stand at cell
y + 0.05; forward = (−sin yaw, −cos yaw). New: `play_offline` documents "feet 0.32 below
the camera, centred in the cell", which matches the old `respawn(x+.5, y−.32, z+.5)`. So the
coordinate system is very likely unchanged. Hitbox size and HUD position semantics: **[verify]**.

## Confirmed live (probe 0.2.0, 2026-12-10, client `315bed863`)

- **HUD keys** (online and offline): `aimRange atReady camera capIcon clip corrections game
  grenadePower grenadeWait grenades gunClass gunFov hardBoiled hp inPlay joined king listener
  look me minRange pos positions ready reloading reserve rosterVersion rtt scopeFov scopeHeld
  scoped shield slot spatula spectating spread streaks teamScore viewFov weaponItem weaponName`.
  - **`pos`** = our own **feet** position. Offline spawn `y=1.37` gave `pos [16.5, 1.046875, 0.5]`:
    feet = y − 0.32 (≈ cell + 0.05), centred in the cell. Online `camera` y = `pos` y + 0.4 (eye height).
  - **`look`** = `[yaw, pitch]` (yaw seen in [0, 2π)). So we can read our facing for F7.
  - `game` = `{team, gameType, mapIdx, playerLimit, owner, private}`: mode detection for records
    (offline test mode reports `private: true, playerLimit: 1, mapIdx: 0`).
  - `rtt` = round-trip ms; `ping` events also arrive about once per second.
  - Offline, while not in play, `listener`/`camera` orbit the map (map-overview camera).
- **Frame cadence:** online, a frame message every ~16.7 ms (one per display refresh). Offline,
  while the pointer isn't locked, ~33 ms (the host skips drawing to ≤ 30 fps when unlocked).
- **Events confirmed** (field names exactly as in the table above): `respawned {id, me}`,
  `killed {killed, killer, killedName, killerName, killerDmgType, victimDmgType, respawnSeconds,
  isMeKiller, isMeVictim, killerStreak}`, `shellStreak {id, streak, on, me}`, `ping {ms}`, plus
  `hit`, `hitMe`, `itemSpawned`, `itemCollected`, `explosion`, `reward`, `balance`, `joined`,
  `playerAdded/Removed`, `characterChanged`.
- **Posthumous kills exist:** we died to a grenade, and 67 ms later got `isMeKiller: true` with
  `killerStreak: 0`. The server doesn't count it toward a streak; the records tool must not either
  (a life ends at our death).
- **Offline test mode never removes the site loading screen** (probe 0.3.0). The startup poll waits
  for `vue, startup, auth, paperDoll, ping`, and test mode skips the menu paper doll, so it logs
  `Startup still waiting after 15 s for: startup, paperDoll`. Even when ready, the "after game ready"
  code starts with `if (testMode) return;` before its `Loader.hide()`. The match itself is fine: the
  pause menu (`#pausePopupWrap`) is up under the loader, and `extern.respawn()` (= Play) spawns us.
  **Fix: call `window.Loader.hide()` (and `vueApp.hideSpinner()`) once the HUD says `ready`.**
- **`hud.pos` is the raw tick position, not render-interpolated:** spawning in, the feet went
  1.047 → 1.035 → 1.011 → 1.001 (floor at y = 1, resting 0.001 above), and `pos` changed on every
  other 60 Hz frame, i.e. once per 33 ms tick. Resting on a floor = `floor + 0.001`.
  The HUD has no tick counter, so tick-exact timing still needs the engine on the page (or our own
  worker) to count `frame()` steps.

## Confirmed live (probe 0.4.0, engine on the page, 2026-12-10)

- **Engine on the page works:** deleting `HTMLCanvasElement.prototype.transferControlToOffscreen`
  at document-start makes the engine use `startLocal`; `FinalizationRegistry.register` hands us the
  `Game`. 60 FPS on the user's machine (same as the worker). `Loader.hide()` fixes the stuck loader.
- **Tick stepping works:** wrapping `Game.prototype.frame` to call `frame(t, 0, 0)` every 33.333 ms
  of engine time, then the real `frame(now, w, h)`, runs one tick per step (free fall: −0.29/step for
  136 steps). One 0 / double pair occurred because our steps landed exactly on the engine's tick
  boundaries (float ties). **Step at boundary + half a tick** to stay clear of them.
- **Restart (Reset Run): `command({"t":"removeFromPlay"})` then `command({"t":"respawn"})`**
  respawns at the start instantly. Still in play, pointer still locked, no pause, no cooldown.
- **Moving the start (F7): `play_offline(x, y, z, yaw, pitch, class)` again** sets a new start; the
  next respawn goes there, facing `yaw`. But it re-joins: the page gets `ready`, runs `onReady()` →
  `openGameMenu()`, which releases the pointer and shows the pause menu (then the 5 s Play cooldown).
  Plan: after `play_offline`, respawn immediately as above, and drop that re-join's `joined` /
  `playerAdded` / `ready` events from `Game.events()` (offline only) so the page doesn't pause.
  **[verify]**
- **Coordinates:** `play_offline` y is the camera; feet = y − 0.32. x/z: feet = x + 0.5, z + 0.5
  (no snapping to the cell, but quantised to 1/128). To respawn at a standing feet position `p`,
  pass `(p.x − 0.5, p.y + 0.32, p.z − 0.5)`. Camera (listener) y = feet + 0.4 in play.
- **Facing:** `look = [yaw, pitch]`; yaw 0 faces −z, yaw π/2 faces −x, i.e. forward = (−sin yaw, 0, −cos yaw)
  as before. So the old ROUTES `face` values (Easy π/2, Medium 0, Hard 0) are still right, passed as
  the start yaw.
- Esc → the usual 5 s Play cooldown (as in online games).

## How v3.0.0 uses all this

- **Offline:** engine on the page (`transferControlToOffscreen` removed); `Game` captured via
  `FinalizationRegistry.register` (duck-typed: has `hud`, `frame`, `play_offline`, `command`).
  `Game.prototype.frame` is wrapped: ticks are stepped with `frame(boundary + 0.01 ms, 0, 0)` one at
  a time, assuming the engine's tick clock starts at its first `frame()` call (consistent with the
  probe). The drawing call is clamped to just before the next boundary. **Safety net:** if our position
  changes during a drawing call while a run is live, a tick slipped through; it's counted, and stepping
  re-aligns to the window it must have happened in (`eng.resyncs` counts these, and a console warning
  says so). Tested both ways with a fake engine ±10 ms out of phase: one correction, then exact.
  Respawns are detected by wrapping `command()` (`{"t":"respawn"}` respawns synchronously).
  F6/F7 call `play_offline()` again and drop its `joined`/`playerAdded`/`ready` events from
  `events()` for up to 3 s so the page doesn't pause. **[verify live: does the egg stay in play
  after F7's re-join, and does the next respawn go to the new start?]**
- **Public:** `window.Worker` is subclassed; for `rust/worker.js` one extra `message` listener parses a
  copy of each `frame` message (`hud.game`, `hud.inPlay`, own events only). Nothing else.
- Debug handles in the console: `__ssr.eng` (offline: `ticks`, `resyncs`, `home`), `__ssr.pk`,
  `__ssr.pub` (public: `life`, `recs`).

## Live test of v3.0.0 (2026-12-10)

- Offline launch, facing, Reset Run, F6, F7 (incl. the re-join event filter), F8/F9 and saving all
  worked. **F7's re-join keeps us in play, and the next respawn goes to the new start (verified).**
- **The timer never started:** a respawn from the menu (Play) is not yet `inPlay` right after
  `command({"t":"respawn"})`; it shows from the next tick. (removeFromPlay + respawn while in play,
  i.e. Reset Run, stays in play at once: probe 0.4.0.) Fixed: a run waits ("armed") until the first
  in-play tick, which is t = 0. The fake engine in the tests now models both cases.
- The offline panel was placed while the pause menu had moved the leaderboard; it now takes the
  leaderboard's spot (`#playerList` made invisible) and is only measured while not paused.

## Settings popup (for the keybinds tab, v3.1.0)

- home.js's settings component has **three hard-coded tabs** (`#keyboard_button` / `#touch_button`,
  `#controller_button`, `#misc_button`, classes `ss_bigtab bevel_blue … selected`) over
  `#popupInnards`, whose sections are `#settings_keyboard`, `#settings_controller`, … with class
  `settings-tab-hidden` when not shown. Tabs aren't data-driven, so ours is a DOM addition: a button
  cloned from `#controller_button`'s classes and a `#settings_ssr` section; CSS hides the game's
  sections while `#popupInnards.ssr-open`. The popup stays in the DOM when closed (we check visibility).
  **`popupInnards` is not a unique id** across popups.
- Binder (`settings-control-binder`): `<input class="ss_keybind clickme text_blue8">`, placeholder
  `loc.press_key`; first mousedown starts capturing, a second mousedown binds `MOUSE n`, keyup binds
  `{code: e.code, label: extern.keyToLabel(e.key)}` except Escape/Tab/Enter; wheel binds WHEEL UP/DOWN;
  focusout cancels. Unbound = `null` (shown with `ss_keybind_undefined`). `onControlCaptured` unbinds
  the same code elsewhere in that one list.
- Buttons: Cancel → `applyOriginalSettings()` (restores the deep clone); Confirm →
  `extern.applyUiSettings(settingsUi, originalSettings)`; Reset to Defaults → `extern.resetSettings()`,
  which clears the stored settings at once.

## Profile screen (for the World Records tab, v3.2.0)

- `profile-screen` component: `.profile-content-wrap` (id `mainLayout`, not unique enough to rely on) >
  `section.profile-page-content` > [ `section.display-grid.grid-column-2-eq` (name, player id, account
  button), `section.profile-stat-wrap` (`stats-content`: "Stats", lifetime / monthly) ]. Opened with
  `vueApp.switchToProfileUi()`. Our tab bar goes before `.profile-stat-wrap`, our `#ssr_wr` after it,
  and `.profile-page-content.ssr-wr-open` hides the stats.
- The game's checkbox: `<label class="ss_checkbox label">text<input type="checkbox"><span class="checkmark"></span></label>`.
- records.json is fetched from raw.githubusercontent.com (CORS `*`; shellshock.io sends no CSP).

## Record tracking (v3.3.0): fields used, and what's still to verify live

| Need | Source | Status |
| --- | --- | --- |
| weapon of each kill | `killed.victimDmgType` (0 Egg47 … 7 Trihard, 8 Grenade, 9 Melee, 10 Fall; table `c` in shellshock.js; the page's own kill stats use `victimDmgType`) | inferred from the 2026-12-10 probe (our Crackshot kills had `victimDmgType: 6`) **[verify per weapon]** |
| holding the pistol | `hud.slot === 1` (`k = {Primary: 0, Secondary: 1}`) | **[verify]** |
| movement | `hud.pos` (our feet, per tick) vs where we settled after spawning (0.005 tolerance) | **[verify: no jitter while standing still online]** |
| damage | `hitMe` events + `hud.hp` going down | **[verify: hitMe = we were hit]** |
| carrying the spatula | `meta` events `{kind: 'spatula', holder}` vs `hud.me` (255 = nobody) | **[verify]** |
| power-ups | `hud.streaks` bitmask: 1 Hard Boiled, 2 Egg Breaker, 4 Restock, 8 More Health, 16 Double Eggs, 32 shrink (Mini Egg) | bits from shellshock.js (`Te`/`Pe`) **[verify live]** |
| game mode | `hud.game.gameType` (0 FFA, 1 Teams, 2 CTS, 3 KOTC; enum `r`) | confirmed FFA = 0 |

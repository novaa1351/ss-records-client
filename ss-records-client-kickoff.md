You're joining a project I've been building with Claude: a Tampermonkey userscript for Shell Shockers (shellshock.io, a browser egg FPS). I'm head of the records department for the Shell Shockers wiki. The project is pivoting from a parkour mod into **ss-records-client**, a client script that makes attempting and verifying world records more convenient.

Phase 1 (this session) is the **runner's side**: offline parkour runs with a LiveSplit-style splits panel, plus the skeleton of a matching panel for public-lobby records. Verifier tooling comes later. Don't build it now, but keep its data needs in mind (see Constraints).

## Where things are

- Project folder: `~/Projects/ss-records-client` (git repo, GitHub `novaa1351/ss-records-client`, branch `main`).
- `ss-parkour-mod.user.js` is the existing script (v2.3.0), copied from the old project `~/Projects/shellshockers` (repo `novaa1351/ss-parkour-mod`, being retired). Read its header comment and code first. It records a lot of hard-won detail.
- `test/splits.test.js` holds headless Node tests (`node test/splits.test.js`). They load the real script with stubbed browser globals and the real map JSON (cached in `test/.maps/`), then drive synthetic runs.
- `README.md` describes the user-facing features.
- Setup: Chrome on Arch Linux plus Tampermonkey; scripts run `@run-at document-start`, `@grant none`.

## What the current script does (built against the OLD engine)

Offline private games: when "Offline private games" (Settings → More options) is on, Create Private Game reloads into the engine's dev map-test mode (`?testMap=1&x&y&z&pitch&yaw`, plus our own `sso`/`ssoHash` params naming the map). Test mode never connects to a game server; the local player is fully simulated, so there's zero lag.
- The map is served by hooking `Storage.prototype.getItem` for `mapBackup` (map JSON text) and `lightmap`. The files are `maps/<filename>.json?<hash>` and `maps/<filename>.lightmap?<hash>`. The map list is `vueData.maps`.
- UI fixes:
  - Call `vueApp.setPause(false)` on Play; test mode doesn't, which left the menu over the game.
  - Hide `#chw-home`, `#chw-game-screen` (Chick'n Winner) and `#teamScores`.
  - Override `extern.leaveGame` (the stub socket has no `.close`).
  - Pointer lock: Linux Chrome rejects `requestPointerLock({unadjustedMovement})` with NotSupportedError, so retry without it.
- Run timer: replaces the best-streak counter (`#shellStreakContainer`). It counts 30 Hz physics ticks from the Play click (lag-proof) and shows mm:ss.mmm. Splits and the finish are interpolated *within* a tick (linear between tick positions), so they're millisecond-accurate.
- Splits (LiveSplit-style panel, top left under the timer, aligned to `#playerList`, hidden while paused via `body:has(.is-paused)`). The routes per map filename (zones are crossed in order; a later zone hit fills skipped ones with null):
  - **Easy (`parkour1`)**: z-planes 4, 9, 13, 17, 21, 25, 29, 33 = Blocks, Boxes, Invis, Bouncers, Walls, Ladders, Crates, Triple, then End. Spawn faces −x.
  - **Medium (`parkour2`)**: y-planes 5, 10, 13, 19, 23, 28 = Lucky Block, Aztec, Castle, Boxes, Crates, Ladders, then End. Spawn faces −z.
  - **Hard (`parkour3`)**: touching the Blue Wizard coin blocks (3,3,0) then (7,3,6) = no-clip, Neo, then shroom. Spawn faces −z.
  - **Finish**: the top of the egg breaks the rim of the launch tube above the jump pad nearest the spatula (searched within 6 blocks). Tubes: Easy pad (1,4,35) rim y=8; Medium pad (4,29,4) rim y=33; Hard pad (6,6,7) rim y=10. "Top of egg" = feet ≥ rim − 0.6.
- Storage: localStorage `ssoSplits:<map>` = {names, attempts, completed, pb[], best[]}. Golds save the moment you split. Practice runs (F7 spawn) are never saved. Prefs: `ssoEnabled`, `ssoShowSplits`, `ssoBestView`, `ssoResetKey`. Keep these keys working (or migrate them) so people's PBs carry over.
- Controls:
  - "Reset Run": a row added to Settings → Keybindings via `vueData.settingsUi.controls.keyboard.game`, default Backspace. It only works while the mouse is captured.
  - F6: back to the real start.
  - F7: practice spawn, which keeps the facing you set it with.
  - F8: toggle the panel between PB and best segments.
  - F9: show/hide the panel.
  - Esc: abandons the run; Play starts a new one.
- Settings checkbox: entry pushed into `vueData.settingsUi.togglers.misc`, saved through a wrapped `extern.applyUiSettings`. The create-private hook wraps `extern.play({playType, mapIdx…})`, with playTypes `{joinPublic:0, createPrivate:1, joinPrivate:2}`.
- Map JSON format: `data` maps "category.name.collider[.softness]" → [{x,y,z,rx,ry,rz}]. Collider `none` is passable. Markers include `SPECIAL.spawn-red/blue.none`, `SPECIAL.spatula.none`, `INTERACTIVE.jump-pad.full` and `scavenger.coin.aabb`.
- Old-engine physics facts (re-verify, they may have changed): player position is the feet; egg hitbox 0.5 wide × 0.6 tall; spawn cells → stand at cell y (+0.05); forward = (−sin yaw, −cos yaw); the engine randomized yaw on every respawn.

## What broke: Shell Shockers rewrote its engine in Rust

I checked the live site briefly (December 2026):
- `js/shellshock.js` is now ~0.9 MB of plain JS (it was a 3.3 MB WASM-decrypted bundle), loaded with a normal `<script src>`. **Our `HTMLScriptElement.textContent` interception never fires anymore, so no engine patch applies.**
- Rendering, and probably physics, moved to Rust/WASM: `pkg/render.js` + `pkg/render_bg.wasm`. Babylon is gone. The JS no longer contains the 30 Hz tick literal (`33.333333333333336`), `get_yaw_pitch`/`reset_yaw_pitch`, the ladder/jump-pad physics, `hands.setEnabled` or `#shellStreakContainer`.
- **Test mode survived**: `parsedUrl.query.testMap` still sets the test flag. The engine is now constructed with `{mapJson: localStore.getItem("mapBackup"), lightmap: new Uint8Array(…), start: [x, y, z, yaw, pitch]}`. So offline play is likely still possible, and `start` may give us spawn facing for free. Where the lightmap bytes come from now still needs checking.

## Phase 1 goals

1. **Investigate first, don't guess.** Read the new `shellshock.js` and `pkg/render.js` in the browser (see Testing). Map out:
   - how test mode loads a map now (and whether the `mapBackup`/lightmap trick still works);
   - where physics ticks happen and how to read the local player's position every tick (a JS↔WASM boundary call we can wrap? an exported object?);
   - how spawn/respawn, pause and pointer lock work now;
   - which old UI hooks still exist (`vueData.settingsUi`, `extern.play`, `extern.applyUiSettings`, `vueApp.setPause`, the DOM ids above);
   - for public lobbies: how the client learns about the local player's kills, deaths and spawns (network messages, kill feed, streak counter, Vue state).

   Write findings to `docs/engine-notes.md`. Then give me a short plan and ask any questions **before** the big rewrite.
2. **Port the offline parkour mode** to the new engine, with feature parity: offline Create Private Game, timer, splits panel and all its behavior, spawn facing, reset keybind, F-keys, settings checkbox, UI fixes. Make it degrade gracefully: if a hook isn't found, log a `[SS Records]` warning and keep the rest working.
3. **Public-lobby records panel (skeleton).** Same LiveSplit look, active in public games, tracking **"Fastest 10 killstreak"** and **"Fastest 20 killstreak"**:
   - Timing: the clock starts when you spawn (click Play / respawn) and stops on your Nth kill *in that life*. Dying resets it. Both records run at once in the same life.
   - Saved per record: PB, attempts, a few sensible split rows (e.g. kill milestones; propose something).
   - Records are data-driven (a list of definitions), so more can be added later.
   - Timestamp each kill when the client learns of it; note in docs what that means latency-wise. Keep the timing source swappable.
   - **Read-only in public lobbies.** No gameplay changes, no network modification, no information the player wouldn't normally have. Only observe your own spawn/kill/death events. This is a records tool, not a cheat; it must be safe to use in real matches.
4. One script, one panel component, mode detection (offline parkour / public lobby / anything else). Rename it to `ss-records-client.user.js` with new `@name`/`@namespace`, `@updateURL`/`@downloadURL` pointing at `https://raw.githubusercontent.com/novaa1351/ss-records-client/main/ss-records-client.user.js`, and `@version` 3.0.0.

## Constraints and how I like to work

- **Never push to GitHub (or publish anything) without asking me first**, every time. Local commits are fine. Bump `@version` on every release, because Tampermonkey only auto-updates when it increases. This repo uses my GitHub noreply email for commits (`247712659+novaa1351@users.noreply.github.com`); my Gmail must not end up in commits.
- Keep a per-run event log (spawn, splits/kills with tick or time stamps, map, version) in the saved data. A later verification phase will build on it; don't build verification itself now.
- Keep and extend the Node tests for timing/split/record logic. Add a dev loader for me (a tiny userscript that `@require`s `file:///home/Nick/Projects/ss-records-client/ss-records-client.user.js`; it needs Tampermonkey's "Allow access to file URLs"). Keep it gitignored since it has my local path.
- Ask me questions whenever a rule or design choice is mine to make (record definitions, split names, UI placement). Explain plainly; I'm not a professional dev.

## Testing notes from the last project

- The built-in browser pane can load shellshock.io and read the live JS (`[...document.scripts]`, `fetch`), but it **can't capture the mouse** (pointer lock fails with WrongDocumentError) and can't `fetch` localhost. So I test real gameplay in my own Chrome.
- To simulate `document-start` in the pane: open a 404 path on shellshock.io with the query string you want, run the script, then `fetch('/')` and `document.open(); document.write(html); document.close()`. Caveat: that wipes window/document event listeners and injected `<style>` tags. They're test artifacts, not bugs.
- When pasting the script into the pane, wrap it in a function and hash `fn.toString()` against the file, so you know you're testing the real file.
- Don't run the game's downloaded JS/WASM in local Node; use the browser pane.

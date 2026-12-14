# SS Records Client

A Tampermonkey userscript for attempting Shell Shockers world records. It's made for the Shell Shockers wiki's records department.

- **Offline parkour:** play private games **entirely in your browser**, with no game server, so there's no lag or rubber-banding. It adds a tick-accurate run timer and LiveSplit-style splits.
- **World Records:** a tab in your Profile listing the current world records (holder, time, version) next to your own PB.
- **Public-game records:** a splits panel for the records you choose to track (Fastest 5 / 10 / 20 / 50 / 100 killstreak). It only reads your own spawns, kills and deaths, and changes nothing about the game.

Version 3 replaces *Shell Shockers Parkour Mod* (v2) for the game's new engine. Your PBs, best segments, attempt counts and settings carry over.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/). In Chrome, also allow user scripts for it: chrome://extensions → Tampermonkey → Details → **Allow User Scripts**.
2. If you have *Shell Shockers Parkour Mod* installed, delete it or switch it off.
3. Open **[ss-records-client.user.js](https://raw.githubusercontent.com/novaa1351/ss-records-client/main/ss-records-client.user.js)** and click **Install**. Tampermonkey keeps it updated from this repo.

## Offline parkour

- **Settings → the stopwatch tab → Offline Parkour → Offline private games** turns offline mode on or off. It's on by default.
- **Create Private Game** → pick a map → **Create Game**. The map loads locally; click **Play** to start.
- You're the only player. Movement, jumping, ladders and jump pads work exactly as online.

### Run timer and splits

- The timer replaces the best-streak counter and starts when you spawn.
- Times count physics ticks (the game runs 30 per second), so lag or FPS drops can't change your time. Splits and the finish are interpolated within each tick, so they're accurate to the millisecond.
- **Splits panel:** top left, in place of the leaderboard (offline, it would only show you). It shows each segment, your time vs your PB, and the split time. Green means ahead, red means behind, and gold marks your best-ever segment. The footer shows Sum of Best and your PB. The "reset" link (click it while paused) clears the current map's records.
- PBs, best segments and attempt counts are saved per map in your browser. A best segment counts the moment you split, even if you reset before finishing.

| Map | Splits | Finish |
| --- | --- | --- |
| Parkour - Easy | Blocks, Boxes, Invis, Bouncers, Walls, Ladders, Crates, Triple, End (one per lane wall) | out of the launch tube |
| Parkour - Medium | Lucky Block, Aztec, Castle, Boxes, Crates, Ladders, End (one per floor) | out of the launch tube |
| Parkour - Hard | no-clip, Neo, shroom (at each Blue Wizard logo on the ground) | out of the launch tube |

- On the parkour maps you **spawn facing the start of the course**.
- Pressing **Esc** abandons the run. **Play** or **Reset Run** starts a new one.

| Control (default) | Action |
| --- | --- |
| Reset Run (**Backspace**) | Back to the spawn with the timer reset, without pausing |
| Real Start (**F6**) | Back to the map's real start |
| Practice Spawn (**F7**) | Set a practice spawn where you're standing, facing where you're looking (practice runs are never saved) |
| PB / Best Segments (**F8**) | Splits panel: compare against PB splits or **best segments** (your gold time for each segment) |
| Show / Hide Splits (**F9**) | Show or hide the splits panel |

All of these can be rebound in **Settings → the stopwatch tab** (see [Keybinds](#keybinds)).

## Public-game records

In public games, a records panel appears at the top right, under the FPS/ping box. It has one row per **tracked** record (tick **Track** in Profile → World Records), such as **10 Killstreak** and **20 Killstreak**, and a big timer for your current life. If you track nothing, there's no panel. While running, the timers count up in whole game ticks (33 ms), like the offline timer; the times saved are exact to the millisecond.

- **Each life is an attempt.** The clock starts when the server says you spawned. All rows run together, and each row's time stops on that record's kill: your 10th kill stops Fastest 10, while Fastest 20 and the life timer keep going.
- While a row is running, the middle column shows how far you are from your PB (green: still under it). A finished row shows your time vs your PB, in gold if it's a new PB. Between lives, each row shows your PB.
- **Dying ends the attempt.** A kill that lands after you died (a grenade, say) doesn't count; the game doesn't count it toward your streak either.
- **Despawning (or pausing) without dying pauses the attempt**: its timers stop, and your next spawn carries on with the same life. The time spent despawned doesn't count, and kills landing while you're despawned don't either.
- Your PB is recorded for every record, tracked or not, so it's there when you start tracking one.

### How each kind of record is measured

| Record | Rule the client follows |
| --- | --- |
| Fastest N Killstreak | time from your spawn to your Nth kill in that life |
| …Without Secondaries | only primary-weapon kills; a pistol, grenade or melee kill, or switching to the pistol at all, ends the attempt |
| …With Only Secondaries | only pistol, grenade and melee kills; any other kill ends the attempt |
| …*Weapon* Only (Egg47, Scrambler, …, Grenade, Melee) | only kills with that weapon; any other kill ends the attempt |
| Highest Killstreak (In FFA / Teams / CTS / KOTC) | most kills in one life (in that game mode) |
| Highest KS Without Moving | ends the moment you move from where you spawned (jumping and knockback count) |
| Highest KS With the Spatula | only kills made while you carry the spatula; a new carry starts over |
| Highest KS Without Taking Damage | ends on any hit, shield hits included |
| Longest Egg Breaker / Mini Egg Power Up Streak | how long the power-up stays on |
| Parkour (fastest / 3 completions average) | the offline timer: your best run, and your best average of 3 finished runs in a row (an unfinished or practice run breaks the chain) |
| Highest CTS Score, Kills In One Shot | not measured: verified from video only |

When a record's rule breaks, its row leaves the panel for the rest of that life (it can't count any more) and comes back at your next spawn.

**Split name size:** Settings → the stopwatch tab → Split Timer sets the font size of the record / split names on both split timers (public and offline).
- Times are taken when your browser hears about each event. Your spawn and your kills reach you the same way, so steady lag cancels out, but network jitter of roughly ±20–50 ms remains. Your ping is saved with each life.

| Control (default) | Action |
| --- | --- |
| Show / Hide Splits (**F9**) | Show or hide the panel |

Hover a row to see its PB and how many lives finished it. The "reset" link (while paused) clears all killstreak records.

**Is it safe to use in real matches?** In public games the script only *watches* the messages the game already sends to your browser, and only uses your own spawn, kill and death events. It doesn't change, delay or send anything, and it doesn't show anything the game doesn't already show you.

## World Records

**Profile** opens on your usual **Statistics**; next to it is a **World Records** tab. Each record shows:

- **Holder**, **Time** (or **Streak** for "highest" records) and the game **Version** it was set in
- **Your PB** for that record (in gold if it beats the world record)
- **Track**: show this record on your split timer in public games

The list comes from [records.json](records.json) in this repo, so it stays up to date without a script update. The script downloads it each time the game loads (and keeps the last copy for when GitHub can't be reached).

### Updating a record (records department)

Edit `records.json` on GitHub and commit. Each record looks like:

```json
{
  "id": "ks10-nosec",
  "category": "Fastest Killstreaks Without Secondaries",
  "name": "Fastest 10 Killstreak Without Secondaries",
  "label": "10 KS No Secondary",
  "metric": { "kind": "killstreak", "kills": 10, "weapons": "noSecondary" },
  "value": 37270,
  "holder": "Nova",
  "version": "0.45.9"
}
```

- `value` is the world record: **milliseconds** for times (37s 270ms = `37270`; 1m 13s 160ms = `73160`), otherwise the streak or score. Use `null` for **N/A** (same for `holder` and `version`).
- Keep each `id` the same when a record is broken: players' PBs and Track ticks are stored under it.
- `label` is the short name on the split timer (optional).
- `metric` says how the client measures it:
  - `killstreak` (`kills`): fastest N kills in one life
  - `highestStreak`: most kills in one life
  - `weapons` (optional): `"noSecondary"`, `"secondaryOnly"` or a list of weapons by number: 0 Egg47, 1 Scrambler, 2 Free Ranger, 3 Pistol, 4 RPEGG, 5 Whipper, 6 Crackshot, 7 Trihard, 8 Grenade, 9 Melee
  - `modes` (optional): `[0]` FFA, `[1]` Teams, `[2]` CTS, `[3]` KOTC
  - `condition` (optional): `"noMove"`, `"spatula"`, `"noDamage"`
  - `parkour` (`map`: `parkour1` / `parkour2` / `parkour3`), `parkourAvg` (`map`, `runs`), `ctsScore`, `powerup` (`"eggBreaker"` / `"miniEgg"`), `oneShot`
- Bump `updated` at the top (e.g. `"2026-12-20"`). Players see it under the list, and the client only takes a list that's at least as new as the one it has.

## Recording (prototype)

The client can record your tracked runs by itself, with no OBS needed, and keep only the ones that count.

- Turn it on in **Settings → the stopwatch tab → Recording → Auto-record tracked runs**. It's off by default because video encoding uses CPU.
- Once each time you open the game, press **Arm Recorder** (**F4**) or the button in Settings, then allow **sharing this tab**. Arm before going fullscreen: the browser's prompt leaves fullscreen. Browsers never let a page record itself without asking. The tab title shows ⚪ while armed and 🔴 REC while recording.
- **Public games:** recording starts when you click Play (so the spawn is in the clip) and stops when the life ends; despawning doesn't stop it. The clip is kept if a tracked record was completed (a fastest killstreak) or beaten (a highest streak or power-up PB); otherwise it's thrown away.
- **Offline parkour:** each real run is recorded; finished runs are kept, and resets, Esc and despawning throw the clip away (they end the run). Practice runs aren't recorded.
- Clips have a fixed size (720p or 1080p), so going fullscreen or resizing the window mid-clip is fine.
- Ticking **Auto-record tracked runs** shows its options underneath: **Only save PBs** (otherwise every completion), **Quality** (720p/30, lighter, or 1080p/60) and **Arm recorder**. **Save to** (shown once recording or run logs are on): your Downloads folder, or a folder you choose (Chrome / Edge; in Brave, turn on `brave://flags/#file-system-access-api` first). With a folder, clips are written to disk as they record, which is better for long runs.

Recording idea: Sharkbucks' *Clip Recorder* userscript.

## Run logs (.json)

**Save run logs (.json)** (Settings → Recording) saves a run log whenever a tracked record is completed or beaten, whether you're recording or not; its own **Only save PBs** option (shown underneath once it's ticked) keeps just PBs. With a clip, it's saved next to it under the same name. A run log has:

- the client version, game mode, map and when the run started
- what was completed, and every kill (time from spawn, weapon, the server's streak count) or every split (tick and time)
- pauses (despawns), ping, and why any record's attempt ended
- with a clip: where in the video the run starts, and the video's fingerprint (SHA-256)

**Tamper check:** a browser can't make a file read-only, so every run log is **sealed** with a fingerprint of its own contents. **Profile → World Records → Verify a run log** checks it: pick the `.json` (and the video too). It shows ✓ if nothing changed since the client saved it, ✗ if anything was edited, and whether the video is the original clip (not cut, re-encoded or swapped). The seal makes changes obvious; it can't stop someone who deliberately rebuilds it with the public script, so matching the run log against the video is still part of verifying.

## Keybinds

**Settings → the stopwatch tab** (next to keyboard, controller and display) lists this client's keybinds: Reset Run, Real Start, Practice Spawn, PB / Best Segments and Show / Hide Splits.

- Click a bind, then press a key or click a mouse button. **Esc** cancels.
- **Confirm** saves, **Cancel** throws your changes away, and **Reset to Defaults** puts them back to Backspace and F6–F9, as it does for the game's settings.
- A key can do only one thing. Binding a key here takes it away from the game's keybindings, and binding it in the game's tab takes it from here.
- Reset Run, Real Start and Practice Spawn work while you're playing an offline game. PB / Best Segments and Show / Hide Splits also work in the menus when they're on an F-key.

## Saved data

Everything is stored in your browser's localStorage for shellshock.io:

- `ssoSplits:<map>`: parkour PB, best segments and attempts per map, plus the PB run's event log
- `ssrRecord:<id>`: PB and attempts for each public record, plus the PB life's kill log
- `ssrTracked`: which records you track; `ssrWR`: the last records.json downloaded
- `ssrKeys`: your keybinds
- `ssrRuns:<map>` / `ssrRuns:public`: logs of the last 100 runs or lives (version, map, mode, start, each split or kill with its tick or time, ping). These are for a future verification tool.

## How it works

The game now runs on a Rust/WebAssembly engine inside a background worker, and sends the page what happens each frame. Nothing in the game's code is patched.

- **Offline:** the game ships a hidden map-editor test mode that runs a map with no server. The script switches Create Private Game into that mode and supplies the map files. On that page only, the engine runs on the page instead of in its worker (its own built-in fallback), so the script can step the physics one tick at a time and read your position after each tick. It also removes test mode's stuck loading screen.
- **Public:** the script listens to a copy of the worker's messages. That's all.

If a game update breaks something, that feature switches off with an `[SS Records]` console warning, and the rest keeps working. Please open an issue if that happens. Technical notes: [docs/engine-notes.md](docs/engine-notes.md).

## Development

- Tests: `node test/splits.test.js` (offline timer and splits), `node test/records.test.js` (public records), `node test/keybinds.test.js` (keybinds) and `node test/recorder.test.js` (recording). They load the real script with stubbed browser globals and the real parkour maps (cached in `test/.maps/`), with a fake engine in place of the game's.
- Dev loader: `dev/ss-records-client.dev.user.js` (gitignored, because it has a local path) `@require`s the script from your project folder, so edits apply on reload. In Tampermonkey, enable *Allow access to file URLs* (chrome://extensions → Tampermonkey → Details), install the dev loader, and switch the normal script off.
- `tools/ss-probe.user.js`: a dev-only probe that records what the engine tells the page (see the engine notes).

This is an unofficial fan project, not affiliated with Blue Wizard Digital.

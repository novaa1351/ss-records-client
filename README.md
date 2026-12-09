# Shell Shockers Parkour Mod

A Tampermonkey userscript that runs Shell Shockers private games **entirely in your browser**, with no game server. There's no lag and no rubber-banding, which makes the parkour maps actually playable. It also adds a run timer and LiveSplit-style splits for speedrunning.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/). In Chrome, also allow user scripts for it: chrome://extensions → Tampermonkey → Details → **Allow User Scripts**.
2. Open **[ss-parkour-mod.user.js](https://raw.githubusercontent.com/novaa1351/ss-parkour-mod/main/ss-parkour-mod.user.js)** and click **Install**. Tampermonkey keeps it updated from this repo.

## Use

- Settings → More options → **Offline private games** turns the mod on or off. It's on by default.
- **Create Private Game** → pick a map → **Create Game**. The map loads locally, and you click **Play** to start.
- You're the only player. Movement, jumping, ladders and jump pads all work.

## Run timer and splits

- The timer replaces the best-streak counter and starts when you click **Play**.
- Times count physics ticks (the game runs 30 per second), so lag or FPS drops can't change your time. Splits and the finish are interpolated within each tick, so they're accurate to the millisecond.
- **Splits panel:** top left, under the timer. It shows each segment, your time vs your PB, and the split time. Green means ahead, red means behind, and gold marks your best-ever segment. The footer shows Sum of Best and your PB, and the "reset" link (click it while paused) clears the current map's records.
- PBs, best segments and attempt counts are saved per map in your browser. A best segment counts the moment you split, even if you reset before finishing.

| Map | Splits | Finish |
| --- | --- | --- |
| Parkour - Easy | Blocks, Boxes, Invis, Bouncers, Walls, Ladders, Crates, Triple, End (one per lane wall) | out of the launch tube |
| Parkour - Medium | Lucky Block, Aztec, Castle, Boxes, Crates, Ladders, End (one per floor) | out of the launch tube |
| Parkour - Hard | no-clip, Neo, shroom (at each Blue Wizard logo on the ground) | out of the launch tube |

- On the parkour maps you **spawn facing the start of the course**. The game normally randomizes your facing.
- Pressing **Esc** abandons the run. **Play** or **Reset Run** starts a new one.

| Control | Action |
| --- | --- |
| Reset Run (default **Backspace**, rebind in Settings → Keybindings) | Back to the spawn with the timer reset, without pausing |
| F6 | Back to the map's real start |
| F7 | Set a practice spawn where you're standing, facing where you're looking (practice runs are never saved) |
| F8 | Splits panel: compare against PB splits or **best segments** (your gold time for each segment) |
| F9 | Show or hide the splits panel |

## How it works

The game ships a hidden map-editor test mode that runs a map with no server connection. The script switches Create Private Game into that mode and supplies the map files. Before the game's code runs, it also applies a few small patches: correct spawn height and facing, pointer-lock fallback for Linux Chrome, showing the egg hands, cleaning up the menus, and a hook on the physics tick that drives the timer. If a game update breaks a patch, that patch is skipped with a `[SS Offline]` console warning. Please open an issue if that happens.

This is an unofficial fan mod, not affiliated with Blue Wizard Digital.

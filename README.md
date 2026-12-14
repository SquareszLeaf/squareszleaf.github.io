https://squareszleaf.github.io/taggame/

## Editing sprites

```bash
python3 tools/editor_server.py
```

Opens the sprite editor at http://localhost:5501/tools/sprite-editor.html (the game runs at http://localhost:5501/).
Pick an object on the left, draw on it or paste/drag in an image, then hit **Save** and reload the game.
Frames keep their size: a new image is fitted into the existing frame.

## Making maps

```bash
python3 tools/editor_server.py maps
```

Opens the map editor at http://localhost:5501/tools/map-editor.html.
- **New map…** makes an empty map (its own background, ground and platform pictures, which you can repaint in the sprite editor, plus a placeholder fish).
- Tools: **Ground** (drag; rotate with the round handle for slopes), **Jump-thru** platforms, **Powerup** spawn spots, **Jump pad**, **Fish** (click to place, keep clicking to draw its swim path), **Teleport** pairs, **Decor** (trees etc).
- **Pictures**: import your own PNG/JPG. Each one becomes an object (`asset_<name>`, picture in `images/asset_<name>.png`) that players
  either bump into (**Solid**), stand on and jump up through (**Jump-through**), or walk through (**Walk-through**).
  The hitbox is traced from the picture's see-through edges; **Edit hitbox…** lets you drag its dots.
  Importing opens a crop window: drag boxes on the picture and each box becomes its own picture (`name_1`, `name_2`, …),
  so one sheet of rocks can become 30 pictures. **Find pieces** boxes every separate thing for you (it needs a see-through
  or plain one-colour background; **Remove background** makes a plain one see-through). No boxes = the whole picture.
  Changing the collision mode or hitbox changes every copy of that picture on every map.
  Tick **Pixel art** (when importing, or on the picture afterwards) for pixel art: the game scales it up with sharp
  square pixels instead of blurring it (the list is `images/pixel_art.json`; `scripts/mods.js` section 14 does it).
- **Gate**: a striped wall only some players can run through. **Chasers** (orange, whoever is "it"; in crown mode everyone
  without the crown), **Runners** (teal, everyone else) or **Crown** (gold, only whoever is "it": the crown holder in
  crown mode). Pick who in the tool options or on a selected gate.
  The objects come from `python3 tools/add_gates.py`; `scripts/mods.js` section 10 does the rest.
- **Finish flag** (Decor tool, `finish_flag`): put one on a map and it becomes a crown race. It always plays in crown
  mode, and the crown holder touching the flag wins on the spot (clones don't count). Hide it behind Crown gates so
  only the crown holder can reach it. The object comes from `python3 tools/add_finish.py`; the rules are in `scripts/mods.js` section 9.
- **Climb wall**: jump into its side and you stick to it, leaning away from it, then slide down slowly (speeding up to a
  limit). Press jump to kick off it, away from the wall and upward, so two facing walls make a shaft you can climb.
  The object comes from `python3 tools/add_climb_wall.py`; `scripts/mods.js` section 11 does the rest (tweak
  `SLIDE_MAX`, `SLIDE_TAU`, `KICK_UP`, `MIN_STICK`, `LEAVE_GRACE`, `TILT` there). You must hang on 0.1s before you can kick off, and can still kick off for 0.2s after letting go.
- Map settings (click empty space): size, sky colour, **Upload background…**, custom player start spots.
- **Snapping**: while you move, resize or draw, edges stick to other objects' edges (pink guide lines), sizes stick to
  sizes the same kind of object already uses (the size readout says "same"), then to the 10px grid (**Snap**, G).
  Hold **Alt/Option** while dragging to place freely.
- **Tidy up map** (map settings): rounds everything to whole pixels and closes gaps/overlaps of 3px or less between
  ground, platforms and pictures, so players don't snag on tiny ledges. Ctrl+Z undoes it.
  Afterwards it outlines what it changed: pink with the distance for things it lined up or straightened, faint yellow for
  things it only rounded. The map panel lists the pink ones (click one to jump to it).
- **Fish** settings (select a fish): **Back and forth**, **Loop around**, or **Ferry**, which waits at an end until someone
  stands on it, then swims to the other end and waits there (**Go home**: seconds it waits empty before swimming back, 0 = never). Tick **Riders must get off before it leaves again**
  so whoever rode it has to land on something else before it goes back (no riding it back and forth).
  Click a middle path point to give it a **stop** time. **Trip** sets the speed from a one-way time in seconds, and the panel
  shows the path length and trip times: two fish with the same there-and-back time stay in step all round, and **Delay**
  holds one back at the start so they meet where you want.
- **Jump guide** shows how high/far a player can jump at the mouse. **Preview fish** plays the fish paths.
- **Test in game** saves and opens the game in test mode: whichever map you pick opens the one you're editing.
- Scroll/pinch to zoom, drag empty space (or hold Space) to pan. Ctrl+Z undo, Ctrl+D duplicate, Del delete.
- **Several at once**: Shift+click objects to add or remove them, or Shift+drag on empty space to box everything it touches
  (Ctrl/Cmd+A selects everything). Drag any of them to move them all; arrows, Ctrl+D and Del work on all of them, Esc lets go.
- If importing or saving says the editor server is out of date, its code changed since you started it: Ctrl+C it and run it again.

Underwater decorations (rock, coral, seaweed, starfish, shell, bubbles, fish) are the `water_decor` object in the Decor tool;
`python3 tools/make_water_decor.py` redraws them. Sloped ground/platforms on editor-made maps get the game's invisible
slope markers automatically, so players lean on them.

`map_water` is on the "choose map" screen (4th island, added by `python3 tools/patch_data.py`).
Fish paths, teleporters, start spots and the title are saved in `maps/<map>.json` and applied by `scripts/mods.js`.

## Extra maps

Every map that isn't one of the 4 islands goes on the **EXTRA MAPS** page (the button next to GAME SETTINGS on the
"choose map" screen). Tap a map's picture to play it; RESTART replays the same map (MAP: RANDOM only picks between the islands).

To add one: in the map editor click **New map…**, name it (like `map_parkour1`), click empty space for the map settings,
type a **Title**, build it and **Save**. Saving also takes the picture shown on the page (`maps/<map>.png`). Untick
**Show on the EXTRA MAPS page** to hide one you're still working on. An extra map has no teleporters unless you add some.
The button comes from `python3 tools/add_extra_maps.py`; the page is `scripts/mods.js` section 13.

**TOWER** (`map_tower`) is a crown race up 6 sections that get harder going up: Base Camp, Scaffolding, The Shaft,
Conveyor, Needles, Crown Summit. The finish room at the top is behind two Crown hatches. Chasers get their own
shortcut chutes (orange doors) to catch up, and the crown holder gets one (gold door) in Base Camp.

`node tools/check_map.mjs <map>` checks a map by simulating the game's jumps (and wall kicks, trampolines and fish)
from every spot you can stand on. It says how high you can get, whether the crown holder and the chasers can reach a
finish flag, which platforms nobody can land on, and the easiest route up with how much room each jump gives you.

## Mods

Game changes live in `scripts/mods.js` (the exported engine in `scripts/c3runtime.js` is left untouched).
**Double jump** powerup: press jump again in the air, for 7 seconds. Each extra pickup adds another air jump (up to 3) and
more time; landing or grabbing a climb wall gives them back. The code is `scripts/mods.js` section 15 (`DOUBLE_JUMP_SECONDS`);
its picture, `images/double_jump.png`, is made from `images/double_jump_powerup.png` by `python3 tools/patch_data.py`
(delete it first to remake it).

`scripts/mods_tables.js` is generated from `data.json` by `python3 tools/gen_powerup_tables.py`; re-run it if the powerup, clone or tag events in `data.json` change.

## Game modes

GAME SETTINGS on the "choose map" screen has four extra rows and a 300 second TIME option (kept until the page is reloaded, like BUFFS and TIME, so RESTART keeps them):

- **MODE: NORMAL / CROWN.** In crown mode "it" holds a crown, and whoever has it when time runs out wins. A shield stops people stealing the crown from you.
- **POINTS: ON / OFF.** Timers under the clock count how long each player has been "it". When time runs out, the most time loses (or wins, in crown mode).
  Catch-up: while you're chasing (crown mode: you haven't got the crown; normal tag: you're "it"), the further behind
  first place you are, the faster you run (up to 1.5x: about 1.14x at 10 seconds behind, 1.32x at 30, 1.43x at 60).
  When you stop chasing, the boost drains back to normal over 3 seconds, so you get a head start.
  Tweak `CATCHUP_MAX` / `CATCHUP_TAU` / `CATCHUP_FADE` in `scripts/mods.js` section 9.
- **TAGBACKS: ON / OFF.** OFF means the player who just stopped being "it" can't get it straight back for 1 second (a ring shows around them).
- **MAP: SAME / RANDOM.** RANDOM makes RESTART on the game-over screen go to a different map each round.
- **TIME: 300** (5 minutes), next to 60 / 120 / 180.

The buttons, pictures and variables are added to `data.json` by `python3 tools/add_game_modes.py`; the rules are in `scripts/mods.js` (sections 9 and 12).

## Online play

The online copy of the game runs on the lobby server (`server/`), not on GitHub Pages, so the **ONLINE** button only
shows there (and when running the server locally). Local 2–4 player games work the same everywhere.

- **ONLINE** (bottom right of the main menu): type a name, then **HOST A GAME** to get a 4-letter code, or type a
  friend's code and **JOIN**. Up to 8 players, one per colour; tap a free colour in the lobby to switch to it.
- The host presses **CHOOSE MAP**, picks settings and a map as usual, and everyone in the lobby starts together.
  Whoever joins during a round watches until the next one. **LEAVE** (top left) leaves; if the host leaves, the lobby closes.
- Your own player moves on your own screen straight away; everyone else is shown about 0.1s behind, smoothed. The host's
  game is the real one: powerups, teleports, the timer, points and the win screen all come from it. A tag counts when
  the chaser touches someone on the chaser's own screen (the host checks they really were close, allowing for how far
  behind the chaser saw them, and the player just tagged can't tag straight back during that same touch).
- The list in the top right shows everyone's colour and name, and marks who's "it" (or has the crown).
- Nobody moves until everyone's map has loaded (the host waits up to 10 seconds), then the game's 3-2-1 starts on every
  screen at the same moment (allowing for each player's ping).
- The ` key shows ping and sync details in the corner; they also go to the server's log (`server/README.md`).
- Players 5–8 (purple, orange, pink, cyan) only exist online. They come from `python3 tools/add_players.py`.
- The code is `scripts/online.js`; `scripts/mods.js` exports what it needs as `self.TagMods`.
  Running the server and updating the online copy: `server/README.md`.
- Online tests: `server/test/` plays scripted rounds (host + 2 joiners, with fake lag) on `map_test`, a hidden map with
  every feature (`python3 tools/make_test_map.py`; open any map with `?testmap=map_test` to try it locally). See `server/README.md`.

## Intro video

The first time someone opens the game it shows "Audio warning (music)" on black for 2 seconds, then plays `media/intro.mp4` (game sound is muted while it plays). After that it only plays from the **Replay intro** button in the top left of the main menu. Skip it with the button in the corner or Esc. Browsers block sound until the page has been clicked, so if the video can't start on its own it asks for a click first. Add `?intro` to the URL to force it to play. The code is in `scripts/intro.js`, and remembering that someone has already seen it uses the `tagIntroSeen` key in localStorage.

The menu logo is `images/menu_logo.png` (the `Sprite3` object on the `menu` layout).

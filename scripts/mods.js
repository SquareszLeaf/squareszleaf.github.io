// Tag game mods.
// Loaded right after c3runtime.js (see engineScripts in main.js), so it can wrap engine
// actions before the project data loads. Event/action SID tables live in mods_tables.js,
// generated from data.json by tools/gen_powerup_tables.py.
//
//  1. Resume countdown   - unpausing counts 3-2-1-GO before the game continues
//  2. Powerup stacking   - grabbing the same powerup again makes it stronger and last longer,
//                          and overlapping powerups no longer cancel each other early
//  3. Evil star          - rare "imposter" star that slows whoever grabs it (after a minute
//                          untouched it turns into a real powerup)
//  4. Better clones      - 4 clones that move randomly instead of in sync, plus more smoke
//  5. Hidden "it" arrow  - the arrow over whoever is "it" fades out while they use clones or invisibility,
//                          and shield bubbles fade with an invisible player
//  6. Custom maps        - fish platforms, teleporter pairs and start spots from the map editor
//  7. Slope tilt fix     - players lean the short way onto slopes instead of doing a backflip
//  8. Camera            - zooms out enough to keep every player on screen, and centres the map
//                          when it gets smaller than the screen
//  9. Game modes         - crown mode, points (time spent "it") and no tagbacks, from GAME SETTINGS
// 10. Gates              - walls only the chasers (or only the runners) can run through
// 11. Climb walls        - stick to them, slide down slowly, jump off them
// 12. Settings extras    - a 300 second TIME option, and MAP: RANDOM (RESTART picks another map)
// 13. Extra maps         - the EXTRA MAPS page: every map made in the map editor that isn't an island
// 14. Pixel art          - pictures ticked "Pixel art" in the map editor are drawn with sharp pixels (no blur)
// 15. Double jump        - a powerup: jump again in the air
{
    const C3 = self.C3;
    const T = self.TagModTables;
    const SysActs = C3.Plugins.System.Acts;
    const PlatActs = C3.Behaviors.Platform.Acts;
    const SpriteActs = C3.Plugins.Sprite.Acts;

    // p5..p8 (purple, orange, pink, cyan) come from tools/add_players.py; local games use 2-4 of them,
    // online lobbies up to 8.
    const PLAYERS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const COLORS = ["red", "blue", "yellow", "green", "purple", "orange", "pink", "cyan"];
    const SKINS = Object.fromEntries(PLAYERS.map((p, i) => [p, COLORS[i] + "_skin"]));
    // player instance variables are at different indexes on p1..p4, so look them up by name:
    //   MOVE    0 = auto-run left, 1 = auto-run right, 99 = keyboard controlled (anything else: stand)
    //   isDecoy 1 on clones, 0 on real players
    function getVar(inst, name) {
        return inst.GetInstanceVariableValue(inst.GetObjectClass().GetInstanceVariableIndexByName(name));
    }
    function setVar(inst, name, v) {
        inst.SetInstanceVariableValue(inst.GetObjectClass().GetInstanceVariableIndexByName(name), v);
    }

    const rand = (a, b) => a + Math.random() * (b - a);

    // scripts/online.js (online lobbies) fills these in; local games leave them empty
    //   joiner        true on a joiner's screen: the host decides the timer, points, the finish flag, ...
    //   tagGate(runtime, from, to)  false = this tag doesn't count (the chaser's own screen decides)
    //   fishPos(inst) [x, y] where the host has this fish, or null
    //   remoteRiders()  host: players moved by their owner's game, as fish riders (they stand where their owner says)
    const hooks = {};

    function currentSID(runtime) {
        try {
            const act = runtime.GetCurrentAction();
            return act ? act.GetSID() : 0;
        } catch { return 0; }  // called from outside the events (scripts, server/test)
    }

    // ---------------------------------------------------------------- 1. resume countdown
    // the pause menu's two "resume" SetTimescale actions (resume button + Esc)
    const RESUME_SIDS = new Set([448048737005148, 229875909645099]);

    const countdown = (() => {
        let token = 0, el = null;
        const STEPS = ["3", "2", "1", "GO!"];
        function overlay() {
            if (el) return el;
            el = document.createElement("div");
            el.style.cssText = "position:fixed;inset:0;display:none;align-items:center;justify-content:center;" +
                "pointer-events:none;z-index:9999;font:900 22vmin/1 'Arial Black',Arial,sans-serif;color:#fff;" +
                "-webkit-text-stroke:1.2vmin #000;paint-order:stroke fill;text-shadow:0 1vmin 0 rgba(0,0,0,.35)";
            document.body.appendChild(el);
            return el;
        }
        function show(text) {
            const o = overlay();
            o.textContent = text;
            o.style.display = "flex";
            o.animate([{ transform: "scale(1.6)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }],
                { duration: 250, easing: "ease-out" });
        }
        function hide() { if (el) el.style.display = "none"; }
        function start(runtime, ts) {
            const my = ++token;
            runtime.SetTimeScale(0);
            STEPS.forEach((t, i) => setTimeout(() => {
                if (my !== token) return;
                show(t);
                if (i === STEPS.length - 1) {
                    runtime.SetTimeScale(ts);
                    setTimeout(() => { if (my === token) hide(); }, 500);
                }
            }, i * 1000));
        }
        start.cancel = () => { token++; hide(); };
        return start;
    })();

    const origSetTimescale = SysActs.SetTimescale;
    SysActs.SetTimescale = function (ts) {
        if (ts > 0 && RESUME_SIDS.has(currentSID(this._runtime))) {
            countdown(this._runtime, ts);
            return;
        }
        countdown.cancel();
        return origSetTimescale.call(this, ts);
    };

    // ---------------------------------------------------------------- 2. powerup stacking
    // The original events do "set stat -> wait 7s -> set stat back to normal". A second pickup
    // started a second timer, and the first one reset the stat early. Now:
    //  - every powerup's contribution to speed/jump/gravity is tracked per player and combined
    //  - a repeat pickup adds a stack (stronger) and adds its time to what's left (longer)
    //  - only the newest timer per player+powerup survives, so nothing resets early
    const MAX_STACKS = 3;
    const MAX_BUFF_SECONDS = 21;
    const NORMAL = { speed: 600, jump: 1000, gravity: 2000 };
    const SETTERS = { speed: "_SetMaxSpeed", jump: "_SetJumpStrength", gravity: "_SetGravity" };
    const NO_STACK = new Set(["trampoline"]);  // map trampolines are a bounce, not a pickup

    const playerStates = new WeakMap();  // player inst -> state
    function playerState(inst) {
        let st = playerStates.get(inst);
        if (!st) {
            st = {
                plat: inst.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Platform),
                base: { ...NORMAL },
                buffs: new Map(),  // buff name -> Map(stat -> { value, stacks })
                evilUntil: 0,
                tint: null,
                airJumps: 0, airUntil: 0, airUsed: 0,  // double jump (section 15)
            };
            playerStates.set(inst, st);
        }
        return st;
    }

    // boosts add up ((value - normal) per stack), nerfs multiply ((value / normal) per stack)
    function applyStat(st, stat) {
        const base = st.base[stat];
        let bonus = 0, factor = 1;
        for (const stats of st.buffs.values()) {
            const e = stats.get(stat);
            if (!e) continue;
            if (e.value >= base) bonus += (e.value - base) * e.stacks;
            else factor *= Math.pow(e.value / base, e.stacks);
        }
        let v = (base + bonus) * factor;
        if (stat === "gravity") v = Math.max(v, 100);
        st.plat[SETTERS[stat]](v);
    }

    function addBuff(st, buff, stat, value) {
        let stats = st.buffs.get(buff);
        if (!stats) st.buffs.set(buff, stats = new Map());
        const e = stats.get(stat);
        if (e && !NO_STACK.has(buff)) e.stacks = Math.min(e.stacks + 1, MAX_STACKS);
        else stats.set(stat, { value, stacks: 1 });
        applyStat(st, stat);
    }

    function clearBuff(st, buff, stat) {
        const stats = st.buffs.get(buff);
        if (stats) stats.delete(stat);
        applyStat(st, stat);
    }

    for (const [stat, act] of [["speed", "SetMaxSpeed"], ["jump", "SetJumpStrength"], ["gravity", "SetGravity"]]) {
        const orig = PlatActs[act];
        PlatActs[act] = function (v) {
            const info = T.STAT_ACTS.get(currentSID(this._runtime));
            if (!info) return orig.call(this, v);
            const st = playerState(this._inst);
            const [buff, , kind] = info;
            if (kind === "reset") {
                st.base[stat] = v;
                clearBuff(st, buff, stat);
            } else addBuff(st, buff, stat, v);
        };
    }

    const liveWaits = new Map();  // "uid|category" -> { wait, buff }
    const origWait = SysActs.Wait;
    SysActs.Wait = function (seconds) {
        const runtime = this._runtime;
        const sid = currentSID(runtime);
        if (T.CLONE_WAITS.has(sid)) seconds *= rand(0.6, 1.5);  // clones vanish at different times
        const info = T.BUFF_WAITS.get(sid);
        if (!info) return origWait.call(this, seconds);

        const [player, buff, category] = info;
        const inst = runtime.GetObjectClassByName(player).GetCurrentSol().GetInstances()[0];
        if (!inst) return origWait.call(this, seconds);
        const key = inst.GetUID() + "|" + category;
        const now = runtime.GetGameTime();
        const prev = liveWaits.get(key);
        if (prev && prev.wait._event && !prev.wait._shouldRelease && prev.wait._time > now) {
            if (prev.buff === buff) seconds = Math.min(prev.wait._time - now + seconds, MAX_BUFF_SECONDS);
            // drop the older timer so its "back to normal" actions never run
            prev.wait._time = Infinity;
            prev.wait._shouldRelease = true;
        }
        const ret = origWait.call(this, seconds);
        const waits = runtime.GetEventSheetManager().scheduledWaits();
        liveWaits.set(key, { wait: waits[waits.length - 1], buff, inst });
        return ret;
    };

    // The jump powerup's "back to normal" only runs if the player isn't playing the "star" animation,
    // which is what the game plays while you fly between teleporters (and while you're stunned). So
    // if its time ran out mid-teleport, you kept the high jump for the rest of the round. Once a
    // powerup's timer has gone off, anything of it that's still applied is taken off here.
    function tickBuffTimers() {
        for (const [key, e] of liveWaits) {
            if (!e.wait._shouldRelease && e.wait._event) continue;  // still counting down
            liveWaits.delete(key);
            const st = !e.inst.IsDestroyed() && playerStates.get(e.inst);
            const stats = st && st.buffs.get(e.buff);
            if (stats) for (const stat of [...stats.keys()]) clearBuff(st, e.buff, stat);
        }
    }

    // ---------------------------------------------------------------- 3. evil star
    // Looks like the real star (frame 10 reuses the star image) but every few seconds it flashes
    // its evil face (frame 11) for a moment, so you can spot it if you're paying attention.
    const EVIL_FRAME = 10;          // star look, added by tools/patch_data.py
    const EVIL_FACE_FRAME = 11;     // evil face
    const EVIL_FLASH_EVERY = [2.5, 4.5];
    const EVIL_FLASH_SECONDS = 0.25;
    const EVIL_CHANCE = 0.07;       // chance a spawned item is an evil star
    const EVIL_SECONDS = 5;
    const EVIL_SPEED = 0.5;         // speed multiplier per stack
    const EVIL_TINT = [0.75, 0.45, 1];
    const ITEM_SPAWN_FRAME_SID = 948433237008764;  // "item: set frame to choose(...)" after spawning
    const CHOOSE_FRAMES = [0, 1, 2, 3, 4, 5, 6, 9];  // what that choose(...) picks from
    const DOUBLE_JUMP_FRAME = 12;   // section 15's powerup, as likely as each of those
    const REAL_FRAMES = [...CHOOSE_FRAMES, DOUBLE_JUMP_FRAME];
    const EVIL_LIFETIME = 60;       // seconds nobody grabs it: everyone's spotted it, so it becomes a real powerup

    const origSetAnimFrame = SpriteActs.SetAnimFrame;
    SpriteActs.SetAnimFrame = function (frame) {
        if (currentSID(this._runtime) === ITEM_SPAWN_FRAME_SID) {
            if (Math.random() < EVIL_CHANCE) frame = EVIL_FRAME;
            else if (Math.random() < 1 / REAL_FRAMES.length) frame = DOUBLE_JUMP_FRAME;
        }
        return origSetAnimFrame.call(this, frame);
    };

    function skinOf(runtime, player, name) {
        const cls = runtime.GetObjectClassByName(SKINS[name]);
        if (!cls) return null;
        for (const s of cls.GetInstances()) {
            const pin = s.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Pin);
            if (pin && pin._pinInst === player) return s;
        }
        return null;
    }

    function canPickUp(runtime, player, name) {
        if (getVar(player, "isDecoy") !== 0) return false;
        const skin = skinOf(runtime, player, name);
        return !(skin && skin.GetSdkInstance()._currentAnimation.GetName() === "star");  // stunned
    }

    function setTint(runtime, st, skin, on) {
        if (!skin || skin.IsDestroyed()) return;
        const wi = skin.GetWorldInfo();
        if (on && !st.tint) {
            const c = wi.GetUnpremultipliedColor();
            st.tint = { skin, rgb: [c.getR(), c.getG(), c.getB()] };
            wi.SetUnpremultipliedColor(C3.New(C3.Color, ...EVIL_TINT, c.getA()));
        } else if (!on && st.tint) {
            const c = wi.GetUnpremultipliedColor();
            wi.SetUnpremultipliedColor(C3.New(C3.Color, ...st.tint.rgb, c.getA()));
            st.tint = null;
        }
        runtime.UpdateRender();
    }

    function playSound(runtime, name) {
        const cls = runtime.GetObjectClassByName("Audio");
        const inst = cls && cls.GetSingleGlobalInstance();
        if (inst) C3.Plugins.Audio.Acts._DoPlay.call(inst.GetSdkInstance(), [name, false], 0, 40, 0, "");
    }

    function pickUpEvil(runtime, player, name, item, now) {
        const wi = item.GetWorldInfo();
        smoke(runtime, wi.GetX(), wi.GetY(), 6, 30);
        runtime.DestroyInstance(item);
        playSound(runtime, "boom");
        const st = playerState(player);
        addBuff(st, "evil", "speed", st.base.speed * EVIL_SPEED);
        st.evilUntil = Math.min(Math.max(st.evilUntil, now) + EVIL_SECONDS, now + 3 * EVIL_SECONDS);
        setTint(runtime, st, skinOf(runtime, player, name), true);
    }

    // [player, its name] of whoever can pick this item up right now
    function whoTouches(runtime, item) {
        const coll = runtime.GetCollisionEngine();
        for (const name of PLAYERS)
            for (const p of runtime.GetObjectClassByName(name).GetInstances())
                if (!p.IsDestroyed() && coll.TestOverlap(p, item) && canPickUp(runtime, p, name)) return [p, name];
        return null;
    }

    const isEvil = item => {
        const f = item.GetSdkInstance()._currentFrameIndex;
        return f === EVIL_FRAME || f === EVIL_FACE_FRAME;
    };

    const evilBorn = new WeakMap();   // item -> game time it was first seen as an evil star
    const evilFlash = new WeakMap();  // item -> game time of its next flash
    function flashEvil(item, now) {
        let next = evilFlash.get(item);
        if (next === undefined) evilFlash.set(item, next = now + rand(...EVIL_FLASH_EVERY));
        const showFace = now >= next;
        if (now >= next + EVIL_FLASH_SECONDS) evilFlash.set(item, now + rand(...EVIL_FLASH_EVERY));
        const frame = showFace && now < next + EVIL_FLASH_SECONDS ? EVIL_FACE_FRAME : EVIL_FRAME;
        if (item.GetSdkInstance()._currentFrameIndex !== frame) item.GetSdkInstance()._SetAnimFrame(frame);
    }

    function tickEvil(runtime, now) {
        if (hooks.joiner) return;  // online, the host's game picks the stars up and slows (and colours) whoever got one
        const itemCls = runtime.GetObjectClassByName("item");
        for (const name of PLAYERS) {
            const cls = runtime.GetObjectClassByName(name);
            for (const p of cls.GetInstances()) {
                const st = playerStates.get(p);
                if (st && st.evilUntil && now >= st.evilUntil) {
                    st.evilUntil = 0;
                    st.buffs.delete("evil");
                    applyStat(st, "speed");
                    setTint(runtime, st, st.tint && st.tint.skin, false);
                }
            }
        }
        for (const item of itemCls.GetInstances()) {
            if (item.IsDestroyed() || !isEvil(item)) continue;
            let born = evilBorn.get(item);
            if (born === undefined) evilBorn.set(item, born = now);
            if (now - born >= EVIL_LIFETIME) {  // swap it for a real powerup, in a puff of smoke
                const wi = item.GetWorldInfo();
                smoke(runtime, wi.GetX(), wi.GetY(), 6, 30);
                item.GetSdkInstance()._SetAnimFrame(REAL_FRAMES[Math.floor(Math.random() * REAL_FRAMES.length)]);
                runtime.UpdateRender();
                continue;
            }
            flashEvil(item, now);
            const by = whoTouches(runtime, item);
            if (by) pickUpEvil(runtime, ...by, item, now);
        }
    }

    // ---------------------------------------------------------------- 4. better clones
    // Clones used to all run straight left/right and jump together every second, which gave
    // the real player away. The scripted clone jumps are dropped and each clone gets its own
    // runner instead (data.json now spawns 4 clones per pickup):
    //  - the first 2 are "dodgers": stay around the pickup spot, turning and pausing now and then
    //  - the other 2 are "runners": head off in opposite directions and mostly keep going
    // Clone skins are flipped to face the way they run (the game only does that for real players).
    const ROLES = {
        dodger: { turnEvery: [0.7, 1.4], turnChance: 0.8, pauseChance: 0.15, jumpEvery: [0.5, 1.5] },
        runner: { turnEvery: [2.5, 4.5], turnChance: 0.3, pauseChance: 0, jumpEvery: [0.8, 2.0] },
    };
    const STUCK_SPEED = 40;  // px/s: moving slower than this while trying to run counts as walking into a wall
    const STUCK_TIME = 0.15; // seconds of that before the clone turns around
    const cloneStates = new WeakMap();  // clone inst -> { role, dir, nextTurn, nextJump, lastX, stuckFor }
    const bursts = {};                  // player name -> { at, count } for the current clone pickup
    const pendingSmoke = [];            // delayed second puff: { at, x, y }

    const origSimulate = PlatActs.SimulateControl;
    PlatActs.SimulateControl = function (ctrl) {
        if (T.CLONE_JUMPS.has(currentSID(this._runtime))) return;
        return origSimulate.call(this, ctrl);
    };

    function smoke(runtime, x, y, count, radius) {
        const cls = runtime.GetObjectClassByName("buff_part");
        const layer = runtime.GetMainRunningLayout().GetLayerByName("game2");
        if (!cls || !layer) return;
        for (let i = 0; i < count; i++)
            runtime.CreateInstance(cls, layer, x + rand(-radius, radius), y + rand(-radius * 0.6, radius * 0.6));
    }

    function setDir(runtime, clone, name, c, dir) {
        c.dir = dir;
        setVar(clone, "MOVE", dir);
        if (dir !== 0 && dir !== 1) return;  // standing still: keep facing the same way
        const skin = skinOf(runtime, clone, name);
        if (skin) SpriteActs.SetMirrored.call(skin.GetSdkInstance(), dir);  // left = unmirrored
    }

    function newClone(runtime, clone, name, now) {
        const wi = clone.GetWorldInfo();
        let burst = bursts[name];
        if (!burst || now - burst.at > 0.5) {
            burst = bursts[name] = { at: now, count: 0 };
            smoke(runtime, wi.GetX(), wi.GetY(), 30, 140);
            pendingSmoke.push({ at: now + 0.3, x: wi.GetX(), y: wi.GetY() });
        }
        const index = burst.count++;
        const role = index < 2 ? "dodger" : "runner";
        const r = ROLES[role];
        const c = { role, dir: 2, nextTurn: now + rand(...r.turnEvery), nextJump: now + rand(0.1, 0.8),
                    lastX: wi.GetX(), stuckFor: 0 };
        cloneStates.set(clone, c);
        if (role === "runner") {
            // keep the left/right the events gave them so the pair splits up
            setDir(runtime, clone, name, c, getVar(clone, "MOVE"));
        } else {
            // dodgers hesitate a moment, then go opposite ways, so nobody overlaps a runner
            if (index === 0) burst.dodgerDir = Math.random() < 0.5 ? 0 : 1;
            setDir(runtime, clone, name, c, 2);
            c.startDir = index === 0 ? burst.dodgerDir : 1 - burst.dodgerDir;
            c.nextTurn = now + rand(0.1, 0.35);
        }
        return c;
    }

    // The game only gives real players walking dust and the lean on slopes, so clones were easy
    // to spot. Clones get the same: their own dust emitter at their feet while running on the
    // ground, and leaning into the slope marker ("naklon") they're touching, eased like the game does.
    const STEP_PARTS = Object.fromEntries(PLAYERS.map((p, i) => [p, i ? "step_part" + (i + 1) : "step_part"]));
    const cloneDust = new Map();  // clone inst -> its dust emitter

    // The game's "player jumped / started falling" events play the jump animation on every skin of
    // that colour and put the jump puff on the first one (the real player), so a clone jumping made
    // the real player react. Those actions now only touch the skin of whoever actually jumped.
    function jumper(runtime, name) {
        const picked = runtime.GetObjectClassByName(name).GetCurrentSol().GetInstances();
        return picked.length === 1 ? picked[0] : null;
    }
    const origSetAnim = SpriteActs.SetAnim;
    SpriteActs.SetAnim = function (animName, from) {
        const name = T.JUMP_ACTS.get(currentSID(this._runtime));
        if (name) {
            const who = jumper(this._runtime, name);
            const pin = this.GetInstance().GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Pin);
            if (who && pin && pin._pinInst !== who) return;
        }
        return origSetAnim.call(this, animName, from);
    };
    const origCreateObject = SysActs.CreateObject;
    SysActs.CreateObject = function (objectClass, layer, x, y, ...rest) {
        const name = T.JUMP_ACTS.get(currentSID(this._runtime));
        if (name) {
            const runtime = this._runtime;
            const who = jumper(runtime, name);
            const skin = who && skinOf(runtime, who, name);
            const used = runtime.GetObjectClassByName(SKINS[name]).GetCurrentSol().GetInstances()[0];
            if (skin && used && skin !== used) {  // shift the puff from the real player to the jumper
                const a = used.GetWorldInfo(), b = skin.GetWorldInfo();
                x += b.GetX() - a.GetX();
                y += b.GetY() - a.GetY();
            }
        }
        return origCreateObject.call(this, objectClass, layer, x, y, ...rest);
    };

    function cloneLooks(runtime, p, name) {
        const skin = skinOf(runtime, p, name);
        if (!skin) return;
        let target = 0;
        const slopes = runtime.GetObjectClassByName("naklon");
        const collisions = runtime.GetCollisionEngine();
        if (slopes) for (const s of slopes.GetInstances())
            if (collisions.TestOverlap(p, s)) { target = s.GetWorldInfo().GetAngle(); break; }
        const swi = skin.GetWorldInfo(), a = swi.GetAngle();
        const next = a + Math.atan2(Math.sin(target - a), Math.cos(target - a)) * 0.1;
        if (Math.abs(next - a) > 1e-4) { swi.SetAngle(next); swi.SetBboxChanged(); }

        let dust = cloneDust.get(p);
        if (!dust || dust.IsDestroyed()) {
            const cls = runtime.GetObjectClassByName(STEP_PARTS[name]);
            const real = cls && cls.GetInstances()[0];
            if (!real) return;
            dust = runtime.CreateInstance(cls, real.GetWorldInfo().GetLayer(), 0, 0);
            cloneDust.set(p, dust);
        }
    }

    // runs after the events each tick: the game's own events move every step_part emitter to the
    // real player (or 0,0), so the clones' emitters get put back at their clone's feet here
    function placeCloneDust(runtime) {
        for (const [p, dust] of cloneDust) {
            if (p.IsDestroyed() || dust.IsDestroyed()) continue;
            const name = PLAYERS.find(n => p.GetObjectClass().GetName() === n);
            const skin = name && skinOf(runtime, p, name);
            const plat = playerState(p).plat;
            const walking = skin && plat && plat._IsMoving() && plat._CheckIfStandingOnFloor();
            const [x, y] = walking ? skin.GetImagePoint(1) : [0, 0];  // (0,0) is off the map, like the game does
            const dwi = dust.GetWorldInfo();
            if (dwi.GetX() !== x || dwi.GetY() !== y) { dwi.SetXY(x, y); dwi.SetBboxChanged(); }
        }
    }

    function tickClones(runtime, now) {
        for (const name of PLAYERS) {
            for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
                if (p.IsDestroyed() || getVar(p, "isDecoy") !== 1) continue;
                const c = cloneStates.get(p) || newClone(runtime, p, name, now);
                cloneLooks(runtime, p, name);
                const r = ROLES[c.role];
                const x = p.GetWorldInfo().GetX();
                const moving = c.dir === 0 || c.dir === 1;

                // walked into a wall: turn around. Measured in time, not frames: on a fast screen a clone
                // that's slowing down to turn moves under a pixel a frame for several frames
                const dt = runtime.GetDt(p);
                c.stuckFor = moving && dt > 0 && Math.abs(x - c.lastX) < STUCK_SPEED * dt ? c.stuckFor + dt : 0;
                c.lastX = x;
                if (c.stuckFor > STUCK_TIME) {
                    setDir(runtime, p, name, c, 1 - c.dir);
                    c.stuckFor = 0;
                    c.nextTurn = now + rand(...r.turnEvery);
                } else if (now >= c.nextTurn) {
                    if (c.startDir !== undefined) {
                        setDir(runtime, p, name, c, c.startDir);
                        delete c.startDir;
                    } else if (!moving) setDir(runtime, p, name, c, Math.random() < 0.5 ? 0 : 1);
                    else if (Math.random() < r.pauseChance) {
                        setDir(runtime, p, name, c, 2);
                        c.nextTurn = now + rand(0.2, 0.5);
                        continue;
                    } else if (Math.random() < r.turnChance) setDir(runtime, p, name, c, 1 - c.dir);
                    c.nextTurn = now + rand(...r.turnEvery);
                }

                const plat = p.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Platform);
                // steer it ourselves every tick instead of relying on the game's "MOVE = 0/1" events
                if (plat && c.dir === 0) plat._simLeft = true;
                else if (plat && c.dir === 1) plat._simRight = true;
                if (now >= c.nextJump) {
                    if (plat) plat._SimulateControl(2);
                    c.nextJump = now + rand(...r.jumpEvery);
                }
            }
        }
        for (const [clone, dust] of cloneDust) {
            if (!clone.IsDestroyed()) continue;
            if (!dust.IsDestroyed()) runtime.DestroyInstance(dust);
            cloneDust.delete(clone);
        }
        for (let i = pendingSmoke.length - 1; i >= 0; i--) {
            const s = pendingSmoke[i];
            if (now >= s.at) {
                smoke(runtime, s.x, s.y, 20, 180);
                pendingSmoke.splice(i, 1);
            }
        }
    }

    // ---------------------------------------------------------------- 5. hide the "it" arrow
    // Sprite2 is the arrow over whoever is "it" (global var "voda" = 1-4). It always follows the
    // real player, so it gave away clones and invisibility. It now fades out while the "it" player
    // has clones running around or is invisible, and fades back in after.
    const IT_VAR_SID = 149186097776654;  // "voda"
    const ARROW_FADE_SPEED = 6;          // opacity per second (~0.15s fade)

    function itPlayerHidden(runtime) {
        const it = runtime.GetEventSheetManager().GetEventVariableBySID(IT_VAR_SID);
        const name = it && PLAYERS[it.GetValue() - 1];
        if (!name) return false;
        let real = null;
        for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
            if (p.IsDestroyed()) continue;
            if (getVar(p, "isDecoy") === 1) return true;  // has clones out
            real = real || p;
        }
        const skin = real && skinOf(runtime, real, name);
        return !!skin && skin.GetWorldInfo().GetOpacity() < 1;  // invisibility powerup
    }

    function tickArrow(runtime) {
        const cls = runtime.GetObjectClassByName("Sprite2");
        const arrow = cls && cls.GetInstances()[0];
        if (!arrow) return;
        const wi = arrow.GetWorldInfo();
        const target = itPlayerHidden(runtime) ? 0 : 1;
        const cur = wi.GetOpacity();
        if (cur === target) return;
        const step = ARROW_FADE_SPEED * runtime.GetDt();
        wi.SetOpacity(cur < target ? Math.min(target, cur + step) : Math.max(target, cur - step));
        runtime.UpdateRender();
    }

    // The shield bubble (shield1..4, one per player) is its own object that follows the player, so
    // it stayed fully visible while they were invisible: it now fades with the player.
    function playerOpacity(runtime, name) {
        const cls = runtime.GetObjectClassByName(name);
        const real = cls && cls.GetInstances().find(p => !p.IsDestroyed() && getVar(p, "isDecoy") === 0);
        const skin = real && skinOf(runtime, real, name);
        return skin ? skin.GetWorldInfo().GetOpacity() : 1;
    }

    function tickShieldFade(runtime) {
        PLAYERS.forEach((name, i) => {
            const cls = runtime.GetObjectClassByName("shield" + (i + 1));
            const o = playerOpacity(runtime, name);
            for (const sh of cls ? cls.GetInstances() : []) {
                const wi = sh.GetWorldInfo();
                if (wi.GetOpacity() !== o) { wi.SetOpacity(o); runtime.UpdateRender(); }
            }
        });
    }

    // ---------------------------------------------------------------- 6. custom maps
    // maps/<layout>.json (written by the map editor, tools/map-editor.html) adds what the game's
    // events don't know about:
    //   starts    [[x,y] x4]             where p1..p4 start (otherwise the game's random spot);
    //                                    p5..p8 start next to p1..p4's spots
    //   teleports [{a:[x,y], b:[x,y]}]   teleporter pairs, one picked per round ([] = no teleporters)
    //   fish      [{uid, path:[[x,y(,stop)]..], speed, mode:"loop"|"pingpong"|"ferry", pause, delay, home, getOff, flip}]
    //             fish are jump-through platforms that swim along their path
    // Open the game with ?testmap=map4 and whichever map you pick in the menu opens map4 instead.
    const mapExtras = {};
    const TEST_MAP = new URLSearchParams(location.search).get("testmap");
    const nocache = { cache: "no-store" };
    fetch("maps/index.json", nocache)
        .then(r => (r.ok ? r.json() : []))
        .then(names => Promise.all(names.map(n =>
            fetch(`maps/${n}.json`, nocache).then(r => r.json()).then(j => { mapExtras[n] = j; }))))
        .catch(() => {});

    if (TEST_MAP) {
        const origGoTo = SysActs.GoToLayout;
        SysActs.GoToLayout = function (layout) {
            if (layout && layout.GetName().startsWith("map")) {
                const test = this._runtime.GetLayoutManager().GetLayoutByName(TEST_MAP);
                if (test) layout = test;
            }
            return origGoTo.call(this, layout);
        };
        const showTag = () => {
            const tag = document.createElement("div");
            tag.textContent = `TEST MODE: every map opens ${TEST_MAP}`;
            tag.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:99999;padding:4px 10px;border-radius:6px;"
                + "background:#000a;color:#ffd84a;font:600 13px system-ui,sans-serif;pointer-events:none";
            document.body.appendChild(tag);
        };
        if (document.body) showTag(); else addEventListener("DOMContentLoaded", showTag);
    }

    let round = null;  // { extras, t0, pair, ticks, fish: [{inst, pts, cum, len, ...}] }

    function setPos(inst, x, y) {
        const wi = inst.GetWorldInfo();
        if (wi.GetX() === x && wi.GetY() === y) return;
        wi.SetXY(x, y);
        wi.SetBboxChanged();
    }

    function startRound(runtime) {
        const layout = runtime.GetMainRunningLayout();
        let extras = layout && mapExtras[layout.GetName()];
        // an extra map has no teleporter spots built into the game: no list means no teleporters
        if (layout && isExtraMap(layout.GetName()))
            extras = Object.assign({}, extras, { teleports: (extras && extras.teleports) || [] });
        round = null;
        if (!extras) return;
        const teleports = extras.teleports;
        round = {
            extras, ticks: 0, t0: runtime.GetGameTime(),
            pair: teleports && teleports.length ? teleports[Math.floor(Math.random() * teleports.length)] : null,
            fish: [],
        };
        for (const f of extras.fish || []) {
            const inst = runtime.GetInstanceByUID(f.uid);
            if (!inst || !f.path || f.path.length < 2) continue;
            const plan = fishPlan(f);
            if (plan.len <= 0) continue;
            round.fish.push({ inst, plan, flip: f.flip !== false, w: Math.abs(inst.GetWorldInfo().GetWidth()),
                ferry: plan.mode === "ferry" ? { at: 0, leg: null, t: 0, board: null, idle: 0, last: null, wait: new Set() } : null });
        }
        if (!hooks.joiner) placeStarts(runtime);
    }

    function placeStarts(runtime) {
        const starts = round.extras.starts;
        if (!starts) return;
        PLAYERS.forEach((name, i) => {
            const cls = runtime.GetObjectClassByName(name);
            const s = starts[i] || (starts.length && starts[i % starts.length]);
            if (!cls || !s) return;
            const dx = starts[i] ? 0 : 60 * (i % 2 ? -1 : 1);  // players 5-8 share 1-4's spots, a step aside
            for (const p of cls.GetInstances())
                if (!p.IsDestroyed() && getVar(p, "isDecoy") === 0) setPos(p, s[0] + dx, s[1]);
        });
    }

    // Fish movement (tools/map-editor.html has the same code, for its preview and trip times).
    //   mode     "pingpong" back and forth, "loop" round and back to the start, "ferry": waits at
    //            either end until someone stands on it, then swims to the other end
    //   speed    px/s;  pause: seconds it waits at the ends (ferry: after someone gets on)
    //   path     [[x, y, stop?]...]: a 3rd number on a middle point = seconds it stops there
    //   delay    seconds it waits at the start when the round begins (to line fish up with each other)
    //   home     ferry only: seconds it waits empty at the far end before swimming home (0 = never)
    //   getOff   ferry only: after a trip it won't leave again until everyone who rode it has landed on
    //            something else (no riding it back and forth, and hopping in place doesn't count)
    function fishPlan(f) {
        const mode = f.mode === "pingpong" || f.mode === "ferry" ? f.mode : "loop";  // (no mode = loop, as before)
        const pts = mode === "loop" ? [...f.path, f.path[0]] : f.path;
        const cum = [0];
        for (let i = 1; i < pts.length; i++)
            cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
        const len = cum[cum.length - 1];
        const speed = Math.max(1, f.speed || 250);
        const stopAt = i => (i > 0 && i < pts.length - 1 && pts[i][2] > 0 ? +pts[i][2] : 0);
        const leg = dir => {  // start -> end (1) or back (-1): moving and stopping steps
            const order = pts.map((_, i) => i);
            if (dir < 0) order.reverse();
            const steps = [];
            for (let k = 1; k < order.length; k++) {
                const a = order[k - 1], b = order[k], dist = Math.abs(cum[b] - cum[a]);
                if (dist > 0) steps.push({ dur: dist / speed, d0: cum[a], d1: cum[b] });
                if (k < order.length - 1 && stopAt(b)) steps.push({ dur: stopAt(b), d0: cum[b], d1: cum[b] });
            }
            return steps;
        };
        const fwd = leg(1), back = mode === "loop" ? [] : leg(-1);
        return { mode, pts, cum, len, fwd, back, pause: Math.max(0, f.pause || 0), delay: Math.max(0, f.delay || 0),
            home: Math.max(0, f.home || 0), getOff: !!f.getOff, tf: legTime(fwd), tb: legTime(back) };
    }
    function legTime(steps) { return steps.reduce((s, x) => s + x.dur, 0); }
    function legAt(steps, t) {
        for (const s of steps) {
            if (t < s.dur) return s.d0 + (s.d1 - s.d0) * (t / s.dur);
            t -= s.dur;
        }
        return steps.length ? steps[steps.length - 1].d1 : 0;
    }
    // distance along the path at time t (seconds since the round started), for fish that don't wait for
    // riders (a ferry in the editor's preview: as if someone always got on)
    function fishDistanceAt(p, t) {
        t -= p.delay;
        if (t <= 0 || p.len <= 0) return 0;
        if (p.mode === "loop") {
            const u = t % (p.pause + p.tf);
            return u < p.pause ? 0 : legAt(p.fwd, u - p.pause);
        }
        if (p.mode === "ferry") {  // get on (pause), swim, get on at the other end, swim back
            const u = t % (2 * p.pause + p.tf + p.tb);
            if (u < p.pause) return 0;
            if (u < p.pause + p.tf) return legAt(p.fwd, u - p.pause);
            if (u < 2 * p.pause + p.tf) return p.len;
            return legAt(p.back, u - 2 * p.pause - p.tf);
        }
        const u = t % (p.tf + p.pause + p.tb + p.pause);
        if (u < p.tf) return legAt(p.fwd, u);
        if (u < p.tf + p.pause) return p.len;
        if (u < p.tf + p.pause + p.tb) return legAt(p.back, u - p.tf - p.pause);
        return 0;
    }
    function pathPoint(p, d) {
        let i = 1;
        while (i < p.cum.length - 1 && p.cum[i] < d) i++;
        const a = p.pts[i - 1], b = p.pts[i];
        const seg = p.cum[i] - p.cum[i - 1] || 1;
        const t = Math.min(1, Math.max(0, (d - p.cum[i - 1]) / seg));
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }

    // a ferry: docked at an end until someone stands on it for `pause` seconds, then off it goes
    function ferryDistance(f, riders, now) {
        const p = f.plan, st = f.ferry;
        const dt = st.last === null ? 0 : Math.max(0, now - st.last);
        st.last = now;
        if (st.leg) {
            st.t += dt;
            const steps = st.leg === 1 ? p.fwd : p.back;
            if (st.t < legTime(steps)) return legAt(steps, st.t);
            st.at = st.leg === 1 ? 1 : 0;
            st.leg = null; st.board = null; st.idle = 0;
            // getOff: whoever rode it has to land somewhere else before it leaves again
            st.wait = new Set(p.getOff ? riders.filter(r => r.plat._IsOnFloor() === f.inst).map(r => r.inst) : []);
        }
        const aboard = riders.some(r => r.plat._lastFloorObject === f.inst && r.plat._IsOnFloor() === f.inst);
        if (st.wait.size) for (const r of riders) {
            const fl = r.plat._IsOnFloor();
            if (fl && fl !== f.inst) st.wait.delete(r.inst);
        }
        for (const i of st.wait) if (i.IsDestroyed()) st.wait.delete(i);
        if (aboard && st.wait.size) {
            st.idle = 0;
            st.board = null;
        } else if (aboard) {
            st.idle = 0;
            st.board = (st.board === null ? p.pause : st.board) - dt;
            if (st.board <= 0) { st.leg = st.at === 0 ? 1 : -1; st.t = 0; }
        } else {
            st.board = null;
            st.idle += dt;
            if (st.at === 1 && p.home > 0 && st.idle >= p.home) { st.leg = -1; st.t = 0; }  // go home empty
        }
        return st.at === 1 ? p.len : 0;
    }

    function tickMap(runtime, now) {
        if (!round) return;
        if (round.ticks++ < 3 && !hooks.joiner) placeStarts(runtime);  // in case the first tick's events moved them
        if (round.extras.teleports && !hooks.joiner) {
            const t1 = runtime.GetObjectClassByName("teleport1"), t2 = runtime.GetObjectClassByName("teleport2");
            // after each trip the game moves the teleporters by giving teleport1 a new "pos" (spot
            // number): when it does, move ours to one of the map's other pairs
            const first = t1 && t1.GetInstances()[0];
            const pos = first ? getVar(first, "pos") : null;
            if (round.pos === undefined) round.pos = pos;
            else if (pos !== round.pos) {
                round.pos = pos;
                const others = round.extras.teleports.filter(p => p !== round.pair);
                if (others.length) round.pair = others[Math.floor(Math.random() * others.length)];
            }
            const a = round.pair ? round.pair.a : [-5000, PARK_Y], b = round.pair ? round.pair.b : [-5000, PARK_Y];
            for (const inst of (t1 ? t1.GetInstances() : [])) setPos(inst, a[0], a[1]);
            for (const inst of (t2 ? t2.GetInstances() : [])) setPos(inst, b[0], b[1]);
        }
        const t = now - round.t0;
        const riders = round.fish.length ? fishRiders(runtime) : [];
        for (const f of round.fish) {
            if (f.inst.IsDestroyed()) continue;
            const [x, y] = (hooks.fishPos && hooks.fishPos(f.inst))
                || pathPoint(f.plan, f.ferry ? ferryDistance(f, riders, now) : fishDistanceAt(f.plan, t));
            const wi = f.inst.GetWorldInfo();
            const ox = wi.GetX(), oy = wi.GetY();
            const dx = x - ox;
            const coll = runtime.GetCollisionEngine();
            const was = new Set(riders.filter(r => coll.TestOverlap(r.inst, f.inst)));
            if (f.flip && Math.abs(dx) > 0.01) {
                const w = dx < 0 ? -f.w : f.w;  // negative width = mirrored (the picture faces right)
                if (wi.GetWidth() !== w) wi.SetWidth(w);
            }
            setPos(f.inst, x, y);
            for (const r of riders) if (!r.remote) carryRider(coll, r, f.inst, x - ox, y - oy, was.has(r));
        }
        runtime.UpdateRender();
    }

    // The fish is a one-way (jump-through) platform that we teleport along its path each tick, and
    // the game's platform movement only handles a one-way floor you fall onto. So:
    //  - a fish rising into someone (standing on a one-way floor, or falling) went straight through
    //    them: lift them onto its back instead.
    //  - someone riding a sinking fish got carried down through one-way floors: drop them off on the
    //    floor instead, and let the fish carry on without them.
    function fishRiders(runtime) {
        const out = [];
        for (const name of PLAYERS) {
            const cls = runtime.GetObjectClassByName(name);
            for (const inst of cls ? cls.GetInstances() : []) {
                if (inst.IsDestroyed()) continue;
                const plat = inst.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Platform);
                if (plat && plat._IsEnabled()) out.push({ inst, plat });
            }
        }
        if (hooks.remoteRiders) out.push(...hooks.remoteRiders());  // online: they count for ferries, their own game carries them
        return out;
    }

    function standOn(plat, floor) {  // make the game think they're already standing on this floor
        const fwi = floor.GetWorldInfo();
        plat._lastFloorObject = floor;
        plat._lastFloorX = fwi.GetX();
        plat._lastFloorY = fwi.GetY();
        plat._floorIsJumpthru = true;
    }

    function carryRider(coll, { inst, plat }, fish, mx, my, wasOverlapping) {
        const pwi = inst.GetWorldInfo();
        const riding = plat._lastFloorObject === fish && plat._dy === 0;  // the game will move them with it
        if (riding && my > 0) {
            // where the game is about to put them: does that sink their feet into a one-way floor?
            const px = pwi.GetX(), py = pwi.GetY();
            const before = new Set(coll.TestOverlapJumpthru(inst, true));
            pwi.SetXY(px + mx, py + my);
            pwi.SetBboxChanged();
            const floor = coll.TestOverlapJumpthru(inst, true).find(j => j !== fish && !before.has(j));
            if (floor && coll.PushOutSolid(inst, 0, -1, Math.ceil(my) + 2, true, floor)) {
                standOn(plat, floor);
                return;
            }
            pwi.SetXY(px, py);
            pwi.SetBboxChanged();
            return;
        }
        if (riding || wasOverlapping || my >= 0 || plat._dy < 0) return;  // jumping up through it is fine
        if (!coll.TestOverlap(inst, fish)) return;
        if (coll.PushOutSolid(inst, 0, -1, Math.ceil(-my) + 2, true, fish)) standOn(plat, fish);
    }

    // ---------------------------------------------------------------- 7. slope tilt fix
    // The game eases a player's lean towards the slope with lerp(skin.Angle, slope angle, 0.1) in
    // degrees. Angles run 0-360, so a slope tilted the other way (-20 = 340) made players spin the
    // long way round: a full backflip on and off it. Ease the short way instead.
    const EXPRS = self.C3_ExpressionFuncs;
    const TILT_EXPR = 58;  // only used by the 8 skin SetAngle actions in the "skins angle" group
    if (EXPRS && /C3\.lerp\(n0\.ExpObject\(\), n1\.ExpObject\(\), 0\.1\)/.test(String(EXPRS[TILT_EXPR]))) {
        EXPRS[TILT_EXPR] = p => {
            const n0 = p._GetNode(0), n1 = p._GetNode(1);
            return () => {
                const a = n0.ExpObject(), b = n1.ExpObject();
                return a + ((((b - a) % 360) + 540) % 360 - 180) * 0.1;
            };
        };
    } else console.warn("[mods] slope tilt expression not found; tilt fix skipped");

    // ---------------------------------------------------------------- 8. camera: keep everyone on screen
    // The camera zooms to 1 - (distance between the two farthest-apart players) / (viewport width * 3.5).
    // On a big map (the water map is ~5800 wide with a high ceiling) that is not always enough to show
    // everyone (and can even drop below 0), and once the view gets bigger than the map, the engine pins
    // the map into the top-left corner. So:
    //  - zoom out further whenever that's needed to keep every player on screen, but not way further
    //  - when the view is bigger than the map, centre the map instead of pinning it in a corner
    //  - a map whose walls/ceiling reach above its top edge (y < 0) counts that space as part of the map,
    //    so players flying up there stay visible
    const roomCache = new WeakMap();
    function roomAbove(layout) {  // how far the map's solid ground reaches above y = 0
        let room = roomCache.get(layout);
        if (room === undefined) {
            let top = 0, solids = 0;
            for (const layer of layout.GetLayers())
                for (const inst of layer._GetInstances())
                    if (inst.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.solid)) {
                        solids++;
                        top = Math.min(top, inst.GetWorldInfo().GetBoundingBox().getTop());
                    }
            room = -top;
            if (solids) roomCache.set(layout, room);  // not while the layout is still being built
        }
        return room;
    }
    const isMap = layout => layout.GetName().startsWith("map");
    const LayoutProto = C3.Layout.prototype;
    const orig = {
        L: LayoutProto.GetScrollLeftBound, R: LayoutProto.GetScrollRightBound,
        T: LayoutProto.GetScrollTopBound, B: LayoutProto.GetScrollBottomBound,
    };
    // the engine's scroll limits keep the view inside the map; if the view is bigger than the map
    // they cross over (lo > hi) and the engine pins the map in a corner, so centre it instead
    function limits(lo, hi, centre) {
        return lo > hi ? [centre, centre] : [lo, hi];
    }
    function horizontal(layout) {
        const lo = orig.L.call(layout), hi = orig.R.call(layout);
        if (!isMap(layout) || !isFinite(lo)) return [lo, hi];
        return limits(lo, hi, layout.GetWidth() / 2);
    }
    function vertical(layout) {
        const lo = orig.T.call(layout), hi = orig.B.call(layout);
        if (!isMap(layout) || !isFinite(lo)) return [lo, hi];
        const room = roomAbove(layout);
        return limits(lo - room, hi, (layout.GetHeight() - room) / 2);
    }
    LayoutProto.GetScrollLeftBound = function () { return horizontal(this)[0]; };
    LayoutProto.GetScrollRightBound = function () { return horizontal(this)[1]; };
    LayoutProto.GetScrollTopBound = function () { return vertical(this)[0]; };
    LayoutProto.GetScrollBottomBound = function () { return vertical(this)[1]; };

    const ZOOM_EXPR = 51;  // only used by the 4 SetLayerScale actions in the camera event
    const EDGE = { x: 400, y: 500 };  // room kept around the players (their size, plus the timer at the top)
    const SLACK = 0.85;               // zoom out at most ~15% further than needed to fit everyone
    if (EXPRS && /C3\.distanceTo\(.*\* 3\.5\)\)\)/.test(String(EXPRS[ZOOM_EXPR]))) {
        const origZoom = EXPRS[ZOOM_EXPR];
        EXPRS[ZOOM_EXPR] = p => {
            const zoom = origZoom(p);
            const [hiX, hiY, loX, loY] = [0, 1, 2, 3].map(i => p._GetNode(i).GetVar());
            return () => {
                const z = zoom();
                const runtime = self.c3_runtimeInterface && self.c3_runtimeInterface._localRuntime;
                const layout = runtime && runtime.GetMainRunningLayout();
                if (!layout || !isMap(layout)) return z;
                const dx = Math.abs(hiX.GetValue() - loX.GetValue()) + EDGE.x;
                const dy = Math.abs(hiY.GetValue() - loY.GetValue()) + EDGE.y;
                const fitAll = Math.min(1, runtime.GetViewportWidth() / dx, runtime.GetViewportHeight() / dy);
                // the game's own zoom, but never so close that someone is off screen,
                // and never much further out than it takes to show everyone
                return Math.min(Math.max(z, fitAll * SLACK), fitAll);
            };
        };
    } else console.warn("[mods] camera zoom expression not found; zoom fix skipped");

    // The game parks unused things just above the top edge of the map (the 4th player's skin in a
    // 3-player game, the shield bubbles, ...), where the camera never used to look. Now that it can,
    // move that parking spot far away.
    const PARK_Y = -100000;
    const SHIELD_PARK_EXPR = 179;  // the -150 in the 4 "shield1..4: set position to (-150, -150)" actions
    if (EXPRS && String(EXPRS[SHIELD_PARK_EXPR]).replace(/\s/g, "") === "()=>-150")
        EXPRS[SHIELD_PARK_EXPR] = () => PARK_Y;
    else console.warn("[mods] shield parking expression not found; shields may show above the map");
    // everything the maps park above their top edge at the start of a round (the map's own walls,
    // ceiling and decorations up there are left alone)
    const PARKED = new Set([
        ...Object.values(SKINS), ...PLAYERS.map((p, i) => "shield" + (i + 1)), ...Object.values(STEP_PARTS),
        "Sprite2", "star_part",
        "teleport1", "teleport2", "trumpline_partciles",
    ]);
    function parkAway(runtime) {
        const layout = runtime.GetMainRunningLayout();
        if (!layout || !isMap(layout)) return;
        for (const name of PARKED) {
            const cls = runtime.GetObjectClassByName(name);
            if (!cls) continue;
            for (const inst of cls.GetInstances()) {
                const wi = inst.GetWorldInfo();
                if (wi.GetY() >= 0) continue;
                wi.SetY(PARK_Y + wi.GetY());
                wi.SetBboxChanged();
            }
        }
    }

    // ---------------------------------------------------------------- 9. game modes
    // Picked in the GAME SETTINGS window on the "choose map" screen (tools/add_game_modes.py added
    // the buttons and 3 global variables). Like BUFFS and TIME they last until the page is reloaded.
    //  - Crown:       "it" is the crown: whoever holds it when time runs out WINS. A shield stops
    //                 people stealing the crown from you (normally it stops you being tagged).
    //  - Points:      the timers under the clock count how long each player has been "it". When time
    //                 runs out, the one with the most time loses (or wins, in crown mode).
    //  - No tagbacks: right after a tag, the player who just stopped being "it" can't get it straight
    //                 back for a second (a ring shows around them).
    //  - Catch-up (points mode only): the further behind first place you are, the faster you run, easing
    //    toward CATCHUP_MAX: speed x (1 + (CATCHUP_MAX - 1) * (1 - e^(-behind / CATCHUP_TAU))), "behind" being
    //    seconds of points between you and first place (crown mode: the most crown time is first; normal tag:
    //    the least time as "it" is). 10s behind is about x1.14, 30s x1.32, 60s x1.43. It goes on top of
    //    whatever speed the game sets (powerups, stuns...), and your clones get it too.
    //    You only get it while you're chasing (crown mode: you haven't got the crown; normal tag: you're "it").
    //    When you stop chasing it doesn't switch off at once: it drains back to normal over CATCHUP_FADE
    //    seconds, so you get a head start to get away.
    // A map with a finish_flag on it (tools/add_finish.py, the tower map) is a crown race: it always
    // plays in crown mode (the setting itself is left alone for the next map), and the crown holder
    // touching the flag wins the round on the spot. Only the real player counts, not their clones.
    const MODE_VARS = { crown: 418230571906311, points: 418230571906312, noTagback: 418230571906313 };
    const VODA_SID = 149186097776654, TIMER_SID = 788414913525630, PLAYERS_COUNT_SID = 771156398002663;
    const TAGBACK_TIME = 1;           // seconds
    const POINT_COLORS = ["#ff6060", "#55aaff", "#ffd84a", "#66dd70", "#b070ff", "#ff9a30", "#ff6ec7", "#40d8f0"];
    const modes = { crown: false, points: false, noTagback: false };
    const game = { itTime: PLAYERS.map(() => 0), lastTag: null, decided: true };
    const blockedTag = new Map();     // tag SetVar SID -> tick it was blocked on
    const tagOfAction = new Map();    // puff/sound/... action SID -> its tag's SetVar SID
    for (const [sid, [, , others]] of T.TAGS || []) for (const a of others) tagOfAction.set(a, sid);

    const eventVar = (runtime, sid) => runtime.GetEventSheetManager().GetEventVariableBySID(sid);
    const varValue = (runtime, sid) => { const v = eventVar(runtime, sid); return v ? v.GetValue() : 0; };
    function picked(runtime, n) {
        const sol = runtime.GetObjectClassByName("p" + n).GetCurrentSol().GetInstances();
        return sol.length ? sol[0] : null;
    }
    function realPlayer(runtime, n) {
        const cls = runtime.GetObjectClassByName("p" + n);
        return (cls && cls.GetInstances().find(i => !i.IsDestroyed() && getVar(i, "isDecoy") === 0)) || null;
    }
    const shielded = inst => !!inst && getVar(inst, "shield") === 1;  // set to 1 by the shield powerup

    function tagAllowed(runtime, from, to) {
        if (hooks.tagGate && !hooks.tagGate(runtime, from, to)) return false;
        // normally a shield protects you from being tagged; in crown mode it protects the crown holder
        if (shielded(picked(runtime, modes.crown ? from : to))) return false;
        const last = game.lastTag;
        if (modes.noTagback && last && last.from === to && runtime.GetGameTime() - last.time < TAGBACK_TIME)
            return false;
        return true;
    }
    function tagBlocked(runtime) {  // is the current action part of a tag that was just blocked?
        const tag = tagOfAction.get(currentSID(runtime));
        return tag !== undefined && blockedTag.get(tag) === runtime.GetTickCount();
    }

    const origSetVar = SysActs.SetVar;
    SysActs.SetVar = function (v, value) {
        const runtime = this._runtime;
        const sid = currentSID(runtime);
        const tag = T.TAGS && T.TAGS.get(sid);
        if (tag) {
            if (!tagAllowed(runtime, tag[0], tag[1])) {
                blockedTag.set(sid, runtime.GetTickCount());
                return;
            }
            game.lastTag = { from: tag[0], to: tag[1], time: runtime.GetGameTime() };
        }
        return origSetVar.call(this, v, value);
    };
    const modeCreateObject = SysActs.CreateObject;
    SysActs.CreateObject = function (...args) {
        if (tagBlocked(this._runtime)) return;  // no "tagged" puff
        return modeCreateObject.apply(this, args);
    };
    const AudioActs = C3.Plugins.Audio && C3.Plugins.Audio.Acts;
    if (AudioActs && AudioActs.Play) {
        const origPlay = AudioActs.Play;
        AudioActs.Play = function (...args) {
            if (tagBlocked(this._runtime)) return;  // no "tagged" sound
            return origPlay.apply(this, args);
        };
    }

    function startModes(runtime) {
        const layout = runtime.GetMainRunningLayout();
        if (!layout || !isMap(layout)) return;
        for (const k in MODE_VARS) modes[k] = varValue(runtime, MODE_VARS[k]) === 1;
        if (finishFlags(runtime).length) modes.crown = true;  // a crown race
        game.itTime = PLAYERS.map(() => 0);
        catchUp = [];
        game.lastTag = null;
        game.decided = false;
        const frame = (name, f) => {
            const cls = runtime.GetObjectClassByName(name);
            for (const i of cls ? cls.GetInstances() : []) i.GetSdkInstance()._SetAnimFrame(f);
        };
        frame("Sprite2", modes.crown ? 1 : 0);           // crown instead of the "it" arrow
        frame("win_lose_counter", modes.crown ? 1 : 0);  // WIN instead of LOSE
        const text = runtime.GetObjectClassByName("points_text");
        for (const t of text ? text.GetInstances() : []) {
            t.GetWorldInfo().SetVisible(modes.points);
            t.GetSdkInstance()._SetText("");
        }
    }

    const CATCHUP_MAX = 1.5, CATCHUP_TAU = 30;  // speed limit, and seconds behind for ~63% of the way there
    const CATCHUP_FADE = 3;                     // seconds to drain back to normal speed after you stop chasing
    let catchUp = [];                           // per player: { m, chasing, fadeFrom, fadeAt }
    // The Platform behaviour's max speed: remember what the game sets, run at that times the player's catch-up.
    // Reading it gives the game's value back, so events that read it and set it again don't stack it up.
    const PlatProto = C3.Behaviors.Platform.Instance.prototype;
    const origSetMax = PlatProto._SetMaxSpeed, origGetMax = PlatProto._GetMaxSpeed;
    PlatProto._SetMaxSpeed = function (ms) {
        this._rawMaxSpeed = ms;
        origSetMax.call(this, ms * (this._catchUp || 1));
    };
    PlatProto._GetMaxSpeed = function () {
        return this._rawMaxSpeed ?? origGetMax.call(this);
    };
    function setCatchUp(plat, m) {
        const cur = plat._catchUp || 1;
        if (Math.abs(cur - m) < 0.002) return;
        if (plat._rawMaxSpeed === undefined) plat._rawMaxSpeed = origGetMax.call(plat) / cur;  // the speed the game gave it
        plat._catchUp = m;
        origSetMax.call(plat, plat._rawMaxSpeed * m);
    }
    function tickCatchUp(runtime) {
        if (hooks.joiner) return;  // the host works it out and sends the speeds
        const n = playersInGame(runtime);
        const times = game.itTime.slice(0, n);
        const first = modes.crown ? Math.max(...times) : Math.min(...times);
        const it = varValue(runtime, VODA_SID), now = runtime.GetGameTime();
        PLAYERS.forEach((name, k) => {
            const c = catchUp[k] || (catchUp[k] = { m: 1, chasing: false, fadeFrom: 1, fadeAt: 0 });
            const chasing = modes.points && k < n && (modes.crown ? it !== k + 1 : it === k + 1);
            if (chasing) {
                const behind = Math.abs(first - game.itTime[k]);
                c.m = 1 + (CATCHUP_MAX - 1) * (1 - Math.exp(-behind / CATCHUP_TAU));
            } else {
                if (c.chasing) { c.fadeFrom = c.m; c.fadeAt = now; }  // just stopped chasing: start draining
                c.m = Math.max(1, c.fadeFrom - (c.fadeFrom - 1) * (now - c.fadeAt) / CATCHUP_FADE);
            }
            c.chasing = chasing;
            const m = c.m;
            const cls = runtime.GetObjectClassByName(name);
            for (const p of cls ? cls.GetInstances() : []) {
                const plat = p.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Platform);
                if (plat) setCatchUp(plat, m);
            }
        });
    }

    function finishFlags(runtime) {
        const cls = runtime.GetObjectClassByName("finish_flag");
        return cls ? cls.GetInstances() : [];
    }

    // the crown holder reached the flag: end the round now, with them as the winner (the game's own
    // "time's up" events show the game-over screen for whoever is "it", which in crown mode says WIN)
    function tickFinish(runtime) {
        const flags = finishFlags(runtime);
        if (!flags.length || game.decided || hooks.joiner) return;
        const timerText = runtime.GetObjectClassByName("SpriteFont");
        const clock = timerText && timerText.GetInstances()[0];
        if (!clock || !clock.GetWorldInfo().IsVisible() || varValue(runtime, TIMER_SID) <= 0) return;
        const it = varValue(runtime, VODA_SID);
        const holder = it >= 1 && it <= PLAYERS.length && realPlayer(runtime, it);
        if (!holder) return;
        const engine = runtime.GetCollisionEngine();
        if (!flags.some(f => engine.TestOverlap(holder, f))) return;
        game.decided = true;  // so points mode doesn't hand the win to someone else
        eventVar(runtime, TIMER_SID).SetValue(0);
    }

    function playersInGame(runtime) {
        return Math.max(2, Math.min(PLAYERS.length, varValue(runtime, PLAYERS_COUNT_SID) || 2));
    }

    function tickModes(runtime) {
        const timerText = runtime.GetObjectClassByName("SpriteFont");
        const clock = timerText && timerText.GetInstances()[0];
        const timeLeft = varValue(runtime, TIMER_SID);
        const playing = !!clock && clock.GetWorldInfo().IsVisible() && timeLeft > 0;
        const it = varValue(runtime, VODA_SID);
        if (modes.points && playing && it >= 1 && it <= PLAYERS.length && !hooks.joiner) game.itTime[it - 1] += runtime.GetDt();
        if (modes.points && !game.decided && timeLeft <= 0 && !hooks.joiner) {
            // time's up: whoever was "it" the longest is the one the game-over screen shows
            const n = playersInGame(runtime);
            let best = it >= 1 && it <= n ? it : 1;
            for (let k = 1; k <= n; k++) if (game.itTime[k - 1] > game.itTime[best - 1]) best = k;
            eventVar(runtime, VODA_SID).SetValue(best);
            game.decided = true;
        }
        if (timeLeft <= 0) game.decided = true;

        const text = runtime.GetObjectClassByName("points_text");
        const pt = text && text.GetInstances()[0];
        if (pt) pt.GetWorldInfo().SetVisible(modes.points && !!clock && clock.GetWorldInfo().IsVisible());  // shown with the clock
        if (pt && modes.points) {
            const parts = [];
            for (let k = 0; k < playersInGame(runtime); k++)
                parts.push(`[color=${POINT_COLORS[k]}]${Math.floor(game.itTime[k])}[/color]`);
            const str = parts.join("    ");
            const sdk = pt.GetSdkInstance();
            if (sdk.GetText() !== str) sdk._SetText(str);
            if (clock) {
                const wi = pt.GetWorldInfo(), cw = clock.GetWorldInfo();
                if (wi.GetX() !== cw.GetX() || wi.GetY() !== cw.GetY() + 100) {
                    wi.SetXY(cw.GetX(), cw.GetY() + 100);
                    wi.SetBboxChanged();
                }
            }
        }

        const ringCls = runtime.GetObjectClassByName("tagback_ring");
        const ring = ringCls && ringCls.GetInstances()[0];
        if (ring) {
            const wi = ring.GetWorldInfo();
            const last = game.lastTag;
            const age = last ? runtime.GetGameTime() - last.time : Infinity;
            const who = modes.noTagback && age < TAGBACK_TIME && realPlayer(runtime, last.from);
            if (who) {
                const pw = who.GetWorldInfo();
                wi.SetXY(pw.GetX(), pw.GetY() - 8);
                // fades out at the end, and fades with the player while they're invisible
                wi.SetOpacity(Math.min(1, (TAGBACK_TIME - age) / 0.25) * playerOpacity(runtime, "p" + last.from));
            } else {
                wi.SetXY(0, PARK_Y);
            }
            wi.SetBboxChanged();
        }
    }

    // ---------------------------------------------------------------- 10. Gates
    // gate_chaser / gate_runner are solid walls tagged "chaserpass" / "runnerpass" (tools/add_gates.py).
    // Every tick each player is told to ignore the tag for their side: chasers are whoever is "it"
    // (in crown mode: everyone without the crown), runners are everyone else. Clones follow their player.
    // gate_crown ("crownpass") lets only whoever is "it" through, in any mode: the crown holder in crown mode.
    // Someone whose side changes while they're inside a gate can still walk out of it.
    const GATE_TAGS = { gate_chaser: "chaserpass", gate_runner: "runnerpass", gate_crown: "crownpass" };
    const gateFilter = new WeakMap();  // player instance -> tags it currently ignores

    function startGates(runtime) {
        for (const [name, tag] of Object.entries(GATE_TAGS)) {
            const cls = runtime.GetObjectClassByName(name);
            for (const g of cls ? cls.GetInstances() : []) {
                const solid = g.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.solid);
                if (solid) solid.SetTags(tag);
            }
        }
    }

    function tickGates(runtime) {
        const gates = [];
        for (const [name, tag] of Object.entries(GATE_TAGS)) {
            const cls = runtime.GetObjectClassByName(name);
            for (const g of cls ? cls.GetInstances() : []) gates.push([g, tag]);
        }
        if (!gates.length) return;
        const it = varValue(runtime, VODA_SID);
        const engine = runtime.GetCollisionEngine();
        PLAYERS.forEach((name, i) => {
            const cls = runtime.GetObjectClassByName(name);
            const isIt = it === i + 1;
            const own = (modes.crown ? !isIt : isIt) ? "chaserpass" : "runnerpass";
            for (const p of cls ? cls.GetInstances() : []) {
                const tags = new Set([own]);
                if (isIt) tags.add("crownpass");
                for (const [g, tag] of gates) if (!tags.has(tag) && engine.TestOverlap(p, g)) tags.add(tag);
                const str = [...tags].sort().join(" ");
                if (gateFilter.get(p) !== str) {
                    p.GetWorldInfo().SetSolidCollisionFilter(false, str);  // false = ignore these tags
                    gateFilter.set(p, str);
                }
            }
        });
    }

    // ---------------------------------------------------------------- 11. Climb walls
    // climb_wall is a solid wall (tools/add_climb_wall.py). A player in the air touching its side sticks:
    //  - still rising when you hit it: you keep half that upward speed, then stick (not when you're coming
    //    back to a wall you just kicked off: that rise is the kick's boost, so you keep all of it)
    //  - then you slide down, speeding up but never past a limit: SLIDE_MAX * (1 - e^(-t / SLIDE_TAU))
    //  - pressing jump (a new press, not a held key) kicks you off: away from the wall at full run speed
    //    and up with KICK_UP of your jump strength (the slide speed isn't added). For KICK_LOCK seconds
    //    you're pushed away from the wall even if you hold towards it, so the kick doesn't get cancelled
    //  - while stuck, your skin leans TILT degrees away from the wall
    //  - kicking off puffs the game's jump particles (kickDust)
    //  - pressing jump just before you reach the wall (JUMP_BUFFER) still kicks you off when you get there
    //  - you have to hang on for MIN_STICK seconds before you can kick off; a jump pressed sooner waits for it
    //  - let go of the wall (move away from it, or slide off its end) and you can still kick off it for
    //    LEAVE_GRACE seconds afterwards: same kick, away from the wall you just left (only if you'd held on
    //    for MIN_STICK: kicking off and touching the wall again on the way doesn't give a second kick)
    // Speed / jump powerups make the kick stronger too, since it uses your current run speed and jump.
    const SLIDE_MAX = 500, SLIDE_TAU = 0.4, KICK_UP = .9, KICK_LOCK = 0.2, TILT = 35;
    const JUMP_BUFFER = 0.12;  // a jump pressed this long before touching the wall still counts
    const MIN_STICK = 0.1;     // seconds on the wall before you can kick off
    const LEAVE_GRACE = 0.2;   // seconds after letting go of the wall that a jump still kicks off it
    const KICK_KEEP = 0.8;     // seconds after a kick that grabbing a wall keeps your full upward speed
    const climbStates = new WeakMap();  // player inst -> { side, since, sliding, jumpHeld, lockUntil, lockSide, lean }

    function wallSide(runtime, p, walls) {  // -1: climb wall on the left, 1: on the right, 0: none
        const engine = runtime.GetCollisionEngine();
        const b = p.GetWorldInfo().GetBoundingBox();
        const top = b.getTop() + 6, bottom = b.getBottom() - 6;  // not just a corner clipping the wall's top
        for (const side of [-1, 1]) {
            const x = side < 0 ? b.getLeft() - 3 : b.getRight() + 3;
            const rect = new C3.Rect(Math.min(x, side < 0 ? b.getLeft() : b.getRight()), top, Math.max(x, side < 0 ? b.getLeft() : b.getRight()), bottom);
            for (const w of walls) if (engine.TestRectOverlap(rect, w)) return side;
        }
        return 0;
    }

    // the game's jump particles, at the player's feet on the wall's side and puffing away from the wall
    // (like a normal jump, none while the star animation plays)
    function kickDust(runtime, p, name, side) {
        const cls = runtime.GetObjectClassByName("jump_part");
        const layer = runtime.GetMainRunningLayout().GetLayerByName("game");
        const skin = skinOf(runtime, p, name);
        if (!cls || !layer || !skin || C3.Plugins.Sprite.Cnds.IsAnimPlaying.call(skin.GetSdkInstance(), "star")) return;
        const b = p.GetWorldInfo().GetBoundingBox();
        const dust = runtime.CreateInstance(cls, layer, side < 0 ? b.getLeft() : b.getRight(), b.getBottom() - b.height() * 0.2);
        const wi = dust.GetWorldInfo();
        wi.SetAngle(side < 0 ? 0 : Math.PI);
        wi.SetBboxChanged();
        if (hooks.fx) hooks.fx("jump_part", wi.GetX(), wi.GetY(), "game", wi.GetAngle());  // online: everybody sees it
    }

    function tickClimb(runtime, now) {
        const cls = runtime.GetObjectClassByName("climb_wall");
        const walls = cls ? cls.GetInstances() : [];
        if (!walls.length) return;
        for (const name of PLAYERS) {
            for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
                const plat = playerState(p).plat;
                if (!plat || !plat._IsEnabled()) continue;
                let c = climbStates.get(p);
                if (!c) climbStates.set(p, c = { side: 0, since: 0, sliding: false, jumpHeld: false, lockUntil: 0, lockSide: 0, lean: null });
                const jumpDown = !!(plat._simJump || plat._jumpKey);
                const onFloor = !!plat._IsOnFloor();
                if (onFloor) c.floorAt = now;
                if (jumpDown && !c.jumpHeld && !onFloor) c.pressAt = now;  // a new press in the air (on the ground it's a normal jump)
                c.jumpHeld = jumpDown;

                // just kicked off: keep heading away from the wall for a moment
                if (now < c.lockUntil) {
                    if (c.lockSide < 0) { plat._simLeft = false; plat._simRight = true; }
                    else { plat._simRight = false; plat._simLeft = true; }
                }

                // (right after a kick you're still next to the wall for a frame or two: that isn't a new grab,
                // otherwise letting go of it again would give you a second kick in mid-air)
                const side = onFloor || now < c.lockUntil ? 0 : wallSide(runtime, p, walls);
                if (onFloor) c.leftAt = -1;  // landed: no kicking off a wall you're no longer near
                else if (!side && c.side && now - (c.grabAt ?? now) >= MIN_STICK) { c.lastSide = c.side; c.leftAt = now; }  // let go of a wall you were holding
                if (!side) c.grabSide = 0;  // touching it again later is a new grab
                c.side = side || 0;
                if (!side) c.sliding = false;
                // the wall you can kick off: the one you're on, or the one you let go of a moment ago
                const kickSide = side || (now - (c.leftAt ?? -1) <= LEAVE_GRACE ? c.lastSide : 0);
                if (!kickSide) continue;
                if (side && c.grabSide !== side) {  // grabbed on (jumping up from the ground right next to the wall isn't a grab)
                    c.grabSide = side; c.sliding = false; c.grabAt = now;
                    if (plat._GetVectorY() < 0 && now - (c.floorAt ?? -1) > 0.15 && now - (c.kickAt ?? -9) > KICK_KEEP) plat._SetVectorY(plat._GetVectorY() * 0.5);
                }
                // a jump pressed while on the wall (or just before grabbing it) that hasn't been used yet
                const wantsJump = (c.pressAt ?? -1) >= c.grabAt - JUMP_BUFFER;
                if (wantsJump && now - c.grabAt < MIN_STICK) plat._simJump = false;  // too soon: hold on, it'll fire at MIN_STICK
                else if (wantsJump && !plat._IsIgnoreInput()) {
                    plat._SetVectorX(-kickSide * plat._maxSpeed);  // the speed you actually run at (catch-up included)
                    plat._SetVectorY(-plat._GetJumpStrength() * KICK_UP);
                    plat._simJump = false;  // (so the platform doesn't also try its own jump)
                    c.lockUntil = now + KICK_LOCK; c.lockSide = kickSide; c.pressAt = -1; c.kickAt = now;
                    c.side = 0; c.grabSide = 0; c.leftAt = -1; c.sliding = false;
                    kickDust(runtime, p, name, kickSide);
                    continue;
                }
                if (side && plat._GetVectorY() >= 0) {  // stuck: slide
                    if (!c.sliding) { c.sliding = true; c.since = now; }
                    const target = SLIDE_MAX * (1 - Math.exp(-(now - c.since) / SLIDE_TAU));
                    // the platform adds gravity * dt before moving, so take that off first
                    plat._SetVectorY(target - plat._GetGravity() * runtime.GetDt(p));
                }
            }
        }
    }

    // after the events (which ease the skins' lean towards slopes): lean away from the wall while stuck
    function leanClimbers(runtime) {
        if (!runtime.GetObjectClassByName("climb_wall")) return;
        for (const name of PLAYERS) {
            for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
                const c = climbStates.get(p);
                if (!c || !c.side) { if (c) c.lean = null; continue; }
                const skin = skinOf(runtime, p, name);
                if (!skin) continue;
                // ease our own copy of the lean (the game's slope easing pulls the skin back towards 0 each tick)
                const wi = skin.GetWorldInfo();
                if (c.lean === null || c.lean === undefined) c.lean = wi.GetAngle();
                const target = -c.side * TILT * Math.PI / 180;
                c.lean += Math.atan2(Math.sin(target - c.lean), Math.cos(target - c.lean)) * 0.35;
                wi.SetAngle(c.lean); wi.SetBboxChanged();
            }
        }
    }

    // ---------------------------------------------------------------- 12. 5 minute games, random map
    // Two more GAME SETTINGS options (buttons and events from tools/add_game_modes.py):
    //  - TIME 300: the game's compiled expressions have no 300, so the new button's event sets 180
    //    and this turns it into 300. The game's events only light up 60/120/180, so we light 300.
    //  - MAP: RANDOM: RESTART on the game-over screen goes to a different map instead.
    const TIME_300_SID = 418230571906320;     // the 300 button's "timeset = 180" action
    const TIMESET_SID = 157923409007027;      // round length in seconds
    const MAP_VAR_SID = 281957083457220;      // which map: 1..4 (the teleporter spots depend on it)
    const RANDOM_MAP_SID = 418230571906314;   // gm_random: 1 = RESTART picks another map
    const RESTART_SID = 116197217279885;      // the game-over screen's RESTART
    const MAPS = [["map1", 1], ["map2", 2], ["map3", 3], ["map_water", 4]];

    const settingsSetVar = SysActs.SetVar;
    SysActs.SetVar = function (v, value) {
        if (currentSID(this._runtime) === TIME_300_SID) value = 300;
        return settingsSetVar.call(this, v, value);
    };

    const origRestart = SysActs.RestartLayout;
    SysActs.RestartLayout = function () {
        const runtime = this._runtime;
        const lm = runtime.GetLayoutManager();
        const cur = lm.GetMainRunningLayout().GetName();
        if (!TEST_MAP && currentSID(runtime) === RESTART_SID && varValue(runtime, RANDOM_MAP_SID) === 1
            && !isExtraMap(cur) && !runtime.IsLoading() && !lm.IsPendingChangeMainLayout()) {
            const others = MAPS.filter(([name]) => name !== cur && lm.GetLayoutByName(name));
            if (others.length) {
                const [name, num] = others[Math.floor(Math.random() * others.length)];
                eventVar(runtime, MAP_VAR_SID).SetValue(num);
                lm.ChangeMainLayout(lm.GetLayoutByName(name));
                runtime.GetEventSheetManager().ResetAllGroupsInitialActivation();  // like a restart does
                return;
            }
        }
        return origRestart.call(this);
    };

    function tickSettings(runtime) {
        if (varValue(runtime, TIMESET_SID) !== 300) return;  // otherwise the game's events set the frames
        for (const [name, f] of [["set_timer", 1], ["set_timer2", 1], ["set_timer3", 1], ["set_timer4", 0]]) {
            const cls = runtime.GetObjectClassByName(name);
            for (const i of cls ? cls.GetInstances() : []) {
                const sdk = i.GetSdkInstance();
                if (sdk._currentFrameIndex !== f) sdk._SetAnimFrame(f);
            }
        }
    }

    // The settings window is taller now (add_game_modes.py), so its CLOSE button sits over GAME
    // SETTINGS / EXTRA MAPS, and taps reach objects on hidden layers too: one tap on GAME SETTINGS
    // opened the window and then hit the hidden CLOSE button. So the window's layer only takes taps
    // while it's showing and the screen under it only while it isn't, decided before each tick
    // (not mid-tap, or the tap that opens the window would still reach CLOSE).
    function tickSettingsTaps(runtime) {
        const L = runtime.GetMainRunningLayout();
        const win = L.GetLayerByName("settings"), under = L.GetLayerByName("Layer 1");
        if (!win || !under) return;
        const open = win.IsVisible();
        if (win.IsInteractive() !== open) win.SetInteractive(open);
        if (under.IsInteractive() === open) under.SetInteractive(!open);
    }

    // ---------------------------------------------------------------- 13. Extra maps
    // The EXTRA MAPS button on the "choose map" screen (tools/add_extra_maps.py) opens a page listing
    // every map that isn't one of the 4 islands: any layout called map... that the map editor made.
    // maps/<map>.json can give it a "title" and "hidden": true (keeps it off the page); the map
    // editor saves its picture as maps/<map>.png. Tapping one plays it. RESTART replays it (MAP:
    // RANDOM only picks between the islands), and it has no teleporters unless the editor placed some.
    const EXTRA_TAP_SID = 418230571906330;  // the button's "play click" action

    function isExtraMap(name) {
        return name.startsWith("map") && !MAPS.some(([n]) => n === name);
    }

    function extraMaps(runtime) {
        return runtime.GetLayoutManager().GetAllLayouts().map(l => l.GetName())
            .filter(n => isExtraMap(n) && !(mapExtras[n] && mapExtras[n].hidden))
            .map(n => ({ name: n, title: (mapExtras[n] && mapExtras[n].title)
                || n.replace(/^map_?/, "").replace(/_/g, " ").toUpperCase() || n }))
            .sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    }

    const MUTED = new Set(["fon"]);  // the background music: switched off for now (sound effects still play)
    const origPlay = C3.Plugins.Audio.Acts.Play;
    C3.Plugins.Audio.Acts.Play = function (...args) {
        const runtime = this._runtime;
        if (Array.isArray(args[0]) && MUTED.has(args[0][0])) return;
        const r = origPlay.apply(this, args);
        if (currentSID(runtime) === EXTRA_TAP_SID) {
            try { extraPage.open(runtime); } catch (err) { console.error("[mods] extra maps error", err); }
        }
        return r;
    };

    const extraPage = (() => {
        let el = null, rt = null;
        const FONT = "'Arial Rounded MT Bold','Arial Rounded MT',ui-rounded,'Trebuchet MS',sans-serif";
        const css = `
#tagExtraMaps{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;
  background:rgba(14,40,70,.72);font-family:${FONT};color:#fff;user-select:none;-webkit-user-select:none}
#tagExtraMaps .panel{width:min(1100px,94vw);max-height:92vh;display:flex;flex-direction:column;
  background:#3c8cc8;border:6px solid #fff;box-shadow:0 12px 0 rgba(0,0,0,.25)}
#tagExtraMaps .top{display:flex;align-items:center;gap:16px;padding:16px 20px 12px}
#tagExtraMaps h1{flex:1;margin:0;font-size:clamp(28px,5vmin,52px);letter-spacing:1px;text-align:center;
  text-shadow:0 3px 0 rgba(0,0,0,.2)}
#tagExtraMaps button{font:inherit;color:#fff;background:#3c8cc8;border:4px solid #fff;cursor:pointer}
#tagExtraMaps .back{font-size:clamp(16px,2.6vmin,24px);padding:6px 16px;min-width:110px}
#tagExtraMaps .back:hover{background:#2f77ad}
#tagExtraMaps .spacer{min-width:110px}
#tagExtraMaps .grid{overflow:auto;padding:4px 20px 24px;display:grid;gap:18px;
  grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
#tagExtraMaps .card{padding:0;display:flex;flex-direction:column;text-align:center;transition:transform .1s}
#tagExtraMaps .card:hover{transform:scale(1.04);background:#2f77ad}
#tagExtraMaps .pic{aspect-ratio:16/9;background:#7fb6de center/cover no-repeat;display:flex;align-items:center;
  justify-content:center;font-size:20px;color:#ffffffb0;border-bottom:4px solid #fff}
#tagExtraMaps .name{padding:8px 6px 9px;font-size:clamp(16px,2.4vmin,22px);overflow-wrap:anywhere}
#tagExtraMaps .empty{grid-column:1/-1;padding:40px 10px;text-align:center;font-size:20px;line-height:1.5}`;

        function build() {
            const style = document.createElement("style");
            style.textContent = css;
            document.head.appendChild(style);
            el = document.createElement("div");
            el.id = "tagExtraMaps";
            el.innerHTML = '<div class="panel"><div class="top"><button class="back">BACK</button>'
                + '<h1>EXTRA MAPS</h1><div class="spacer"></div></div><div class="grid"></div></div>';
            el.querySelector(".back").onclick = () => { click(); close(); };
            el.addEventListener("click", e => { if (e.target === el) close(); });  // click outside the panel
            for (const type of ["pointerdown", "pointerup", "pointermove", "pointercancel", "mousedown", "mouseup",
                "touchstart", "touchend", "wheel", "dblclick"])
                el.addEventListener(type, e => e.stopPropagation());  // not for the "choose map" screen underneath
            addEventListener("keydown", e => {
                if (!isOpen()) return;
                e.stopImmediatePropagation();
                if (e.key === "Escape") { e.preventDefault(); close(); }
            }, true);
            addEventListener("keyup", e => { if (isOpen()) e.stopImmediatePropagation(); }, true);
            document.body.appendChild(el);
        }

        function click() { try { if (rt) playSound(rt, "click"); } catch (err) { /* no sound is fine */ } }
        function isOpen() { return !!el && el.style.display !== "none"; }
        function close() { if (el) el.style.display = "none"; }

        function open(runtime) {
            rt = runtime;
            if (!el) build();
            const grid = el.querySelector(".grid");
            grid.textContent = "";
            const maps = extraMaps(runtime);
            if (!maps.length) {
                grid.innerHTML = '<div class="empty">No extra maps yet.<br>Make one with <b>New map…</b> in the map editor.</div>';
            }
            const v = Date.now();
            for (const m of maps) {
                const card = document.createElement("button");
                card.className = "card";
                const pic = document.createElement("div");
                pic.className = "pic";
                const img = new Image();
                img.onload = () => { pic.style.backgroundImage = `url("${img.src}")`; pic.textContent = ""; };
                img.src = `maps/${m.name}.png?v=${v}`;
                pic.textContent = "no picture yet";
                const name = document.createElement("div");
                name.className = "name";
                name.textContent = m.title;
                card.append(pic, name);
                card.onclick = () => play(m.name);
                grid.appendChild(card);
            }
            el.style.display = "flex";
        }

        function play(name) {
            const lm = rt.GetLayoutManager();
            const layout = lm.GetLayoutByName(name);
            if (!layout || rt.IsLoading() || lm.IsPendingChangeMainLayout()) return;
            click();
            close();
            // the loading screen START shows
            for (const n of ["TiledBackground", "loading_txt"]) {
                const cls = rt.GetObjectClassByName(n);
                for (const i of cls ? cls.GetInstances() : []) i.GetWorldInfo().SetVisible(true);
            }
            rt.UpdateRender();
            lm.ChangeMainLayout(layout);
        }

        return { open, close };
    })();

    // ---------------------------------------------------------------- 14. Pixel art
    // images/pixel_art.json (written by the map editor): names of imported pictures (images/asset_<name>.png)
    // to draw with nearest-neighbour sampling, so scaled-up pixel art stays sharp instead of blurry.
    // The engine smooths every texture (the project's sampling is "trilinear"); this picks "nearest"
    // for just these pictures when their texture is made, and fixes any already made before the list arrived.
    {
        let pixelUrls = new Set();
        const seen = new Map();  // url -> ImageAsset
        const isPixel = url => pixelUrls.has(String(url).replace(/^.*?(images\/)/, "$1"));
        const origLoad = C3.ImageAsset.prototype.LoadStaticTexture;
        C3.ImageAsset.prototype.LoadStaticTexture = function (renderer, opts) {
            const url = this.GetURL();
            seen.set(url, this);
            if (isPixel(url)) opts = Object.assign({}, opts, { sampling: "nearest" });
            return origLoad.call(this, renderer, opts);
        };
        const sharpen = tex => {  // a texture that's already on the graphics card
            const gl = tex && tex._renderer && tex._renderer._gl;
            if (!gl || !tex._texture || tex._sampling === "nearest") return;
            tex._sampling = "nearest";
            gl.bindTexture(gl.TEXTURE_2D, tex._texture);
            tex._SetTextureParameters(gl);
            gl.bindTexture(gl.TEXTURE_2D, null);
            tex._renderer._ResetLastTexture();  // (as the engine does after binding one itself)
        };
        fetch("images/pixel_art.json", nocache)
            .then(r => (r.ok ? r.json() : []))
            .then(names => {
                pixelUrls = new Set(names.map(n => `images/asset_${n}.png`));
                for (const [url, asset] of seen) if (isPixel(url)) sharpen(asset._webglTexture);
            })
            .catch(() => {});
    }

    // ---------------------------------------------------------------- 15. Double jump
    // The powerup (item frame 12, from tools/patch_data.py) lets you press jump again in the air. Like the
    // others, another pickup makes it stronger (one more air jump, up to MAX_STACKS) and adds its time.
    // Landing or grabbing a climb wall gives the air jumps back.
    // The jump itself is the platform behavior's own double jump (so the game's jump sound and puff come with
    // it), switched on only for the tick of a new press: left on, it would go off by itself after a wall kick
    // with jump still held, and it never allows more than one.
    const DOUBLE_JUMP_SECONDS = 7;

    function pickUpDoubleJump(runtime, player, item, now) {
        const wi = item.GetWorldInfo();
        smoke(runtime, wi.GetX(), wi.GetY(), 6, 30);
        runtime.DestroyInstance(item);
        playSound(runtime, "boom");
        const st = playerState(player);
        st.airJumps = Math.min(st.airJumps + 1, MAX_STACKS);
        st.airUntil = Math.min(Math.max(st.airUntil, now) + DOUBLE_JUMP_SECONDS, now + MAX_BUFF_SECONDS);
    }

    // before tickClimb, which takes the jump presses it uses: who has just pressed jump
    function readJumps(runtime) {
        for (const name of PLAYERS) for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
            const st = playerState(p);
            const down = !!(st.plat._simJump || st.plat._jumpKey);
            st.jumpPressed = down && !st.jumpDown;
            st.jumpDown = down;
        }
    }

    function tickDoubleJump(runtime, now) {
        if (!hooks.joiner)  // online, the host's game says who picked it up and when it runs out
            for (const item of [...runtime.GetObjectClassByName("item").GetInstances()]) {
                if (item.IsDestroyed() || item.GetSdkInstance()._currentFrameIndex !== DOUBLE_JUMP_FRAME) continue;
                const by = whoTouches(runtime, item);
                if (by) pickUpDoubleJump(runtime, by[0], item, now);
            }
        for (const name of PLAYERS) for (const p of runtime.GetObjectClassByName(name).GetInstances()) {
            const st = playerState(p), plat = st.plat, climb = climbStates.get(p);
            if (st.airTry && plat._doubleJumped) {  // last tick's press did jump
                st.airUsed++;
                if (climb) climb.pressAt = -1;  // used up: it mustn't also kick off a wall you reach right after
            }
            st.airTry = false;
            plat._enableDoubleJump = false;
            if (!hooks.joiner && st.airJumps && now >= st.airUntil) st.airJumps = 0;
            if (plat._IsOnFloor() || (climb && climb.side)) st.airUsed = 0;
            // (a press that tickClimb turned into a wall kick isn't there any more)
            if (!st.jumpPressed || !(plat._simJump || plat._jumpKey) || st.airUsed >= st.airJumps) continue;
            plat._enableDoubleJump = plat._canDoubleJump = st.airTry = true;
            plat._doubleJumped = false;
        }
    }

    // ---------------------------------------------------------------- per-tick hook
    let warned = false;
    function onPreTick(runtime) {
        const layout = runtime.GetMainRunningLayout();
        if (layout && layout.GetName() === "level_select") {
            try { tickSettings(runtime); tickSettingsTaps(runtime); } catch (err) { console.error("[mods] settings error", err); }
        }
        if (!layout || !layout.GetName().startsWith("map")) {
            pendingSmoke.length = 0;
            cloneDust.clear();
            return;
        }
        try {
            const now = runtime.GetGameTime();
            tickBuffTimers();
            tickEvil(runtime, now);
            tickClones(runtime, now);
            tickArrow(runtime);
            tickShieldFade(runtime);
            tickMap(runtime, now);
            tickFinish(runtime);
            tickModes(runtime);
            tickCatchUp(runtime);
            tickGates(runtime);
            readJumps(runtime);
            tickClimb(runtime, now);
            tickDoubleJump(runtime, now);
        } catch (err) {
            if (!warned) console.error("[mods] tick error", err);
            warned = true;
        }
    }

    // for scripts/online.js
    self.TagMods = { countdown,
        PLAYERS, COLORS, SKINS, STEP_PARTS, POINT_COLORS, MODE_VARS, hooks, game, modes,
        VODA_SID, TIMER_SID, PLAYERS_COUNT_SID, TIMESET_SID, MAP_VAR_SID, RANDOM_MAP_SID,
        getVar, setVar, currentSID, skinOf, realPlayer, playSound, playerState, eventVar, varValue, isMap, tagAllowed,
        closeExtraMaps: () => extraPage.close(),
    };

    const poll = setInterval(() => {
        const runtime = self.c3_runtimeInterface && self.c3_runtimeInterface._localRuntime;
        if (!runtime || !runtime.Dispatcher) return;
        clearInterval(poll);
        runtime.Dispatcher().addEventListener("pretick", () => onPreTick(runtime));
        runtime.Dispatcher().addEventListener("tick2", () => {
            try { if (cloneDust.size) placeCloneDust(runtime); } catch (err) { console.error("[mods] dust error", err); }
            try { const L = runtime.GetMainRunningLayout(); if (L && L.GetName().startsWith("map")) leanClimbers(runtime); }
            catch (err) { console.error("[mods] climb lean error", err); }
        });
        runtime.Dispatcher().addEventListener("afterlayoutstart", () => {
            extraPage.close();
            try { startRound(runtime); } catch (err) { console.error("[mods] map setup error", err); }
            try { parkAway(runtime); } catch (err) { console.error("[mods] parking error", err); }
            try { startModes(runtime); } catch (err) { console.error("[mods] game mode error", err); }
            try { startGates(runtime); } catch (err) { console.error("[mods] gate error", err); }
        });
    }, 50);
}

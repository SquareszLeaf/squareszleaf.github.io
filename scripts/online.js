// Online lobbies: play Tag with up to 8 people, each on their own computer.
// Loaded after mods.js (engineScripts in main.js). server/lobby.js is the lobby server; it also serves
// the game, and the ONLINE button only shows where it does (not on GitHub Pages).
//
//  - ONLINE on the main menu: pick a name, HOST (you get a 4-letter code) or JOIN with a code.
//  - The host's browser runs the real game: every rule, powerup, clone, timer and the win screen.
//  - Everybody moves their own player on their own screen (no waiting for the network) and sends
//    where it is ~30 times a second. The host puts remote players there, and sends everybody
//    everything else ~30 times a second. Other players are drawn 100ms behind, smoothed.
//  - When the host's rules move someone (teleport swap, teleporters, round start), the host tells
//    their owner, who jumps there. Speeds, jump and gravity from powerups come from the host too.
//  - Tags: the chaser's own screen decides ("I touched them"), the host checks they really were close.
//  - Joining mid-round: watch until the next round. Host leaving ends the lobby.
//  - Local play (2-4 players on one keyboard) is unchanged.
{
    const C3 = self.C3;
    const M = self.TagMods;
    if (!M) throw new Error("[online] mods.js didn't load");

    const SysActs = C3.Plugins.System.Acts;
    const SpriteActs = C3.Plugins.Sprite.Acts;
    const PlatActs = C3.Behaviors.Platform.Acts;
    const Platform = C3.Behaviors.Platform;
    const { PLAYERS, COLORS, SKINS } = M;
    const MAX = 8;
    const SEND_EVERY = 1 / 30;        // seconds between messages
    const INTERP = 0.1;               // others are drawn at least this far behind (seconds); more on a jittery connection
    const TAG_RANGE = 170;            // px: how close the host must see a claimed tag
    const CLAIM_WINDOW = 1.2;         // s: the most a claim can look back (how far behind a joiner draws others, plus pings)
    const DRIFT = 3;                  // px: the host's rules moved a remote player this far by themselves = tell its owner
    const WAIT_MAX = 10;              // seconds the host waits for everyone's map to load before the round starts
    const HEX = ["#ff5050", "#4aa0ff", "#ffd030", "#55cc60", "#a05af0", "#ff8c1e", "#ff5fbe", "#1ecdeb"];
    const LOCAL_ONLY = new Set(["click", "swap"]);  // sounds the host doesn't pass on
    const KEYS = { 1: [65, 68, 87, 81], 2: [37, 39, 38, 67], 3: [74, 76, 73, 89], 4: [70, 72, 84, 77] };  // left right jump one-button
    for (let k = 5; k <= MAX; k++) KEYS[k] = KEYS[4];
    const SCHEME_SID = 925312022913397;  // 1 = one-button controls, 0 = left/right/jump
    const SYNC_AT_START = [M.PLAYERS_COUNT_SID, M.TIMESET_SID, M.MAP_VAR_SID, M.RANDOM_MAP_SID,
        102848688554484 /* buffs */, ...Object.values(M.MODE_VARS)];
    const HOST_GROUPS_OFF_FOR_JOINERS = ["buff", "buff_create", "teleporter", "pause_menu"];

    const params = new URLSearchParams(location.search);
    const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    // The lobby server also serves the game (server/lobby.js GAME_DIR), so online play uses the address
    // the game came from. The GitHub Pages copy has no lobby server: local play only there.
    // ?lobby=ws://... picks another lobby server (for testing).
    const SERVER = params.get("lobby")
        || (LOCAL_HOST && location.port !== "8790" ? `ws://${location.hostname}:8790`
            : /\.github\.io$/.test(location.hostname) || location.protocol === "file:" ? ""
            : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);

    let runtime = null;
    const now = () => performance.now() / 1000;
    const layoutName = () => { const l = runtime && runtime.GetMainRunningLayout(); return l ? l.GetName() : ""; };
    const inMap = () => { const l = runtime && runtime.GetMainRunningLayout(); return !!l && M.isMap(l); };
    const cls = name => runtime.GetObjectClassByName(name);
    const insts = name => { const c = cls(name); return c ? c.GetInstances() : []; };
    const plat = inst => inst.GetBehaviorSdkInstanceFromCtor(Platform);
    const r1 = v => Math.round(v * 10) / 10;
    const r3 = v => Math.round(v * 1000) / 1000;
    // Everyone unfreezes on the host's "go" at the same moment; the game's own 3-2-1 at the start of
    // a round then runs in game time, so it ends together on every screen.
    const go = () => { M.countdown.cancel(); waitBox.hide(); runtime.SetTimeScale(1); };
    function goAfter(secs) {
        if (!(secs > 0.01)) return go();
        const round = S.round;
        setTimeout(() => { if (S.round === round && S.playing) go(); }, secs * 1000);
    }
    const eventSid = () => { try { return M.currentSID(runtime); } catch { return 0; } };  // for the debug log
    const gvar = sid => M.varValue(runtime, sid);
    const setGvar = (sid, v) => { const ev = M.eventVar(runtime, sid); if (ev && ev.GetValue() !== v) ev.SetValue(v); };

    // ------------------------------------------------------------------ state
    const S = {
        mode: null,        // null (local play) | "host" | "join"
        ws: null, id: 0, code: "", roster: [], status: "",
        round: 0,          // the host counts rounds; messages from another round are ignored
        playing: false,    // a round is on (host: we're in a map; joiner: we loaded the host's map)
        present: [],       // slots playing this round
        spectator: false,
        mySlot: 0,
        sendAt: 0,
        waiting: null,     // host: { until } while waiting for everyone to load the map
        goRound: 0,        // joiner: the round the host said "go" for
    };
    const remote = new Map();   // host: slot -> { id, en, seq, st, stAt, hostDriven }
    const me = { ack: 0, en: false, started: false, stats: {}, imps: [], claimAt: {}, touch: new Map() };  // joiner's own player
    const snaps = [];           // joiner: recent snapshots
    let clockOffset = null;     // joiner: host time - our time (smallest seen)
    let interp = INTERP;        // joiner: how far behind others are drawn right now
    const lags = [];            // joiner: how late recent snapshots were, compared with the fastest
    let fxOut = [], sndOut = [];  // host: effects for everybody: [class, x, y, layer, angle, made by (slot, 0 = here)]
    let myFx = [];                 // joiner: our own puffs (jumps, wall kicks), sent with where we are
    const itemMap = new Map(), decoyMap = new Map();  // joiner: host uid -> our instance
    const decoyDust = new Map();  // joiner: host uid -> a clone's walking dust
    const groupsOff = new Set();
    let sentGlobals = {};

    const slotOf = id => { const p = S.roster.find(r => r.id === id); return p ? p.slot : 0; };
    const idOf = slot => { const p = S.roster.find(r => r.slot === slot); return p ? p.id : 0; };
    const nameOf = slot => { const p = S.roster.find(r => r.slot === slot); return p ? p.name : ""; };
    const myRosterSlot = () => slotOf(S.id);
    const isRemoteSlot = k => S.mode === "host" && remote.has(k);
    function slotOfInst(inst) {
        const n = inst.GetObjectClass().GetName();
        return /^p[1-8]$/.test(n) ? +n.slice(1) : 0;
    }
    function realPlayer(k) { return M.realPlayer(runtime, k); }
    function skinFor(k) { const p = realPlayer(k); return p && M.skinOf(runtime, p, "p" + k); }
    const isRemoteInst = inst => S.mode === "host" && S.playing && remote.has(slotOfInst(inst))
        && M.getVar(inst, "isDecoy") === 0;

    // ------------------------------------------------------------------ network
    function connect() {
        return new Promise((resolve, reject) => {
            let ws;
            try { ws = new WebSocket(SERVER); } catch (err) { reject(err); return; }
            const fail = () => reject(new Error("Can't reach the lobby server"));
            ws.onerror = fail;
            ws.onopen = () => { ws.onerror = null; S.ws = ws; dbg.log(`connected ${SERVER} ${navigator.userAgent.slice(0, 120)}`); resolve(ws); };
            ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } try { onMessage(m); } catch (err) { console.error("[online]", err); } };
            ws.onclose = () => { if (S.ws === ws) dropped("Disconnected from the lobby server"); };
        });
    }
    function send(m) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(m)); }
    const up = d => send({ t: "up", d });
    const down = (d, to) => send(to == null ? { t: "down", d } : { t: "down", d, to });

    function onMessage(m) {
        switch (m.t) {
            case "welcome":
                S.id = m.id; S.code = m.code; S.mode = m.host ? "host" : "join";
                M.hooks.joiner = S.mode === "join";
                M.hooks.fx = shareFx;
                ui.render();
                break;
            case "lobby": {
                const before = S.roster;
                S.roster = m.players;
                if (S.mode === "host") hostRosterChanged(before);
                ui.render();
                break;
            }
            case "error": ui.error(m.msg); break;
            case "closed": dropped(m.msg || "Lobby closed"); break;
            case "left": if (S.mode === "host") hostPlayerLeft(m.id); break;
            case "up": if (S.mode === "host") hostGot(m.from, m.d || {}); break;
            case "down": if (S.mode === "join") joinerGot(m.d || {}); break;
            case "pong": dbg.pong(m.c); break;
        }
    }

    function leaveOnline(msg) {
        const ws = S.ws;
        S.ws = null;
        if (ws) { try { ws.close(); } catch { /* already closed */ } }
        const wasPlaying = S.playing && inMap();
        S.mode = null; S.id = 0; S.code = ""; S.roster = []; S.playing = false; S.present = []; S.spectator = false;
        M.hooks.joiner = false; M.hooks.tagGate = null; M.hooks.fishPos = null; M.hooks.remoteRiders = null; M.hooks.fx = null;
        S.waiting = null; S.goRound = 0; M.countdown.cancel(); waitBox.hide();
        remote.clear(); snaps.length = 0; clockOffset = null; itemMap.clear(); decoyMap.clear(); decoyDust.clear();
        restoreGroups();
        playerList.clear();
        hud.hide();
        if (msg) ui.toast(msg);
        if (wasPlaying && runtime) goToLayout("menu");
        ui.render();
    }
    function dropped(msg) { if (S.mode || S.ws) leaveOnline(msg); }

    // ------------------------------------------------------------------ helpers
    function setGroup(name, on) {
        const g = runtime.GetEventSheetManager().GetEventGroupByName(name);
        if (!g || g.IsGroupActive() === on) return;
        g.SetGroupActive(on);
        if (!on) groupsOff.add(name); else groupsOff.delete(name);
    }
    function restoreGroups() {
        if (!runtime) return;
        for (const name of [...groupsOff]) setGroup(name, true);
        groupsOff.clear();
    }
    function goToLayout(name) {
        const lm = runtime.GetLayoutManager();
        const layout = lm.GetLayoutByName(name);
        if (!layout) return;
        runtime.SetTimeScale(1);
        if (name !== "menu") {
            for (const n of ["TiledBackground", "loading_txt"]) for (const i of insts(n)) i.GetWorldInfo().SetVisible(true);
            runtime.UpdateRender();
        }
        if (lm.IsPendingChangeMainLayout()) return void setTimeout(() => goToLayout(name), 50);
        lm.ChangeMainLayout(layout);
    }
    function setXY(inst, x, y) {
        const wi = inst.GetWorldInfo();
        if (wi.GetX() === x && wi.GetY() === y) return;
        wi.SetXY(x, y);
        wi.SetBboxChanged();
    }
    function setAnim(skinInst, name) {
        const sdk = skinInst.GetSdkInstance();
        if (name && sdk._GetCurrentAnimationName() !== name) sdk._SetAnim(name, 1);
    }
    function look(inst) {  // what a sprite looks like: [anim, frame, width, height, angle, opacity, visible, colour]
        const sdk = inst.GetSdkInstance(), wi = inst.GetWorldInfo(), c = wi.GetUnpremultipliedColor();
        const r2 = v => Math.round(v * 100) / 100;
        return [sdk._GetCurrentAnimationName(), sdk._GetAnimFrame(), r1(wi.GetWidth()), r1(wi.GetHeight()),
            r1(wi.GetAngle()), r2(wi.GetOpacity()), wi.IsVisible() ? 1 : 0, [r2(c.getR()), r2(c.getG()), r2(c.getB())]];
    }
    // The invisibility powerup blinks the skin between 25% and 0%. Online, nobody else sees you at all, and
    // you see yourself steadily see-through instead of blinking. (Local play keeps the blink: there,
    // everybody shares one screen.)
    const INVISIBLE = 0.5, SEE_YOURSELF = 0.4;
    const shownOpacity = (o, mine) => o < INVISIBLE ? (mine ? SEE_YOURSELF : 0) : o;
    function setColour(wi, rgb) {  // the evil star's purple (or back to normal), keeping how see-through it is
        if (!rgb) return;
        const c = wi.GetUnpremultipliedColor();
        if (Math.abs(c.getR() - rgb[0]) + Math.abs(c.getG() - rgb[1]) + Math.abs(c.getB() - rgb[2]) < 0.02) return;
        wi.SetUnpremultipliedColor(C3.New(C3.Color, rgb[0], rgb[1], rgb[2], wi.GetOpacity()));
    }
    function applyLook(inst, l, { frame = false, anim = true } = {}) {
        if (!l) return;
        const sdk = inst.GetSdkInstance(), wi = inst.GetWorldInfo();
        if (anim) setAnim(inst, l[0]);
        if (frame && sdk._GetAnimFrame() !== l[1]) sdk._SetAnimFrame(l[1]);
        let changed = false;
        if (wi.GetWidth() !== l[2]) { wi.SetWidth(l[2]); changed = true; }
        if (wi.GetHeight() !== l[3]) { wi.SetHeight(l[3]); changed = true; }
        if (Math.abs(wi.GetAngle() - l[4]) > 1e-3) { wi.SetAngle(l[4]); changed = true; }
        const op = shownOpacity(l[5], false);
        if (wi.GetOpacity() !== op) wi.SetOpacity(op);
        if (wi.IsVisible() !== !!l[6]) wi.SetVisible(!!l[6]);
        setColour(wi, l[7]);
        if (changed) wi.SetBboxChanged();
    }
    function statsOf(p) {
        const pl = plat(p);
        return pl ? [Math.round(pl._maxSpeed), Math.round(pl._jumpStrength), Math.round(pl._g), M.playerState(p).airJumps] : null;
    }
    function removeSlot(k) {
        const p = cls("p" + k);
        for (const inst of p ? [...p.GetInstances()] : []) {
            for (const n of [SKINS["p" + k], "picker"])
                for (const o of insts(n)) {
                    const pin = o.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Pin);
                    if (pin && pin._pinInst === inst) runtime.DestroyInstance(o);
                }
            runtime.DestroyInstance(inst);
        }
        for (const b of insts(COLORS[k - 1] + "_movebutton")) b.GetWorldInfo().SetVisible(false);
        setGroup(`player${k}_osn`, false);
    }
    function hideOtherButtons(mine) {
        for (let k = 1; k <= MAX; k++)
            if (k !== mine) for (const b of insts(COLORS[k - 1] + "_movebutton")) b.GetWorldInfo().SetVisible(false);
    }
    function pickIt() {  // "it" must be someone who's here
        const it = gvar(M.VODA_SID);
        if (S.present.includes(it) && realPlayer(it)) return;
        const live = S.present.filter(k => realPlayer(k));
        if (live.length) setGvar(M.VODA_SID, live[Math.floor(Math.random() * live.length)]);
    }

    // ------------------------------------------------------------------ host
    function hostRosterChanged(before) {
        const was = new Set(before.map(p => p.id));
        for (const p of S.roster) if (!was.has(p.id) && p.id !== S.id && S.playing) {
            // joined mid-round: they watch until the next round
            down({ t: "start", ...startInfo(), watch: true }, p.id);
        }
    }
    function hostPlayerLeft(id) {
        for (const [k, r] of remote) if (r.id === id) {
            remote.delete(k);
            if (S.playing && inMap()) {
                S.present = S.present.filter(s => s !== k);
                removeSlot(k);
                pickIt();
                down({ t: "gone", r: S.round, k });
            }
        }
    }
    function startInfo() {
        const vars = {};
        for (const sid of SYNC_AT_START) vars[sid] = gvar(sid);
        const names = {};
        for (const p of S.roster) names[p.slot] = p.name;
        return { r: S.round, map: layoutName(), vars, present: S.present, names };
    }
    function hostStartRound() {
        S.round++;
        history.clear(); jumpedAt.clear(); lastHostTag = null;
        S.playing = true;
        S.mySlot = myRosterSlot();
        S.present = S.roster.map(p => p.slot).filter(k => k <= MAX).sort((a, b) => a - b);
        hostTouch.clear();
        send({ t: "lock", on: true });
        remote.clear();
        const count = gvar(M.PLAYERS_COUNT_SID);
        for (let k = 1; k <= count; k++) if (!S.present.includes(k)) removeSlot(k);
        for (const p of S.roster) {
            if (p.id === S.id) continue;
            const k = p.slot;
            remote.set(k, { id: p.id, en: true, seq: 0, st: null, stAt: 0, ready: false, claims: 0 });
            setGroup(`player${k}_osn`, false);  // their owner plays them
            const inst = realPlayer(k);
            if (inst) { const pl = plat(inst); if (pl) pl._SetEnabled(false); }
        }
        hideOtherButtons(S.mySlot);
        setGroup("pause_menu", false);
        for (const b of insts("home_btn")) b.GetWorldInfo().SetVisible(false);
        pickIt();
        fxOut = []; sndOut = []; myFx = []; sentGlobals = {};
        down({ t: "start", ...startInfo() });
        hud.show();
        // nobody moves until every map has loaded, then everyone counts 3-2-1-GO together
        M.countdown.cancel();
        runtime.SetTimeScale(0);
        S.waiting = remote.size ? { until: now() + WAIT_MAX } : null;
        if (S.waiting) waitBox.show("Waiting for players…"); else go();
        dbg.log(`round ${S.round} start ${layoutName()} present=${S.present} remote=${[...remote.keys()]}`);
    }
    const ELSEWHERE = { GetUID: () => -1 };  // "standing on something that isn't a fish"
    function remoteRiders() {
        const out = [];
        for (const [k, r] of remote) {
            const inst = r.en && r.st && realPlayer(k);
            if (!inst) continue;
            const fl = r.st.fl | 0;
            const floor = fl > 0 ? runtime.GetInstanceByUID(fl) : fl < 0 ? ELSEWHERE : null;
            out.push({ inst, remote: true, plat: { _IsOnFloor: () => floor, _lastFloorObject: floor, _dy: r.st.vy, _IsEnabled: () => true } });
        }
        return out;
    }
    function hostCheckGo() {
        if (!S.waiting) return;
        const notReady = [...remote].filter(([, r]) => !r.ready).map(([k]) => k);
        if (notReady.length && now() < S.waiting.until) {
            waitBox.show(`Waiting for ${notReady.map(k => nameOf(k) || "player " + k).join(", ")}…`);
            return;
        }
        S.waiting = null;
        waitBox.hide();
        // Everyone should unfreeze at the same moment, not when "go" happens to reach them: the host waits as
        // long as the slowest player's message takes (half of both pings), each joiner waits out the rest.
        const hp = dbg.rtt() ?? 0;
        let lead = 0;
        for (const r of remote.values()) if (r.ready) lead = Math.max(lead, (hp + (r.ping || 0)) / 2);
        lead = Math.min(lead, 0.6);
        down({ t: "go", r: S.round, lead: r3(lead), hp: r3(hp) });
        goAfter(lead);
        dbg.log(`go in ${Math.round(lead * 1000)}ms${notReady.length ? " (gave up waiting for " + notReady + ")" : ""}`);
    }
    function impulse(k, extra, why) {
        const r = remote.get(k), inst = realPlayer(k);
        if (!r || !inst) return;
        const wi = inst.GetWorldInfo();
        const s = r.st;
        dbg.count("imp");
        dbg.log(`imp p${k} #${r.seq + 1} ${why} at ${r1(wi.GetX())},${r1(wi.GetY())}`
            + (s ? ` (owner said ${s.x},${s.y} ${r1(now() - r.stAt)}s ago)` : " (no state)") + (extra.en !== undefined ? ` en=${extra.en}` : ""));
        r.seq++;
        r.st = null;  // where they said they were is out of date now
        down({ t: "imp", r: S.round, seq: r.seq, x: r1(wi.GetX()), y: r1(wi.GetY()), ...extra }, r.id);
    }
    function hostGot(from, d) {
        const k = slotOf(from);
        const r = remote.get(k);
        if (d.t === "ready") {
            if (!r || d.r !== S.round) return;
            r.ready = true;
            r.ping = Math.min(+d.ping || 0, 1);
            impulse(k, { en: r.en ? 1 : 0 }, "start");  // where you start
            if (!S.waiting) down({ t: "go", r: S.round, late: 1 }, r.id);  // the countdown went without them
            return;
        }
        if (!r || d.r !== S.round) return;
        if (d.t === "st") {
            for (const f of Array.isArray(d.fx) ? d.fx.slice(0, 20) : []) {  // their jump / wall-kick puffs
                const [name, x, y, layerName, angle] = f;
                if (typeof name !== "string" || !/^jump_part$/.test(name) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
                makeFx(name, x, y, String(layerName), +angle || 0);
                fxOut.push([name, x, y, String(layerName), +angle || 0, k]);
            }
            if (d.a < r.seq) return;  // they haven't seen our last move of them yet
            r.st = d; r.stAt = now();
            dbg.count("st" + k);
        } else if (d.t === "tag") {
            // they saw the target as it was: through the host to them, drawn behind, and their claim back here
            hostClaim(k, d.to | 0, (+d.w || 0) + (dbg.rtt() ?? 0));
        }
    }
    // Where everyone was over the last second, as the host had them. A joiner sees others a little in the
    // past (drawn behind, plus the trip here), so a fast target can be well past them by the time the claim
    // arrives. A claim is checked against where the target was during that window (`back` seconds).
    const history = new Map();  // slot -> [[t, x, y], ...]
    // when each player last went somewhere in one go (swap, teleport): before that, where they were doesn't count.
    // (After a swap you're standing where the other player just was; that isn't touching them.)
    const jumpedAt = new Map();
    const JUMP = 350;  // px in one tick (more than a lag spike moves anyone)
    let lastHostTag = null;
    function recordHistory() {
        const t = now();
        for (const k of S.present) {
            const p = realPlayer(k);
            if (!p) continue;
            let h = history.get(k);
            if (!h) history.set(k, h = []);
            const wi = p.GetWorldInfo(), last = h[h.length - 1];
            if (last && Math.hypot(wi.GetX() - last[1], wi.GetY() - last[2]) > JUMP) jumpedAt.set(k, t);
            h.push([t, wi.GetX(), wi.GetY()]);
            while (h.length && h[0][0] < t - CLAIM_WINDOW - 0.2) h.shift();
        }
    }
    function closestRecently(from, to, back) {
        const a = realPlayer(from).GetWorldInfo(), b = realPlayer(to).GetWorldInfo();
        let best = Math.hypot(a.GetX() - b.GetX(), a.GetY() - b.GetY());
        const since = Math.max(now() - Math.min(Math.max(back, 0.15), CLAIM_WINDOW), jumpedAt.get(from) ?? 0, jumpedAt.get(to) ?? 0);
        for (const [t, x, y] of history.get(to) || []) if (t >= since) best = Math.min(best, Math.hypot(a.GetX() - x, a.GetY() - y));
        return best;
    }
    function hostClaim(from, to, back = 0.15) {
        const no = why => { dbg.log(`claim p${from}->p${to} refused: ${why}`); };
        if (gvar(M.VODA_SID) !== from || !S.present.includes(to) || from === to) return no(`it is p${gvar(M.VODA_SID)}`);
        const a = realPlayer(from), b = realPlayer(to);
        if (!a || !b) return no("missing");
        const sa = skinFor(from), sb = skinFor(to);
        if ((sa && sa.GetSdkInstance()._GetCurrentAnimationName() === "star")
            || (sb && sb.GetSdkInstance()._GetCurrentAnimationName() === "star")) return no("teleporting");
        const wa = a.GetWorldInfo(), wb = b.GetWorldInfo();
        const dist = closestRecently(from, to, back);
        if (dist > TAG_RANGE) return no(`${Math.round(dist)}px apart here (looking back ${Math.round(back * 1000)}ms)`);
        // A tag can count while the host still has the two apart (see closestRecently), so their touch may only
        // show up here afterwards. That's the same touch, not a new one: no tagging straight back during it.
        const last = lastHostTag;
        if (last && last.from === to && last.to === from && now() - last.t < last.hold)
            return no(`tag back within ${Math.round(last.hold * 1000)}ms`);
        claiming = true;
        let ok;
        try { ok = M.tagAllowed(runtime, from, to); } finally { claiming = false; }
        if (!ok) return no("game rules (shield / no tagbacks)");
        dbg.log(`tag p${from}->p${to} (${Math.round(dist)}px apart here)`);
        M.game.lastTag = { from, to, time: runtime.GetGameTime() };
        lastHostTag = { from, to, t: now(), hold: Math.max(0.5, Math.min(back, CLAIM_WINDOW) + 0.2) };
        setGvar(M.VODA_SID, to);
        const layer = wb.GetLayer();
        const part = cls("tag_part");
        if (part) { runtime.CreateInstance(part, layer, wb.GetX(), wb.GetY()); fxOut.push(["tag_part", r1(wb.GetX()), r1(wb.GetY()), layer.GetName()]); }
        M.playSound(runtime, "tagged");
        sndOut.push(["tagged", 0]);
    }

    // An effect made on our screen, for everybody else's (host: in the next snapshot; joiner: to the host,
    // with where we are, and the host passes it on)
    function shareFx(name, x, y, layerName, angle = 0) {
        if (!S.playing) return;
        const fx = [name, r1(x), r1(y), layerName, r3(angle)];
        if (S.mode === "host") fxOut.push([...fx, 0]);
        else if (S.mode === "join" && !S.spectator) myFx.push(fx);
    }
    function makeFx(name, x, y, layerName, angle) {
        const c = cls(name), layer = runtime.GetMainRunningLayout().GetLayerByName(layerName);
        if (!c || !layer) return;
        const inst = runtime.CreateInstance(c, layer, x, y);
        if (angle) { inst.GetWorldInfo().SetAngle(angle); inst.GetWorldInfo().SetBboxChanged(); }
    }
    // Walking dust: the game puts each player's dust at their feet only while their own physics says they're
    // running on the ground, and only their owner's screen runs that. Everybody else's: while they look it.
    // (Runs after the events, which park the dust of anyone not running off the map.)
    // (Runs after the events, which park the dust of anyone not running off the map.) Joiners go by the
    // snapshot they're drawing, so the dust starts and stops with where they're drawn.
    function walking(p) { const pl = plat(p); return !!(pl && pl._IsEnabled() && pl._IsMoving() && pl._IsOnFloor()); }
    function othersDust() {
        const shown = S.mode === "join" ? around(renderTime()) : null;
        for (const k of S.present) {
            if (k === S.mySlot && !S.spectator) continue;
            const c = cls(M.STEP_PARTS["p" + k]), dust = c && c.GetInstances()[0], skin = skinFor(k);
            if (!dust || !skin) continue;
            let running = false;
            if (S.mode === "host") { const r = remote.get(k); running = !!(r && r.en && r.st && r.st.wk); }
            else if (shown) { const rec = shown.a.p.find(p => p[0] === k); running = !!(rec && rec[11]); }
            const [x, y] = running ? skin.GetImagePoint(1) : [0, 0];
            setXY(dust, x, y);
        }
    }

    function hostPreTick() {
        hostCheckGo();
        const t = now();
        for (const [k, r] of remote) {
            const inst = realPlayer(k);
            r.put = null;
            if (!inst || !r.en || !r.st) continue;
            const s = r.st, age = Math.min(t - r.stAt, 0.1);
            // a little ahead of what they last said, the way they're moving (vx/vy: from players without mx/my)
            const vx = s.mx ?? s.vx, vy = s.my ?? s.vy;
            setXY(inst, s.x + vx * age, s.y + vy * age);
            if (age > 0 && overlapsSolid(inst)) unsink(inst, s, vx * age, vy * age, !!s.fl);
            const wi = inst.GetWorldInfo();
            r.put = [wi.GetX(), wi.GetY()];
            M.setVar(inst, "MOVE", s.mv);
        }
    }
    // Guessing ahead must never put anyone into the ground (where a slope starts or ends, landing, ...).
    // Standing: lift them out, a pixel at a time, as their own platform would (keeps them moving smoothly).
    // Otherwise, or if that doesn't do it: guess less far ahead, down to where they said.
    function overlapsSolid(inst) { return runtime.GetCollisionEngine().TestOverlapSolid(inst); }
    function liftOut(inst, most) {  // true if they're now clear
        const wi = inst.GetWorldInfo(), x = wi.GetX(), y = wi.GetY();
        for (let up = 0.25; up <= most; up = up < 1 ? up * 2 : up + 1) {  // ¼px first: positions are sent rounded
            setXY(inst, x, y - up);
            if (!overlapsSolid(inst)) return true;
        }
        setXY(inst, x, y);
        return false;
    }
    function unsink(inst, s, gx, gy, standing) {
        if (standing && liftOut(inst, Math.min(40, Math.ceil(Math.abs(gx) + Math.abs(gy)) + 2))) return;
        for (const f of [0.75, 0.5, 0.25]) {
            setXY(inst, s.x + gx * f, s.y + gy * f);
            if (!overlapsSolid(inst)) return;
        }
        setXY(inst, s.x, s.y);
    }
    function hostInvisible() {  // (the game's events set the blink; this runs after them)
        for (const k of S.present) {
            const skin = skinFor(k), wi = skin && skin.GetWorldInfo();
            if (!wi || wi.GetOpacity() >= INVISIBLE) continue;
            const op = shownOpacity(wi.GetOpacity(), k === S.mySlot);
            if (wi.GetOpacity() !== op) wi.SetOpacity(op);
        }
    }
    function hostTick2() {
        othersDust();
        hostInvisible();
        recordHistory();
        hostClaimTags();
        // Remote players are put where their owners say each tick (hostPreTick). If something here moved one
        // anyway (and not with an action that already told them), their owner has to hear about it.
        // Checking it here, not on the owner's screen, means lag can't make it look like they're off.
        for (const [k, r] of remote) {
            const inst = r.put && r.st && r.en && realPlayer(k);
            if (!inst) continue;
            const wi = inst.GetWorldInfo();
            if (Math.hypot(wi.GetX() - r.put[0], wi.GetY() - r.put[1]) > DRIFT) {
                dbg.count("drift");
                impulse(k, {}, `drift ${r1(wi.GetX() - r.put[0])},${r1(wi.GetY() - r.put[1])}`);
            }
        }
        // remote players look the way their owner says (unless the host's rules are teleporting them)
        for (const [k, r] of remote) {
            const skin = skinFor(k);
            if (!skin || !r.st) continue;
            if (skin.GetSdkInstance()._GetCurrentAnimationName() === "star" || !r.en) continue;
            const s = r.st, wi = skin.GetWorldInfo();
            // Never "star" from them: only the host's teleporter rules start and end that. Their own screen shows
            // the star until it hears the trip is over, so a message sent just after it ended still says "star";
            // taking it would leave them a star here for good (no tags, no pickups).
            if (s.an !== "star") setAnim(skin, s.an);
            const w = Math.abs(wi.GetWidth()) * (s.mi ? 1 : -1);
            if (wi.GetWidth() !== w) { wi.SetWidth(w); wi.SetBboxChanged(); }
            if (Math.abs(wi.GetAngle() - s.ang) > 1e-3) { wi.SetAngle(s.ang); wi.SetBboxChanged(); }
        }
        const t = now();
        if (t < S.sendAt) return;
        S.sendAt = t + SEND_EVERY;
        down(snapshot(t));
    }
    function snapshot(t) {
        const g = {};
        for (const sid of [M.VODA_SID, M.TIMER_SID]) {
            const v = gvar(sid);
            g[sid] = v;
        }
        const players = [];
        for (const k of S.present) {
            const p = realPlayer(k);
            if (!p) continue;
            const wi = p.GetWorldInfo(), pl = plat(p), skin = skinFor(k);
            const r = remote.get(k);
            const en = r ? r.en : (pl ? pl._IsEnabled() : true);
            players.push([k, r1(wi.GetX()), r1(wi.GetY()), pl ? r1(pl._dx) : 0, pl ? r1(pl._dy) : 0, en ? 1 : 0,
                statsOf(p), r1(wi.GetWidth()), r1(wi.GetHeight()), skin ? look(skin) : null, r ? r.seq : 0,
                (r ? r.st && r.st.wk : walking(p)) ? 1 : 0]);
        }
        const decoys = [];
        for (let k = 1; k <= MAX; k++) for (const p of insts("p" + k)) {
            if (p.IsDestroyed() || M.getVar(p, "isDecoy") === 0) continue;
            const skin = M.skinOf(runtime, p, "p" + k);
            if (!skin) continue;
            const wi = skin.GetWorldInfo();
            decoys.push([skin.GetUID(), k, r1(wi.GetX()), r1(wi.GetY()), look(skin), walking(p) ? 1 : 0]);
        }
        const items = insts("item").map(i => {
            const wi = i.GetWorldInfo();
            const c = wi.GetUnpremultipliedColor();
            return [i.GetUID(), r1(wi.GetX()), r1(wi.GetY()), i.GetSdkInstance()._GetAnimFrame(), wi.IsVisible() ? 1 : 0,
                c.getG() < 0.99 ? 1 : 0];
        });
        const shields = [];
        for (let k = 1; k <= MAX; k++) {
            const sh = insts("shield" + k)[0], p = realPlayer(k);
            if (!sh || !p) continue;
            const swi = sh.GetWorldInfo(), pwi = p.GetWorldInfo();
            const dx = swi.GetX() - pwi.GetX(), dy = swi.GetY() - pwi.GetY();
            if (Math.abs(dx) < 400 && Math.abs(dy) < 400) shields.push([k, r1(dx), r1(dy), Math.round(swi.GetOpacity() * 100) / 100]);
        }
        const objs = [];
        for (const n of ["teleport1", "teleport2"]) for (const i of insts(n)) {
            const wi = i.GetWorldInfo();
            objs.push([i.GetUID(), r1(wi.GetX()), r1(wi.GetY()), i.GetSdkInstance()._GetAnimFrame(), wi.IsVisible() ? 1 : 0]);
        }
        const fish = [];
        for (const i of insts("fish")) { const wi = i.GetWorldInfo(); fish.push([i.GetUID(), r1(wi.GetX()), r1(wi.GetY())]); }
        const m = { t: "s", r: S.round, tm: Math.round(t * 1000) / 1000, g, p: players, d: decoys, i: items, sh: shields, o: objs, f: fish };
        if (M.modes.points) m.pt = M.game.itTime.map(v => Math.round(v * 10) / 10);
        if (fxOut.length) { m.fx = fxOut; fxOut = []; }
        if (sndOut.length) { m.snd = sndOut; sndOut = []; }
        return m;
    }

    // host: notice when the game's rules move or freeze a remote player, and tell its owner.
    // The engine adds SetX / SetY / SetPos (shared by every object type) only while the project loads,
    // so those actions get wrapped once it has: see wrapMoves().
    function wrapMoves() {
        const wrapped = new Map();
        for (const name of ["SetX", "SetY", "SetPos", "SetPosToObject"]) {
            const orig = SpriteActs[name];
            if (!orig || wrapped.has(orig)) continue;
            wrapped.set(orig, function (...args) {
                const r = orig.apply(this, args);
                const inst = this.GetInstance();
                if (isRemoteInst(inst)) impulse(slotOfInst(inst), {}, `${name} (event ${eventSid()})`);
                return r;
            });
        }
        let n = 0;
        for (const act of runtime.GetEventSheetManager()._actsBySid.values())
            if (wrapped.has(act._func)) { act._func = wrapped.get(act._func); n++; }
        if (!n) console.warn("[online] no move actions found to watch");
    }
    {
        const orig = PlatActs.SetEnabled;
        PlatActs.SetEnabled = function (en) {
            const inst = this._inst;
            if (!isRemoteInst(inst)) return orig.call(this, en);
            const k = slotOfInst(inst), r = remote.get(k);
            const on = en !== 0;
            if (r.en === on) return;
            r.en = on;  // the real behaviour stays off: the owner moves them
            if (on) { r.st = null; impulse(k, { en: 1 }, `enable (event ${eventSid()})`); }
            else dbg.log(`p${k} host-driven (event ${eventSid()})`);
        };
        // the owner's own game bounces them on trampolines, so the host's doesn't (twice would mess up their jump)
        const T = self.TagModTables;
        for (const name of ["SetJumpStrength", "SetMaxSpeed", "SetGravity"]) {
            const o = PlatActs[name];
            PlatActs[name] = function (v) {
                const info = T.STAT_ACTS.get(M.currentSID(this._runtime));
                if (info && info[0] === "trampoline" && isRemoteInst(this._inst)) return;
                return o.call(this, v);
            };
        }
        for (const name of ["SetVectorX", "SetVectorY", "SimulateControl"]) {
            const o = PlatActs[name];
            PlatActs[name] = function (...args) {
                const inst = this._inst;
                if (isRemoteInst(inst)) return;  // the owner's own game does this (trampolines, ...)
                return o.apply(this, args);
            };
        }
    }
    // host: particles and sounds the game's rules make get made on everybody's screen
    {
        const origCreate = SysActs.CreateObject;
        SysActs.CreateObject = function (objectClass, layer, x, y, ...rest) {
            const ret = origCreate.call(this, objectClass, layer, x, y, ...rest);
            if (S.playing && objectClass && layer) {
                const name = objectClass.GetName();
                // the host's game makes the effects; a joiner's makes its own jump puffs (only our own
                // player's jumps happen in our game: everybody else's physics runs on their own screen)
                if (S.mode === "host" ? /_part\d*$/.test(name) : name === "jump_part") shareFx(name, x, y, layer.GetName());
            }
            return ret;
        };
        const AudioActs = C3.Plugins.Audio.Acts;
        const origPlay = AudioActs.Play;
        AudioActs.Play = function (file, looping, vol, ...rest) {
            if (S.mode === "join" && S.playing && file && file[0] === "tagged") return;  // the host sends those
            const ret = origPlay.call(this, file, looping, vol, ...rest);
            if (S.mode === "host" && S.playing && file && !file[1] && !looping && !LOCAL_ONLY.has(file[0]))
                sndOut.push([file[0], vol]);
            return ret;
        };
    }

    // host: the teleport powerup swaps you with choose(the other player numbers); online some numbers
    // (colours) may have nobody, so it only chooses between players who are here
    {
        const SysExps = C3.Plugins.System.Exps;
        const origChoose = SysExps.choose;
        const inGroup = name => {
            for (let ev = runtime && runtime.GetCurrentEvent(); ev; ev = ev._parent) if (ev._groupName === name) return true;
            return false;
        };
        SysExps.choose = function (...args) {
            if (S.mode === "host" && S.playing && args.length && args.every(a => Number.isInteger(a) && a >= 1 && a <= MAX)
                && inGroup("teleport - 3")) {
                const here = args.filter(k => S.present.includes(k) && realPlayer(k));
                if (!here.length) return 0;
                args = here;
            }
            return origChoose.apply(this, args);
        };
    }

    // ------------------------------------------------------------------ joiner
    function joinerGot(d) {
        switch (d.t) {
            case "start": joinerStart(d); break;
            case "menu":
                if (S.playing) { S.playing = false; restoreGroups(); playerList.clear(); hud.hide(); goToLayout("menu"); }
                break;
            case "gone":
                if (d.r === S.round && S.playing && inMap()) { S.present = S.present.filter(k => k !== d.k); removeSlot(d.k); }
                break;
            case "imp":
                if (d.r === S.round) me.imps.push(d);
                break;
            case "go":
                if (d.r !== S.round || S.goRound === d.r) break;
                S.goRound = d.r;
                dbg.log(`go${d.late ? " (late)" : ""}`);
                if (!inMap() || layoutName() !== S.pendingMap) break;  // still loading: we'll just start
                waitBox.hide();
                if (d.late) go();
                else goAfter((+d.lead || 0) - ((+d.hp || 0) + (dbg.rtt() ?? 0)) / 2);
                break;
            case "s":
                if (d.r !== S.round) return;
                d.at = now();
                {
                    // host clock - ours, from the fastest-arriving snapshot (slowly forgetting, in case the clocks drift)
                    const off = d.tm - d.at;
                    clockOffset = clockOffset === null ? off : Math.max(off, clockOffset - 0.0005);
                    // a jittery connection: draw others further behind, so there's always a snapshot to glide to
                    lags.push(clockOffset - off);
                    if (lags.length > 90) lags.shift();
                    const want = Math.min(0.4, Math.max(INTERP, 0.05 + Math.max(...lags)));
                    interp += (want - interp) * (want > interp ? 0.3 : 0.02);
                    const prev = snaps[snaps.length - 1];
                    if (prev && d.at - prev.at > 0.2) dbg.log(`snapshot gap ${Math.round((d.at - prev.at) * 1000)}ms`);
                    dbg.count("snap");
                }
                snaps.push(d);
                while (snaps.length > 40) snaps.shift();
                break;
        }
    }
    function joinerStart(d) {
        S.round = d.r;
        S.present = d.present || [];
        S.mySlot = myRosterSlot();
        S.spectator = !!d.watch || !S.present.includes(S.mySlot);
        S.names = d.names || {};
        for (const [sid, v] of Object.entries(d.vars || {})) setGvar(+sid, v);
        snaps.length = 0; clockOffset = null; lags.length = 0; interp = INTERP;
        itemMap.clear(); decoyMap.clear(); decoyDust.clear();
        dbg.log(`round ${d.r} start ${d.map}${S.spectator ? " (watching)" : ""} slot=${S.mySlot}`);
        me.ack = 0; me.en = false; me.started = false; me.stats = {}; me.imps = []; me.claimAt = {}; me.touch.clear(); me.sent = null;
        S.playing = true;
        S.pendingMap = d.map;
        ui.close();
        goToLayout(d.map);
    }
    function joinerLayoutStart() {
        if (layoutName() !== S.pendingMap) return;
        for (const n of HOST_GROUPS_OFF_FOR_JOINERS) setGroup(n, false);
        const count = gvar(M.PLAYERS_COUNT_SID);
        for (let k = 1; k <= count; k++) {
            if (!S.present.includes(k)) { removeSlot(k); continue; }
            if (k === S.mySlot && !S.spectator) continue;
            setGroup(`player${k}_osn`, false);
            const p = realPlayer(k);
            if (p) { const pl = plat(p); if (pl) pl._SetEnabled(false); }
        }
        hideOtherButtons(S.spectator ? 0 : S.mySlot);
        for (const b of insts("home_btn")) b.GetWorldInfo().SetVisible(false);
        for (const i of [...insts("item")]) runtime.DestroyInstance(i);
        const mine = realPlayer(S.mySlot);
        if (mine && !S.spectator) { const pl = plat(mine); if (pl) pl._SetEnabled(false); }  // until the host says where we start
        if (!S.spectator && S.goRound !== S.round) { runtime.SetTimeScale(0); waitBox.show("Waiting for players…"); }  // until the host says go
        up({ t: "ready", r: S.round, ping: r3(dbg.rtt() ?? 0) });
        dbg.log("map loaded");
        hud.show();
    }

    function renderTime() { return clockOffset === null ? 0 : now() + clockOffset - interp; }
    function around(t) {  // the two snapshots either side of time t, and how far between them
        if (!snaps.length) return null;
        let a = snaps[0], b = snaps[0];
        for (let i = 0; i < snaps.length; i++) {
            if (snaps[i].tm <= t) a = snaps[i];
            if (snaps[i].tm >= t) { b = snaps[i]; break; }
            b = snaps[i];
        }
        const f = b.tm > a.tm ? Math.min(1, Math.max(0, (t - a.tm) / (b.tm - a.tm))) : 1;
        return { a, b, f };
    }
    function lerpPlayer(span, k) {
        const pa = span.a.p.find(p => p[0] === k), pb = span.b.p.find(p => p[0] === k);
        if (!pa || !pb) return pa || pb || null;
        const f = span.f;
        return [k, pa[1] + (pb[1] - pa[1]) * f, pa[2] + (pb[2] - pa[2]) * f];
    }

    function joinerPreTick() {
        const latest = snaps[snaps.length - 1];
        if (latest) {
            // Who's "it" changes in step with where everybody is drawn (a little behind): otherwise you'd become
            // "it" just before you see the chaser reach you, and that touch would tag them straight back.
            const shown = around(renderTime());
            for (const [sid, v] of Object.entries(latest.g))
                setGvar(+sid, +sid === M.VODA_SID && shown ? shown.a.g[sid] ?? v : v);
            if (latest.pt) latest.pt.forEach((v, i) => { M.game.itTime[i] = v; });
        }
        const mine = !S.spectator && realPlayer(S.mySlot);
        if (mine) {
            const pl = plat(mine);
            // moves from the host
            while (me.imps.length) {
                const imp = me.imps.shift();
                {
                    const wi = mine.GetWorldInfo();
                    dbg.count("imp");
                    dbg.log(`imp #${imp.seq} moved ${r1(Math.hypot(wi.GetX() - imp.x, wi.GetY() - imp.y))}px to ${imp.x},${imp.y}`
                        + (imp.en !== undefined ? ` en=${imp.en}` : ""));
                }
                setXY(mine, imp.x, imp.y);
                me.sent = null;  // a jump, not a run: don't send it as speed
                if (imp.en !== undefined) { me.en = !!imp.en; if (pl) pl._SetEnabled(me.en); }
                if (pl && imp.vx !== undefined) pl._SetVectorX(imp.vx);
                if (pl && imp.vy !== undefined) pl._SetVectorY(imp.vy);
                me.ack = imp.seq;
                me.started = true;
            }
            const rec = latest && latest.p.find(p => p[0] === S.mySlot);
            if (rec && me.started) {
                // powerups: the host's speed / jump / gravity / double jump / size, whenever they change there
                const [ms, js, gv, aj] = rec[6] || [];
                if (pl && rec[6]) {
                    if (me.stats.ms !== ms) { me.stats.ms = ms; pl._maxSpeed = ms; }
                    if (me.stats.js !== js) { me.stats.js = js; pl._SetJumpStrength(js); }
                    if (me.stats.gv !== gv) { me.stats.gv = gv; pl._SetGravity(gv); }
                    M.playerState(mine).airJumps = aj || 0;  // double jump
                }
                const wi = mine.GetWorldInfo();
                if (me.stats.w !== rec[7] || me.stats.h !== rec[8]) {
                    me.stats.w = rec[7]; me.stats.h = rec[8];
                    wi.SetSize(rec[7], rec[8]); wi.SetBboxChanged();
                }
                // teleporting / stunned: the host moves us. (A snapshot from before the host's latest move of us
                // is out of date: the move that handed control back may be newer than it.)
                const hostDriven = !rec[5] && rec[10] >= me.ack;
                if (hostDriven) {
                    if (pl && pl._IsEnabled()) { pl._SetEnabled(false); dbg.log("host-driven"); }
                    me.en = false;
                    const span = around(renderTime());
                    const at = span && lerpPlayer(span, S.mySlot);
                    if (at) setXY(mine, at[1], at[2]);
                }
            }
        }
        // everybody else: where the host had them 100ms ago
        const span = around(renderTime());
        if (span) for (const k of S.present) {
            if (k === S.mySlot && !S.spectator) continue;
            const p = realPlayer(k), at = lerpPlayer(span, k);
            const rec = latest && latest.p.find(r => r[0] === k);
            if (p && at) {
                setXY(p, at[1], at[2]);
                // gliding straight between two spots cuts the corner where a slope meets flat ground: lift them out
                // (not while the host's rules fly them, through walls and all)
                if (rec && rec[5] && overlapsSolid(p)) liftOut(p, 16);
            }  // big / small powerups: their size, for touching them
            if (p && rec) { const wi = p.GetWorldInfo(); if (wi.GetWidth() !== rec[7] || wi.GetHeight() !== rec[8]) { wi.SetSize(rec[7], rec[8]); wi.SetBboxChanged(); } }
        }
        // fish
        if (span) {
            const fa = new Map(span.a.f.map(f => [f[0], f])), fb = new Map(span.b.f.map(f => [f[0], f]));
            M.hooks.fishPos = inst => {
                const a = fa.get(inst.GetUID()), b = fb.get(inst.GetUID()) || a;
                if (!a) return null;
                return [a[1] + (b[1] - a[1]) * span.f, a[2] + (b[2] - a[2]) * span.f];
            };
        }
    }

    function joinerTick2() {
        const latest = snaps[snaps.length - 1];
        if (latest) {
            // how everybody else looks
            for (const rec of latest.p) {
                const k = rec[0];
                const skin = skinFor(k);
                if (!skin || !rec[9]) continue;
                if (k === S.mySlot && !S.spectator) ownLook(skin, rec[9]);
                else applyLook(skin, rec[9]);
            }
            const drawn = around(renderTime());
            if (drawn) syncDecoys(drawn);
            syncItems(latest);
            syncShields(latest);
            for (const o of latest.o) {
                const inst = runtime.GetInstanceByUID(o[0]);
                if (!inst) continue;
                setXY(inst, o[1], o[2]);
                if (inst.GetSdkInstance()._GetAnimFrame() !== o[3]) inst.GetSdkInstance()._SetAnimFrame(o[3]);
                inst.GetWorldInfo().SetVisible(!!o[4]);
            }
            // effects and sounds: when everybody's drawn where they were made (others are drawn a little behind)
            const shownAt = renderTime();
            for (const s of snaps) if (!s.played && s.tm <= shownAt) {
                s.played = true;
                for (const [name, x, y, layerName, angle, by] of s.fx || [])
                    if (by !== S.mySlot || S.spectator) makeFx(name, x, y, layerName, angle);  // (our own: made already)
                for (const [name, vol] of s.snd || []) playFile(name, vol);
            }
            othersDust();
        }
        if (S.spectator) return;
        const mine = realPlayer(S.mySlot);
        if (!mine) return;
        // our own player has its own look: send it with where we are
        const t = now();
        const wi = mine.GetWorldInfo(), pl = plat(mine);
        claimTags(mine);
        if (t < S.sendAt || !me.started) return;
        S.sendAt = t + SEND_EVERY;
        const skin = skinFor(S.mySlot), sw = skin && skin.GetWorldInfo();
        const floor = pl && pl._IsEnabled() && pl._IsOnFloor();  // a fish (its uid: ferries wait for riders), other ground (-1), or nothing
        // How we're really moving, since the last message. The host guesses ahead with it; the platform's own
        // speed says "sideways" on a slope, so guessing with that sinks us into the slope going up.
        const x = wi.GetX(), y = wi.GetY(), last = me.sent;
        let mx = 0, my = 0;
        if (last && t - last.t > 0.005 && t - last.t < 0.25) {
            mx = (x - last.x) / (t - last.t); my = (y - last.y) / (t - last.t);
            if (Math.hypot(mx, my) > 4000) mx = my = 0;  // moved by something, not running
        }
        me.sent = { t, x, y };
        up({ t: "st", r: S.round, a: me.ack, x: r1(x), y: r1(y), vx: pl ? r1(pl._dx) : 0, vy: pl ? r1(pl._dy) : 0, mx: r1(mx), my: r1(my),
            fl: !floor ? 0 : floor.GetObjectClass().GetName() === "fish" ? floor.GetUID() : -1,
            mv: M.getVar(mine, "MOVE"), an: skin ? skin.GetSdkInstance()._GetCurrentAnimationName() : "",
            mi: sw && sw.GetWidth() >= 0 ? 1 : 0, ang: sw ? r1(sw.GetAngle()) : 0, wk: walking(mine) ? 1 : 0,
            ...(myFx.length ? { fx: myFx } : {}) });
        myFx = [];
    }

    // our own skin: our own animation, facing and lean, but the host's size, see-through-ness and
    // (while the host teleports us) its spin
    function ownLook(skin, l) {
        const wi = skin.GetWorldInfo();
        const star = l[0] === "star";
        if (star) { setAnim(skin, "star"); if (Math.abs(wi.GetAngle() - l[4]) > 1e-3) { wi.SetAngle(l[4]); wi.SetBboxChanged(); } }
        else if (skin.GetSdkInstance()._GetCurrentAnimationName() === "star") setAnim(skin, "idle");
        const w = Math.abs(l[2]) * (wi.GetWidth() < 0 ? -1 : 1);
        if (wi.GetWidth() !== w || wi.GetHeight() !== l[3]) { wi.SetSize(w, l[3]); wi.SetBboxChanged(); }
        const op = shownOpacity(l[5], true);
        if (wi.GetOpacity() !== op) wi.SetOpacity(op);
        if (wi.IsVisible() !== !!l[6]) wi.SetVisible(!!l[6]);
        setColour(wi, l[7]);
    }

    // Like the game's own "on collision": a tag counts when two players start touching while you're "it".
    // Whoever just got tagged is still touching the chaser, but that touch began before they were "it",
    // so it can't tag straight back. A touch only ends after TOUCH_GAP apart, so a pixel of wobble at the
    // edge (players moved by their owner's messages) doesn't start a new one. A claim the host turned down
    // (say, on a laggy moment) is sent again while the touch lasts, for up to 1s.
    // The host's own player claims the same way (see hostTick2), so every online tag follows these rules.
    const TOUCH_GAP = 0.15;
    function newTags(mine, it, touches, claimAt) {
        const coll = runtime.GetCollisionEngine();
        const t = now(), out = [];
        for (const k of S.present) {
            if (k === S.mySlot) continue;
            const other = realPlayer(k);
            let touch = touches.get(k);
            if (!other || !coll.TestOverlap(mine, other)) {
                if (touch && t - touch.seen > TOUCH_GAP) touches.delete(k);
                continue;
            }
            if (!touch) touches.set(k, touch = { since: t, asIt: it, seen: t });
            touch.seen = t;
            if (!it || !touch.asIt || t - touch.since > 1 || (claimAt[k] || 0) > t) continue;
            claimAt[k] = t + 0.3;
            out.push(k);
        }
        return out;
    }
    function claimTags(mine) {  // joiner
        for (const k of newTags(mine, gvar(M.VODA_SID) === S.mySlot && me.en, me.touch, me.claimAt)) {
            dbg.log(`claim tag p${k}`);
            up({ t: "tag", r: S.round, to: k, w: Math.round((interp + (dbg.rtt() ?? 0.1) + 0.05) * 1000) / 1000 });
        }
    }
    const hostTouch = new Map(), hostClaimAt = {};
    function hostClaimTags() {
        const mine = realPlayer(S.mySlot), pl = mine && plat(mine);
        if (!mine || !remote.size) return;
        for (const k of newTags(mine, gvar(M.VODA_SID) === S.mySlot && !!pl && pl._IsEnabled(), hostTouch, hostClaimAt))
            hostClaim(S.mySlot, k);
    }

    function syncItems(s) {
        const seen = new Set();
        const c = cls("item");
        const layer = layerFor();
        for (const [uid, x, y, frame, vis, evil] of s.i) {
            seen.add(uid);
            let inst = itemMap.get(uid);
            if (!inst || inst.IsDestroyed()) {
                if (!c || !layer) continue;
                inst = runtime.CreateInstance(c, layer, x, y);
                itemMap.set(uid, inst);
            }
            setXY(inst, x, y);
            const sdk = inst.GetSdkInstance();
            if (sdk._GetAnimFrame() !== frame) sdk._SetAnimFrame(frame);
            inst.GetWorldInfo().SetVisible(!!vis);
            const wi = inst.GetWorldInfo(), col = wi.GetUnpremultipliedColor();
            const want = evil ? [0.75, 0.45, 1] : [1, 1, 1];
            if (Math.abs(col.getG() - want[1]) > 0.01) wi.SetUnpremultipliedColor(C3.New(C3.Color, ...want, col.getA()));
        }
        for (const [uid, inst] of itemMap) if (!seen.has(uid)) {
            if (!inst.IsDestroyed()) runtime.DestroyInstance(inst);
            itemMap.delete(uid);
        }
    }
    // Clones: drawn where the host had them a moment ago, gliding between snapshots, like real players (so
    // they move as smoothly as the real one does, and in step with it), with walking dust like real players.
    function syncDecoys(span) {
        const at = new Map(span.a.d.map(d => [d[0], d])), next = new Map(span.b.d.map(d => [d[0], d]));
        for (const [uid, d] of at) {
            const [, k, x0, y0, l, wk] = d, e = next.get(uid) || d;
            const x = x0 + (e[2] - x0) * span.f, y = y0 + (e[3] - y0) * span.f;
            let inst = decoyMap.get(uid);
            if (!inst || inst.IsDestroyed()) {
                const real = skinFor(k), c = cls(SKINS["p" + k]);
                if (!real || !c) continue;
                inst = runtime.CreateInstance(c, real.GetWorldInfo().GetLayer(), x, y);
                const pin = inst.GetBehaviorSdkInstanceFromCtor(C3.Behaviors.Pin);
                if (pin && pin._pinInst) pin._pinInst = null;
                decoyMap.set(uid, inst);
            }
            setXY(inst, x, y);
            applyLook(inst, l);
            let dust = decoyDust.get(uid);
            if (!dust || dust.IsDestroyed()) {
                const dc = cls(M.STEP_PARTS["p" + k]), real = dc && dc.GetInstances()[0];
                dust = real ? runtime.CreateInstance(dc, real.GetWorldInfo().GetLayer(), 0, 0) : null;
                if (dust) decoyDust.set(uid, dust);
            }
            if (dust) { const [dx, dy] = wk ? inst.GetImagePoint(1) : [0, 0]; setXY(dust, dx, dy); }
        }
        for (const [uid, inst] of decoyMap) if (!at.has(uid)) {
            if (!inst.IsDestroyed()) runtime.DestroyInstance(inst);
            const dust = decoyDust.get(uid);
            if (dust && !dust.IsDestroyed()) runtime.DestroyInstance(dust);
            decoyMap.delete(uid); decoyDust.delete(uid);
        }
    }
    function syncShields(s) {
        const on = new Map(s.sh.map(r => [r[0], r]));
        for (let k = 1; k <= MAX; k++) {
            const sh = insts("shield" + k)[0];
            if (!sh) continue;
            const r = on.get(k), p = realPlayer(k);
            if (r && p) {
                const pwi = p.GetWorldInfo();
                setXY(sh, pwi.GetX() + r[1], pwi.GetY() + r[2]);
                sh.GetWorldInfo().SetOpacity(r[3]);
            } else {
                const wi = sh.GetWorldInfo();
                if (wi.GetY() > -50000) setXY(sh, -150, -100000);
            }
        }
    }
    function layerFor() {
        const L = runtime.GetMainRunningLayout();
        const p = S.present.map(realPlayer).find(Boolean);
        return (L && L.GetLayerByName("game")) || (p && p.GetWorldInfo().GetLayer()) || null;
    }
    function playFile(name, vol) {
        const c = cls("Audio");
        const inst = c && c.GetSingleGlobalInstance();
        if (inst) C3.Plugins.Audio.Acts._DoPlay.call(inst.GetSdkInstance(), [name, false], 0, vol ?? 0, 0, "");
    }

    // joiner: the clock and the round's end come from the host
    {
        const origSub = SysActs.SubVar;
        SysActs.SubVar = function (v, value) {
            if (S.mode === "join" && S.playing && v && v.GetSID && v.GetSID() === M.TIMER_SID) return;
            return origSub.call(this, v, value);
        };
        const origRestart = SysActs.RestartLayout;
        SysActs.RestartLayout = function (...args) {
            if (S.mode === "join" && S.playing) { ui.toast("Waiting for the host to restart…"); return; }
            return origRestart.apply(this, args);
        };
        const origGoTo = SysActs.GoToLayout;
        SysActs.GoToLayout = function (layout, ...rest) {
            if (S.mode && S.playing && inMap() && layout && layout.GetName() === "menu") {
                if (S.mode === "join") { leaveOnline("You left the lobby"); return; }
                S.playing = false;
                S.waiting = null; M.countdown.cancel(); waitBox.hide();
                send({ t: "lock", on: false });
                down({ t: "menu" });
                restoreGroups();
                playerList.clear();
                hud.hide();
            }
            return origGoTo.call(this, layout, ...rest);
        };
    }
    M.hooks.tagGate = null;
    let claiming = false;  // the host is checking a chaser's claim: the usual rules (shields, no tagbacks) apply
    function tagGate(rt, from, to) {
        if (claiming) return true;
        if (S.mode === "join") return false;          // the host decides, from the chaser's claim
        if (S.mode === "host" && (remote.has(from) || remote.has(to))) return false;  // claims decide (newTags)
        return true;
    }

    // ------------------------------------------------------------------ keyboard: your keys drive your player
    {
        const KB = C3.Plugins.Keyboard.Instance.prototype;
        const ROLE = new Map();  // keycode -> 0 left, 1 right, 2 jump, 3 one-button
        for (const keys of Object.values(KEYS)) keys.forEach((code, i) => ROLE.set(code, i));
        ROLE.set(32, 2); ROLE.set(13, 3);
        function translate(e) {
            if (!S.mode || !S.playing || !inMap()) return e;
            const role = ROLE.get(e.which);
            if (role === undefined) return e;
            if (S.spectator) return null;
            const oneButton = gvar(SCHEME_SID) === 1;
            const code = KEYS[S.mySlot][oneButton ? 3 : role];
            return { ...e, which: code, code: "Online" + code, key: "" };
        }
        for (const name of ["_OnKeyDown", "_OnKeyUp"]) {
            const orig = KB[name];
            KB[name] = function (e) {
                const t = translate(e);
                if (t) return orig.call(this, t);
            };
        }
    }

    // ------------------------------------------------------------------ player list + in-game HUD
    const FONT = "'Arial Rounded MT Bold','Arial Rounded MT',ui-rounded,'Trebuchet MS',sans-serif";
    // Top right: everybody's colour and name, and who's "it" / has the crown. (Names over the players' heads
    // got in the way once the camera zoomed out.)
    const playerList = (() => {
        let box = null, shown = "";
        function update() {
            if (!S.mode || !S.playing || !inMap() || gvar(M.TIMER_SID) <= 0) { clear(); return; }  // not over the game-over screen
            const it = gvar(M.VODA_SID), mark = M.modes.crown ? "crown" : "it";
            const rows = S.present.filter(k => skinFor(k)).sort((a, b) => a - b).map(k => ({
                k, name: (S.names && S.names[k]) || nameOf(k) || `Player ${k}`,
                mine: k === S.mySlot && !S.spectator, mark: k === it ? mark : "",
            }));
            const key = JSON.stringify(rows);
            if (key === shown) return;
            shown = key;
            if (!box) {
                box = document.createElement("div");
                box.id = "tagPlayers";
                box.style.cssText = `position:fixed;top:8px;right:8px;z-index:8000;pointer-events:none;background:#0005;color:#fff;`
                    + `padding:5px 10px;border-radius:8px;font:clamp(11px,2vmin,15px)/1.45 ${FONT}`;
                document.body.appendChild(box);
            }
            box.style.display = rows.length ? "block" : "none";
            box.replaceChildren(...rows.map(r => {
                const row = document.createElement("div"), mk = document.createElement("span"),
                    dot = document.createElement("span"), name = document.createElement("span");
                row.dataset.slot = r.k;
                row.dataset.mark = r.mark;
                row.style.cssText = "display:flex;align-items:center;gap:6px;white-space:nowrap";
                if (r.mark === "crown") mk.innerHTML = '<svg viewBox="0 0 16 12" style="display:block;margin:auto;height:1em"><path d="M1 11V2l4 4 3-5 3 5 4-4v9z" fill="#ffd84a"/></svg>';
                else mk.textContent = r.mark === "it" ? "IT" : "";
                mk.style.cssText = "width:1.9em;text-align:center;box-sizing:border-box"
                    + (r.mark === "it" ? ";background:#fff;color:#d22;border-radius:4px;font-size:.8em;width:2.375em;line-height:1.4" : "");
                dot.style.cssText = `width:.8em;height:.8em;border-radius:3px;flex:none;background:${HEX[r.k - 1]}`;
                name.textContent = r.mine ? `${r.name} (you)` : r.name;
                name.style.cssText = "max-width:30vw;overflow:hidden;text-overflow:ellipsis";
                row.append(mk, dot, name);
                return row;
            }));
        }
        function clear() { if (box) box.style.display = "none"; shown = ""; }
        return { update, clear };
    })();

    const hud = (() => {
        let el = null;
        function show() {
            if (!el) {
                el = document.createElement("div");
                el.style.cssText = `position:fixed;top:8px;left:8px;z-index:8500;display:flex;gap:8px;align-items:center;font:15px ${FONT};color:#fff`;
                el.innerHTML = '<button style="font:inherit;color:#fff;background:#3c8cc8;border:3px solid #fff;padding:3px 12px;cursor:pointer">LEAVE</button>'
                    + '<span style="background:#0005;padding:3px 10px;border-radius:8px"></span>';
                el.querySelector("button").onclick = () => leaveOnline(S.mode === "host" ? "You closed the lobby" : "You left the lobby");
                for (const t of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"])
                    el.addEventListener(t, e => e.stopPropagation());
                document.body.appendChild(el);
            }
            el.querySelector("span").textContent = `Lobby ${S.code}` + (S.spectator ? " · watching until the next round" : "");
            el.style.display = "flex";
        }
        function hide() { if (el) el.style.display = "none"; }
        return { show, hide };
    })();

    // "Waiting for players…" while everyone's map loads
    const waitBox = (() => {
        let el = null;
        return {
            show(text) {
                if (!el) {
                    el = document.createElement("div");
                    el.style.cssText = `position:fixed;left:50%;top:40%;transform:translate(-50%,-50%);z-index:9500;pointer-events:none;`
                        + `font:clamp(20px,4vmin,34px) ${FONT};color:#fff;background:#0007;padding:10px 22px;border-radius:12px;text-align:center`;
                    document.body.appendChild(el);
                }
                if (el.textContent !== text) el.textContent = text;
                el.style.display = "block";
            },
            hide() { if (el) el.style.display = "none"; },
        };
    })();

    // ------------------------------------------------------------------ debug log
    // Notable events (moves from the host, snapshot gaps, the start) and a stats line every 5s go to the
    // lobby server, which writes them to its log (journalctl -u taggame-lobby). The ` key (or ?debug) shows them here.
    const dbg = (() => {
        const lines = [], counts = {};
        let rtt = null, pingAt = 0, flushAt = 0, statAt = 0, statFrom = 0, frames = 0, lastFrame = 0, worst = 0;
        let box = null, shown = params.has("debug"), drawAt = 0, last = "";
        function log(msg) {
            const line = `${now().toFixed(2)} ${msg}`;
            lines.push(line);
            if (lines.length > 300) lines.shift();
            recent.push(line);
            if (recent.length > 10) recent.shift();
            history.push(line);  // for server/test: the test page shows every screen's log for a failed test
            if (history.length > 400) history.shift();
            if (shown) console.log("[online]", line);
        }
        const recent = [], history = [];
        function count(k) { counts[k] = (counts[k] || 0) + 1; }
        function pong(c) { if (typeof c === "number") rtt = now() - c; }
        const getRtt = () => rtt;
        function stats(t) {
            const secs = Math.max(0.001, t - statFrom);
            const per = Object.entries(counts).map(([k, v]) => `${k}=${(v / secs).toFixed(k.startsWith("st") || k === "snap" ? 0 : 1)}`).join(" ");
            last = `${S.mode} p${S.mySlot} fps=${Math.round(frames / secs)} worstFrame=${Math.round(worst * 1000)}ms`
                + ` ping=${rtt === null ? "?" : Math.round(rtt * 1000) + "ms"}`
                + (S.mode === "join" ? ` interp=${Math.round(interp * 1000)}ms jitter=${Math.round(Math.max(0, ...lags) * 1000)}ms` : "")
                + ` ts=${runtime.GetTimeScale()} per-sec: ${per || "-"}` + (document.hidden ? " HIDDEN-TAB" : "");
            for (const k in counts) delete counts[k];
            frames = 0; worst = 0; statFrom = t;
            return last;
        }
        function tick() {
            const t = now();
            frames++;
            if (lastFrame) worst = Math.max(worst, t - lastFrame);
            lastFrame = t;
            if (t > statAt) {
                statAt = t + 5;
                const line = stats(t);
                if (S.playing) log("stats " + line);
            }
            if (S.ws && S.ws.readyState === 1) {
                if (t > pingAt) { pingAt = t + 2; send({ t: "ping", c: t }); }
                if (t > flushAt && lines.length) { flushAt = t + 1; send({ t: "log", l: lines.splice(0, 40) }); }
            }
            if (shown && t > drawAt) {
                drawAt = t + 0.25;
                if (!box) {
                    box = document.createElement("pre");
                    box.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9800;margin:0;max-width:70vw;pointer-events:none;"
                        + "font:11px/1.35 ui-monospace,Menlo,monospace;color:#fff;background:#000b;padding:6px 8px;border-radius:6px;white-space:pre-wrap";
                    document.body.appendChild(box);
                }
                box.style.display = "block";
                box.textContent = `${S.code ? "lobby " + S.code + " · " : ""}ping ${rtt === null ? "?" : Math.round(rtt * 1000) + "ms"}\n${last}\n` + recent.join("\n");
            } else if (!shown && box) box.style.display = "none";
        }
        addEventListener("keydown", e => { if (e.code === "Backquote" && !e.repeat) shown = !shown; }, true);
        return { log, count, pong, tick, history, rtt: getRtt };
    })();

    // ------------------------------------------------------------------ lobby screen
    const ui = (() => {
        let el = null, btn = null, toastEl = null, toastTimer = 0, errMsg = "";
        const css = `
#tagOnline{position:fixed;inset:0;z-index:9000;display:none;align-items:center;justify-content:center;
  background:rgba(14,40,70,.72);font-family:${FONT};color:#fff;user-select:none;-webkit-user-select:none}
#tagOnline .panel{width:min(760px,94vw);max-height:94vh;overflow:auto;background:#3c8cc8;border:6px solid #fff;
  box-shadow:0 12px 0 rgba(0,0,0,.25);padding:18px 22px 22px;box-sizing:border-box}
#tagOnline h1{margin:0 0 14px;font-size:clamp(28px,5vmin,48px);text-align:center;text-shadow:0 3px 0 rgba(0,0,0,.2)}
#tagOnline button{font:inherit;color:#fff;background:#3c8cc8;border:4px solid #fff;cursor:pointer;padding:8px 18px;
  font-size:clamp(16px,2.6vmin,22px)}
#tagOnline button:hover:not(:disabled){background:#2f77ad}
#tagOnline button:disabled{opacity:.45;cursor:default}
#tagOnline input{font:inherit;font-size:clamp(16px,2.6vmin,22px);padding:7px 10px;border:4px solid #fff;background:#fff;
  color:#174a72;width:100%;box-sizing:border-box;outline:none;user-select:text;-webkit-user-select:text}
#tagOnline .row{display:flex;gap:12px;align-items:center;margin:10px 0}
#tagOnline .row>*{flex:1}
#tagOnline .label{font-size:15px;opacity:.85;margin:14px 0 4px}
#tagOnline .code{font-size:clamp(44px,9vmin,80px);letter-spacing:10px;text-align:center;margin:4px 0;text-shadow:0 4px 0 rgba(0,0,0,.2)}
#tagOnline .slots{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:12px 0}
#tagOnline .slot{border:4px solid #fff;padding:10px 6px;text-align:center;min-height:54px;display:flex;flex-direction:column;
  justify-content:center;gap:2px;font-size:17px;overflow-wrap:anywhere}
#tagOnline .slot.free{opacity:.5;cursor:pointer;border-style:dashed}
#tagOnline .slot.free:hover{opacity:.85}
#tagOnline .slot small{font-size:12px;opacity:.9}
#tagOnline .msg{min-height:22px;text-align:center;margin-top:10px;font-size:16px}
#tagOnline .err{color:#ffe14a}
#tagOnlineBtn{position:fixed;z-index:8800;right:18px;bottom:18px;font:clamp(18px,3vmin,30px) ${FONT};color:#fff;
  background:#3c8cc8;border:5px solid #fff;padding:8px 22px;cursor:pointer;box-shadow:0 6px 0 rgba(0,0,0,.25);display:none}
#tagOnlineBtn:hover{background:#2f77ad}
#tagOnlineToast{position:fixed;z-index:9500;left:50%;top:18px;transform:translateX(-50%);background:#174a72;color:#fff;
  border:3px solid #fff;padding:8px 18px;font:17px ${FONT};display:none}`;

        function build() {
            const style = document.createElement("style");
            style.textContent = css;
            document.head.appendChild(style);
            el = document.createElement("div");
            el.id = "tagOnline";
            el.innerHTML = '<div class="panel"></div>';
            for (const type of ["pointerdown", "pointerup", "pointermove", "pointercancel", "mousedown", "mouseup",
                "touchstart", "touchend", "wheel", "dblclick"])
                el.addEventListener(type, e => e.stopPropagation());
            addEventListener("keydown", e => {
                if (!isOpen()) return;
                e.stopImmediatePropagation();
                if (e.key === "Escape") { e.preventDefault(); close(); }
            }, true);
            addEventListener("keyup", e => { if (isOpen()) e.stopImmediatePropagation(); }, true);
            document.body.appendChild(el);

            btn = document.createElement("button");
            btn.id = "tagOnlineBtn";
            btn.textContent = "ONLINE";
            btn.onclick = () => { click(); open(); };
            for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"])
                btn.addEventListener(type, e => e.stopPropagation());
            document.body.appendChild(btn);

            toastEl = document.createElement("div");
            toastEl.id = "tagOnlineToast";
            document.body.appendChild(toastEl);
        }
        const isOpen = () => !!el && el.style.display === "flex";
        function click() { try { if (runtime) M.playSound(runtime, "click"); } catch { /* no sound is fine */ } }
        function open() { if (!el) build(); errMsg = ""; el.style.display = "flex"; render(); }
        function close() { if (el) el.style.display = "none"; }
        function error(msg) { errMsg = msg; render(); }
        function toast(msg) {
            if (!toastEl) build();
            toastEl.textContent = msg;
            toastEl.style.display = "block";
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { toastEl.style.display = "none"; }, 3500);
        }
        const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
        const savedName = () => { try { return localStorage.getItem("tagOnlineName") || ""; } catch { return ""; } };
        const saveName = n => { try { localStorage.setItem("tagOnlineName", n); } catch { /* private mode */ } };

        async function start(host, code) {
            const name = (el.querySelector("#tagName").value || "").trim().slice(0, 12) || "Player";
            saveName(name);
            errMsg = ""; S.status = "Connecting…"; render();
            try {
                if (!S.ws) await connect();
                send(host ? { t: "host", name } : { t: "join", code, name });
                S.status = "";
            } catch (err) { S.status = ""; errMsg = err.message; }
            render();
        }

        function render() {
            if (!el) return;
            const panel = el.querySelector(".panel");
            if (!S.mode) {
                panel.innerHTML = `<h1>ONLINE</h1>
<div class="label">YOUR NAME</div><input id="tagName" maxlength="12" placeholder="Player" value="${esc(savedName())}">
<div class="row" style="margin-top:18px"><button id="tagHost">HOST A GAME</button></div>
<div class="label">OR JOIN WITH A CODE</div>
<div class="row"><input id="tagCode" maxlength="4" placeholder="ABCD" style="text-transform:uppercase;letter-spacing:6px;text-align:center">
<button id="tagJoin" style="flex:.6">JOIN</button></div>
<div class="row"><button id="tagBack">BACK</button></div>
<div class="msg ${errMsg ? "err" : ""}">${esc(errMsg || S.status || "Up to 8 players. Everybody needs their own computer or phone.")}</div>`;
                panel.querySelector("#tagHost").onclick = () => { click(); start(true); };
                const join = () => {
                    const code = panel.querySelector("#tagCode").value.toUpperCase().replace(/[^A-Z]/g, "");
                    if (code.length !== 4) { error("The code has 4 letters"); return; }
                    click(); start(false, code);
                };
                panel.querySelector("#tagJoin").onclick = join;
                panel.querySelector("#tagCode").onkeydown = e => { if (e.key === "Enter") join(); };
                panel.querySelector("#tagBack").onclick = () => { click(); close(); };
                return;
            }
            const host = S.mode === "host";
            const mySlot = myRosterSlot();
            let slots = "";
            for (let k = 1; k <= MAX; k++) {
                const p = S.roster.find(r => r.slot === k);
                slots += p
                    ? `<div class="slot" style="background:${HEX[k - 1]}">${esc(p.name)}<small>${p.host ? "HOST" : ""}${p.id === S.id ? (p.host ? " · " : "") + "YOU" : ""}</small></div>`
                    : `<div class="slot free" data-slot="${k}" style="background:${HEX[k - 1]}"><small>${COLORS[k - 1].toUpperCase()}</small><small>tap to switch</small></div>`;
            }
            panel.innerHTML = `<h1>LOBBY</h1>
<div style="text-align:center;font-size:15px;opacity:.85">CODE</div><div class="code">${esc(S.code)}</div>
<div class="slots">${slots}</div>
<div class="row">${host ? '<button id="tagGo">CHOOSE MAP</button>' : ""}<button id="tagLeave">${host ? "CLOSE LOBBY" : "LEAVE"}</button></div>
<div class="msg ${errMsg ? "err" : ""}">${esc(errMsg || (host
                ? (S.roster.length < 2 ? "Send the code to your friends. You can start any time." : `${S.roster.length} players. Pick a map, time and modes, then START.`)
                : (S.playing ? "Loading…" : "Waiting for the host to start…")))}</div>`;
            for (const s of panel.querySelectorAll(".slot.free"))
                s.onclick = () => { click(); send({ t: "slot", slot: +s.dataset.slot }); };
            const go = panel.querySelector("#tagGo");
            if (go) go.onclick = () => { click(); close(); goToLayout("level_select"); };
            panel.querySelector("#tagLeave").onclick = () => { click(); leaveOnline(); };
            void mySlot;
        }

        function tick() {
            if (!btn) build();
            const onMenu = layoutName() === "menu";
            btn.style.display = SERVER && onMenu && !isOpen() && !S.mode ? "block" : "none";
            if (onMenu && S.mode && !isOpen() && !S.playing) open();
        }
        return { open, close, render, error, toast, tick };
    })();

    // ------------------------------------------------------------------ wiring
    function onPreTick() {
        const name = layoutName();
        if (S.mode === "host" && name === "level_select") {
            const top = Math.max(2, ...S.roster.map(p => p.slot));
            setGvar(M.PLAYERS_COUNT_SID, top);
        }
        if (!S.mode || !S.playing || !inMap()) return;
        if (S.mode === "host") hostPreTick(); else joinerPreTick();
    }
    function onTick2() {
        dbg.tick();
        ui.tick();
        if (!S.mode || !S.playing || !inMap()) { playerList.update(); return; }
        if (S.mode === "host") hostTick2(); else joinerTick2();
        playerList.update();
    }
    let movesWrapped = false;
    function onLayoutStart() {
        if (!movesWrapped) { movesWrapped = true; wrapMoves(); }
        const L = runtime.GetMainRunningLayout();
        if (!L) return;
        if (!S.mode || !M.isMap(L)) {
            if (!S.mode) restoreGroups();
            return;
        }
        M.hooks.tagGate = tagGate;
        M.hooks.remoteRiders = S.mode === "host" ? remoteRiders : null;
        if (S.mode === "host") hostStartRound(); else if (S.playing) joinerLayoutStart();
    }

    const poll = setInterval(() => {
        const rt = self.c3_runtimeInterface && self.c3_runtimeInterface._localRuntime;
        if (!rt || !rt.Dispatcher) return;
        clearInterval(poll);
        runtime = rt;
        const guard = (what, fn) => () => { try { fn(); } catch (err) { console.error(`[online] ${what} error`, err); } };
        rt.Dispatcher().addEventListener("pretick", guard("pretick", onPreTick));
        rt.Dispatcher().addEventListener("tick2", guard("tick", onTick2));
        rt.Dispatcher().addEventListener("afterlayoutstart", guard("layout start", onLayoutStart));
    }, 50);

    self.TagOnline = { S, remote, me, snaps, leaveOnline, dbg };  // for debugging
}

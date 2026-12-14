// Online test harness: a host and two joiners, each a copy of the game in a frame on this page, playing
// through the real lobby server. scenarios.js uses the helpers here. See server/README.md.
"use strict";

const FRAMES = ["H", "A", "B"];        // H hosts (slot 1); A and B join (slots 2 and 3)
const KEY = { left: 37, right: 39, jump: 38 };
const ITEM = { speed: 0, jump: 1, swap: 2, shield: 3, speedjump: 4, lowgrav: 5, clone: 6, small: 7, big: 8,
    invisible: 9, slow: 10, slow2: 11, doublejump: 12 };   // the item's animation frame for each powerup (probed once)
const BUFFS_SID = 102848688554484, TIMESET_SID = 157923409007027;

const sleep = s => new Promise(r => setTimeout(r, s * 1000));
const T = { frames: {}, current: null, results: [] };
window.__results = T.results;

// ------------------------------------------------------------------ frames
function frame(name) { return T.frames[name]; }
function owner(k) { return Object.values(T.frames).find(f => f.O && f.O.S.mySlot === k); }
const rt = f => f.win.c3_runtimeInterface._localRuntime;

async function until(fn, secs = 10, what = "condition") {
    const end = performance.now() + secs * 1000;
    for (;;) {
        let v;
        try { v = fn(); } catch { v = false; }
        if (v) return v;
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(0.05);
    }
}

async function boot() {
    localStorage.setItem("tagIntroSeen", "1");
    T.stations = (await (await fetch("/maps/map_test.json", { cache: "no-store" })).json()).stations;
    const box = document.getElementById("frames");
    for (const name of FRAMES) {
        const el = document.createElement("iframe");
        el.src = `/?debug&f=${name}`;
        el.title = name;
        box.appendChild(el);
        T.frames[name] = { name, el };
    }
    for (const f of Object.values(T.frames)) {
        await until(() => {
            const w = f.el.contentWindow;
            const r = w && w.c3_runtimeInterface && w.c3_runtimeInterface._localRuntime;
            const L = r && r.GetMainRunningLayout && r.GetMainRunningLayout();
            return L && L.GetName() === "menu" && w.TagOnline && w.TagMods;
        }, 60, `frame ${f.name} to load`);
        f.win = f.el.contentWindow;
        f.M = f.win.TagMods;
        f.O = f.win.TagOnline;
        drive(f);
    }
}

// Real 60fps from timers: browsers slow animation frames to a crawl when the window isn't in front.
function drive(f) {
    const w = f.win, r = rt(f);
    w.C3.RequestUnlimitedAnimationFrame = cb => w.setTimeout(() => cb(w.performance.now()), 1000 / 60);
    w.C3.CancelUnlimitedAnimationFrame = id => w.clearTimeout(id);
    // log every change of game speed (pauses especially) with the event that did it
    const setTs = r.SetTimeScale.bind(r);
    r.SetTimeScale = ts => {
        if (ts !== r.GetTimeScale()) {
            const by = new Error().stack.split("\n").slice(2, 4).map(l => l.trim().replace(/\(?https?:\/\/[^/]+\//, "(")).join(" < ");
            try { f.O.dbg.log(`TEST timescale ${r.GetTimeScale()} -> ${ts} (event ${f.M.currentSID(r)}) ${by}`); } catch { /* early */ }
        }
        return setTs(ts);
    };
    r._framerateMode = "unlimited-frame";
    r._CancelAnimationFrame();
    r._RequestAnimationFrame();
}

// ------------------------------------------------------------------ lobby
async function lobby() {
    const H = frame("H");
    const ui = (f, id) => f.win.document.getElementById(id);
    if (!H.O.S.code) {
        ui(H, "tagOnlineBtn").click();
        ui(H, "tagName").value = "Host";
        ui(H, "tagHost").click();
        await until(() => H.O.S.code, 10, "a lobby code");
    }
    for (const name of ["A", "B"]) {
        const f = frame(name);
        if (f.O.S.code === H.O.S.code) continue;
        ui(f, "tagOnlineBtn").click();
        ui(f, "tagName").value = name;
        ui(f, "tagCode").value = H.O.S.code;
        ui(f, "tagJoin").click();
        await until(() => f.O.S.code === H.O.S.code, 10, `${name} to join`);
    }
    await until(() => H.O.S.roster.length === 3, 10, "3 players in the lobby");
}

// host: start a map (modes: { crown, points, noTagback, buffs, time }), then wait for the countdown everywhere
async function startMap(map = "map_test", modes = {}) {
    const H = frame("H"), r = rt(H), M = H.M;
    const set = (sid, v) => M.eventVar(r, sid).SetValue(v);
    set(M.MODE_VARS.crown, modes.crown ? 1 : 0);
    set(M.MODE_VARS.points, modes.points ? 1 : 0);
    set(M.MODE_VARS.noTagback, modes.noTagback ? 1 : 0);
    set(BUFFS_SID, modes.buffs ? 1 : 0);
    if (modes.time) set(TIMESET_SID, modes.time);
    if (H.O.S.playing) await leaveRoundToMenu();
    H.win.document.getElementById("tagGo").click();
    await until(() => r.GetMainRunningLayout() && r.GetMainRunningLayout().GetName() === "level_select", 10, "level select");
    await sleep(0.3);
    set(M.PLAYERS_COUNT_SID, 3);
    r.GetLayoutManager().ChangeMainLayout(r.GetLayoutManager().GetLayoutByName(map));
    await roundStarted(map);
}
async function roundStarted(map) {
    for (const f of Object.values(T.frames))
        await until(() => {
            const L = rt(f).GetMainRunningLayout();
            return L && L.GetName() === map && f.O.S.playing && rt(f).GetTimeScale() === 1 && !f.O.S.waiting
                && (f.O.S.mode === "host" || f.O.S.goRound === f.O.S.round);
        }, 30, `${f.name} to start ${map}`);
    // then the game's own 3-2-1 (MOVE is 999 until it's over)
    for (const f of Object.values(T.frames))
        await until(() => f.O.S.spectator || f.M.getVar(player(f, f.O.S.mySlot), "MOVE") !== 999, 10, `${f.name}'s 3-2-1`);
    await sleep(0.2);
    // a long round, so the clock doesn't run out mid-test (the "round" tests set it themselves)
    const H = frame("H");
    H.M.eventVar(rt(H), H.M.TIMER_SID).SetValue(3600);
    // powerups don't drop by themselves during tests (give() hands them out)
    const g = rt(H).GetEventSheetManager().GetEventGroupByName("buff_create");
    if (g) g.SetGroupActive(false);
    for (const i of [...insts(H, "item")]) rt(H).DestroyInstance(i);
}
async function leaveRoundToMenu() {  // host quits to the menu (everyone goes back to the lobby)
    const H = frame("H"), r = rt(H);
    H.win.C3.Plugins.System.Acts.GoToLayout.call({ _runtime: r }, r.GetLayoutManager().GetLayoutByName("menu"));
    await until(() => !H.O.S.playing && r.GetMainRunningLayout().GetName() === "menu", 10, "host back at the menu");
    await sleep(0.5);
}
async function restart() {  // the host's RESTART (same map, new round)
    const H = frame("H"), r = rt(H), round = H.O.S.round;
    const map = r.GetMainRunningLayout().GetName();
    restartLayout(H);
    await until(() => H.O.S.round === round + 1, 10, "a new round");
    await roundStarted(map);
}

function restartLayout(f) {  // the game's "restart layout" action (as the RESTART button runs it)
    f.win.C3.Plugins.System.Acts.RestartLayout.call({ _runtime: rt(f) });
}

// ------------------------------------------------------------------ the game state
const insts = (f, name) => { const c = rt(f).GetObjectClassByName(name); return c ? c.GetInstances() : []; };
function player(f, k) { return f.M.realPlayer(rt(f), k); }
function plat(f, k) { const p = player(f, k); return p && p.GetBehaviorSdkInstanceFromCtor(f.win.C3.Behaviors.Platform); }
function pos(f, k) { const p = player(f, k); if (!p) return null; const w = p.GetWorldInfo(); return [w.GetX(), w.GetY()]; }
function size(f, k) { const p = player(f, k); if (!p) return null; const w = p.GetWorldInfo(); return [Math.round(w.GetWidth()), Math.round(w.GetHeight())]; }
function stats(f, k) { const pl = plat(f, k); return pl ? [Math.round(pl._maxSpeed), Math.round(pl._jumpStrength), Math.round(pl._g)] : null; }
function it(f) { return f.M.varValue(rt(f), f.M.VODA_SID); }
function timer(f) { return f.M.varValue(rt(f), f.M.TIMER_SID); }
function onFloor(f, k) { const pl = plat(f, k); return !!(pl && pl._IsOnFloor()); }
function skin(f, k) { const p = player(f, k); return p && f.M.skinOf(rt(f), p, "p" + k); }
function anim(f, k) { const s = skin(f, k); return s && s.GetSdkInstance()._GetCurrentAnimationName(); }
function opacity(f, k) { const s = skin(f, k); return s && Math.round(s.GetWorldInfo().GetOpacity() * 100) / 100; }
function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
const ack = k => owner(k).O.me.ack;   // joiner: moves from the host so far

// ------------------------------------------------------------------ controls (on the player's own screen)
function key(k, which, down) {
    const f = owner(k), w = f.win, code = KEY[which];
    const ev = new w.KeyboardEvent(down ? "keydown" : "keyup", { keyCode: code, which: code, bubbles: true });
    w.document.dispatchEvent(ev);
}
function note(text) { try { frame("H").O.dbg.log("TEST " + text); } catch { /* not booted */ } }
async function hold(k, which, secs) {
    note(`p${k} holds ${which} ${secs}s from ${fmt(pos(owner(k), k))}`);
    key(k, which, true); await sleep(secs); key(k, which, false);
    note(`p${k} let go of ${which} at ${fmt(pos(owner(k), k))}`);
}
async function jump(k, secs = 0.15) { await hold(k, "jump", secs); }
function releaseAll() { for (const k of [1, 2, 3]) for (const w of Object.keys(KEY)) try { key(k, w, false); } catch { /* gone */ } }
// put a player somewhere (on its owner's screen, standing still); the others see it shortly
async function put(k, x, y, settle = 0.6) {
    const f = owner(k), p = player(f, k), pl = plat(f, k);
    const w = p.GetWorldInfo();
    note(`put p${k} at ${Math.round(x)},${Math.round(y)}`);
    w.SetXY(x, y); w.SetBboxChanged();
    if (pl) { pl._SetVectorX(0); pl._SetVectorY(0); }
    if (settle) await sleep(settle);
}
// the host makes one player "it"
async function setIt(k) {
    const H = frame("H");
    H.M.eventVar(rt(H), H.M.VODA_SID).SetValue(k);
    await until(() => Object.values(T.frames).every(f => it(f) === k), 3, `everyone to see p${k} as it`);
}
// the host drops a powerup on a player (where the host has them)
async function give(k, kind) {
    const H = frame("H"), r = rt(H), p = player(H, k);
    const w = p.GetWorldInfo();
    const item = r.CreateInstance(r.GetObjectClassByName("item"), w.GetLayer(), w.GetX(), w.GetY());
    item.GetSdkInstance()._SetAnimFrame(ITEM[kind]);
    await sleep(0.5);
}
function setBuffGroups(on) {  // powerups only work while the game's "buff" events are on
    const H = frame("H");
    const g = rt(H).GetEventSheetManager().GetEventGroupByName("buff");
    if (g) g.SetGroupActive(on);
}

// ------------------------------------------------------------------ checks
function check(ok, what) {
    if (!ok) T.current.fails.push(what);
    return ok;
}
const near = (a, b, tol) => !!a && !!b && dist(a, b) <= tol;
const fmt = v => Array.isArray(v) ? `[${v.map(x => typeof x === "number" ? Math.round(x) : x).join(",")}]` : String(v);
// once everyone is standing still: every screen has every player in the same place
async function agree(tol = 6, label = "") {
    // others see a player a little in the past (two trips: owner -> host -> everyone), so give it up to 2.5s
    const ok = () => Object.values(T.frames).filter(f => f.O.S.playing && !f.O.S.spectator).every(f => [1, 2, 3].every(k => {
        const o = owner(k);
        return !o || !o.O.S.playing || f === o || near(pos(o, k), pos(f, k), tol);
    }));
    await until(ok, 2.5, "screens to agree").catch(() => {});
    const playing = Object.values(T.frames).filter(f => f.O.S.playing && !f.O.S.spectator);
    for (const k of [1, 2, 3]) {
        if (!playing.some(f => f.O.S.mySlot === k)) continue;  // left
        const mine = pos(owner(k), k);
        for (const f of playing) {
            if (f === owner(k)) continue;
            const there = pos(f, k);
            check(near(mine, there, tol), `${label}p${k} is at ${fmt(mine)} on its own screen but ${fmt(there)} on ${f.name}'s`);
        }
    }
}
function sameEverywhere(fn, label) {
    const vals = Object.values(T.frames).map(f => [f.name, JSON.stringify(fn(f))]);
    check(vals.every(v => v[1] === vals[0][1]), `${label} differs: ${vals.map(v => v.join("=")).join(" ")}`);
}

// every screen's view of every player, for a failed test
function snapshotAll() {
    return Object.values(T.frames).map(f => {
        let out = `${f.name}: ${rt(f).GetMainRunningLayout().GetName()} ts=${rt(f).GetTimeScale()} it=${it(f)} round=${f.O.S.round} playing=${f.O.S.playing}`;
        for (const k of [1, 2, 3]) {
            const pl = plat(f, k);
            if (!pl) { out += `\n  p${k}: -`; continue; }
            out += `\n  p${k}: ${fmt(pos(f, k))} en=${pl._IsEnabled() ? 1 : 0} floor=${pl._IsOnFloor() ? 1 : 0} v=${fmt([pl._GetVectorX(), pl._GetVectorY()])} stats=${fmt(stats(f, k))} size=${fmt(size(f, k))}`;
        }
        return out;
    }).join("\n");
}

// ------------------------------------------------------------------ running
async function runAll(list) {
    const only = new URLSearchParams(location.search).get("only");
    const todo = list.filter(s => !only || only.split(",").includes(s.group));
    setStatus(`booting ${FRAMES.length} games…`);
    await boot();
    await lobby();
    let lastMap = null;
    for (const sc of todo) {
        const res = { group: sc.group, name: sc.name, ok: false, fails: [], ms: 0, log: "" };
        T.current = res;
        T.results.push(res);
        render();
        setStatus(`running ${sc.group}: ${sc.name}`);
        const t0 = performance.now();
        const marks = Object.fromEntries(Object.values(T.frames).map(f => [f.name, f.O.dbg.history.length]));
        try {
            const map = sc.map || "map_test";
            if (sc.fresh || map !== lastMap || !frame("H").O.S.playing) { await startMap(map, sc.modes || {}); lastMap = map; }
            setBuffGroups(true);
            await sc.run();
        } catch (err) {
            res.fails.push("error: " + (err && err.message || err));
            lastMap = null;  // start the next one fresh
        } finally {
            releaseAll();
        }
        res.ms = Math.round(performance.now() - t0);
        res.ok = res.fails.length === 0;
        if (!res.ok) res.state = snapshotAll();
        if (!res.ok) res.log = Object.values(T.frames).map(f =>
            f.O.dbg.history.slice(Math.max(0, marks[f.name] - (f.O.dbg.history.length > 390 ? 0 : 0))).map(l => `${f.name} ${l}`).join("\n")).join("\n");
        render();
    }
    const passed = T.results.filter(r => r.ok).length;
    setStatus(`done: ${passed}/${T.results.length} passed`);
    window.__done = true;
}

function setStatus(text) { document.getElementById("status").textContent = text; }
function render() {
    const rows = T.results.map((r, i) => `<tr class="${r.ok ? "ok" : r.ms ? "bad" : "run"}"><td>${r.group}</td><td>${r.name}</td>`
        + `<td>${r.ms ? (r.ok ? "pass" : "FAIL") : "…"}</td><td>${r.ms ? (r.ms / 1000).toFixed(1) + "s" : ""}</td>`
        + `<td>${r.fails.map(f => `<div>${f.replace(/</g, "&lt;")}</div>`).join("")}`
        + (r.state ? `<details><summary>state</summary><pre>${r.state.replace(/</g, "&lt;")}</pre></details>` : "")
        + (r.log ? `<details><summary>log</summary><pre>${r.log.replace(/</g, "&lt;")}</pre></details>` : "") + `</td></tr>`);
    document.getElementById("results").innerHTML = rows.join("");
}

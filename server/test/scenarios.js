// The online test scenarios. Players: p1 = H (the host), p2 = A, p3 = B (joiners). Stations: tools/make_test_map.py.
"use strict";

const FY = 2100;            // map_test's floor
const STAND = FY - 40;      // a player standing on it
const ST = {
    trampoline: 4850, shaft: [5250, 5550],
    gates: { chaser: 6100, runner: 6400, crown: 6700 },
    teleport: { a: [7200, FY - 50], b: [7700, FY - 50] },
};
const fishUid = mode => T.stations.fish[mode];  // from maps/map_test.json "stations"

// sample something every 50ms for `secs`
const nameIn = (f, k) => (f.O.S.names && f.O.S.names[k]) || (f.O.S.roster.find(r => r.slot === k) || {}).name;  // as its player list says
async function watch(secs, fn) {
    const out = [];
    const end = performance.now() + secs * 1000;
    while (performance.now() < end) { out.push(fn()); await sleep(0.05); }
    return out;
}
const flips = seq => seq.filter((v, i) => i && v !== seq[i - 1]).length;
async function headOnSetup(fast) {  // A at the left, the fast one at the right, the third out of the way
    const other = [1, 3].find(k => k !== fast);
    await Promise.all([put(other, 2300, STAND, 0), put(fast, 1700, STAND, 0), put(2, 500, STAND, 0)]);
    await sleep(0.8);
}
async function spread() {  // everyone apart, on the runway
    await Promise.all([put(1, 1900, STAND, 0), put(2, 300, STAND, 0), put(3, 1100, STAND, 0)]);
    await sleep(0.8);
}
// run k into whoever stands at x (from the left), until "it" changes or `secs`
async function listMarks(mark) {  // the list in the top right, on every screen, as "it" (or the crown) goes round
    await spread();
    await give(3, "clone");  // clones aren't players: still one row each
    for (const k of [2, 1, 3]) {
        await setIt(k);
        await sleep(1);
        for (const f of ["H", "A", "B"].map(frame)) {
            const rows = [...f.win.document.querySelectorAll("#tagPlayers > div")];
            check(rows.map(r => r.dataset.slot).join() === "1,2,3", `${f.name} lists slots ${rows.map(r => r.dataset.slot)}`);
            check(rows.every(r => r.textContent.includes(nameIn(f, +r.dataset.slot))), `${f.name}'s names: ${rows.map(r => r.textContent)}`);
            const marked = rows.filter(r => r.dataset.mark).map(r => r.dataset.slot + r.dataset.mark).join();
            check(marked === k + mark, `p${k} has it, ${f.name} marks "${marked}"`);
        }
    }
}
async function runInto(k, fromX, secs = 1.6, stopOnTag = true) {
    await put(k, fromX, STAND);
    const before = it(frame("H"));
    key(k, "right", true);
    const seq = [];
    const end = performance.now() + secs * 1000;
    while (performance.now() < end) {
        seq.push(it(frame("H")));
        if (stopOnTag && seq[seq.length - 1] !== before) break;
        await sleep(0.03);
    }
    key(k, "right", false);
    return seq;
}
function fishAt(f, mode) { const i = rt(f).GetInstanceByUID(fishUid(mode)); if (!i) return null; const w = i.GetWorldInfo(); return [w.GetX(), w.GetY(), w.GetBoundingBox().getTop()]; }

const SCENARIOS = [
    // ------------------------------------------------------------------ start
    { group: "start", name: "everyone's countdown ends together", async run() {
        const H = frame("H");
        const round = H.O.S.round;
        restartLayout(H);
        await until(() => H.O.S.round === round + 1, 10, "a new round");
        const goAt = {};
        await until(() => {
            for (const f of Object.values(T.frames)) {
                const L = rt(f).GetMainRunningLayout();
                if (!goAt[f.name] && L && L.GetName() === "map_test" && f.O.S.round === round + 1 && rt(f).GetTimeScale() === 1
                    && (f.O.S.mode === "host" ? !f.O.S.waiting : f.O.S.goRound === f.O.S.round)) goAt[f.name] = performance.now();
            }
            return Object.keys(goAt).length === 3;
        }, 30, "everyone to start");
        const t = Object.values(goAt);
        check(Math.max(...t) - Math.min(...t) < 250, `screens started ${Math.round(Math.max(...t) - Math.min(...t))}ms apart`);
        await sleep(1.2);
        const timers = Object.values(T.frames).map(timer);
        check(Math.max(...timers) - Math.min(...timers) <= 1, `timers differ: ${timers}`);
        await roundStarted("map_test");  // the rest of the usual setup (long clock, the game's own 3-2-1)
    } },

    // ------------------------------------------------------------------ movement
    { group: "move", name: "running on the flat: every screen agrees, no corrections", async run() {
        await spread();
        const a2 = ack(2), a3 = ack(3);
        const before = [1, 2, 3].map(k => pos(owner(k), k)[0]);
        await Promise.all([hold(2, "right", 1.0), hold(3, "left", 0.6), hold(1, "right", 0.4)]);
        const moved = [1, 2, 3].map((k, i) => Math.abs(pos(owner(k), k)[0] - before[i]));
        check(moved.every(d => d > 150), `not everyone ran: moved ${moved.map(Math.round)}px`);
        await agree(6);
        check(ack(2) === a2 && ack(3) === a3, `the host corrected a joiner while it just ran (A ${a2}->${ack(2)}, B ${a3}->${ack(3)})`);
    } },
    { group: "move", name: "jumping: every screen agrees", async run() {
        await spread();
        await Promise.all([jump(2, 0.3), jump(3, 0.1), jump(1, 0.2)]);
        await sleep(1.2);
        await agree(6);
    } },
    { group: "move", name: "up and over the slope", async run() {
        await put(2, 2350, STAND);
        await hold(2, "right", 2.4);
        await sleep(0.4);
        const p = pos(owner(2), 2);
        check(p[0] > 3600, `A only got to x=${Math.round(p[0])} (the slope ends at 3700)`);
        check(onFloor(owner(2), 2), "A isn't standing after the slope");
        await agree(6);
    } },
    { group: "move", name: "running over the slope: other screens keep A on the ground", async run() {
        // Where A really ran (its own screen), against where the host and B draw it, many times a second,
        // while A runs up, over and down the slope and back. Lower than A really was = sunk into the slope.
        const real = { 1: new Map(), [-1]: new Map() }, seen = { H: [], B: [] };  // per direction: crests make A hop
        let dir = 1;
        const at = (f, k) => { const p = player(f, k); return p && [p.GetWorldInfo().GetX(), p.GetWorldInfo().GetY()]; };
        await put(2, 2350, STAND);
        await until(() => ["H", "B"].every(n => near(pos(frame(n), 2), pos(owner(2), 2), 3)), 6, "everyone sees A at the start");
        const timer = setInterval(() => {
            const a = at(owner(2), 2);
            if (a) real[dir].set(Math.round(a[0]), a[1]);
            for (const n of ["H", "B"]) { const q = at(frame(n), 2); if (q) seen[n].push([...q, dir]); }
        }, 4);
        try {
            await hold(2, "right", 2.4);
            dir = -1;
            await hold(2, "left", 2.4);
        } finally { clearInterval(timer); }
        const groundAt = (x, d0) => {  // A's own height there, that way (the nearest spot it really was)
            const m = real[d0];
            for (let d = 0; d < 6; d++) for (const bx of [Math.round(x) - d, Math.round(x) + d]) if (m.has(bx)) return m.get(bx);
            return null;
        };
        for (const n of ["H", "B"]) {
            let worst = 0, sunk = 0, n2 = 0;
            for (const [x, y, d0] of seen[n]) {
                const g = groundAt(x, d0);
                if (g === null || x < 2380 || x > 3720) continue;  // just the slope (the test's own move of A is outside)
                n2++;
                const below = y - g;
                worst = Math.max(worst, below);
                if (below > 4) sunk++;  // (matching up spots a few px apart on a slope is worth ~3px by itself)
            }
            note(`slope: on ${n}, ${sunk} of ${n2} samples more than 4px below where A really ran, worst ${worst.toFixed(1)}px`);
            check(n2 > 100, `on ${n}, hardly saw A on the slope (${n2})`);
            check(worst <= 10 && sunk <= n2 * 0.02,  // (one frame late starting up the slope is ~8px for a moment)
                `on ${n}, A was drawn below where it really ran ${sunk} times of ${n2} (worst ${worst.toFixed(1)}px)`);
        }
        await sleep(0.4);
        await agree(6);
    } },
    { group: "move", name: "jump up through a one-way platform and stand on it", async run() {
        await put(3, 4050, STAND);
        await jump(3, 0.35);
        await sleep(1.2);
        const p = pos(owner(3), 3);
        check(p[1] < FY - 150 && onFloor(owner(3), 3), `B didn't land on the platform (y=${Math.round(p[1])})`);
        await agree(6);
    } },

    // ------------------------------------------------------------------ player list
    { group: "list", name: 'player list: everybody once, marking who is "it"', run: () => listMarks("it") },

    // ------------------------------------------------------------------ tags
    { group: "tags", name: "joiner tags joiner (and no tag back)", async run() {
        await spread(); await setIt(2);
        await put(3, 800, STAND);
        const seq = await runInto(2, 560);
        check(seq.includes(3), `A ran into B but "it" went ${[...new Set(seq)]}`);
        const after = await watch(1.2, () => it(frame("H")));
        check(flips(after) === 0, `"it" changed again after the tag: ${after.join("")}`);
        sameEverywhere(it, "who's it");
    } },
    { group: "tags", name: "joiner tags host", async run() {
        await spread(); await setIt(2);
        await put(1, 800, STAND);
        const seq = await runInto(2, 560);
        check(seq.includes(1), `A ran into the host but "it" went ${[...new Set(seq)]}`);
        const after = await watch(1.2, () => it(frame("H")));
        check(flips(after) === 0, `"it" changed again after the tag: ${after.join("")}`);
    } },
    { group: "tags", name: "host tags joiner", async run() {
        await spread(); await setIt(1);
        await put(2, 800, STAND);
        const seq = await runInto(1, 560);
        check(seq.includes(2), `the host ran into A but "it" went ${[...new Set(seq)]}`);
        const after = await watch(1.2, () => it(frame("H")));
        check(flips(after) === 0, `"it" changed again after the tag: ${after.join("")}`);
    } },
    { group: "tags", name: "chaser runs right through: exactly one tag", async run() {
        await spread(); await setIt(3);
        await put(2, 800, STAND);
        const seq = await runInto(3, 500, 1.6, false);
        const all = [...seq, ...await watch(1.0, () => it(frame("H")))];
        check(flips(all) === 1 && all[all.length - 1] === 2, `"it" went ${all.join("")} (want one change, to 2)`);
    } },
    { group: "tags", name: "head-on at speed: joiner tags a fast host", async run() {
        await spread(); await setIt(2);
        await give(1, "speed");
        await headOnSetup(1);
        key(1, "left", true); key(2, "right", true);
        await until(() => it(frame("H")) === 1, 2, "the tag").catch(() => {});
        key(1, "left", false); key(2, "right", false);
        check(it(frame("H")) === 1, `A and the speeding host met head-on but "it" is still p${it(frame("H"))}`);
    } },
    { group: "tags", name: "head-on at speed: joiner tags a fast joiner", async run() {
        await spread(); await setIt(2);
        await give(3, "speed");
        await headOnSetup(3);
        key(3, "left", true); key(2, "right", true);
        await until(() => it(frame("H")) === 3, 2, "the tag").catch(() => {});
        key(3, "left", false); key(2, "right", false);
        check(it(frame("H")) === 3, `A and the speeding B met head-on but "it" is still p${it(frame("H"))}`);
    } },
    { group: "tags", name: "a shield stops the tag", async run() {
        await spread(); await setIt(2);
        await give(3, "shield");
        await put(3, 800, STAND);
        const seq = await runInto(2, 560, 1.2, false);
        check(!seq.includes(3), `B had a shield but got tagged`);
    } },

    // ------------------------------------------------------------------ powerups
    ...[["speed", "stats"], ["jump", "stats"], ["lowgrav", "stats"], ["slow", "stats"], ["big", "size"], ["small", "size"]].map(([kind, what]) => ({ group: "powerups", name: `${kind} on a joiner reaches every screen`, async run() {
        await spread();
        const A = frame("A"), H = frame("H"), B = frame("B");
        const get = { stats: f => stats(f, 2), size: f => size(f, 2), opacity: f => opacity(f, 2) }[what];
        const base = JSON.stringify(what === "stats" ? stats(H, 2) : get(H));
        await give(2, kind);
        await sleep(0.6);
        check(JSON.stringify(get(H)) !== base, `${kind}: nothing changed on the host (${base})`);
        if (what === "stats") check(JSON.stringify(stats(A, 2)) === JSON.stringify(stats(H, 2)), `${kind}: A's own stats ${fmt(stats(A, 2))}, host has ${fmt(stats(H, 2))}`);
        else for (const f of [A, B]) check(JSON.stringify(get(f)) === JSON.stringify(get(H)), `${kind}: ${what} on ${f.name} ${fmt(get(f))}, host ${fmt(get(H))}`);
        await until(() => JSON.stringify(what === "stats" ? stats(H, 2) : get(H)) === base, 15, `${kind} to wear off`);
        await sleep(0.4);
        if (what === "stats") check(JSON.stringify(stats(A, 2)) === base, `${kind} wore off on the host but A still has ${fmt(stats(A, 2))}`);
        else check(JSON.stringify(get(A)) === base, `${kind} wore off on the host but A still has ${fmt(get(A))}`);
    } })),
    { group: "powerups", name: "big on the host shows on joiners", async run() {
        await spread();
        await give(1, "big");
        await sleep(0.6);
        for (const f of [frame("A"), frame("B")]) check(JSON.stringify(size(f, 1)) === JSON.stringify(size(frame("H"), 1)), `host's size ${fmt(size(f, 1))} on ${f.name}, ${fmt(size(frame("H"), 1))} on the host`);
        await sleep(8);
    } },
    { group: "powerups", name: "swap: a joiner swaps places, every screen agrees", async run() {
        await spread();
        const before = { 1: pos(frame("H"), 1), 2: pos(owner(2), 2), 3: pos(owner(3), 3) };
        await give(2, "swap");
        await sleep(1.5);
        const now = pos(owner(2), 2);
        check(dist(now, before[2]) > 300, `A didn't move (${fmt(before[2])} -> ${fmt(now)})`);
        await agree(8);
    } },
    ...[[2, "a joiner"], [1, "the host"]].map(([k, who]) => ({ group: "powerups", name: `invisible (${who}): gone on other screens; see-through on their own`, async run() {
        await spread();
        const mine = owner(k), others = ["H", "A", "B"].map(frame).filter(f => f !== mine);
        await give(k, "invisible");
        await sleep(0.3);
        const seen = { mine: new Set(), others: new Set() };
        const end = performance.now() + 3000;
        while (performance.now() < end) {
            seen.mine.add(opacity(mine, k));
            for (const f of others) seen.others.add(opacity(f, k));
            await sleep(0.05);
        }
        check(seen.others.size === 1 && seen.others.has(0), `others saw opacity ${[...seen.others]} (should be 0 all along)`);
        check(seen.mine.size === 1 && seen.mine.has(0.4), `on their own screen: ${[...seen.mine]} (should stay 0.4, no blinking)`);
        await until(() => opacity(frame("H"), k) === 1, 10, "invisibility to wear off");
        await sleep(0.6);
        for (const f of [mine, ...others]) check(opacity(f, k) === 1, `after: opacity ${opacity(f, k)} on ${f.name}`);
    } })),
    ...[1, 2].map(k => ({ group: "doublejump", name: `double jump on ${k === 1 ? "the host" : "a joiner"}: one more per pickup, then it wears off`, async run() {
        // jump, then press again `times` in the air: how high it got, and how many jumps the player's own screen did
        const hop = async times => {
            const f = owner(k), ground = pos(f, k)[1];
            let top = ground, jumps = 0, last = 0;
            const track = setInterval(() => {
                const p = pos(f, k), v = plat(f, k)._GetVectorY();
                if (p) top = Math.min(top, p[1]);
                if (v < -600 && v < last - 200) jumps++;
                last = v;
            }, 8);
            await jump(k, 0.1);
            for (let i = 0; i < times; i++) { await sleep(0.3); await jump(k, 0.1); }
            await until(() => plat(f, k)._IsOnFloor(), 6, "landing");
            clearInterval(track);
            await sleep(0.3);
            return { high: Math.round(ground - top), jumps };
        };
        await spread();
        const airJumps = f => f.M.playerState(player(f, k)).airJumps;
        const one = await hop(1);
        check(one.jumps === 1, `without it: ${one.jumps} jumps`);
        await give(k, "doublejump");
        check(airJumps(owner(k)) === 1, `picked one up but has ${airJumps(owner(k))} air jumps`);
        const two = await hop(3);
        check(two.jumps === 2, `one pickup: ${two.jumps} jumps`);
        check(two.high > one.high * 1.4, `single jump ${one.high}px, double only ${two.high}px`);
        await give(k, "doublejump");
        const three = await hop(4);
        check(three.jumps === 3, `two pickups: ${three.jumps} jumps`);
        const H = frame("H");
        const left = H.M.playerState(player(H, k)).airUntil - rt(H).GetGameTime();
        check(left > 3 && left < 14, `two pickups: ${left.toFixed(1)}s left`);
        await until(() => airJumps(H) === 0, 16, "double jump to wear off");
        await sleep(0.5);
        const after = await hop(1);
        check(airJumps(owner(k)) === 0 && after.jumps === 1, `worn off, but ${after.jumps} jumps`);
    } })),
    { group: "doublejump", name: "double jump: holding jump doesn't use it, not even after a wall kick", async run() {
        await spread();
        const A = frame("A"), st = () => A.M.playerState(player(A, 2));
        let used = 0;
        const track = setInterval(() => { used = Math.max(used, st().airUsed); }, 8);
        await give(2, "doublejump");
        await hold(2, "jump", 0.6);
        await until(() => plat(A, 2)._IsOnFloor(), 4, "landing");
        check(used === 0, "held jump from the ground and it jumped again by itself");
        await put(2, ST.shaft[0] + 60, STAND);
        await jump(2, 0.1);
        key(2, "left", true); await sleep(0.35);
        const x = pos(A, 2)[0];
        key(2, "jump", true); await sleep(0.15);
        key(2, "left", false);
        check(pos(A, 2)[0] > x + 20, `didn't kick off the wall (x ${Math.round(x)} -> ${Math.round(pos(A, 2)[0])})`);
        check(used === 0, "the press that kicked off the wall used the double jump too");
        await sleep(0.1);
        key(2, "jump", false);
        clearInterval(track);
        check(st().airJumps === 1, "lost the powerup on the way");
    } },
    { group: "doublejump", name: "double jump: the air jump puffs on every screen", async run() {
        await spread();
        await give(2, "doublejump");
        await sleep(0.8);
        const seen = new Map(["H", "A", "B"].map(n => [n, new Set()]));
        const track = setInterval(() => { for (const [n, set] of seen) for (const i of insts(frame(n), "jump_part")) set.add(i.GetUID()); }, 8);
        await jump(2, 0.1); await sleep(0.3); await jump(2, 0.1);
        await sleep(1.2);
        clearInterval(track);
        for (const [n, set] of seen) check(set.size === 2, `${n} saw ${set.size} puffs for 2 jumps`);
    } },
    { group: "powerups", name: "evil star: the slowed joiner is purple on every screen", async run() {
        await spread();
        const green = f => { const sk = skin(f, 2); return Math.round(sk.GetWorldInfo().GetUnpremultipliedColor().getG() * 100) / 100; };
        await give(2, "slow");
        await sleep(0.6);
        for (const n of ["H", "A", "B"]) check(green(frame(n)) < 0.6, `A isn't purple on ${n}'s screen (green ${green(frame(n))})`);
        await until(() => green(frame("H")) === 1, 12, "the slow to wear off");
        await sleep(0.6);
        for (const n of ["H", "A", "B"]) check(green(frame(n)) === 1, `A is still purple on ${n}'s screen`);
    } },
    { group: "powerups", name: "swapping while it doesn't tag anyone", async run() {
        for (let i = 0; i < 2; i++) {
            await spread();
            await setIt(2);
            await sleep(0.5);
            const before = pos(owner(2), 2);
            await give(2, "swap");
            const seq = await watch(2, () => it(frame("H")));
            check(dist(pos(owner(2), 2), before) > 300, `A didn't swap`);
            check(seq.every(v => v === 2), `swap ${i + 1}: "it" went ${[...new Set(seq)]} (A swapped and tagged someone)`);
        }
    } },
    { group: "powerups", name: "clones glide smoothly on joiners' screens, with dust", async run() {
        await spread();
        await give(3, "clone");
        await sleep(1.2);
        // on A's screen: how often each of B's clones moves (every frame = smooth; every other = stepping)
        const A = frame("A"), moves = new Map(), last = new Map();
        const clones = () => insts(A, A.M.SKINS.p3).filter(i => i !== skin(A, 3) && i.GetWorldInfo().IsVisible());
        let frames = 0, lastTick = rt(A).GetTickCount();
        const t = setInterval(() => {
            const tick = rt(A).GetTickCount();
            if (tick === lastTick) return;
            lastTick = tick; frames++;
            for (const c of clones()) {
                const x = c.GetWorldInfo().GetX(), was = last.get(c.GetUID());
                if (was !== undefined && x !== was) moves.set(c.GetUID(), (moves.get(c.GetUID()) || 0) + 1);
                last.set(c.GetUID(), x);
            }
        }, 2);
        await sleep(1.5);
        clearInterval(t);
        const best = Math.max(0, ...moves.values());
        note(`clones on A: moved in ${best} of ${frames} frames`);
        check(clones().length > 0, "no clones on A's screen");
        check(best > frames * 0.8, `B's clones moved in only ${best} of ${frames} frames on A's screen (stepping)`);
        const dust = insts(A, "step_part3").length;
        check(dust > clones().length, `B's clones have no walking dust on A's screen (${dust} emitters)`);
        await sleep(7);
    } },
    { group: "powerups", name: "clones show on every screen", async run() {
        await spread();
        await give(3, "clone");
        await sleep(1);
        const n = f => insts(f, "p3").length;
        check(n(frame("H")) > 1, `no clones made on the host`);
        const skins = f => insts(f, "pink_skin").length + insts(f, "yellow_skin").length;
        sameEverywhere(f => insts(f, f.M.SKINS.p3).filter(i => i.GetWorldInfo().IsVisible()).length, "number of B's skins (clones)");
        await sleep(9);
    } },

    // ------------------------------------------------------------------ teleporter
    { group: "teleporter", name: "a joiner flies to the other pad and can move after", async run() {
        const A = frame("A");
        await put(2, ST.teleport.a[0] - 150, STAND);
        const a0 = ack(2);
        await hold(2, "right", 0.4);
        await until(() => dist(pos(A, 2), ST.teleport.b) < 160 && plat(A, 2)._IsEnabled(), 8, "A to land at the other pad")
            .catch(e => check(false, `${e.message}: A is at ${fmt(pos(A, 2))}`));
        await sleep(0.8);
        await agree(8);
        const x0 = pos(A, 2)[0];
        await hold(2, "right", 0.4);
        check(pos(A, 2)[0] > x0 + 50, `A can't move after the teleport`);
        check(ack(2) > a0, `the host never took over A for the flight`);
    } },

    { group: "teleporter", name: "after a trip, a late \"star\" from the traveller doesn't stick (they can tag)", async run() {
        const A = frame("A"), H = frame("H");
        // the teleporters rest for a while after each trip
        await until(() => { const t = insts(H, "teleport1")[0]; return t && t.GetWorldInfo().IsVisible(); }, 25, "the teleporters to come back");
        await put(2, ST.teleport.a[0] - 150, STAND);
        await hold(2, "right", 0.4);
        await until(() => dist(pos(A, 2), ST.teleport.b) < 160 && plat(A, 2)._IsEnabled(), 8, "A to land at the other pad");
        // On a laggy connection A's own screen still shows the star for a moment after the host ends the trip,
        // and says so in what it sends: do that on purpose for a bit.
        const sk = skin(A, 2);
        const end = performance.now() + 300;
        while (performance.now() < end) { sk.GetSdkInstance()._SetAnim("star", 1); await sleep(0.016); }
        await sleep(1.5);
        for (const n of ["H", "A", "B"]) check(anim(frame(n), 2) !== "star", `A is still a star on ${n}'s screen`);
        await setIt(2);
        await put(3, 1200, STAND);
        const seq = await runInto(2, 960);
        check(seq.includes(3), `after the teleport A ran into B but "it" went ${[...new Set(seq)]}`);
    } },

    // ------------------------------------------------------------------ trampoline
    { group: "trampoline", name: "a joiner bounces as high as the host does", async run() {
        const top = async k => {
            await put(k, ST.trampoline, FY - 200, 0);
            const ys = await watch(2.2, () => pos(owner(k), k)[1]);
            return Math.min(...ys);
        };
        await put(2, 1500, STAND); await put(3, 1800, STAND);
        const hostTop = await top(1);
        await put(1, 1200, STAND, 0);
        const joinTop = await top(2);
        check(hostTop < FY - 400, `the host didn't bounce (top y=${Math.round(hostTop)})`);
        check(Math.abs(hostTop - joinTop) < 60, `host bounced to y=${Math.round(hostTop)}, A to y=${Math.round(joinTop)}`);
    } },

    // ------------------------------------------------------------------ fish
    ...["pingpong", "loop"].map(mode => ({ group: "fish", name: `a joiner rides the ${mode} fish`, async run() {
        const A = frame("A");
        const f = fishAt(A, mode);
        await put(2, f[0], f[2] - 45, 0);
        await sleep(0.8);
        const start = pos(A, 2);
        let far = 0;  // (a pingpong fish comes back, so the furthest it took A)
        const samples = await watch(3, () => {
            far = Math.max(far, dist(pos(A, 2), start));
            const pl = plat(A, 2), fl = pl && pl._IsOnFloor();
            return fl ? fl.GetUID() : 0;
        });
        const onFish = samples.filter(u => u === fishUid(mode)).length / samples.length;
        check(onFish > 0.9, `A was on the fish only ${Math.round(onFish * 100)}% of the time`);
        check(far > 100, `A didn't go anywhere on the fish`);
        const fa = fishAt(A, mode), fh = fishAt(frame("H"), mode);
        check(dist(fa, fh) < 120, `the fish is ${Math.round(dist(fa, fh))}px from the host's fish on A's screen`);
    } })),
    { group: "fish", name: "the ferry leaves for a joiner", async run() {
        const B = frame("B"), H = frame("H");
        const dock = fishAt(H, "ferry");
        await put(3, dock[0], dock[2] - 45, 0);
        await until(() => dist(fishAt(H, "ferry"), dock) > 80, 3, "the ferry to leave").catch(() => check(false, "the ferry never left with B on it"));
        await sleep(2.5);
        const pl = plat(B, 3), fl = pl._IsOnFloor();
        check(fl && fl.GetUID() === fishUid("ferry"), "B fell off the ferry");
        await put(3, 1500, STAND);
    } },

    // ------------------------------------------------------------------ climb walls (the joiner's own physics vs the host's)
    { group: "fx", name: "walking dust: everybody sees everybody's", async run() {
        // the dust emitter each player has, on each screen: at their feet while they run, off the map when not
        const dustOf = (f, k) => { const d = insts(f, k === 1 ? "step_part" : "step_part" + k)[0]; return d && [d.GetWorldInfo().GetX(), d.GetWorldInfo().GetY()]; };
        // (each screen draws others a little behind: only count the samples where that screen shows them running)
        const watch = (k, screens, moving) => {
            const n = {}, last = {}; for (const s of screens) n[s] = { near: 0, all: 0 };
            const t = setInterval(() => {
                for (const s of screens) {
                    const d = dustOf(frame(s), k), p = pos(frame(s), k);
                    if (!d || !p) continue;
                    const moved = last[s] && Math.abs(p[0] - last[s][0]) > 1;
                    last[s] = p;
                    if (moving !== moved) continue;
                    n[s].all++;
                    if (dist(d, p) < 80) n[s].near++;
                }
            }, 10);
            return () => { clearInterval(t); return n; };
        };
        for (const [k, screens] of [[2, ["H", "B"]], [1, ["A", "B"]]]) {
            await spread();
            await put(k, 600, STAND);
            await sleep(0.3);
            const stop = watch(k, screens, true);
            await hold(k, "right", 1.2);
            await until(() => screens.every(s => near(pos(frame(s), k), pos(owner(k), k), 3)), 4, "every screen shows them stopped");
            const running = stop();
            await sleep(0.5);  // (the game still counts the last bit of slowing down as moving)
            const still = watch(k, screens, false);
            await sleep(0.3);
            const standing = still();
            for (const s of screens) {
                check(running[s].all > 20 && running[s].near > running[s].all * 0.8, `on ${s}, p${k}'s dust was at their feet ${running[s].near} of ${running[s].all} times while running`);
                check(standing[s].near === 0, `on ${s}, p${k}'s dust stayed at their feet standing still (${standing[s].near} of ${standing[s].all})`);
            }
        }
    } },
    { group: "fx", name: "jump and wall-kick puffs: everybody sees everybody's, once", async run() {
        // every jump_part made on each screen (they last a moment), near the player
        const watch = (k, screens) => {
            const seen = {}; for (const s of screens) seen[s] = new Map();
            const t = setInterval(() => {
                for (const s of screens) {
                    const p = pos(frame(s), k);
                    for (const i of insts(frame(s), "jump_part")) {
                        const w = i.GetWorldInfo();
                        if (!seen[s].has(i.GetUID()) && p && dist([w.GetX(), w.GetY()], p) < 250) seen[s].set(i.GetUID(), 1);
                    }
                }
            }, 4);
            return () => { clearInterval(t); const n = {}; for (const s of screens) n[s] = seen[s].size; return n; };
        };
        for (const [k, me, others] of [[2, "A", ["H", "B"]], [1, "H", ["A", "B"]]]) {
            await spread();
            await put(k, 900, STAND);
            await sleep(0.3);
            const screens = [me, ...others];
            let stop = watch(k, screens);
            await jump(k, 0.1);
            await sleep(1.2 + 0.4);
            let n = stop();
            note(`p${k} jumped: puffs ${JSON.stringify(n)}`);
            check(n[me] === 1, `p${k} jumped once and made ${n[me]} puffs on their own screen`);
            for (const s of others) check(n[s] === n[me], `p${k} jumped: ${n[me]} puff on their screen, ${n[s]} on ${s}'s`);

            await put(k, ST.shaft[0] + 60, STAND);
            await sleep(0.3);
            stop = watch(k, screens);
            await jump(k, 0.1);
            for (let i = 0; i < 4; i++) {
                const toward = i % 2 === 0 ? "left" : "right";
                key(k, toward, true); await sleep(0.35);
                await jump(k, 0.12);
                key(k, toward, false);
            }
            await sleep(1.5);
            n = stop();
            note(`p${k} wall kicks: puffs ${JSON.stringify(n)}`);
            check(n[me] >= 3, `p${k} wall-kicked but made only ${n[me]} puffs on their own screen`);
            for (const s of others) check(Math.abs(n[s] - n[me]) <= 1, `p${k} climbing: ${n[me]} puffs on their screen, ${n[s]} on ${s}'s`);
        }
    } },
    { group: "climb", name: "wall kicks up the shaft: a joiner climbs like the host", async run() {
        const climb = async k => {
            await put(k, ST.shaft[0] + 60, STAND);
            const best = { y: 1e9 };
            const track = setInterval(() => { const p = pos(owner(k), k); if (p) best.y = Math.min(best.y, p[1]); }, 30);
            await jump(k, 0.1);
            for (let i = 0; i < 6; i++) {
                const toward = i % 2 === 0 ? "left" : "right";
                key(k, toward, true); await sleep(0.35);
                await jump(k, 0.12);
                key(k, toward, false);
            }
            await sleep(0.4);
            clearInterval(track);
            return best.y;
        };
        await put(3, 1500, STAND);
        const hostY = await climb(1);
        await put(1, 1200, STAND);
        const joinY = await climb(2);
        check(hostY < FY - 300, `the host only climbed to y=${Math.round(hostY)}`);
        check(Math.abs(hostY - joinY) < 150, `host climbed to y=${Math.round(hostY)}, A to y=${Math.round(joinY)}`);
    } },

    // ------------------------------------------------------------------ gates
    { group: "gates", name: "chaser / runner / crown gates let the right joiners through", async run() {
        const through = async (k, gateX) => {
            await put(k, gateX - 150, STAND);
            await hold(k, "right", 0.9);
            await sleep(0.2);
            const ok = pos(owner(k), k)[0] > gateX + 20;
            // out of the way again, long enough that the next one can't count as touching them (claims look back ~1s)
            await put(k, k === 2 ? 1200 : 1800, STAND, 1.5);
            return ok;
        };
        await put(1, 1500, STAND);
        await setIt(2);  // A chases, B runs
        check(await through(2, ST.gates.chaser), "the chaser (A) couldn't get through the chaser gate");
        check(!await through(3, ST.gates.chaser), "a runner (B) got through the chaser gate");
        check(await through(3, ST.gates.runner), "a runner (B) couldn't get through the runner gate");
        check(!await through(2, ST.gates.runner), "the chaser (A) got through the runner gate");
        check(await through(2, ST.gates.crown), "whoever is it (A) couldn't get through the crown gate");
        check(!await through(3, ST.gates.crown), "B (not it) got through the crown gate");
        await setIt(3);  // roles swap
        check(await through(3, ST.gates.chaser), "B, now chasing, couldn't get through the chaser gate");
        check(!await through(2, ST.gates.chaser), "A, now running, got through the chaser gate");
        await agree(8);
    } },

    // ------------------------------------------------------------------ modes
    { group: "modes", name: "player list: marks who has the crown", fresh: true, modes: { crown: 1 }, run: () => listMarks("crown") },
    { group: "modes", name: "points: every screen counts the same time", fresh: true, modes: { points: 1 }, async run() {
        await spread(); await setIt(2);
        await sleep(3);
        const t = f => f.M.game.itTime.slice(0, 3).map(v => Math.round(v * 2) / 2);
        const H = t(frame("H"));
        check(H[1] >= 2.5, `A has been it for 3s but the host counted ${H[1]}`);
        for (const f of [frame("A"), frame("B")]) check(Math.abs(t(f)[1] - H[1]) <= 0.5, `${f.name} shows ${t(f)[1]}s, host ${H[1]}s`);
    } },
    { group: "modes", name: "points: catch-up speed reaches the joiner who's behind", async run() {
        const H = frame("H");
        await setIt(2);
        H.M.game.itTime[1] = 40;  // A is far behind
        await sleep(1.5);
        check(stats(H, 2)[0] > 650, `no catch-up speed for A on the host (${stats(H, 2)[0]})`);
        check(Math.abs(stats(frame("A"), 2)[0] - stats(H, 2)[0]) <= stats(H, 2)[0] * 0.03, `A runs at ${stats(frame("A"), 2)[0]}, host says ${stats(H, 2)[0]}`);
        H.M.game.itTime[1] = 0;
    } },
    { group: "modes", name: "crown: a joiner steals the crown (no steal-back)", fresh: true, modes: { crown: 1 }, async run() {
        await spread(); await setIt(2);  // A holds the crown
        await put(2, 800, STAND);
        const seq = await runInto(3, 560);
        check(seq.includes(3), `B ran into the crown holder but the crown went ${[...new Set(seq)]}`);
        const after = await watch(1.2, () => it(frame("H")));
        check(flips(after) === 0, `the crown moved again: ${after.join("")}`);
    } },
    { group: "modes", name: "tower: a joiner with the crown wins at the flag", map: "map_tower", fresh: true, modes: { crown: 1 }, async run() {
        const H = frame("H");
        const flag = insts(H, "finish_flag")[0].GetWorldInfo();
        await setIt(2);
        await put(2, flag.GetX() - 80, flag.GetY() - 20, 0);
        await hold(2, "right", 0.6);
        await until(() => H.M.game.decided, 5, "the race to end").catch(() => check(false, `A reached the flag but the race didn't end (A at ${fmt(pos(H, 2))}, flag ${Math.round(flag.GetX())},${Math.round(flag.GetY())})`));
        await sleep(1.5);
        sameEverywhere(f => timer(f) <= 0, "the round being over");
    } },

    // ------------------------------------------------------------------ the end of a round
    { group: "round", name: "time runs out: the same win screen everywhere", fresh: true, async run() {
        const H = frame("H");
        await setIt(3);
        H.M.eventVar(rt(H), H.M.TIMER_SID).SetValue(3);
        await until(() => Object.values(T.frames).every(f => timer(f) <= 0), 8, "every screen's timer to run out");
        await sleep(2);
        sameEverywhere(f => { const w = insts(f, "win_character")[0]; return w ? [w.GetWorldInfo().IsVisible(), w.GetSdkInstance()._GetAnimFrame()] : null; }, "the win screen");
    } },
    { group: "round", name: "restart: a new round on every screen", async run() {
        await restart();
        await spread();
        await agree(6);
    } },
    { group: "round", name: "a joiner leaves mid-round", async run() {
        const B = frame("B");
        B.O.leaveOnline("test: B left");
        await until(() => !player(frame("H"), 3) && !player(frame("A"), 3), 5, "B to disappear for everyone");
        const x0 = pos(owner(2), 2)[0];
        await hold(2, "right", 0.3);
        check(pos(owner(2), 2)[0] > x0 + 50, "A can't move after B left");
        await agree(6);
    } },
    { group: "round", name: "the host leaves: the lobby closes", async run() {
        frame("H").O.leaveOnline("test: host left");
        await until(() => !frame("A").O.S.mode, 5, "A to leave the closed lobby");
        await until(() => rt(frame("A")).GetMainRunningLayout().GetName() === "menu", 8, "A back at the menu");
    } },
];

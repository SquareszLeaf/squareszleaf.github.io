// Reach checker: can players get around a map, and how hard is each jump?
//
//     node tools/check_map.mjs map_tower            report
//     node tools/check_map.mjs map_tower --json     the same as JSON
//
// It reads the map from data.json (+ maps/<map>.json for fish and starts) and simulates the
// game's movement (scripts/mods.js and the Platform behaviour): run 600, accel/decel 2000, jump
// 1000, gravity 2000, max fall 1000, a 50x65 player. From every spot you can stand on, it tries
// running/standing jumps and walking off edges, with a few ways of steering in the air, plus
// wall kicks off climb walls (section 11) and trampoline bounces. Each landing is an edge in a
// graph of standing spots.
//
// Gates are solid or not depending on who you are: it checks twice, once as the crown holder
// (crown mode: gate_runner + gate_crown let you through) and once as a chaser (gate_chaser does).
// A finish_flag is "reached" when the player's box touches it.
//
// "window" = how much room you have: the px of standing spots a jump works from, so a 20px window is
// a precise jump and 300px is a can't-miss. Off a climb wall it's how many ways of kicking/letting go
// and steering work (out of all it tries). The report shows the
// easiest way up through each band of height and its hardest jump.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MOVE = { speed: 600, acc: 2000, dec: 2000, jump: 1000, grav: 2000, maxFall: 1000, trampoline: 1800 };
const KICK = { up: 0.9, lock: 0.2, keep: 0.8 };  // scripts/mods.js section 11 (KICK_UP, KICK_LOCK, KICK_KEEP)
const PW = 50, PH = 65, OY = 40;   // player box: centre x, top = y - 40, bottom = y + 25
const DT = 1 / 120, STEP = 20;     // sim step; spacing of standing spots tried along a surface

const args = process.argv.slice(2);
const mapName = args.find(a => !a.startsWith("--"));
if (!mapName) { console.error("usage: node tools/check_map.mjs <map> [--json]"); process.exit(1); }
const asJson = args.includes("--json");

// ------------------------------------------------------------------ load the map
const proj = JSON.parse(fs.readFileSync(path.join(ROOT, "data.json"), "utf8")).project;
const types = proj[3].map(t => t[0]);
const L = proj[5].find(l => l[0] === mapName);
if (!L) { console.error("no map called " + mapName); process.exit(1); }
let extras = {};
try { extras = JSON.parse(fs.readFileSync(path.join(ROOT, "maps", mapName + ".json"), "utf8")); } catch { }
const W = L[1], H = L[2];

const boxes = [];   // {l,t,r,b, kind: solid|jumpthru|climb|gate|pad, tag, id, name}
const flags = [];
let nextId = 0;
function addBox(l, t, r, b, kind, extra = {}) { boxes.push({ l, t, r, b, kind, id: nextId++, ...extra }); }
// a rotated rectangle becomes thin columns (slopes): each column runs from the top edge to the bottom edge
let slopeGroup = 0;
function addRotated(wi, kind, extra) {
    const group = ++slopeGroup;
    const [x, y, , w, h, , ang, , ox, oy] = wi;
    const c = Math.cos(ang), s = Math.sin(ang);
    const pt = (u, v) => [x + (u - ox * w) * c - (v - oy * h) * s, y + (u - ox * w) * s + (v - oy * h) * c];
    const corners = [pt(0, 0), pt(w, 0), pt(w, h), pt(0, h)];
    const xs = corners.map(p => p[0]);
    const lo = Math.min(...xs), hi = Math.max(...xs);
    const COL = 10;
    for (let cx = lo; cx < hi; cx += COL) {
        const mid = Math.min(cx + COL / 2, hi);
        const ys = [];
        for (let i = 0; i < 4; i++) {  // where the vertical line x = mid crosses the rectangle's edges
            const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
            if ((ax - mid) * (bx - mid) > 0 || ax === bx) continue;
            ys.push(ay + (by - ay) * (mid - ax) / (bx - ax));
        }
        if (ys.length < 2) continue;
        addBox(cx, Math.min(...ys), Math.min(cx + COL, hi), Math.max(...ys), kind, { ...extra, slope: group });
    }
}
const GATE_TAG = { gate_chaser: "chaserpass", gate_runner: "runnerpass", gate_crown: "crownpass" };
const fishByUid = new Map();
for (const layer of L[9]) {
    if (!["game", "game2", "bg2"].includes(layer[0])) continue;
    for (const inst of layer[14]) {
        const name = types[inst[1]], wi = inst[0];
        const [x, y, , w0, h0, , ang, , ox, oy] = wi;
        const w = Math.abs(w0), h = Math.abs(h0);
        const l = x - ox * w, t = y - oy * h;
        let kind = null, extra = { name, uid: inst[2] };
        if (name === "finish_flag") { flags.push({ l, t, r: l + w, b: t + h }); continue; }
        if (name === "fish") { fishByUid.set(inst[2], { w, h, ox, oy }); continue; }  // placed by its path below
        if (/^platform_.*_op$/.test(name)) kind = "jumpthru";
        else if (/^platform_/.test(name)) kind = "solid";
        else if (name === "climb_wall") kind = "climb";
        else if (name in GATE_TAG) { kind = "gate"; extra.tag = GATE_TAG[name]; }
        else if (name === "batut") kind = "pad";
        else if (/^asset_/.test(name)) {
            const beh = inst[4] || [];
            if (beh[0] && beh[0][0]) kind = beh[1] && beh[1][0] ? "jumpthru" : "solid";
        }
        if (!kind) continue;
        if (Math.abs(ang) > 0.01) addRotated(wi, kind, extra);
        else addBox(l, t, l + w, t + h, kind, extra);
    }
}
// fish: a jump-through platform at points along its path; riding one takes you anywhere on its path
const fishGroups = [];
for (const f of extras.fish || []) {
    const size = fishByUid.get(f.uid);
    if (!size || !f.path || f.path.length < 2) continue;
    const group = [];
    for (let i = 0; i < f.path.length - 1; i++) {
        const [ax, ay] = f.path[i], [bx, by] = f.path[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 80));
        for (let k = 0; k <= n; k++) {
            const px = ax + (bx - ax) * k / n, py = ay + (by - ay) * k / n;
            const l = px - size.ox * size.w, t = py - size.oy * size.h;
            addBox(l, t, l + size.w, t + size.h, "jumpthru", { name: "fish", uid: f.uid, fish: true });
            group.push(boxes[boxes.length - 1].id);
        }
    }
    fishGroups.push(group);
}

// spatial grid
const CELL = 128;
const grid = new Map();
for (const b of boxes)
    for (let gx = Math.floor(b.l / CELL); gx <= Math.floor(b.r / CELL); gx++)
        for (let gy = Math.floor(b.t / CELL); gy <= Math.floor(b.b / CELL); gy++) {
            const k = gx * 100000 + gy;
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push(b);
        }
let stamp = 0;
const nearOut = [];
function near(l, t, r, b) {
    stamp++;
    nearOut.length = 0;
    for (let gx = Math.floor(l / CELL); gx <= Math.floor(r / CELL); gx++)
        for (let gy = Math.floor(t / CELL); gy <= Math.floor(b / CELL); gy++) {
            const cell = grid.get(gx * 100000 + gy);
            if (cell) for (const o of cell) if (o._s !== stamp) { o._s = stamp; nearOut.push(o); }
        }
    return nearOut.slice();
}

// ------------------------------------------------------------------ movement sim
// role: which gate tags you go through
const ROLES = { holder: new Set(["runnerpass", "crownpass"]), chaser: new Set(["chaserpass"]) };
function blocks(o, role) {  // does this box stop you from the side / from below
    if (o.kind === "jumpthru") return false;
    if (o.kind === "gate") return !ROLES[role].has(o.tag);
    return true;
}
const overlaps = (a, l, t, r, b) => a.l < r - 0.01 && a.r > l + 0.01 && a.t < b - 0.01 && a.b > t + 0.01;

// fly from (x, y) until you land, grab a climb wall, or give up. pol(t) -> input direction -1/0/1
// returns { land: box, x } | { wall: box, side, y, kick } | null; marks the finish if you touch a flag
function fly(x, y, vx, vy, pol, role, opts = {}) {
    let t = 0, bounces = 0, finish = false;
    const lockUntil = opts.lock || 0, lockDir = opts.lockDir || 0, kickAt = opts.kickAt ?? -9;
    while (t < 3.5) {
        const d = t < lockUntil ? lockDir : pol(t);
        const target = d * MOVE.speed;
        if (vx < target) vx = Math.min(target, vx + (vx < 0 ? MOVE.dec : MOVE.acc) * DT);
        else if (vx > target) vx = Math.max(target, vx - (vx > 0 ? MOVE.dec : MOVE.acc) * DT);
        // horizontal
        let nx = x + vx * DT;
        for (const o of near(nx - PW / 2, y - OY, nx + PW / 2, y + PH - OY)) {
            if (!blocks(o, role) || !overlaps(o, nx - PW / 2, y - OY, nx + PW / 2, y + PH - OY)) continue;
            if (o.slope && y + PH - OY - o.t < 12 && vy >= 0) { y = o.t - (PH - OY); continue; }  // walk up a slope
            nx = vx > 0 ? o.l - PW / 2 : o.r + PW / 2;
            if (o.kind === "climb" && vx !== 0) {
                const side = vx > 0 ? 1 : -1;  // wall on your right / left
                let rise = 0;
                if (vy < 0) {
                    const keep = t - kickAt < KICK.keep ? 1 : 0.5;
                    rise = (vy * keep) ** 2 / (2 * MOVE.grav);
                }
                return { wall: o, side, y: Math.max(o.t + OY - 10, y - rise), finish };
            }
            vx = 0;
        }
        x = nx;
        // vertical
        vy = Math.min(MOVE.maxFall, vy + MOVE.grav * DT);
        let ny = y + vy * DT;
        const bot = y + PH - OY, nbot = ny + PH - OY;
        for (const o of near(x - PW / 2, ny - OY, x + PW / 2, nbot)) {
            if (!overlaps(o, x - PW / 2, ny - OY, x + PW / 2, nbot)) continue;
            if (vy > 0 && bot <= o.t + 0.5) {  // landing on top
                if (o.kind === "gate" && !blocks(o, role)) continue;
                if (o.kind === "pad") {
                    if (++bounces > 3) return null;
                    ny = o.t - (PH - OY); vy = -MOVE.trampoline; break;
                }
                return { land: o, x, finish };
            }
            if (!blocks(o, role)) continue;
            if (vy < 0) { ny = o.b + OY; vy = 0; }  // bonk
        }
        y = ny;
        if (!finish) for (const f of flags) if (overlaps(f, x - PW / 2, y - OY, x + PW / 2, y + PH - OY)) finish = true;
        if (y > H + 200) return null;
        t += DT;
    }
    return null;
}

// steering in the air: hold one way, maybe change at a moment
const POLICIES = [];
for (const d1 of [-1, 0, 1]) {
    POLICIES.push(() => d1);
    for (const ts of [0.2, 0.45, 0.7])
        for (const d2 of [-1, 0, 1]) if (d2 !== d1) POLICIES.push(t => (t < ts ? d1 : d2));
}

function standable(b, x, role) {  // can you stand on top of box b with your centre at x?
    const y = b.t - (PH - OY);
    for (const o of near(x - PW / 2, y - OY, x + PW / 2, y + PH - OY))
        if (o !== b && blocks(o, role) && overlaps(o, x - PW / 2, y - OY, x + PW / 2, y + PH - OY)) return false;
    return true;
}
// how far you can run along the floor from x in direction d before hitting a wall or the edge
function runRoom(b, x, d) {
    const edge = d > 0 ? b.l - PW / 2 + 5 : b.r + PW / 2 - 5;  // runway behind you
    return Math.max(0, d > 0 ? x - edge : edge - x);
}

const surfaces = boxes.filter(b => b.kind !== "pad" && b.kind !== "gate" || false);
function analyse(role) {
    const edges = new Map();  // from surface id -> Map(to id -> {starts:Set(x), pol})
    const wallEdges = new Map();
    let finishFrom = new Map();  // surface id -> window of jumps that touch a flag
    const add = (from, res, sx) => {
        if (!res) return;
        if (res.finish) {
            if (!finishFrom.has(from)) finishFrom.set(from, new Set());
            finishFrom.get(from).add(sx);
        }
        let to = null;
        if (res.land) to = res.land.id;
        else if (res.wall) to = wallNode(res.wall, res.side, res.y);
        if (to === null || to === from) return;
        if (!edges.has(from)) edges.set(from, new Map());
        const m = edges.get(from);
        if (!m.has(to)) m.set(to, { starts: new Set(), pols: 0 });
        const e = m.get(to);
        e.starts.add(sx); e.pols++;
    };
    // wall nodes: "w<id>:<side>:<y bucket>"
    const wallNodes = new Map();
    function wallNode(o, side, y) {
        const yb = Math.round(y / 10) * 10;
        const key = `w${o.id}:${side}:${yb}`;
        if (!wallNodes.has(key)) wallNodes.set(key, { o, side, y: yb });
        return key;
    }
    const tops = boxes.filter(b => b.kind === "solid" || b.kind === "jumpthru" || b.kind === "climb"
        || (b.kind === "gate" && !ROLES[role].has(b.tag)));
    for (const b of tops) {
        if (b.slope && b.id % 3) continue;  // slope columns are 10px apart: try every third
        // only the top of a slope column chain matters as much as any; every box top is a surface
        for (let x = b.l - PW / 2 + 4; x <= b.r + PW / 2 - 4; x += STEP) {
            if (!standable(b, x, role)) continue;
            const y = b.t - (PH - OY);
            for (const d of [-1, 1]) {
                const v0 = Math.min(MOVE.speed, Math.sqrt(2 * MOVE.acc * runRoom(b, x, d)));
                for (const pol of POLICIES) {
                    if (pol(0) !== d && pol(0) !== 0) continue;
                    add(b.id, fly(x, y, d * v0, -MOVE.jump, pol, role), x);
                    if (pol(0) === 0) add(b.id, fly(x, y, 0, -MOVE.jump, pol, role), x);
                }
            }
        }
        // walk off each end
        for (const d of [-1, 1]) {
            const x = d > 0 ? b.r + PW / 2 - 1 : b.l - PW / 2 + 1;
            if (!standable(b, x, role)) continue;
            const v0 = Math.min(MOVE.speed, Math.sqrt(2 * MOVE.acc * (b.r - b.l)));
            for (const pol of POLICIES) add(b.id, fly(x + d * 2, b.t - (PH - OY) + 1, d * v0, 0, pol, role), x);
        }
    }
    // fish: riding takes you between every spot of the same fish
    for (const g of fishGroups)
        for (const a of g) for (const b of g) if (a !== b) {
            if (!edges.has(a)) edges.set(a, new Map());
            edges.get(a).set(b, { starts: new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]), pols: 99, ride: true });
        }
    // walls: kick off, or let go, from every wall node found (new ones found while kicking get done too)
    const done = new Set();
    let todo = [...wallNodes.keys()];
    while (todo.length) {
        const key = todo.pop();
        if (done.has(key)) continue;
        done.add(key);
        const { o, side, y } = wallNodes.get(key);
        const x = side > 0 ? o.l - PW / 2 : o.r + PW / 2;
        POLICIES.forEach((pol, i) => {  // (for a wall, the "window" counts the ways of steering that work)
            add(key, fly(x, y, -side * MOVE.speed, -MOVE.jump * KICK.up, pol, role, { lock: KICK.lock, lockDir: -side, kickAt: 0 }), "k" + i);
            add(key, fly(x - side, y, 0, 100, pol, role), "g" + i);  // let go
        });
        // sliding down the wall reaches the lower spots
        if (y + 60 < o.b + OY - 10) {
            const below = wallNode(o, side, y + 60);
            if (!edges.has(key)) edges.set(key, new Map());
            edges.get(key).set(below, { starts: new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), pols: 99, slide: true });
        }
        if (!todo.length) todo = [...wallNodes.keys()].filter(k => !done.has(k));
    }
    return { edges, finishFrom, wallNodes };
}

// ------------------------------------------------------------------ report
const byId = new Map(boxes.map(b => [b.id, b]));
function nodeY(n, wallNodes) { return typeof n === "number" ? byId.get(n).t : wallNodes.get(n).y + PH - OY; }
function nodeName(n, wallNodes) {
    if (typeof n === "number") {
        const b = byId.get(n);
        return `${b.fish ? "fish" : b.kind}@(${Math.round((b.l + b.r) / 2)},${Math.round(b.t)}) w${Math.round(b.r - b.l)}`;
    }
    const w = wallNodes.get(n);
    return `climb wall x${Math.round(w.side > 0 ? w.o.l : w.o.r)} y${w.y}`;
}
// standing spots under the start positions
function startNodes(role) {
    const out = [];
    for (const [sx, sy] of extras.starts || []) {
        let best = null;
        for (const b of boxes) if ((b.kind === "solid" || b.kind === "jumpthru") && sx >= b.l - 20 && sx <= b.r + 20 && b.t >= sy - 10)
            if (!best || b.t < best.t) best = b;
        if (best) out.push(best.id);
    }
    return out;
}

function widest(edges, from) {  // maximin path: the route whose hardest jump is easiest
    const best = new Map(), prev = new Map();
    for (const s of from) best.set(s, Infinity);
    const q = [...from];
    // simple label-correcting
    while (q.length) {
        const a = q.shift();
        for (const [b, e] of edges.get(a) || []) {
            const w = Math.min(best.get(a), e.ride || e.slide ? Infinity : e.starts.size * STEP);
            if (w > (best.get(b) ?? -1)) { best.set(b, w); prev.set(b, a); q.push(b); }
        }
    }
    return { best, prev };
}

const out = { map: mapName, size: [W, H], roles: {} };
for (const role of ["holder", "chaser"]) {
    const { edges, finishFrom, wallNodes } = analyse(role);
    const starts = startNodes(role);
    const { best, prev } = widest(edges, starts);
    const reached = [...best.keys()];
    const allSurf = boxes.filter(b => b.kind === "solid" || b.kind === "jumpthru").map(b => b.id);
    const unreached = allSurf.filter(id => !best.has(id) && !byId.get(id).slope);
    // finish
    let finish = null;
    for (const [n, xs] of finishFrom) if (best.has(n)) {
        const w = Math.min(best.get(n), xs.size * STEP);
        if (!finish || w > finish.window) finish = { window: w, from: n };
    }
    const route = [];
    if (finish) {
        let n = finish.from;
        while (n !== undefined && !starts.includes(n)) {
            const p = prev.get(n);
            if (p === undefined) break;
            const e = edges.get(p).get(n);
            route.unshift({ from: nodeName(p, wallNodes), to: nodeName(n, wallNodes), fromY: Math.round(nodeY(p, wallNodes)),
                toY: Math.round(nodeY(n, wallNodes)),
                window: e.ride ? "ride" : e.slide ? "slide" : typeof p === "string" ? `${e.starts.size}/${2 * POLICIES.length} ways` : e.starts.size * STEP });
            n = p;
        }
    }
    // highest point you can get to
    let top = Infinity;
    for (const n of reached) top = Math.min(top, nodeY(n, wallNodes));
    // ways in per surface
    const waysIn = new Map();
    for (const [a, m] of edges) for (const [b, e] of m) if (typeof b === "number" && !e.ride) {
        if (!waysIn.has(b)) waysIn.set(b, new Set());
        waysIn.get(b).add(a);
    }
    out.roles[role] = {
        finish: finish ? { window: finish.window } : null,
        highest: Math.round(top),
        unreached: unreached.map(id => nodeName(id, wallNodes)),
        route,
        waysIn: Object.fromEntries([...waysIn].filter(([b]) => !byId.get(b).slope && !byId.get(b).fish)
            .map(([b, s]) => [nodeName(b, wallNodes), s.size])),
    };
}

if (asJson) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }
console.log(`${mapName}  ${W}x${H}`);
for (const [role, r] of Object.entries(out.roles)) {
    console.log(`\n== as ${role === "holder" ? "the crown holder" : "a chaser"} ==`);
    console.log(`highest spot reached: y ${r.highest}`);
    console.log(r.finish ? `FINISH reachable (last jump window ${r.finish.window}px)` : "finish NOT reachable");
    if (r.unreached.length) console.log(`can't stand on: ${r.unreached.join(", ")}`);
    if (r.route.length) {
        console.log("easiest route to the flag (window = px of standing spots that make the jump):");
        for (const s of r.route) console.log(`  y${String(s.fromY).padStart(5)} -> y${String(s.toY).padStart(5)}  ${String(s.window).padStart(5)}  ${s.from} -> ${s.to}`);
    }
}

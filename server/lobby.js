#!/usr/bin/env node
// Lobby server for online Tag (scripts/online.js is the game side).
//
// It only passes messages around: the host's browser runs the real game and the joiners' browsers
// send it their own player. The server never looks inside game messages.
//
//   node server/lobby.js                 listens on 127.0.0.1:8790 (PORT / BIND change that)
//   GAME_DIR=.. node server/lobby.js     also serves the game itself (http://localhost:8790/), so the
//                                        game and its lobby share one address (how it's deployed)
//   ORIGINS=https://a.example,...        pages on these sites may connect (localhost always may)
//   LAG_MS=100 node server/lobby.js      adds 100ms each way, to try the game with lag (JITTER_MS=150: up to 150ms more)
//
// Messages (JSON text):
//   client -> server  {t:"host", name}            make a lobby, you're its host (player 1)
//                     {t:"join", code, name}      join one (up to 8 players)
//                     {t:"slot", slot}            take another colour (1-8) if nobody has it
//                     {t:"lock", on}              (host) no colour changes while a round is on
//                     {t:"up", d}                 joiner -> host
//                     {t:"down", d, to?}          host -> one joiner (to = id) or all of them
//   server -> client  {t:"welcome", id, code, host}
//                     {t:"lobby", players:[{id, name, slot, host}]}
//                     {t:"up", from, d}  {t:"down", d}
//                     {t:"left", id}              (to the host) a joiner left
//                     {t:"error", msg}  {t:"closed", msg}
"use strict";
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = +process.env.PORT || 8790;
const BIND = process.env.BIND || "127.0.0.1";
const LAG_MS = +process.env.LAG_MS || 0;
const JITTER_MS = +process.env.JITTER_MS || 0;
const MAX_PLAYERS = 8;
const MAX_LOBBIES = 200;
const MAX_CONNS = 400;
const MAX_CONNS_PER_IP = 24;
const MAX_MSG = 64 * 1024;           // bytes; a host snapshot is a few KB
const RATE = 150, BURST = 300;       // messages per second per connection (the game sends ~30-60)
const LOG_LINES_PER_MIN = 600;        // debug log lines a player may print per minute
const IDLE_LOBBY_MS = 3 * 3600e3;    // lobbies with no game traffic for 3 hours are closed
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";  // no I or O
const ORIGINS = (process.env.ORIGINS || "https://squareszleaf.github.io").split(",").map(s => s.trim()).filter(Boolean);

function originOk(origin) {
    if (!origin) return false;
    if (ORIGINS.includes(origin)) return true;
    try {
        const u = new URL(origin);
        return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    } catch { return false; }
}

function cleanName(name) {
    const s = String(name || "").normalize("NFKC").replace(/[^\p{L}\p{N} _.-]/gu, "").replace(/\s+/g, " ").trim();
    return [...s].slice(0, 12).join("") || "Player";
}

const lobbies = new Map();   // code -> {code, host, members: Map(id -> conn), last}
const perIp = new Map();
let nextId = 1;

function newCode() {
    for (let tries = 0; tries < 1000; tries++) {
        let c = "";
        for (let i = 0; i < 4; i++) c += CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)];
        if (!lobbies.has(c)) return c;
    }
    return null;
}

function send(conn, msg) {
    if (conn.ws.readyState !== 1) return;
    const data = typeof msg === "string" ? msg : JSON.stringify(msg);
    if (!LAG_MS && !JITTER_MS) return conn.ws.send(data);
    // pretend lag: each message LAG_MS late, plus up to JITTER_MS more, still in order
    const at = Math.max(conn.lagUntil || 0, Date.now() + LAG_MS + Math.random() * JITTER_MS);
    conn.lagUntil = at;
    setTimeout(() => conn.ws.readyState === 1 && conn.ws.send(data), at - Date.now());
}

function lobbyList(lobby) {
    return [...lobby.members.values()].map(c => ({ id: c.id, name: c.name, slot: c.slot, host: c === lobby.host }));
}
function broadcastLobby(lobby) {
    const msg = JSON.stringify({ t: "lobby", code: lobby.code, players: lobbyList(lobby) });
    for (const c of lobby.members.values()) send(c, msg);
}

function closeLobby(lobby, msg) {
    lobbies.delete(lobby.code);
    for (const c of lobby.members.values()) {
        c.lobby = null;
        if (c !== lobby.host) { send(c, { t: "closed", msg }); c.ws.close(1000, "lobby closed"); }
    }
}

function leave(conn) {
    const lobby = conn.lobby;
    if (!lobby) return;
    conn.lobby = null;
    lobby.members.delete(conn.id);
    if (conn === lobby.host) return closeLobby(lobby, "Host left");
    send(lobby.host, { t: "left", id: conn.id });
    broadcastLobby(lobby);
}

function freeSlot(lobby) {
    const used = new Set([...lobby.members.values()].map(c => c.slot));
    for (let s = 1; s <= MAX_PLAYERS; s++) if (!used.has(s)) return s;
    return 0;
}

function onMessage(conn, raw) {
    // token bucket
    const now = Date.now();
    conn.tokens = Math.min(BURST, conn.tokens + (now - conn.at) * RATE / 1000);
    conn.at = now;
    if (conn.tokens < 1) { if (++conn.dropped > 2000) conn.ws.terminate(); return; }
    conn.tokens--;

    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object") return;
    const lobby = conn.lobby;

    switch (m.t) {
        case "host": {
            if (lobby) return;
            if (lobbies.size >= MAX_LOBBIES) return send(conn, { t: "error", msg: "Server is full, try later" });
            const code = newCode();
            if (!code) return send(conn, { t: "error", msg: "Server is full, try later" });
            conn.name = cleanName(m.name);
            conn.slot = 1;
            const l = { code, host: conn, members: new Map([[conn.id, conn]]), last: now };
            lobbies.set(code, l);
            conn.lobby = l;
            send(conn, { t: "welcome", id: conn.id, code, host: true });
            return broadcastLobby(l);
        }
        case "join": {
            if (lobby) return;
            const l = lobbies.get(String(m.code || "").toUpperCase().replace(/[^A-Z]/g, ""));
            if (!l) return send(conn, { t: "error", msg: "No lobby with that code" });
            const slot = freeSlot(l);
            if (!slot) return send(conn, { t: "error", msg: "Lobby full (8 players)" });
            conn.name = cleanName(m.name);
            conn.slot = slot;
            l.members.set(conn.id, conn);
            conn.lobby = l;
            send(conn, { t: "welcome", id: conn.id, code: l.code, host: false });
            return broadcastLobby(l);
        }
        case "slot": {
            const s = m.slot | 0;
            if (!lobby || lobby.locked || s < 1 || s > MAX_PLAYERS) return;
            if ([...lobby.members.values()].some(c => c.slot === s)) return;
            conn.slot = s;
            return broadcastLobby(lobby);
        }
        case "lock": {
            if (lobby && conn === lobby.host) lobby.locked = !!m.on;
            return;
        }
        case "up": {
            if (!lobby || conn === lobby.host) return;
            lobby.last = now;
            return send(lobby.host, JSON.stringify({ t: "up", from: conn.id, d: m.d }));
        }
        case "down": {
            if (!lobby || conn !== lobby.host) return;
            lobby.last = now;
            const data = JSON.stringify({ t: "down", d: m.d });
            if (m.to != null) { const c = lobby.members.get(m.to); if (c && c !== conn) send(c, data); }
            else for (const c of lobby.members.values()) if (c !== conn) send(c, data);
            return;
        }
        case "leave": return leave(conn);
        case "ping": {  // round-trip time, for the game's debug log
            if (typeof m.c === "number" && Number.isFinite(m.c)) send(conn, { t: "pong", c: m.c });
            return;
        }
        case "log": {
            // the game's debug log: printed, so `journalctl -u taggame-lobby` shows it (players in a lobby only, capped)
            if (!lobby || !Array.isArray(m.l)) return;
            if (now - conn.logFrom > 60000) { conn.logFrom = now; conn.logLines = 0; }
            const who = `[${lobby.code} p${conn.slot} ${conn.name}${conn === lobby.host ? " (host)" : ""}]`;
            for (const line of m.l.slice(0, 40)) {
                if (++conn.logLines > LOG_LINES_PER_MIN) return;
                console.log(who, String(line).slice(0, 400).replace(/[\u0000-\u001f\u007f]/g, " "));
            }
            return;
        }
    }
}

// ---------------------------------------------------------------- the game's files (GAME_DIR)
const GAME_DIR = process.env.GAME_DIR ? fs.realpathSync(process.env.GAME_DIR) : "";
const TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
    ".webm": "audio/webm", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".mp4": "video/mp4",
    ".wasm": "application/wasm", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
};
const SKIP_DIRS = new Set(["server", "tools", "node_modules"]);  // not part of the game
// TEST=1: also serve the online test page (server/test/, at /test/). Never set on the real server.
const TEST_DIR = process.env.TEST === "1" ? path.join(__dirname, "test") : "";

function serveFile(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { allow: "GET, HEAD" }); return res.end(); }
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { res.writeHead(400); return res.end(); }
    if (rel.endsWith("/")) rel += "index.html";
    const parts = rel.split("/").filter(Boolean);
    const ext = path.extname(rel).toLowerCase();
    if (TEST_DIR && rel === "/test") { res.writeHead(302, { location: "/test/" }); return res.end(); }
    if (!parts.length || parts.some(p => p.startsWith(".") || p.includes("\\") || p.includes("\0")) || SKIP_DIRS.has(parts[0]) || !TYPES[ext])
        return notFound(res);
    const testFile = TEST_DIR && parts[0] === "test";
    const root = testFile ? TEST_DIR : GAME_DIR;
    const file = testFile ? path.join(TEST_DIR, ...parts.slice(1)) : path.join(GAME_DIR, ...parts);
    fs.realpath(file, (err, real) => {
        if (err || !real.startsWith(root + path.sep)) return notFound(res);
        fs.stat(real, (err2, st) => {
            if (err2 || !st.isFile()) return notFound(res);
            const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
            const headers = {
                "content-type": TYPES[ext], "cache-control": "no-cache", etag,
                "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN",
            };
            if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); return res.end(); }
            headers["content-length"] = st.size;
            res.writeHead(200, headers);
            if (req.method === "HEAD") return res.end();
            fs.createReadStream(real).on("error", () => res.destroy()).pipe(res);
        });
    });
}
function notFound(res) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found\n"); }

const server = http.createServer((req, res) => {
    if (req.url === "/health") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("ok\n"); }
    if (GAME_DIR) return serveFile(req, res);
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Tag lobby server\n");
});
server.requestTimeout = 30000;
server.headersTimeout = 15000;

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG, perMessageDeflate: false });

function clientIp(req) {
    const direct = req.socket.remoteAddress || "";
    const local = direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
    const fwd = local && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return fwd || direct;
}

server.on("upgrade", (req, socket, head) => {
    const ip = clientIp(req);
    if (!originOk(req.headers.origin) || wss.clients.size >= MAX_CONNS || (perIp.get(ip) || 0) >= MAX_CONNS_PER_IP) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, ws => {
        perIp.set(ip, (perIp.get(ip) || 0) + 1);
        const conn = { id: nextId++, ws, ip, name: "Player", slot: 0, lobby: null, alive: true,
            tokens: BURST, at: Date.now(), dropped: 0, logFrom: 0, logLines: 0 };
        ws.on("pong", () => { conn.alive = true; });
        ws.on("message", (data, isBinary) => { if (!isBinary) onMessage(conn, data.toString()); });
        ws.on("close", () => {
            leave(conn);
            const n = (perIp.get(ip) || 1) - 1;
            if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
        });
        ws.on("error", () => {});
        ws._conn = conn;
    });
});

setInterval(() => {
    for (const ws of wss.clients) {
        const c = ws._conn;
        if (c && !c.alive) { ws.terminate(); continue; }
        if (c) c.alive = false;
        ws.ping();
    }
    const now = Date.now();
    for (const l of [...lobbies.values()]) if (now - l.last > IDLE_LOBBY_MS) {
        closeLobby(l, "Lobby closed (idle)");
        l.host.ws.close(1000, "idle");
    }
}, 15000).unref();

server.listen(PORT, BIND, () => console.log(`tag lobby listening on ${BIND}:${PORT}`
    + `${GAME_DIR ? `, serving ${GAME_DIR}` : ""}${LAG_MS || JITTER_MS ? ` (lag ${LAG_MS}ms + up to ${JITTER_MS}ms)` : ""}`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { wss.close(); server.close(); process.exit(0); });

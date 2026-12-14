# Tag lobby server

`lobby.js` is the online lobby: it hands out 4-letter codes and passes messages between the host's game and the joiners'.
It never looks inside game messages (the host's browser runs the real game). It also serves the game's files, so the game
and its lobby share one address: the game connects back to `/ws` on whatever host it was loaded from.

## Run it on your computer

```bash
cd server && npm install
GAME_DIR=.. node lobby.js
```

Then open http://localhost:8790/ (open it in a few windows to play against yourself). `LAG_MS=100` adds 100ms each
way to try the game with lag, and `JITTER_MS=150` up to 150ms more at random (messages stay in order). Pages from localhost may always connect; `ORIGINS=https://a.example,https://b.example`
lets other sites' pages connect too.

## Updating the online copy

After changing the game (or `lobby.js`), run:

```bash
TAG_SSH="ssh -p <port> -i <key> <user>@<host>" server/deploy.sh
```

It copies the game and the server to `/opt/taggame-lobby` and restarts the lobby, which ends any games in progress.

## How it's set up on the server (one time)

- User `taglobby` (system user, no shell). `/opt/taggame-lobby` (lobby.js, package files, `node_modules`, `game/`) is
  owned by root and only readable by it.
- `/etc/systemd/system/taggame-lobby.service`: runs `/usr/bin/node lobby.js` as `taglobby` in `/opt/taggame-lobby`, with
  `PORT=8790`, `BIND=127.0.0.1`, `GAME_DIR=/opt/taggame-lobby/game` and `ORIGINS=https://<the game's address>`, plus
  systemd sandboxing (`ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, no capabilities, `MemoryMax=512M`, …).
- It's a "proxy" game on the games site (`games-admin add-proxy "Tag (online)"` gave it its label). The `*.games` block
  in the Caddyfile has a route for that label, so only signed-in players reach it:

  ```
  @tag host <label>.games.<domain>
  handle @tag {
    forward_auth 127.0.0.1:8111 {
      uri /
    }
    request_header -Cookie
    reverse_proxy 127.0.0.1:8790
  }
  ```

- Logs: `journalctl -u taggame-lobby`. Health check: `curl 127.0.0.1:8790/health`.

## Debug log

Every player's game sends what it notices to the server, which prints it with the lobby code, slot and name:
`journalctl -u taggame-lobby --since "30 min ago" | grep ABCD` for lobby ABCD. It has the round start and the
countdown, every time the host moves someone (and which event did it), snapshot gaps, and every 5 seconds each
player's fps, ping, how far behind others are drawn and how many messages arrive. In the game, the ` key (or `?debug`
in the address) shows the same thing in the bottom left corner.

## Online tests

`server/test/` plays scripted online rounds by itself: a host and two joiners, each a copy of the game in a frame on
one page, through a lobby server on your computer. It checks that every screen agrees: the start, movement, tags
(including no tag-backs and tags at speed), every powerup, the teleporter, trampoline, fish, climb walls, gates, the
crown / points modes, and the end of a round. Most of it runs on `map_test`, a hidden map with every feature in its
own spot (built by `tools/make_test_map.py`).

```
cd server
TEST=1 GAME_DIR=.. node lobby.js                                  # no lag
TEST=1 GAME_DIR=.. LAG_MS=60 JITTER_MS=80 node lobby.js           # a normal connection
TEST=1 GAME_DIR=.. LAG_MS=150 JITTER_MS=200 node lobby.js         # bad school Wi-Fi
```

Then open http://localhost:8790/test/ (about 5 minutes). `?only=tags,fish` runs just those groups. A failed test
shows every screen's players and the debug log of all three games. The page drives the games at 60 frames a second
from timers, so it keeps running when the window is in the background. `TEST=1` is only for your computer: the real
server never serves `/test/`.

## Limits

8 players per lobby, 200 lobbies, 400 connections, 24 per IP address, 64KB messages, about 150 messages a second per
player. A lobby closes when its host leaves or after 3 hours without messages.

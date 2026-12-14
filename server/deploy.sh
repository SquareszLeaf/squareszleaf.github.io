#!/bin/sh
# Copies the game and the lobby server to the server and restarts the lobby.
# Run it from anywhere after changing the game, so the online copy matches. Restarting the lobby ends any
# games in progress, so do it when nobody's playing.
#
#   TAG_SSH="ssh -p <port> -i <key> <user>@<host>" server/deploy.sh
#
# The server needs passwordless sudo for that user, Node 18+, and the one-time setup in server/README.md.
set -eu
: "${TAG_SSH:?set TAG_SSH to the ssh command for the server, e.g. TAG_SSH=\"ssh -p 22 me@host\"}"
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# The game is everything the page loads; tools/, server/ and the editors stay behind.
COPYFILE_DISABLE=1 tar czf "$TMP/game.tgz" --exclude=.DS_Store --exclude=__pycache__ --exclude='._*' \
    index.html appmanifest.json data.json offline.json style.css sw.js icons images maps media scripts
COPYFILE_DISABLE=1 tar czf "$TMP/lobby.tgz" -C server lobby.js package.json package-lock.json
echo "game $(du -h "$TMP/game.tgz" | cut -f1), uploading..."

cat "$TMP/game.tgz" "$TMP/lobby.tgz" | $TAG_SSH 'set -e
S=$(mktemp -d); trap "rm -rf $S" EXIT
mkdir "$S/game" "$S/lobby"
# two gzip streams back to back: split them by reading the first archive, then the rest
python3 -c "
import sys, zlib
d = sys.stdin.buffer.read(); z = zlib.decompressobj(31); z.decompress(d)
n = len(d) - len(z.unused_data)
open(\"$S/game.tgz\", \"wb\").write(d[:n]); open(\"$S/lobby.tgz\", \"wb\").write(d[n:])"
tar xzf "$S/game.tgz" -C "$S/game" 2>/dev/null
tar xzf "$S/lobby.tgz" -C "$S/lobby" 2>/dev/null
find "$S" -name "._*" -delete
D=/opt/taggame-lobby
NEW_DEPS=1; cmp -s "$S/lobby/package-lock.json" $D/package-lock.json && [ -d $D/node_modules ] && NEW_DEPS=0
sudo install -o root -g root -m 0644 "$S/lobby/lobby.js" "$S/lobby/package.json" "$S/lobby/package-lock.json" $D/
[ $NEW_DEPS = 0 ] || (cd $D && sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
sudo rm -rf $D/game.new && sudo cp -r "$S/game" $D/game.new
sudo chown -R root:root $D/game.new
sudo find $D/game.new -type d -exec chmod 755 {} + && sudo find $D/game.new -type f -exec chmod 644 {} +
sudo rm -rf $D/game.old && { [ ! -d $D/game ] || sudo mv $D/game $D/game.old; } && sudo mv $D/game.new $D/game && sudo rm -rf $D/game.old
sudo systemctl restart taggame-lobby
sleep 1
systemctl is-active taggame-lobby >/dev/null && curl -fsS 127.0.0.1:8790/health >/dev/null && echo "deployed, lobby healthy"'

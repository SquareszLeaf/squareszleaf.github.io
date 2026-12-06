"""Local server for the sprite editor, the map editor and the game.

    python3 tools/editor_server.py          (opens the sprite editor)
    python3 tools/editor_server.py maps     (opens the map editor)

Sprite editor: http://localhost:5501/tools/sprite-editor.html
Map editor:    http://localhost:5501/tools/map-editor.html
Game:          http://localhost:5501/
Serves the repo folder with caching off, and lets the editors save back into the game files.
"""
import base64
import binascii
import http.server
import json
import os
import re
import sys
import threading
import webbrowser
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ARGS = [a for a in sys.argv[1:] if not a.isdigit()]
PORTS = [int(a) for a in sys.argv[1:] if a.isdigit()]
PORT = PORTS[0] if PORTS else 5501
PAGE = "tools/map-editor.html" if "maps" in ARGS else "tools/sprite-editor.html"
SAVE_PATH = re.compile(r"^images/[A-Za-z0-9_.-]+\.png$")
DATA_LOCK = threading.Lock()
# the server's own code: if it changes while the server runs (e.g. after a git pull), saving could
# do the wrong thing, so the editors are told to restart it instead
CODE = [os.path.abspath(__file__), os.path.abspath(map_tool.__file__)]
CODE_MTIMES = [os.path.getmtime(p) for p in CODE]
RESTART = ("the editor server is out of date (its code changed since it started). Restart it: "
           "click its terminal, press Ctrl+C, then run  python3 tools/editor_server.py maps  again")


def code_changed():
    return any(os.path.getmtime(p) != t for p, t in zip(CODE, CODE_MTIMES))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        url = urlparse(self.path)
        query = parse_qs(url.query)
        if url.path in ("/api/new-map", "/api/save-map", "/api/map-bg", "/api/asset", "/api/map-thumb"):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if code_changed():
                return self.reply(409, {"error": RESTART})
            try:
                with DATA_LOCK:
                    if url.path == "/api/new-map":
                        req = json.loads(body)
                        map_tool.new_map(req["name"], req.get("template", "map1"))
                    elif url.path == "/api/save-map":
                        map_tool.save_map(json.loads(body))
                    elif url.path == "/api/asset":
                        req = json.loads(body)
                        reqs = req["pieces"] if "pieces" in req else [req]  # many pictures in one go
                        map_tool.asset_many([(r, base64.b64decode(r.pop("png")) if r.get("png") else None)
                                             for r in reqs])
                    elif url.path == "/api/map-thumb":  # the map's picture on the EXTRA MAPS page
                        name = query.get("layout", [""])[0]
                        if not map_tool.NAME_RE.match(name) or not body.startswith(b"\x89PNG") or len(body) > 4_000_000:
                            raise ValueError("bad map picture")
                        with open(os.path.join(ROOT, "maps", name + ".png"), "wb") as f:
                            f.write(body)
                    else:
                        map_tool.set_background(query.get("layout", [""])[0], body)
            except (ValueError, KeyError, TypeError, binascii.Error) as e:
                return self.reply(400, {"error": str(e)})
            return self.reply(200, {"ok": True})
        if url.path != "/api/save-image":
            return self.send_error(404)
        path = query.get("path", [""])[0]
        if not SAVE_PATH.match(path) or not os.path.isfile(os.path.join(ROOT, path)):
            return self.send_error(400, "can only overwrite existing PNGs in images/")
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not body.startswith(b"\x89PNG"):
            return self.send_error(400, "not a PNG")
        with open(os.path.join(ROOT, path), "wb") as f:
            f.write(body)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://localhost:{PORT}/{PAGE}"
    print(f"Sprite editor: http://localhost:{PORT}/tools/sprite-editor.html\n"
          f"Map editor:    http://localhost:{PORT}/tools/map-editor.html\n"
          f"Game:          http://localhost:{PORT}/\nCtrl+C to stop.")
    threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass

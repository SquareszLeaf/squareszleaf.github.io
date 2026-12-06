"""Add the wall-jump wall: "climb_wall".

    python3 tools/add_climb_wall.py

A solid tiled wall: dark stone with etched scratch marks. Jump into its side and you stick to it,
slide down slowly, and can jump off it (scripts/mods.js section 11 does the sticking and jumping).
Draw it with the Climb tool in the map editor. Re-running redraws the picture and keeps the object.
"""
import copy
import math
import os
import random
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402

ROOT = map_tool.ROOT
TILE = 128
NAME = "climb_wall"


def draw_tile(path, s=4):
    """Dark stone with claw-like scratch marks gouged down it (like things slid down it before).
    Everything wraps around the tile's edges, so it repeats without seams."""
    n = TILE * s
    rng = random.Random(5)
    img = Image.new("RGBA", (n, n), (36, 40, 52, 255))
    d = ImageDraw.Draw(img)

    def wrapped(draw_fn):  # draw at every neighbouring tile offset so shapes crossing an edge come back on the other side
        for ox in (-n, 0, n):
            for oy in (-n, 0, n):
                draw_fn(ox, oy)

    def stone(v):  # one blue-grey stone colour, v lighter / darker
        return (36 + v, 40 + v, 52 + v, 255)

    # mottled stone: soft blotches, a few faint cracks, then fine grit
    for _ in range(60):
        x, y, r, v = rng.uniform(0, n), rng.uniform(0, n), rng.uniform(6, 18) * s, rng.randint(-9, 7)
        wrapped(lambda ox, oy: d.ellipse([x + ox - r, y + oy - r * 0.6, x + ox + r, y + oy + r * 0.6], fill=stone(v)))
    for _ in range(3):
        pts, x, y = [], rng.uniform(0, n), rng.uniform(0, n)
        for _ in range(6):
            pts.append((x, y))
            x += rng.uniform(4, 10) * s
            y += rng.uniform(-4, 4) * s
        wrapped(lambda ox, oy: d.line([(px + ox, py + oy) for px, py in pts], fill=stone(-16), width=s))
    for _ in range(1400):
        x, y, v = rng.uniform(0, n), rng.uniform(0, n), rng.randint(-12, 12)
        wrapped(lambda ox, oy: d.rectangle([x + ox, y + oy, x + ox + s, y + oy + s], fill=stone(v)))

    # a gouge: a slightly curved cut, widest in the middle and pointed at both ends,
    # dark inside with a thin light lip on one side (like it's carved into the rock)
    def gouge(x0, y0, length, slant, bow, width):
        steps = 24
        def along(t, side):
            w = width * math.sin(math.pi * t) ** 0.7 / 2
            return (x0 + slant * t + bow * math.sin(math.pi * t) + side * w, y0 + length * t)
        cut = [along(i / steps, -1) for i in range(steps + 1)] + [along(i / steps, 1) for i in range(steps, -1, -1)]
        lip = [(x + width * 0.35, y + s) for x, y in [along(i / steps, 1) for i in range(steps + 1)]]
        def draw(ox, oy):
            d.line([(x + ox, y + oy) for x, y in lip], fill=(104, 112, 130, 255), width=max(1, s))
            d.polygon([(x + ox, y + oy) for x, y in cut], fill=(14, 15, 22, 255))
        wrapped(draw)

    for k in range(3):  # claw marks: 3 or 4 gouges side by side
        cx, cy = (0.08 + k * 0.33 + rng.uniform(-0.04, 0.04)) * n, rng.uniform(0, n)
        length, slant, bow = rng.uniform(0.45, 0.7) * n, rng.uniform(-0.06, 0.06) * n, rng.uniform(-0.03, 0.03) * n
        for j in range(rng.choice((3, 4))):
            gouge(cx + j * 5.5 * s, cy + j * rng.uniform(-2, 6) * s, length * rng.uniform(0.75, 1.0), slant, bow,
                  rng.uniform(2.6, 3.6) * s)
    for _ in range(5):  # small stray scratches
        gouge(rng.uniform(0, n), rng.uniform(0, n), rng.uniform(0.1, 0.22) * n, rng.uniform(-0.04, 0.04) * n, 0, 1.4 * s)
    img.resize((TILE, TILE), Image.LANCZOS).save(os.path.join(ROOT, path))


def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    ids = map_tool.Ids(p)
    path = f"images/{NAME}.png"
    draw_tile(path)
    ti = map_tool.type_index(p, NAME)
    t = p[3][ti] if ti >= 0 else map_tool.clone_type(p, ids, "platformup_map1", NAME)  # a tiled background
    t[6] = [path, os.path.getsize(os.path.join(ROOT, path)), 0, 0, TILE, TILE, False]
    if not any(b[0] == "Solid" for b in t[8]):
        b = copy.deepcopy(p[3][map_tool.type_index(p, "platform_map1")][8][0])
        b[2] = ids.sid()
        t[8] = [b]
        t[4] = 1  # behaviour count
    map_tool.fix_instances(p)
    map_tool.dump(raw)
    print(NAME, "ready")


if __name__ == "__main__":
    main()

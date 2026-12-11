"""Add the gate objects: walls only some players can go through.

    python3 tools/add_gates.py

  gate_chaser  - only the chasers get through (whoever is "it"; in crown mode, everyone without the crown)
  gate_runner  - only the runners get through (everyone not "it"; in crown mode, the crown holder)
  gate_crown   - only whoever is "it" gets through, in any mode (in crown mode: the crown holder).
                 The tower map's finish room is behind these.

All are striped, see-through tiled walls with a Solid behaviour. Each has a solid tag
("chaserpass" / "runnerpass" / "crownpass"); scripts/mods.js (section 10) tells every player which tag to ignore.
Draw them with the Gate tool in the map editor. Re-running redraws the pictures and keeps the objects.
"""
import copy
import os
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402

ROOT = map_tool.ROOT
TILE = 64
GATES = {
    # name: (fill colour, stripe colour)
    "gate_chaser": ((255, 90, 60, 110), (255, 130, 90, 235)),
    "gate_runner": ((40, 210, 200, 110), (90, 245, 235, 235)),
    "gate_crown": ((255, 190, 30, 120), (255, 225, 90, 240)),
}


def draw_tile(fill, stripe, path, s=4):
    """A see-through tile with diagonal stripes that lines up with itself when repeated."""
    n = TILE * s
    img = Image.new("RGBA", (n, n), fill)
    d = ImageDraw.Draw(img)
    period, width = n // 2, n // 8
    for k in range(-2, 4):  # stripes going up-right, every half tile
        x = k * period
        d.polygon([(x, n), (x + width, n), (x + width + n, 0), (x + n, 0)], fill=stripe)
    img.resize((TILE, TILE), Image.LANCZOS).save(os.path.join(ROOT, path))


def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    ids = map_tool.Ids(p)
    solid = p[3][map_tool.type_index(p, "platform_map1")][8][0]  # ['Solid', ...]
    for name, (fill, stripe) in GATES.items():
        path = f"images/{name}.png"
        draw_tile(fill, stripe, path)
        ti = map_tool.type_index(p, name)
        t = p[3][ti] if ti >= 0 else map_tool.clone_type(p, ids, "platformup_map1", name)  # a tiled background
        t[6] = [path, os.path.getsize(os.path.join(ROOT, path)), 0, 0, TILE, TILE, False]
        if not any(b[0] == "Solid" for b in t[8]):
            b = copy.deepcopy(solid)
            b[2] = ids.sid()
            t[8] = [b]
            t[4] = 1  # behaviour count
    map_tool.fix_instances(p)
    map_tool.dump(raw)
    print("gates ready:", ", ".join(GATES))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Builds map_test: every feature of the game in its own station along one long floor, for testing
(online mode especially: server/test/). Re-runnable: it rebuilds the level each time.

    python3 tools/make_test_map.py

It's hidden from the EXTRA MAPS page. Online, the test page (server/test/) starts it; in local play,
open the game with ?testmap=map_test and pick any map.

Stations (x ranges, floor top at FY; the test scenarios use these numbers via maps/map_test.json "stations"):
  runway 200-2400 | slope 2500-3700 | jump-through ladder 3900-4600 | trampoline 4700-5000
  climb-wall shaft 5200-5600 | gates 5900-6900 (chaser, runner, crown) | teleporter 7100-7800
  fish 8000-9700 (loop, pingpong, ferry) | powerup spots on the runway
"""
import copy
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool as mt  # noqa: E402

NAME = "map_test"
W, H = 10000, 2400
FY = H - 300  # top of the floor

# objects copied from other maps (their settings, sizes changed)
SOURCES = {
    "map_tower": ["climb_wall", "gate_crown", "gate_chaser", "spawner_items", "batut", "naklon", "fish"],
    "map_construction": ["gate_runner"],
}
# per-player objects new_map doesn't bring over (players 5-8 came later: tools/add_players.py)
EXTRA_PLAYER_TYPES = {f"step_part{i}" for i in range(5, 9)} | {f"shield{i}" for i in range(5, 9)} | \
    {"purple_skin", "orange_skin", "pink_skin", "cyan_skin"}


def rot(x, y, a):
    return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)


def main():
    raw = mt.load()
    p = mt.proj(raw)
    if not mt.layout(p, NAME):
        mt.new_map(NAME)
        raw = mt.load()
        p = mt.proj(raw)
    ids = mt.Ids(p)
    L = mt.layout(p, NAME)
    layers = {l[0]: l for l in L[9]}
    tname = lambda inst: p[3][inst[1]][0]

    templates = {}
    for src, names in SOURCES.items():
        for layer in mt.layout(p, src)[9]:
            for inst in layer[14]:
                if tname(inst) in names and tname(inst) not in templates:
                    templates[tname(inst)] = (layer[0], inst)
    tower = {l[0]: l for l in mt.layout(p, "map_tower")[9]}

    def make(type_name, x, y, w, h, angle=0.0, layer=None, like=None):
        """A copy of `like` (or the template for that type) at x,y with this size."""
        if like is None:
            lname, like = templates[type_name]
        else:
            lname = layer
        inst = copy.deepcopy(like)
        inst[1] = mt.type_index(p, type_name)
        inst[2] = ids.uid()
        inst[0][0], inst[0][1], inst[0][3], inst[0][4], inst[0][6] = x, y, w, h, angle
        return (layer or lname), inst

    # start from what new_map made: keep the game's own objects, drop the level
    level = {f"platform_{NAME}", f"platformup_{NAME}", f"platform_{NAME}_op"} | set(templates)
    out = {n: [i for i in layers[n][14] if tname(i) not in level] for n in mt.WORLD_LAYERS if n in layers}
    for n in out:
        for i in out[n]:
            if tname(i) == f"{NAME}_bg":  # (reaching well above the top: the camera can see up there)
                i[0][1], i[0][3], i[0][4] = -1500, W, H + 1500
    have = {tname(i) for n in out for i in out[n]}
    for n in ("game", "game2"):
        for i in tower[n][14]:
            if tname(i) in EXTRA_PLAYER_TYPES and tname(i) not in have:
                c = copy.deepcopy(i)
                c[2] = ids.uid()
                out[n].append(c)

    ground_like = next(i for i in tower["game2"][14] if tname(i) == "platform_map_tower")
    top_like = next(i for i in tower["game2"][14] if tname(i) == "platformup_map_tower")
    op_like = next(i for i in tower["game2"][14] if tname(i) == "platform_map_tower_op")

    def add(layer_inst):
        layer, inst = layer_inst
        out[layer].append(inst)
        return inst

    def block(x, y, w, h, angle=0.0, grass=True):
        """solid ground, centred on x,y (with the grass strip along its top when it's flat)"""
        add(make(f"platform_{NAME}", x, y, w, h, angle, "game2", ground_like))
        if grass and angle == 0:
            g = make(f"platformup_{NAME}", x - w / 2, y - h / 2, w, 22, 0, "game2", top_like)
            add(g)
        if 0.03 <= abs(angle) <= 1.3:  # the game's invisible slope marker, like the map editor adds
            sx, sy = rot(0, -(h / 2 + 15), angle)
            add(make("naklon", x + sx, y + sy, w, 35, angle, "game"))

    def oneway(x, y, w):
        add(make(f"platform_{NAME}_op", x, y, w, 33, 0, "game2", op_like))

    # floor, walls
    block(W / 2, FY + 150, W, 300)
    block(30, H / 2, 60, H * 2, grass=False)
    block(W - 30, H / 2, 60, H * 2, grass=False)

    # 2. slope: up 400 x 200, a 400 wide top, down again
    rise, run = 200, 400
    a = math.atan2(rise, run)
    ln = math.hypot(rise, run)
    # each slope's top surface runs exactly from the floor to the top's corner (nothing sticking up to trip on)
    for mx, ang in ((2500 + run / 2, -a), (3300 + run / 2, a)):
        block(mx - 20 * math.sin(ang), FY - rise / 2 + 20 * math.cos(ang), ln, 40, ang, grass=False)
    block(3100, FY - rise / 2, 400, rise)

    # 3. jump-through ladder
    for k, (x, y) in enumerate([(4050, FY - 170), (4350, FY - 340), (4050, FY - 510), (4350, FY - 680)]):
        oneway(x, y, 260)

    # 4. trampoline
    add(make("batut", 4850, FY, 108, 56))

    # 5. climb-wall shaft (two facing walls), a ledge at the top to land on
    add(make("climb_wall", 5250, FY - 460, 30, 900))
    add(make("climb_wall", 5550, FY - 460, 30, 900))
    oneway(5700, FY - 930, 260)

    # 6. gates, floor to well above a jump
    for x, g in [(6100, "gate_chaser"), (6400, "gate_runner"), (6700, "gate_crown")]:
        add(make(g, x, FY - 600, 30, 1200))

    # 8. fish: loop (a square), pingpong, ferry
    fish_like = templates["fish"][1]
    fish = []
    for x, mode, path, extra in [
        (8100, "loop", [[8100, FY - 150], [8400, FY - 150], [8400, FY - 450], [8100, FY - 450]], {}),
        (8650, "pingpong", [[8650, FY - 150], [9000, FY - 150]], {"pause": 0.4}),
        (9250, "ferry", [[9250, FY - 150], [9550, FY - 500]], {"pause": 0.3, "getOff": True}),
    ]:
        inst = add(make("fish", path[0][0], path[0][1], 160, 40, 0, "game2", fish_like))
        fish.append({"uid": inst[2], "path": path, "speed": 200, "mode": mode, "flip": False, **extra})

    # powerup spots on the runway (the game drops items on these)
    for x in (600, 1200, 1800, 2300):
        add(make("spawner_items", x, FY - 40, 50, 50))

    stations = {
        "floorY": FY, "runway": [200, 2400], "slope": [2500, 3700], "ladder": [3900, 4600],
        "trampoline": 4850, "shaft": [5250, 5550], "ledge": 5700,
        "gates": {"chaser": 6100, "runner": 6400, "crown": 6700},
        "teleport": {"a": [7200, FY - 50], "b": [7700, FY - 50]},
        "fish": {f["mode"]: f["uid"] for f in fish},
    }
    extras = {
        "title": "TEST",
        "hidden": True,
        "starts": [[400 + 150 * i, FY - 100] for i in range(4)],
        "teleports": [stations["teleport"]],
        "fish": fish,
    }
    mt.save_map({"layout": NAME, "layers": out, "width": W, "height": H, "extras": extras})
    # the stations go in the map's extras too (save_extras keeps only what the game reads, so add them after)
    path = os.path.join(mt.MAPS_DIR, NAME + ".json")
    import json
    d = json.load(open(path))
    d["stations"] = stations
    json.dump(d, open(path, "w"), indent=1)
    print(f"{NAME}: {sum(len(v) for v in out.values())} objects, {W}x{H}")


if __name__ == "__main__":
    main()

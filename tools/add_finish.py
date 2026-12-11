"""Add the finish flag: "finish_flag".

    python3 tools/add_finish.py

A gold flag on a pole with a crown on top. It isn't solid. A map with a finish flag on it is a
crown race (scripts/mods.js section 9): it always plays in crown mode, and the crown holder
touching the flag wins the round on the spot. Put it behind gate_crown walls so only the crown
holder can reach it (the tower map does). Place it with the Decor tool in the map editor.
Re-running redraws the picture and keeps the object.
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402

ROOT = map_tool.ROOT
NAME = "finish_flag"
SIZE = (200, 300)  # drawn size; the origin is the bottom of the pole


def draw(path, s=4):
    w, h = SIZE[0] * s, SIZE[1] * s
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    gold, light, dark = (255, 200, 40, 255), (255, 236, 140, 255), (190, 120, 10, 255)
    px = 40 * s  # the pole
    # soft glow behind the flag
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([10 * s, 20 * s, 195 * s, 170 * s], fill=(255, 210, 60, 110))
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(14 * s)))
    # pole with a base
    d.rounded_rectangle([px - 5 * s, 55 * s, px + 5 * s, h - 12 * s], radius=4 * s, fill=(235, 235, 245, 255))
    d.rectangle([px - 2 * s, 55 * s, px, h - 14 * s], fill=(255, 255, 255, 255))
    d.rounded_rectangle([px - 26 * s, h - 18 * s, px + 26 * s, h], radius=5 * s, fill=dark)
    d.rounded_rectangle([px - 22 * s, h - 18 * s, px + 22 * s, h - 8 * s], radius=4 * s, fill=gold)
    # waving flag: a wavy banner from the pole, checkered like a finish line
    def edge(t, top):  # point along the flag's top/bottom edge, t = 0..1 from the pole
        import math
        x = px + 5 * s + t * 145 * s
        y = (62 if top else 142) * s + math.sin(t * math.pi * 2) * 9 * s
        return (x, y)
    steps = 24
    cols, rows = 6, 4
    for ci in range(cols):
        for ri in range(rows):
            t0, t1 = ci / cols, (ci + 1) / cols
            quad = []
            for t in (t0, t1):
                a, b = edge(t, True), edge(t, False)
                quad.append((a[0], a[1] + (b[1] - a[1]) * ri / rows))
            for t in (t1, t0):
                a, b = edge(t, True), edge(t, False)
                quad.append((a[0], a[1] + (b[1] - a[1]) * (ri + 1) / rows))
            d.polygon(quad, fill=gold if (ci + ri) % 2 == 0 else (40, 30, 20, 255))
    outline = [edge(i / steps, True) for i in range(steps + 1)] + [edge(i / steps, False) for i in range(steps, -1, -1)]
    d.line(outline + [outline[0]], fill=dark, width=3 * s)
    # crown on top of the pole
    cx, cy = px, 40 * s
    crown = [(cx - 26 * s, cy + 14 * s), (cx - 30 * s, cy - 16 * s), (cx - 13 * s, cy - 2 * s), (cx, cy - 24 * s),
             (cx + 13 * s, cy - 2 * s), (cx + 30 * s, cy - 16 * s), (cx + 26 * s, cy + 14 * s)]
    d.polygon(crown, fill=gold, outline=dark)
    d.line(crown + [crown[0]], fill=dark, width=3 * s)
    d.rectangle([cx - 26 * s, cy + 6 * s, cx + 26 * s, cy + 14 * s], fill=light)
    for gx in (-14, 0, 14):
        d.ellipse([cx + (gx - 4) * s, cy + 6 * s, cx + (gx + 4) * s, cy + 14 * s], fill=(220, 40, 60, 255))
    img.resize(SIZE, Image.LANCZOS).save(os.path.join(ROOT, path))


def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    ids = map_tool.Ids(p)
    path = f"images/{NAME}.png"
    draw(path)
    ox, oy = 40 / SIZE[0], 1.0  # origin: bottom of the pole
    ti = map_tool.type_index(p, NAME)
    if ti < 0:
        map_tool.sprite_type_with_image(p, ids, "naklon", NAME, path, *SIZE, ox=ox, oy=oy)
    else:
        p[3][ti][7][0][7] = [map_tool.frame_entry(path, *SIZE, ox, oy)]
    map_tool.fix_instances(p)
    map_tool.dump(raw)
    print("finish flag ready")


if __name__ == "__main__":
    main()

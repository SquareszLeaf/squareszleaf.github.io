"""Add the EXTRA MAPS button to the "choose map" screen.

    python3 tools/add_extra_maps.py

Draws images/extra_maps_btn.png in the GAME SETTINGS button's style and puts the two buttons
side by side under the islands. Tapping it plays the click sound (a copy of the GAME SETTINGS
tap event, with only its sound kept); scripts/mods.js (section 13) spots that sound's action
SID and opens the Extra maps page, which lists every map that isn't one of the 4 islands.
The button gets the same hover tint as GAME SETTINGS. Safe to re-run.
"""
import copy
import os
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402
from add_game_modes import frame_image, resid, walk, entry  # noqa: E402

ROOT = map_tool.ROOT
FONT = "/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf"
NAME = "extra_maps_btn"
TAP_SID = 418230571906330        # the button's "play click" action (scripts/mods.js looks for it)
SETTINGS_TAP = 242784200507461   # GAME SETTINGS: tap -> show settings layer, click sound
SETTINGS_HOVER = (464991330298476, 268094744900232)  # mouse over / not over -> tint
Y = 3483                         # the GAME SETTINGS button's row
X = (1700, 2140)                 # GAME SETTINGS, EXTRA MAPS


def button(p, path):
    """The GAME SETTINGS button with "EXTRA MAPS" written on it (same white frame, blue, text size)."""
    S = 4
    img = frame_image(p, "settings_btn").convert("RGBA")
    w, h = img.size
    blue = img.getpixel((15, 15))
    img = img.resize((w * S, h * S), Image.LANCZOS)
    d = ImageDraw.Draw(img)
    d.rectangle([11 * S, 11 * S, (w - 11) * S - 1, (h - 11) * S - 1], fill=blue)
    s = "EXTRA MAPS"
    f = ImageFont.truetype(FONT, 100 * S)
    top, bottom = f.getbbox(s, anchor="ms")[1::2]
    size = int(100 * S * 43 * S / (bottom - top))  # capitals 43 tall, like GAME SETTINGS
    f = ImageFont.truetype(FONT, size)
    stroke = S
    while f.getlength(s) + 2 * stroke > 330 * S:
        size -= S
        f = ImageFont.truetype(FONT, size)
    d.text((w * S / 2, 78 * S), s, font=f, fill=(255, 255, 255, 255), anchor="ms",
           stroke_width=stroke, stroke_fill=(255, 255, 255, 255))
    img.resize((w, h), Image.LANCZOS).save(os.path.join(ROOT, path))
    return path


def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    ids = map_tool.Ids(p)
    names = [t[0] for t in p[3]]

    path = button(p, "images/extra_maps_btn.png")
    if NAME not in names:
        map_tool.clone_type(p, ids, "settings_btn", NAME)
        names.append(NAME)
    t = p[3][names.index(NAME)]
    t[7] = t[7][:1]
    t[7][0][7] = [entry(path)]
    ti = names.index(NAME)

    # the button, next to GAME SETTINGS
    ls = map_tool.layout(p, "level_select")
    layer = next(l for l in ls[9] if any(names[i[1]] == "settings_btn" for i in l[14]))
    settings = next(i for i in layer[14] if names[i[1]] == "settings_btn")
    btn = next((i for i in layer[14] if i[1] == ti), None)
    if not btn:
        btn = copy.deepcopy(settings)
        btn[1], btn[2] = ti, ids.uid()
        layer[14].insert(layer[14].index(settings) + 1, btn)
    settings[0][0], settings[0][1] = X[0], Y
    btn[0][0], btn[0][1] = X[1], Y

    # events: copies of GAME SETTINGS' tap (click sound only) and hover tint
    sheet = next(s for s in p[6] if s[0] == "level_select_logic")

    def strip(evs):  # re-running replaces them
        evs[:] = [e for e in evs if not (e[0] == 0 and e[6] and any(c[-1] == [[4, ti]] for c in e[6]))]
        for e in evs:
            if e[0] in (0, 3) and len(e) > 8 and isinstance(e[8], list):
                strip(e[8])
    strip(sheet[1])
    found = {e[4]: e for e in walk(sheet[1]) if e[0] == 0}

    def parent_of(target, evs):
        for e in evs:
            if e is target:
                return evs
            if e[0] in (0, 3) and len(e) > 8 and isinstance(e[8], list):
                r = parent_of(target, e[8])
                if r is not None:
                    return r

    tap = copy.deepcopy(found[SETTINGS_TAP])
    tap[6][0][-1] = [[4, ti]]
    # only while the settings window is shut (it covers the button), like the hover events
    tap[6] = tap[6][:1] + [copy.deepcopy(c) for c in found[SETTINGS_HOVER[0]][6] if c[0] == -1]
    tap[7] =[a for a in tap[7] if a[0] == names.index("Audio")]  # just the click sound
    if len(tap) > 8 and isinstance(tap[8], list):
        tap[8] = [s for s in tap[8] if s[0] != 0]
    resid(tap, ids)
    tap[7][0][3] = TAP_SID
    top = sheet[1]
    top.insert(top.index(found[SETTINGS_TAP]) + 1, tap)
    for sid in SETTINGS_HOVER:
        e = copy.deepcopy(found[sid])
        e[6][0][-1] = [[4, ti]]
        for a in e[7]:
            a[0] = ti
        resid(e, ids)
        sibs = parent_of(found[sid], top)
        sibs.insert(sibs.index(found[sid]) + 1, e)

    map_tool.dump(raw)
    print("added", NAME, "at", X[1], Y)


if __name__ == "__main__":
    main()

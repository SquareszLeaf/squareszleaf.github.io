"""Add the game-mode settings (crown mode, points, no tagbacks, random map, 5 minute games) to data.json.

    python3 tools/add_game_modes.py

Draws the new pictures, then:
  - "choose map" screen: a taller settings window with 4 new rows (MODE: NORMAL/CROWN,
    POINTS: ON/OFF, TAGBACKS: ON/OFF, MAP: SAME/RANDOM), their tap events and 4 new global variables
    (gm_crown, gm_points, gm_notagback, gm_random). Like BUFFS and TIME, they're kept until the page is
    reloaded, so RESTART on the game-over screen keeps them. MAP: RANDOM makes RESTART pick another map.
  - a 4th TIME button, 300 (5 minutes). The game has no 300 in its compiled expressions, so its tap
    event sets 180 and scripts/mods.js swaps in 300 (TIME_300_SID); mods.js also lights the button.
  - the "it" arrow gets a 2nd picture (a crown), the game-over "LOSE" label a 2nd one ("WIN")
  - every map gets a "points_text" (the points timers) and a "tagback_ring" object
  - the tag events lose their "target has no shield" check: scripts/mods.js decides who can
    be tagged now (it depends on the mode)
The rules themselves live in scripts/mods.js (section 9). Safe to re-run.
"""
import copy
import json
import math
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import map_tool  # noqa: E402

ROOT = map_tool.ROOT
FONT = "/System/Library/Fonts/Supplemental/DIN Condensed Bold.ttf"
WHITE, GREY = (255, 255, 255, 255), (137, 137, 137, 255)

# global variables (SIDs are fixed so scripts/mods.js can find them)
VARS = {"gm_crown": 418230571906311, "gm_points": 418230571906312, "gm_notagback": 418230571906313,
        "gm_random": 418230571906314}
TIME_300_SID = 418230571906320  # the "timeset = 300" action (scripts/mods.js looks for it)
TIME_180_TAP = 905318471125181  # the game's "tap 180 -> timeset = 180" event, copied for 300
TIME_SHOW = (569134187895074, 855677093348457, 132424944005158)  # timeset = 60/120/180 -> light that button
VAR_PROP_NAME = 159  # script name slot; reuses "buffs" (only matters to project scripts, and there are none)


# ------------------------------------------------------------------ pictures
def font(size):
    return ImageFont.truetype(FONT, size)


def text(d, xy, s, size, fill, anchor="mm", stroke=0, stroke_fill=None):
    # the game's settings font is chunky and rounded: fatten DIN with a same-colour stroke
    d.text(xy, s, font=font(size), fill=fill, anchor=anchor,
           stroke_width=stroke or max(2, size // 22), stroke_fill=stroke_fill or fill)


def fit_size(s, max_w, start):
    size = start
    while size > 10 and font(size).getlength(s) + 2 * max(2, size // 22) > max_w:
        size -= 2
    return size


def button(path, label, color):
    """Same look as the ON/OFF buttons: 231x156, rounded outline, centred word."""
    S = 3
    img = Image.new("RGBA", (231 * S, 156 * S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([7 * S, 7 * S, 224 * S, 149 * S], radius=30 * S, outline=color, width=11 * S)
    size = fit_size(label, 200 * S, 110 * S)
    text(d, (115.5 * S, 84 * S), label, size, color)
    img.resize((231, 156), Image.LANCZOS).save(os.path.join(ROOT, path))
    return path


def timer_button(p, path, s, color):
    """A TIME button like 60/120/180: the 180 button's outline, with s in the same size of digits."""
    S = 4
    img = frame_image(p, "set_timer3").convert("RGBA").resize((231 * S, 156 * S), Image.LANCZOS)
    ImageDraw.Draw(img).rounded_rectangle([13 * S, 13 * S, 217 * S, 142 * S], radius=18 * S, fill=(0, 0, 0, 0))
    out = Image.new("RGBA", img.size, color)
    out.putalpha(img.getchannel("A"))  # just the outline, in this colour
    f = font(100 * S)
    top, bottom = f.getbbox(s, anchor="ms")[1::2]
    f = font(int(100 * S * 96 * S / (bottom - top)))  # digits 96 tall, like the game's
    ImageDraw.Draw(out).text((115.5 * S, 125 * S), s, font=f, fill=color, anchor="ms", stroke_width=3 * S, stroke_fill=color)
    out.resize((231, 156), Image.LANCZOS).save(os.path.join(ROOT, path))
    return path


def label(path, s):
    """A row title like BUFFS / TIME (white, 76 tall when shown)."""
    S = 2
    size = 86 * S  # capitals as tall as the BUFFS / TIME titles
    w = int(font(size).getlength(s)) + 12 * S
    img = Image.new("RGBA", (w, 76 * S), (0, 0, 0, 0))
    text(ImageDraw.Draw(img), (6 * S, 41 * S), s, size, WHITE, anchor="lm")
    img = img.resize((w // S, 76), Image.LANCZOS)
    img.save(os.path.join(ROOT, path))
    return path, img.width


def frame_image(p, name, k=0):
    """One frame of an existing object, cut out of its sprite sheet."""
    f = p[3][map_tool.type_index(p, name)][7][0][7][k]
    src, _, x, y, w, h, rotated = f[:7]
    sheet = Image.open(os.path.join(ROOT, src)).convert("RGBA")
    if rotated:
        return sheet.crop((x, y, x + h, y + w)).rotate(90, expand=True)
    return sheet.crop((x, y, x + w, y + h))


# the original settings window (the SETTINGS title, then the pink box from row 138 down), straight
# from its sprite sheet, since the settings_window object itself now shows the taller copy
WINDOW_SRC = ("images/shared-0-sheet10.png", 1, 1, 732, 710)


def tall_window(path, height):
    """The settings window, made taller by repeating a plain row of the pink box."""
    src, x, y, w, h = WINDOW_SRC
    win = Image.open(os.path.join(ROOT, src)).convert("RGBA").crop((x, y, x + h, y + w)).rotate(90, expand=True)
    top, bottom = 300, 110  # keep the title, the box's top and its bottom corners as they are
    out = Image.new("RGBA", (w, height), (0, 0, 0, 0))
    out.paste(win.crop((0, 0, w, top)), (0, 0))
    out.paste(win.crop((0, 400, w, 401)).resize((w, height - top - bottom)), (0, top))
    out.paste(win.crop((0, h - bottom, w, h)), (0, height - bottom))
    out.save(os.path.join(ROOT, path))
    return path


def crown(path):
    """Shown over whoever holds the crown, instead of the "it" arrow (same 256x196 box)."""
    S = 3
    W, H = 256, 196
    img = Image.new("RGBA", (W * S, H * S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    base_y, top_y = 170, 40
    pts = [(28, base_y), (28, 70), (78, 112), (128, top_y), (178, 112), (228, 70), (228, base_y)]
    pts = [(x * S, y * S) for x, y in pts]
    d.polygon(pts, fill=(255, 200, 40, 255), outline=(120, 70, 0, 255), width=7 * S)
    d.rounded_rectangle([22 * S, 140 * S, 234 * S, 178 * S], radius=10 * S, fill=(255, 175, 25, 255),
                        outline=(120, 70, 0, 255), width=7 * S)
    for x, y, r, c in [(28, 62, 15, (255, 225, 90)), (128, 32, 17, (255, 225, 90)), (228, 62, 15, (255, 225, 90)),
                       (78, 159, 11, (230, 60, 90)), (128, 159, 12, (70, 160, 255)), (178, 159, 11, (60, 200, 110))]:
        d.ellipse([(x - r) * S, (y - r) * S, (x + r) * S, (y + r) * S], fill=c + (255,),
                  outline=(120, 70, 0, 255), width=5 * S)
    d.polygon([(70 * S, 128 * S), (92 * S, 118 * S), (80 * S, 135 * S)], fill=(255, 240, 170, 255))  # shine
    img.resize((W, H), Image.LANCZOS).save(os.path.join(ROOT, path))
    return path


def win_label(p, path):
    """The game-over "LOSE" label (word + pointer), with WIN instead of LOSE."""
    lose = frame_image(p, "win_lose_counter")
    w, h = lose.size
    alpha = lose.getchannel("A")
    rows = [y for y in range(h) if any(alpha.getpixel((x, y)) > 40 for x in range(w))]
    gap = next(y for y in range(rows[0], h) if y not in set(rows))  # where the word ends
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    out.paste(lose.crop((0, gap, w, h)), (0, gap))
    S = 3
    word = Image.new("RGBA", (w * S, gap * S), (0, 0, 0, 0))
    size = fit_size("WIN", (w - 20) * S, int(gap * 1.0) * S)
    text(ImageDraw.Draw(word), (w * S / 2, gap * S / 2 + 6 * S), "WIN", size, WHITE,
         stroke=4 * S, stroke_fill=(30, 30, 40, 255))
    out.alpha_composite(word.resize((w, gap), Image.LANCZOS))
    out.save(os.path.join(ROOT, path))
    return path


def ring(path):
    """A dashed glowing ring around a player who can't be tagged back yet (128x128, like the shield)."""
    S = 3
    n = 128 * S
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    c = n / 2
    d.ellipse([10 * S, 10 * S, n - 10 * S, n - 10 * S], outline=(255, 255, 255, 70), width=12 * S)
    for k in range(12):
        a0 = k * 30 + 4
        d.arc([10 * S, 10 * S, n - 10 * S, n - 10 * S], a0, a0 + 20, fill=(255, 255, 255, 255), width=7 * S)
    img.resize((128, 128), Image.LANCZOS).save(os.path.join(ROOT, path))
    return path


# ------------------------------------------------------------------ data.json helpers
def object_refs():
    src = open(os.path.join(ROOT, "scripts/c3runtime.js"), encoding="utf-8").read()
    m = re.search(r"self\.C3_GetObjectRefTable = function\(\) \{\s*return \[(.*?)\];", src, re.S)
    return [x.strip().split(".")[-1] for x in m.group(1).split(",") if x.strip()]


def resid(e, ids):
    """Give an event (and its conditions/actions/sub-events) fresh SIDs."""
    e[4] = ids.sid()
    for c in e[6]:
        c[7] = ids.sid()
    for a in e[7]:
        a[3] = ids.sid()
    for s in (e[8] if len(e) > 8 and isinstance(e[8], list) else []):
        if s[0] == 0:
            resid(s, ids)


def walk(evs):
    for e in evs:
        if isinstance(e, list) and e[0] in (0, 3):
            yield e
            if len(e) > 8 and isinstance(e[8], list):
                yield from walk(e[8])


def ensure_type(p, ids, src, name):
    ti = map_tool.type_index(p, name)
    return p[3][ti] if ti >= 0 else map_tool.clone_type(p, ids, src, name)


def set_frames(t, frames):
    anim = t[7][0]
    anim[1] = 0  # speed 0: shows whichever picture it's told to
    anim[7] = frames


def entry(path, ox=0.5, oy=0.5):
    w, h = map_tool.png_size(os.path.join(ROOT, path))
    return map_tool.frame_entry(path, w, h, ox, oy)


def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    ids = map_tool.Ids(p)
    refs = object_refs()
    names = lambda: [t[0] for t in p[3]]  # noqa: E731

    # --- pictures
    win_top, win_h = 100, 945  # the picture starts with the SETTINGS title; the pink box starts 138 lower
    pics = {
        "window": tall_window("images/settings_window_tall.png", win_h),
        "normal": button("images/set_normal.png", "NORMAL", WHITE),
        "normal_off": button("images/set_normal_off.png", "NORMAL", GREY),
        "crown": button("images/set_crown.png", "CROWN", WHITE),
        "crown_off": button("images/set_crown_off.png", "CROWN", GREY),
        "same": button("images/set_map_same.png", "SAME", WHITE),
        "same_off": button("images/set_map_same_off.png", "SAME", GREY),
        "random": button("images/set_map_random.png", "RANDOM", WHITE),
        "random_off": button("images/set_map_random_off.png", "RANDOM", GREY),
        "t300": timer_button(p, "images/set_timer_300.png", "300", WHITE),
        "t300_off": timer_button(p, "images/set_timer_300_off.png", "300", GREY),
        "crown_icon": crown("images/crown.png"),
        "win": win_label(p, "images/win_label.png"),
        "ring": ring("images/tagback_ring.png"),
    }
    labels = [label(f"images/set_label_{k}.png", s) for k, s in
              [("mode", "MODE"), ("points", "POINTS"), ("tagbacks", "TAGBACKS"), ("map", "MAP")]]

    # --- object types
    set_frames(ensure_type(p, ids, "SETTINGS_button", "set_mode_normal"), [entry(pics["normal"]), entry(pics["normal_off"])])
    set_frames(ensure_type(p, ids, "SETTINGS_button", "set_mode_crown"), [entry(pics["crown"]), entry(pics["crown_off"])])
    set_frames(ensure_type(p, ids, "SETTINGS_button", "set_map_same"), [entry(pics["same"]), entry(pics["same_off"])])
    set_frames(ensure_type(p, ids, "SETTINGS_button", "set_map_random"), [entry(pics["random"]), entry(pics["random_off"])])
    set_frames(ensure_type(p, ids, "set_timer3", "set_timer4"), [entry(pics["t300"]), entry(pics["t300_off"])])
    for name, src in [("set_points_on", "SETTINGS_button"), ("set_points_off", "SETTINGS_button2"),
                      ("set_tagback_on", "SETTINGS_button"), ("set_tagback_off", "SETTINGS_button2")]:
        ensure_type(p, ids, src, name)
    set_frames(ensure_type(p, ids, "setting_image_txt", "setting_label2"), [entry(path, 0, 0.5) for path, _ in labels])
    win_t = p[3][map_tool.type_index(p, "settings_window")]
    win_t[7][0][7] = [entry(pics["window"])]
    ensure_type(p, ids, "SpriteFont", "points_text")
    set_frames(ensure_type(p, ids, "shield1", "tagback_ring"), [entry(pics["ring"])])

    arrow = p[3][map_tool.type_index(p, "Sprite2")]
    # same anchor point as the picture it stands in for (the arrow's floats it above the player's head)
    def like(first, path):
        return entry(path, first[8], first[9])
    set_frames(arrow, arrow[7][0][7][:1] + [like(arrow[7][0][7][0], pics["crown_icon"])])
    lose = p[3][map_tool.type_index(p, "win_lose_counter")]
    set_frames(lose, lose[7][0][7][:1] + [like(lose[7][0][7][0], pics["win"])])
    ti = {n: i for i, n in enumerate(names())}

    # --- the settings window on the "choose map" screen
    ls = map_tool.layout(p, "level_select")
    layer = next(l for l in ls[9] if l[0] == "settings")
    insts = layer[14]

    def find(name, frame=None):
        for i in insts:
            if names()[i[1]] == name and (frame is None or i[5][2] == frame):
                return i

    def place(i, x, y, w=None, h=None):
        i[0][0], i[0][1] = x, y
        if w is not None:
            i[0][3], i[0][4] = w, h

    def ensure(name, frame, like):
        i = find(name, frame)
        if not i:
            i = copy.deepcopy(find(like))
            i[1] = ti[name]
            i[2] = ids.uid()
            i[5][2] = frame
            insts.insert(insts.index(find("close_btn")), i)
        return i

    rows = [315 + 92 * k for k in range(6)]  # BUFFS, TIME, MODE, POINTS, TAGBACKS, MAP
    left = 650                      # row titles start here
    bw, bh = 124, 82                # ON/OFF-style buttons
    bx = (1028, 1188)
    place(find("settings_window"), 963, win_top + win_h / 2, 732, win_h)
    for frame, y in [(0, rows[0]), (1, rows[1])]:
        t = find("setting_image_txt", frame)
        place(t, left + t[0][3] / 2, y)
    place(find("SETTINGS_button"), bx[0], rows[0], bw, bh)
    place(find("SETTINGS_button2"), bx[1], rows[0], bw, bh)
    tw = 88  # 4 TIME buttons (60 120 180 300) between the row title and the right edge of the ON/OFF buttons
    for k, n in enumerate(["set_timer", "set_timer2", "set_timer3", "set_timer4"]):
        i = find(n) or ensure(n, 1, "set_timer3")
        place(i, bx[1] + bw / 2 - tw / 2 - 97 * (3 - k), rows[1], tw, tw * 156 / 231)
    for k, (path, w) in enumerate(labels):
        lab = ensure("setting_label2", k, "setting_image_txt")
        lab[0][8], lab[0][9] = 0, 0.5
        place(lab, left, rows[2 + k], w * 76 / 76, 76)
    for row, (a, b) in zip(rows[2:], [("set_mode_normal", "set_mode_crown"), ("set_points_on", "set_points_off"),
                                       ("set_tagback_on", "set_tagback_off"), ("set_map_same", "set_map_random")]):
        place(ensure(a, 0, "SETTINGS_button"), bx[0], row, bw, bh)
        place(ensure(b, 1, "SETTINGS_button2"), bx[1], row, bw, bh)
    place(find("setting_image_txt", 2), 962, rows[-1] + 75)
    place(find("close_btn"), 963, rows[-1] + 165)

    # --- global variables + tap events (copies of the BUFFS ones)
    sheet = next(s for s in p[6] if s[0] == "level_select_logic")
    evs = sheet[1]
    have = {e[1] for e in evs if e[0] == 1}
    last_var = max(k for k, e in enumerate(evs) if e[0] == 1)
    for k, (name, sid) in enumerate(VARS.items()):
        if name not in have:
            evs.insert(last_var + 1 + k, [1, name, 0, 0, False, False, sid, False, VAR_PROP_NAME])
    tap_on = next(e for e in walk(evs) if e[0] == 0 and e[4] == 894020679836780)    # tap ON -> buffs = 0
    show = next(e for e in walk(evs) if e[0] == 0 and e[4] == 557015765531526)      # buffs = 1 -> ON grey, OFF white
    mine = {ti[n] for n in ("set_mode_normal", "set_mode_crown", "set_points_on", "set_points_off",
                            "set_tagback_on", "set_tagback_off", "set_map_same", "set_map_random", "set_timer4")}
    def ours(e):
        params = e[0] == 0 and e[6] and e[6][0][-1]
        return bool(params) and (params in [[[4, t]] for t in mine] or params[0] in [[11, v] for v in VARS.values()])

    evs[:] = [e for e in evs if not ours(e)]  # re-running replaces them
    anchor = evs.index(next(e for e in evs if e[0] == 0 and e[4] == 132424944005158))  # after the TIME events
    new = []
    # (variable, button for 0, button for 1). TAGBACKS ON = tagbacks allowed (gm_notagback 0).
    # TIME 300: a copy of the "tap 180" event; mods.js turns its 180 into 300
    e = copy.deepcopy(next(e for e in evs if e[0] == 0 and e[4] == TIME_180_TAP))
    e[6][0][-1] = [[4, ti["set_timer4"]]]
    resid(e, ids)
    e[7][0][3] = TIME_300_SID
    new.append(e)
    for show_sid in TIME_SHOW:  # 60/120/180 picked: 300 goes grey
        se = next(e for e in evs if e[0] == 0 and e[4] == show_sid)
        se[7] = [a for a in se[7] if a[0] != ti["set_timer4"]]
        grey = copy.deepcopy(next(a for a in se[7] if a[6] == [[0, [0]]]))  # someone's "set frame 1"
        grey[0], grey[3] = ti["set_timer4"], ids.sid()
        se[7].append(grey)
    for var, a, b in [("gm_crown", "set_mode_normal", "set_mode_crown"),
                      ("gm_points", "set_points_off", "set_points_on"),
                      ("gm_notagback", "set_tagback_on", "set_tagback_off"),
                      ("gm_random", "set_map_same", "set_map_random")]:
        sid = VARS[var]
        for btn, value in [(a, 0), (b, 1)]:  # tapping a button sets the variable
            e = copy.deepcopy(tap_on)
            e[6][0][-1] = [[4, ti[btn]]]
            e[7][0][6] = [[11, sid], [7, [0 if value else 7]]]  # expression 0 is 1, expression 7 is 0
            resid(e, ids)
            new.append(e)
        for value in (0, 1):  # frame 0 = picked (white), frame 1 = not picked (grey)
            e = copy.deepcopy(show)
            e[6][0][-1] = [[11, sid], [8, 0], [7, [0 if value else 7]]]
            picked, other = (b, a) if value else (a, b)
            e[7] = [copy.deepcopy(show[7][0]), copy.deepcopy(show[7][0])]
            e[7][0][0], e[7][0][6] = ti[picked], [[0, [7]]]
            e[7][1][0], e[7][1][6] = ti[other], [[0, [0]]]
            resid(e, ids)
            new.append(e)
    evs[anchor + 1:anchor + 1] = new

    # --- every map: the points timers and the no-tagback ring
    for L in p[5]:
        if not L[0].startswith("map"):
            continue
        ui = next(l for l in L[9] if l[0] == "ui")
        if not any(names()[i[1]] == "points_text" for i in ui[14]):
            timer = next(i for i in ui[14] if names()[i[1]] == "SpriteFont")
            pt = copy.deepcopy(timer)
            pt[1], pt[2] = ti["points_text"], ids.uid()
            pt[0][0], pt[0][1], pt[0][3], pt[0][4] = 960, 165, 1700, 80
            props = pt[5]
            props[0] = ""       # text
            props[6] = 0.55     # character scale
            props[9] = 1        # centred
            props[12] = False   # hidden unless points mode is on
            ui[14].append(pt)
        game2 = next(l for l in L[9] if l[0] == "game2")
        if not any(names()[i[1]] == "tagback_ring" for i in game2[14]):
            shield = next(i for i in game2[14] if names()[i[1]] == "shield1")
            r = copy.deepcopy(shield)
            r[1], r[2] = ti["tagback_ring"], ids.uid()
            r[0][0], r[0][1], r[0][3], r[0][4] = 0, -100000, 130, 130
            game2[14].append(r)

    # --- tag events: mods.js decides who can be tagged (it depends on the mode), so drop the
    #     "target has no shield" check. A tag event: p<i> collides with p<j>, sub-events set voda.
    VODA = 149186097776654
    players = [ti[n] for n in ("p1", "p2", "p3", "p4")]
    maps = next(s for s in p[6] if s[0] == "maps_logic")
    dropped = 0
    for e in walk(maps[1]):
        if e[0] != 0 or not e[6] or refs[e[6][0][1]] != "OnCollision":
            continue
        c = e[6][0]
        if c[0] not in players or c[-1][0][1] not in players:
            continue
        for s in e[8] if len(e) > 8 and isinstance(e[8], list) else []:
            if not (s[0] == 0 and any(a[0] == -1 and refs[a[1]] == "SetVar" and a[6][0] == [11, VODA] for a in s[7])):
                continue
            keep = [cd for cd in s[6] if not (cd[0] in players and refs[cd[1]] == "CompareInstanceVar"
                                              and cd[-1][1] == [8, 1])]  # "shield <> 0"
            dropped += len(s[6]) - len(keep)
            s[6] = keep
    map_tool.dump(raw)
    print("game modes added; shield checks moved to mods.js:", dropped)


if __name__ == "__main__":
    main()

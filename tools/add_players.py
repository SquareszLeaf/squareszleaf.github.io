#!/usr/bin/env python3
"""Add players 5-8 (purple, orange, pink, cyan) to the game, for online lobbies of up to 8.

Run from the repo root:  python3 tools/add_players.py [--dry-run]
Then:                    python3 tools/gen_powerup_tables.py

The game's events were written once per player (p1..p4) and once per pair of players (tags).
This copies them for p5..p8 by learning, from the existing copies, exactly what changes from one
player to the next (which objects, numbers, group names and instance variables), then applying
the same change for players 5-8. Each learned rule is checked by rebuilding players 1-3's
copies from player 4's and comparing them with the real ones.

It's a one-time migration: it stops if p5 already exists.
Local play (the menus) still offers 2-4 players; slots 5-8 are used by online lobbies.
"""
import copy, json, os, re, sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(__file__))
import map_tool

ROOT = map_tool.ROOT
RUNTIME = os.path.join(ROOT, "scripts", "c3runtime.js")
DRY = "--dry-run" in sys.argv

OLD = {1: "red", 2: "blue", 3: "yellow", 4: "green"}
NEW = {5: ("purple", 285), 6: ("orange", 28), 7: ("pink", 325), 8: ("cyan", 188)}  # colour, target hue
COLOR = {**OLD, **{k: v[0] for k, v in NEW.items()}}
KINDS = ["p", "skin", "movebutton", "shield", "step"]  # per-player object kinds


def kind_name(kind, k):
    return {"p": f"p{k}", "skin": f"{COLOR[k]}_skin", "movebutton": f"{COLOR[k]}_movebutton",
            "shield": f"shield{k}", "step": "step_part" if k == 1 else f"step_part{k}"}[kind]


# ------------------------------------------------------------------ expression functions (c3runtime.js)
class Exprs:
    """The compiled expressions events point at by index. New ones are appended to the array."""

    def __init__(self):
        self.src = open(RUNTIME, encoding="utf-8").read()
        start = self.src.index("self.C3_ExpressionFuncs = [") + len("self.C3_ExpressionFuncs = [")
        self.funcs, self.end = self._split(start)
        self.added = []

    def _split(self, k):
        src, out, depth, cur, quote = self.src, [], 0, "", None
        while True:
            ch = src[k]
            if quote:
                cur += ch
                if ch == "\\":
                    cur += src[k + 1]; k += 2; continue
                if ch == quote:
                    quote = None
                k += 1; continue
            if ch in "\"'`":
                quote = ch; cur += ch; k += 1; continue
            if depth == 0 and ch == "]":
                if cur.strip():
                    out.append(cur.strip())
                return out, k
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth -= 1
            if ch == "," and depth == 0:
                out.append(cur.strip()); cur = ""
            else:
                cur += ch
            k += 1

    def const(self, i):
        if not (isinstance(i, int) and 0 <= i < len(self.funcs)):
            return None
        m = re.fullmatch(r"\(\)\s*=>\s*(.+)", self.funcs[i], re.S)
        return m.group(1).strip() if m else None

    def find_or_add(self, body):
        norm = " ".join(body.split())
        for i, f in enumerate(self.funcs):
            if " ".join(f.split()) == norm:
                return i
        self.funcs.append(body)
        self.added.append(body)
        return len(self.funcs) - 1

    def number(self, n):
        return self.find_or_add(f"() => {n}")

    def string(self, s):
        return self.find_or_add("() => " + json.dumps(s))

    def choose(self, nums):
        args = ", ".join(str(n) for n in nums)
        return self.find_or_add("p => {\n            const f0 = p._GetNode(0).GetBoundMethod();\n"
                                f"            return () => f0({args});\n        }}")

    def save(self):
        if not self.added:
            return
        text = "".join(",\n        " + f for f in self.added)
        # the array ends with "\n];": put the new ones before it
        head = self.src[:self.end].rstrip()
        if head.endswith(","):
            head = head[:-1]
        new = head + text + "\n" + self.src[self.end:]
        tmp = RUNTIME + ".tmp"
        open(tmp, "w", encoding="utf-8").write(new)
        os.replace(tmp, RUNTIME)


# ------------------------------------------------------------------ event walking
def kids(e):
    return e[8] if len(e) > 8 and isinstance(e[8], list) else []


def map_event(e, ctx):
    """Copy of event e with every object / instance-variable / expression / SID passed through ctx."""
    e = copy.deepcopy(e)
    _map_event(e, ctx)
    return e


def _map_event(e, ctx):
    if e[0] == 1:  # local variable
        e[6] = ctx.sid(e[6])
        return
    if e[0] not in (0, 3):
        return
    if e[0] == 3:
        e[1][1] = ctx.group_name(e[1][1])
    e[4] = ctx.sid(e[4])
    e[5] = ctx.evnum(e[5])
    for c in e[6]:
        obj = c[0]
        c[0] = ctx.obj(obj)
        c[7] = ctx.sid(c[7])
        if len(c) > 9 and isinstance(c[9], list):
            c[9] = [_param(x, obj, ctx) for x in c[9]]
    for a in e[7]:
        obj = a[0]
        a[0] = ctx.obj(obj)
        a[3] = ctx.sid(a[3])
        if len(a) > 6 and isinstance(a[6], list):
            a[6] = [_param(x, obj, ctx) for x in a[6]]
    for k in kids(e):
        if isinstance(k, list):
            _map_event(k, ctx)


EXPR_PARAMS = (0, 1, 5, 7)


def _param(x, owner, ctx):
    if not isinstance(x, list) or len(x) != 2:
        return x
    t, v = x
    if t == 4 and isinstance(v, int):
        return [4, ctx.obj(v)]
    if t == 10 and isinstance(v, int):
        return [10, ctx.var(owner, v)]
    if t in EXPR_PARAMS and isinstance(v, list):
        return [t, _node(v, ctx)]
    return x


def _node(n, ctx):
    """Expression tree: [funcIndex, child...]; children are tagged nodes."""
    if not (isinstance(n, list) and n and isinstance(n[0], int)):
        return n
    out = [ctx.func(n[0])]
    for c in n[1:]:
        out.append(_child(c, ctx))
    return out


def _child(c, ctx):
    if not (isinstance(c, list) and c and isinstance(c[0], int)):
        return c
    tag = c[0]
    if tag in (0, 1) and len(c) >= 4 and isinstance(c[1], int):  # behaviour / object expression
        return [tag, ctx.obj(c[1])] + c[2:]
    if tag == 2 and len(c) >= 4 and isinstance(c[1], int):  # instance variable expression
        return [2, ctx.obj(c[1]), c[2], ctx.var(c[1], c[3])]
    if tag in (3, 4):  # global variable / system expression
        return c
    return _node(c, ctx) if isinstance(c[0], int) and c[0] > 4 else c


class Identity:
    def obj(self, o): return o
    def var(self, owner, v): return v
    def func(self, f): return f
    def sid(self, s): return s
    def group_name(self, n): return n
    def evnum(self, n): return n


class Canon(Identity):
    """Turns per-player details into placeholders, so the copies for each player compare equal."""

    def __init__(self, P, ex):
        self.P, self.ex = P, ex
        self.nums = set()

    def obj(self, o):
        if o in self.P.who:
            k, kind = self.P.who[o]
            self.nums.add(k)
            return f"P:{kind}"
        return o

    def var(self, owner, v):
        if owner in self.P.who:
            return "V:" + self.P.var_name(owner, v)
        return v

    def func(self, f):
        c = self.ex.const(f)
        if c in ("1", "2", "3", "4"):
            return "C#"
        if c and c.startswith('"') and re.search(r"[1-4]", c) and len(c) < 40:
            return "S:" + re.sub(r"[1-4]", "#", c)
        return f

    def sid(self, s): return "S"
    def evnum(self, n): return 0

    def group_name(self, n): return re.sub(r"[1-4]", "#", n)


def canon(e, P, ex):
    c = Canon(P, ex)
    out = map_event(e, c)
    return json.dumps(out), c.nums


class Players:
    def __init__(self, p):
        self.p = p
        self.names = [t[0] for t in p[3]]
        self.idx = {n: i for i, n in enumerate(self.names)}
        self.who = {}  # obj index -> (k, kind)
        for k in range(1, 9):
            for kind in KINDS:
                i = self.idx.get(kind_name(kind, k))
                if i is not None:
                    self.who[i] = (k, kind)

    def obj_of(self, kind, k):
        return self.idx[kind_name(kind, k)]

    def var_name(self, obj, v):
        return self.p[3][obj][3][v][2]

    def var_index(self, obj, name):
        for i, iv in enumerate(self.p[3][obj][3]):
            if iv[2] == name:
                return i
        raise KeyError(f"{self.names[obj]} has no instance variable {name}")


# ------------------------------------------------------------------ learning a per-player rule
def parallel(a, b, path, out):
    """Every leaf where raw events a and b differ: (path, a, b)."""
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        for i, (x, y) in enumerate(zip(a, b)):
            parallel(x, y, path + (i,), out)
    elif a != b:
        out.append((path, a, b))


class Remap(Identity):
    """Turns player(s) `src` into `dst` (dicts k -> k'), with learned function changes."""

    def __init__(self, P, ex, ids, nummap, funcmap):
        self.P, self.ex, self.ids, self.nummap, self.funcmap = P, ex, ids, nummap, funcmap

    def obj(self, o):
        if o in self.P.who:
            k, kind = self.P.who[o]
            if k in self.nummap:
                return self.P.obj_of(kind, self.nummap[k])
        return o

    def var(self, owner, v):
        new = self.obj(owner)
        if new == owner:
            return v
        return self.P.var_index(new, self.P.var_name(owner, v))

    def func(self, f):
        return self.funcmap.get(f, f)

    def sid(self, s):
        return self.ids.sid() if self.ids else s

    def group_name(self, n):
        return renum(n, self.nummap)


def renum(s, nummap):
    """'player4_osn' with {4: 6} -> 'player6_osn' (every digit 1-4 that's in the map)."""
    return re.sub(r"[1-8]", lambda m: str(nummap.get(int(m.group()), int(m.group()))), s)


def func_for(ex, f, nummap):
    """The function equivalent to f after renumbering players (consts and player strings)."""
    c = ex.const(f)
    if c is None:
        return None
    if re.fullmatch(r"[1-8]", c):
        return ex.number(nummap.get(int(c), int(c)))
    if c.startswith('"'):
        return ex.string(renum(json.loads(c), nummap))
    return None


def infer_nummap(P, t_ev, ev):
    """Which player number in t_ev became which in ev, from the objects that differ."""
    diffs = []
    parallel(t_ev, ev, (), diffs)
    nummap = {}
    for path, a, b in diffs:
        if isinstance(a, int) and isinstance(b, int) and a in P.who and b in P.who \
                and P.who[a][1] == P.who[b][1] == "p" and _is_obj_slot(t_ev, path):
            ka, kb = P.who[a][0], P.who[b][0]
            if nummap.setdefault(ka, kb) != kb:
                return None
    return nummap


def complete(nummap, t_nums, nums):
    """Players that are the same in both copies don't show up as differences."""
    if nummap is None:
        return None
    missing = [k for k in t_nums if k not in nummap]
    left = [k for k in nums if k not in nummap.values()]
    if len(missing) == len(left) == 1:
        nummap[missing[0]] = left[0]
    return nummap


def _parent(e, path):
    x = e
    for k in path[:-1]:
        x = x[k]
    return x


def _is_obj_slot(e, path):
    """Is this leaf an object reference (a condition/action's object, an object param or an
    object expression), rather than some other number that happens to be equal?"""
    parent, leaf = _parent(e, path), path[-1]
    if leaf == 0 and len(path) >= 3 and path[-3] in (6, 7):  # cond/act object: e[6][i][0]
        return True
    if leaf == 1 and isinstance(parent, list) and parent and parent[0] in (4, 0, 1, 2):
        return True
    return False


def learn(P, ex, members, template):
    """For each member: the player-number map from the template, plus which expression
    functions change with the player number. Returns (varying funcs, maps, problems)."""
    problems, varying, maps = [], set(), {}
    t_ev, t_nums = template
    for ev, nums in members:
        if ev is t_ev:
            continue
        nummap = complete(infer_nummap(P, t_ev, ev), t_nums, nums)
        if nummap is None or sorted(nummap.values()) != sorted(nums):
            problems.append(("players don't line up", t_nums, nums, nummap))
            continue
        maps[id(ev)] = nummap
        diffs = []
        parallel(t_ev, ev, (), diffs)
        for path, a, b in diffs:
            parent, leaf = _parent(t_ev, path), path[-1]
            if isinstance(a, int) and a > 10 ** 13:
                continue  # SID
            if leaf == 5 and isinstance(parent, list) and parent and parent[0] in (0, 3):
                continue  # event number
            if _is_obj_slot(t_ev, path) and a in P.who:
                continue  # player object (checked by the rebuild)
            if isinstance(parent, list) and len(parent) == 2 and parent[0] == 10:
                continue  # instance variable (checked by the rebuild)
            if isinstance(a, int) and isinstance(b, int) and func_for(ex, a, nummap) == b:
                varying.add(path)  # this spot holds a player number / player string
                continue
            if isinstance(a, str) and renum(a, nummap) == b:
                continue  # group name
            problems.append((path, a, b))
    return varying, maps, problems


def remap_numbers(P, ex, ids, ev, nummap, varying):
    """ev with players renumbered; `varying` are the spots (paths) holding player numbers."""
    out = map_event(ev, Remap(P, ex, ids, nummap, {}))
    for path in varying:
        parent = _parent(out, path)
        parent[path[-1]] = func_for(ex, _parent(ev, path)[path[-1]], nummap)
    return out


# ------------------------------------------------------------------ the migration
class StrRemap(Remap):
    """Renumbers players in objects and in player strings ("player4_osn" -> "player6_osn"),
    for whole blocks copied from player 4 (numbers are left alone)."""

    def func(self, f):
        c = self.ex.const(f)
        if c and c.startswith('"') and re.search(r"player[1-8]", c):
            return self.ex.string(renum(json.loads(c), self.nummap))
        return f


def mentions(P, ex, item, k, is_cond):
    """Does a single condition/action mention player k (its objects or a 'playerK...' string)?"""
    wrap = [0, None, False, None, 0, 0, [item] if is_cond else [], [] if is_cond else [item], []]
    c = Canon(P, ex)
    out = json.dumps(map_event(wrap, c))
    return k in c.nums or f"player{k}" in json.dumps([ex.const(f) for f in funcs_in(item)])


def funcs_in(x):
    out = []

    def walk(y):
        if isinstance(y, list):
            if len(y) == 2 and y[0] in EXPR_PARAMS and isinstance(y[1], list) and y[1] and isinstance(y[1][0], int):
                out.append(y[1][0])
            for z in y:
                walk(z)
    walk(x)
    return out


def remap_item(P, ex, ids, item, nummap, is_cond):
    wrap = [0, None, False, None, 0, 0, [item] if is_cond else [], [] if is_cond else [item], []]
    out = map_event(wrap, StrRemap(P, ex, ids, nummap, {}))
    return (out[6] if is_cond else out[7])[0]


def expand_runs(P, ex, ids, items, upto, is_cond):
    """Every run of conditions/actions about player 4 gets a copy for each player 5..upto right after it."""
    out, i = [], 0
    while i < len(items):
        if not mentions(P, ex, items[i], 4, is_cond):
            out.append(items[i]); i += 1; continue
        j = i
        while j < len(items) and mentions(P, ex, items[j], 4, is_cond):
            j += 1
        run = items[i:j]
        out += run
        for k in range(5, upto + 1):
            out += [remap_item(P, ex, ids, it, {4: k}, is_cond) for it in run]
        i = j
    return out


def expand_event(P, ex, ids, e, upto, conds=False):
    """expand_runs on an event's actions (and conditions), and on all its sub-events."""
    if e[0] != 0 and e[0] != 3:
        return
    e[7] = expand_runs(P, ex, ids, e[7], upto, False)
    if conds:
        e[6] = expand_runs(P, ex, ids, e[6], upto, True)
    for k in kids(e):
        if isinstance(k, list):
            expand_event(P, ex, ids, k, upto, conds)


class FuncSwap(Identity):
    def __init__(self, m): self.m = m
    def func(self, f): return self.m.get(f, f)


def fresh(P, ex, ids, e):
    return map_event(e, Remap(P, ex, ids, {}, {}))


def set_compare_const(e, var_sid, value_func):
    """In e's own conditions: 'compare global var <var_sid> to ...' -> compare to value_func."""
    for c in e[6]:
        prm = c[9] if len(c) > 9 else None
        if prm and prm[0] == [11, var_sid]:
            prm[2] = [7, [value_func]]
            return True
    return False


def find_group(lst, name):
    for e in lst:
        if isinstance(e, list) and e[0] == 3:
            if e[1][1] == name:
                return e
            r = find_group(kids(e), name)
            if r:
                return r
    return None


PLAYERS_COUNT_SID = 771156398002663
VODA_SID = 149186097776654
CHOO_SID = 695547035773650


def count_of(e, ex):
    """N if e's first own condition is 'playersCount = N'."""
    for c in e[6]:
        prm = c[9] if len(c) > 9 else None
        if prm and prm[0] == [11, PLAYERS_COUNT_SID] and prm[2][0] == 7:
            v = ex.const(prm[2][1][0])
            return int(v) if v and v.isdigit() else None
    return None


# ------------------------------------------------------------------ pictures
TARGET_RGB = {5: (160, 90, 240), 6: (255, 140, 30), 7: (255, 95, 190), 8: (30, 205, 235)}


def recolor_img(im, k):
    """Player colour (the green headband etc.) -> player k's colour; dark body, eyes, outlines stay."""
    import colorsys
    th, ts, tv = colorsys.rgb_to_hsv(*(c / 255 for c in TARGET_RGB[k]))

    def px(r, g, b):
        h, s_, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
        if s_ < 0.35 or v < 0.3 or not (0.22 < h < 0.5):  # not green-ish
            return r, g, b
        nv = min(1.0, v * (tv / 0.82))
        return tuple(int(round(x * 255)) for x in colorsys.hsv_to_rgb(th, min(1.0, s_ * (ts / 0.9) if ts < 0.9 else s_), nv))

    if im.mode == "P":
        pal = im.getpalette()
        for i in range(0, len(pal), 3):
            pal[i:i + 3] = px(*pal[i:i + 3])
        im = im.copy()
        im.putpalette(pal)
        return im
    im = im.convert("RGBA")
    data = [px(r, g, b) + (a,) for r, g, b, a in im.getdata()]
    out = im.copy()
    out.putdata(data)
    return out


def recolor_file(src, dst, k, box=None):
    from PIL import Image
    im = Image.open(os.path.join(ROOT, src))
    if box:
        x, y, w, h = box
        im = im.convert("RGBA").crop((x, y, x + w, y + h))
    recolor_img(im, k).save(os.path.join(ROOT, dst), optimize=True)
    return os.path.getsize(os.path.join(ROOT, dst))


def make_pictures(p, P, dry):
    """Skins: recoloured copies of green's sprite sheets. Shields, move buttons, win pictures: recoloured crops."""
    done = {}
    for k in NEW:
        col = COLOR[k]
        skin = p[3][P.obj_of("skin", k)]
        for anim in skin[7]:
            for fr in anim[7]:
                m = re.match(r"images/green_skin-(sheet\d+\.png)$", fr[0])
                if not m:
                    continue
                dst = f"images/{col}_skin-{m.group(1)}"
                if dst not in done:
                    done[dst] = 0 if dry else recolor_file(fr[0], dst, k)
                fr[0], fr[1] = dst, done[dst]
        for kind in ("shield", "movebutton"):
            t = p[3][P.obj_of(kind, k)]
            for anim in t[7]:
                for fr in anim[7]:
                    dst = f"images/{kind_name(kind, k)}.png"
                    size = 0 if dry else recolor_file(fr[0], dst, k, fr[2:6])
                    fr[0], fr[1], fr[2], fr[3] = dst, size, 0, 0
    win = p[3][P.idx["win_character"]]
    frames = win[7][0][7]
    green = frames[3]
    for k in NEW:
        fr = copy.deepcopy(green)
        dst = f"images/win_character_{COLOR[k]}.png"
        size = 0 if dry else recolor_file(green[0], dst, k, green[2:6])
        fr[0], fr[1], fr[2], fr[3] = dst, size, 0, 0
        frames.append(fr)


def add_instances(p, P, ids):
    """Every layout instance of a player-4 object (skin, shield, button, step dust; p4 in objectbank)
    gets a copy for players 5-8."""
    n = 0
    for L in p[5]:
        for layer in L[9]:
            extra = []
            for inst in layer[14]:
                who = P.who.get(inst[1])
                if who and who[0] == 4:
                    for k in NEW:
                        c = copy.deepcopy(inst)
                        c[1] = P.obj_of(who[1], k)
                        c[2] = ids.uid()
                        extra.append(c)
                        n += 1
            layer[14] += extra
    return n


# ------------------------------------------------------------------ the migration
def main():
    raw = map_tool.load()
    p = map_tool.proj(raw)
    if map_tool.type_index(p, "p5") >= 0:
        sys.exit("p5 already exists: add_players.py has already been run")
    ids = map_tool.Ids(p)
    ex = Exprs()
    for k in NEW:
        for kind in KINDS:
            map_tool.clone_type(p, ids, kind_name(kind, 4), kind_name(kind, k))
    P = Players(p)
    sheet = next(s for s in p[6] if s[0] == "maps_logic")
    report = []

    # 1. sets of per-player copies (and per-pair copies), found level by level
    clusters = []

    def scan(lst, path):
        groups = defaultdict(list)
        for i, e in enumerate(lst):
            if isinstance(e, list) and e[0] in (0, 3):
                c, nums = canon(e, P, ex)
                groups[c].append((i, e, nums))
        clustered = set()
        for c, mem in groups.items():
            numsets = [frozenset(m[2]) for m in mem]
            if len(mem) > 1 and all(numsets) and len(set(numsets)) == len(mem):
                clusters.append((path, lst, mem))
                clustered.update(m[0] for m in mem)
        for i, e in enumerate(lst):
            if isinstance(e, list) and e[0] in (0, 3) and i not in clustered:
                name = e[1][1] if e[0] == 3 else f"#{i}"
                if name == "teleport - 3" or re.fullmatch(r"player\d_osn", name):
                    continue  # rebuilt separately below
                scan(kids(e), path + [name])

    scan(sheet[1], ["maps_logic"])

    inserts = []  # (list, after this event, [new events])
    bad = False
    for path, lst, mem in clusters:
        size = len(next(iter(mem))[2])
        where = "/".join(path)
        members = [(e, tuple(sorted(n))) for _, e, n in mem]
        tmpl = max(members, key=lambda m: m[1])
        varying, maps, problems = learn(P, ex, members, tmpl)
        for ev, nums in members:  # check: rebuild each other member from the template
            if ev is not tmpl[0] and id(ev) in maps:
                rebuilt = remap_numbers(P, ex, None, tmpl[0], maps[id(ev)], varying)
                if canon_raw(rebuilt) != canon_raw(ev):
                    d = []
                    parallel(json.loads(canon_raw(rebuilt)), json.loads(canon_raw(ev)), (), d)
                    problems.append(("rebuild differs", tmpl[1], nums, maps[id(ev)], d[:6]))
        if size == 1:
            new = [remap_numbers(P, ex, ids, tmpl[0], {tmpl[1][0]: k}, varying) for k in NEW]
            report.append(f"{where}: players {[m[1][0] for m in members]} -> +4 from p{tmpl[1][0]}")
        elif size == 2:
            have = {m[1] for m in members}
            lows = {min(maps[id(ev)], key=lambda k: maps[id(ev)][k]) for ev, _ in members if id(ev) in maps}
            if len(lows) != 1:
                problems.append(("pair orientation varies", lows))
                new = []
            else:
                low = lows.pop()
                high = next(k for k in tmpl[1] if k != low)
                firsts = {a for a, b in have}
                new = [remap_numbers(P, ex, ids, tmpl[0], {low: a, high: b}, varying)
                       for a in range(1, 9) for b in range(a + 1, 9)
                       if b >= 5 and (a, b) not in have and ((a == 1 and 1 in firsts) or (a != 1 and firsts - {1}))]
            report.append(f"{where}: pairs {sorted(have)} -> +{len(new)} from {tmpl[1]}")
        else:
            report.append(f"{where}: {size}-player copies, skipped")
            continue
        if problems:
            bad = True
            report.append(f"   PROBLEMS {problems}")
        inserts.append((lst, mem[-1][1] if False else max(mem, key=lambda m: m[0])[1], new))

    # 2. the players' own groups: player4_osn -> player5_osn .. player8_osn (controls, animations)
    g4 = find_group(sheet[1], "player4_osn")
    inserts.append((sheet[1], g4, [map_event(g4, StrRemap(P, ex, ids, {4: k}, {})) for k in NEW]))
    report.append("player4_osn -> player5_osn .. player8_osn")

    # 3. 'playersCount = 4' events -> 5..8 (Start: create the players; camera)
    def count_events(lst, path):
        for e in list(lst):
            if not (isinstance(e, list) and e[0] in (0, 3)):
                continue
            if count_of(e, ex) == 4 and "teleport - 3" not in path:
                copies = []
                pick4 = ex.choose([1, 2, 3, 4])
                for n in range(5, 9):
                    c = fresh(P, ex, ids, e)
                    set_compare_const(c, PLAYERS_COUNT_SID, ex.number(n))
                    expand_event(P, ex, ids, c, n)
                    c = map_event(c, FuncSwap({pick4: ex.choose(list(range(1, n + 1)))}))  # random player
                    copies.append(c)
                inserts.append((lst, e, copies))
                report.append(f"{'/'.join(path)}: 'players = 4' -> 5..8")
            else:
                count_events(kids(e), path + [e[1][1] if e[0] == 3 else "#"])

    count_events(sheet[1], ["maps_logic"])

    # 4. events that do something to every player in one list (start of round, end of round,
    #    'nobody is flying through a teleporter') get the same for 5..8
    def all_players(lst, path):
        for e in lst:
            if not (isinstance(e, list) and e[0] in (0, 3)) or e[0] == 3 and (
                    e[1][1] == "teleport - 3" or re.fullmatch(r"player\d_osn", e[1][1])):
                continue
            if e[0] == 0 and count_of(e, ex) is not None:
                continue  # 'players = N' events: handled above
            if e[0] == 0:
                for is_cond, items in ((False, e[7]), (True, e[6])):
                    about = [it for it in items if any(mentions(P, ex, it, k, is_cond) for k in range(1, 5))]
                    nums = {k for k in range(1, 5) if any(mentions(P, ex, it, k, is_cond) for it in items)}
                    if is_cond and not all(c[5] for c in about):
                        continue  # 'all of them' conditions only when they're 'nobody is ...' (inverted)
                    if nums == {1, 2, 3, 4}:
                        before = len(items)
                        new_items = expand_runs(P, ex, ids, items, 8, is_cond)
                        if is_cond:
                            e[6] = new_items
                        else:
                            e[7] = new_items
                        report.append(f"{'/'.join(path)}: {'conditions' if is_cond else 'actions'} for p1-p4 -> +{len(new_items) - before} for p5-p8")
            all_players(kids(e), path + [e[1][1] if e[0] == 3 else "#"])

    all_players(sheet[1], ["maps_logic"])

    # 5. the win screen: 'it' = k -> picture k, colour k
    win = find_group(sheet[1], "win")
    shown = next(e for e in kids(win) if e[0] == 0 and any(
        c[0] == -1 and "LayerVisible" in str(c) or True for c in e[6]) and len(kids(e)) == 4)
    v4 = kids(shown)[3]
    colors = {k: TARGET_RGB[k][0] + (TARGET_RGB[k][1] << 8) + (TARGET_RGB[k][2] << 16) for k in NEW}
    for k in NEW:
        c = fresh(P, ex, ids, v4)
        set_compare_const(c, VODA_SID, ex.number(k))
        for a in c[7]:
            if a[6] and a[6][0][0] == 0 and isinstance(a[6][0][1], list):
                v = ex.const(a[6][0][1][0])
                if v == "3":
                    a[6][0][1] = [ex.number(k - 1)]  # picture
                elif v and v.isdigit() and int(v) > 1000:
                    a[6][0][1] = [ex.number(colors[k])]  # colour
        shown[8].append(c)
    report.append("win: 'it' = 5..8 -> pictures and colours")

    # 6. the teleport powerup: swap places with a random other player, written out per player count
    tele = find_group(sheet[1], "teleport - 3")
    four = next(e for e in kids(tele) if e[0] == 0 and count_of(e, ex) == 4)
    rows = [k for k in kids(four) if k[0] == 0]
    p4row = next(r for r in rows if mentions(P, ex, r[6][0], 4, True))
    swap41 = next(g for g in kids(p4row) if any(mentions(P, ex, a, 1, False) for a in g[7]))
    # learn where 'choo = 1' sits by comparing the p4->p1 and p4->p2 swaps
    swap42 = next(g for g in kids(p4row) if any(mentions(P, ex, a, 2, False) for a in g[7]))
    varying, maps, problems = learn(P, ex, [(swap41, (1, 4)), (swap42, (2, 4))], (swap41, (1, 4)))
    if problems:
        bad = True
        report.append(f"teleport powerup PROBLEMS {problems}")

    def swap(i, j):
        return remap_numbers(P, ex, ids, swap41, {4: i, 1: j}, varying)

    # check: rebuilding p4's existing swaps gives the same events
    for g in kids(p4row):
        j = next(k for k in (1, 2, 3) if any(mentions(P, ex, a, k, False) for a in g[7]))
        if canon_raw(swap(4, j)) != canon_raw(g):
            bad = True
            report.append(f"teleport powerup: rebuilt p4->p{j} swap differs")

    def chooser(row, i, n):
        for a in row[7]:
            if len(a) > 6 and a[6] and a[6][0] == [11, CHOO_SID]:
                a[6][1] = [7, [ex.choose([k for k in range(1, n + 1) if k != i]), a[6][1][1][1]]]

    tele_new = []
    for n in range(5, 9):
        ev = fresh(P, ex, ids, four)
        set_compare_const(ev, PLAYERS_COUNT_SID, ex.number(n))
        new_rows = []
        for i in range(1, n + 1):
            base = next((r for r in kids(ev) if r[0] == 0 and mentions(P, ex, r[6][0], i, True)), None) \
                if i <= 4 else map_event(p4row, StrRemap(P, ex, ids, {4: i}, {}))
            row = base
            row[8] = [swap(i, j) for j in range(1, n + 1) if j != i]
            chooser(row, i, n)
            new_rows.append(row)
        ev[8] = [k for k in kids(ev) if k[0] != 0] + new_rows
        tele_new.append(ev)
    inserts.append((kids(tele), four, tele_new))
    report.append("teleport powerup: players = 5..8 -> swap with any of the others")

    print("\n".join(report))
    if bad:
        sys.exit("stopped: some copies didn't check out (see PROBLEMS)")

    # apply the inserts (each after its anchor event)
    for lst, anchor, new in inserts:
        at = next(i for i, e in enumerate(lst) if e is anchor)
        lst[at + 1:at + 1] = new

    make_pictures(p, P, DRY)
    n = add_instances(p, P, ids)
    print(f"{n} layout instances added; {len(ex.added)} expressions added")
    if DRY:
        if os.environ.get("ADD_PLAYERS_DUMP"):  # for checking the result without writing anything
            json.dump({"raw": raw, "funcs": ex.funcs}, open(os.environ["ADD_PLAYERS_DUMP"], "w"))
        print("dry run: nothing written")
        return
    ex.save()
    map_tool.dump(raw)
    print("done. now run: python3 tools/gen_powerup_tables.py")


def canon_raw(e):
    """Compare two events ignoring SIDs, event numbers and the order of non-trigger conditions."""
    e = map_event(e, _NoSid())

    def sort_conds(x):
        if isinstance(x, list) and x and x[0] in (0, 3):
            if len(x[6]) > 1:
                x[6] = x[6][:1] + sorted(x[6][1:], key=json.dumps)
            for k in kids(x):
                sort_conds(k)
    sort_conds(e)
    return json.dumps(e)


class _NoSid(Identity):
    def sid(self, s): return "S"
    def evnum(self, n): return 0


if __name__ == "__main__":
    main()

"""Scan data.json for the powerup events and write the SID tables used by scripts/mods.js.

Run from the repo root:  python3 tools/gen_powerup_tables.py
Re-run it whenever the powerup/clone/tag events in data.json change (writes scripts/mods_tables.js).
"""
import json, re

src = open('scripts/c3runtime.js').read()
m = re.search(r'self\.C3_GetObjectRefTable = function\(\) \{\s*return \[(.*?)\];', src, re.S)
refs = [x.strip().split('.')[-1] for x in m.group(1).split(',') if x.strip()]
d = json.load(open('data.json'))['project']
objs = [o[0] for o in d[3]]
PLAYERS = {f'p{k}' for k in range(1, 9)}
# constant expressions used by the powerup actions (index -> value, from C3_ExpressionFuncs)
CONST = {165: 1200, 167: 600, 169: 1500, 159: 1800, 161: 1000, 170: 2000, 182: 200, 166: 7}
NORMAL = {'speed': 600, 'jump': 1000, 'gravity': 2000}
STAT = {'SetMaxSpeed': 'speed', 'SetJumpStrength': 'jump', 'SetGravity': 'gravity'}
BUFF_NAME = {'Speed - 1': 'speed', 'Jump- 2': 'jump', 'shield - 4': 'shield', 'super - 5': 'super',
             'fly- 6': 'fly', 'small - 8': 'small', 'big - 9': 'big', 'trampoline': 'trampoline'}
CATEGORY = {'small': 'size', 'big': 'size'}

stat_acts, waits = {}, {}

def player_of(ev):
    for c in ev[6]:
        if objs[c[0]] in PLAYERS and refs[c[1]] == 'OnCollision':
            return objs[c[0]]

def walk(evs, buff, player):
    for e in evs:
        if e[0] not in (0, 3):
            continue
        b = BUFF_NAME.get(e[1][1], buff) if e[0] == 3 else buff
        p = player_of(e) or player
        for a in e[7]:
            name = refs[a[1]]
            if not b:
                continue
            if name in STAT and objs[a[0]] in PLAYERS:
                expr = a[6][0][1][0]
                stat = STAT[name]
                val = CONST[expr]
                stat_acts[a[3]] = [b, stat, 'reset' if val == NORMAL[stat] else 'apply']
            elif name == 'Wait' and a[0] == -1 and a[6][0][1] == [166] and p and b != 'trampoline':
                waits[a[3]] = [p, b, CATEGORY.get(b, b)]
        if len(e) > 8 and isinstance(e[8], list):
            walk(e[8], b, p)

for es in d[6]:
    walk(es[1], None, None)

# clone powerup: the scripted jumps/waits inside the clone-spawning sub-events
clone_jumps, clone_waits = [], []

def collect_clone(evs, in_clone):
    for e in evs:
        if e[0] not in (0, 3):
            continue
        spawns = any(refs[a[1]] == 'CreateObject' and objs[a[6][0][1]] in PLAYERS for a in e[7])
        here = in_clone or (e[0] == 0 and spawns)
        if here:
            for a in e[7]:
                if refs[a[1]] == 'SimulateControl':
                    clone_jumps.append(a[3])
                elif refs[a[1]] == 'Wait' and a[0] == -1:
                    clone_waits.append(a[3])
        if len(e) > 8 and isinstance(e[8], list):
            collect_clone(e[8], here)

def find_group(evs, name):
    for e in evs:
        if e[0] == 3:
            if e[1][1] == name:
                return e
            g = find_group(e[8] if len(e) > 8 else [], name)
            if g:
                return g

for es in d[6]:
    g = find_group(es[1], 'trumpoline - 7')
    if g:
        collect_clone(g[8], False)

# jump/fall reactions (jump animation + jump puff): the game's OnJump/OnFall events for p1..p4
# act on every skin of that colour, so a clone jumping made the real player react too
jump_acts = {}

def collect_jumps(evs):
    for e in evs:
        if e[0] == 3:
            collect_jumps(e[8] if len(e) > 8 else [])
            continue
        if e[0] != 0:
            continue
        for c in e[6]:
            if objs[c[0]] in PLAYERS and refs[c[1]] in ('OnJump', 'OnFall') if c[0] >= 0 else False:
                for a in e[7]:
                    if refs[a[1]] in ('SetAnim', 'CreateObject'):
                        jump_acts[a[3]] = objs[c[0]]
        if len(e) > 8 and isinstance(e[8], list):
            collect_jumps(e[8])

for es in d[6]:
    collect_jumps(es[1])

# tags: "p<i> collides with p<j>" events, whose sub-events move "it" (global voda) from one player
# to the other. mods.js decides whether a tag may happen (shields, crown mode, no tagbacks), and
# skips the whole sub-event (puff, sound, ...) when it may not.
VODA = 149186097776654
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from add_players import Exprs
_ex = Exprs()
PLAYER_NUM = {i: int(_ex.const(i)) for i in range(len(_ex.funcs)) if _ex.const(i) in [str(k) for k in range(1, 9)]}
tags = {}

def collect_tags(evs):
    for e in evs:
        if e[0] == 3:
            collect_tags(e[8] if len(e) > 8 else [])
            continue
        if e[0] != 0:
            continue
        subs = e[8] if len(e) > 8 and isinstance(e[8], list) else []
        c = e[6][0] if e[6] else None
        if c and c[0] >= 0 and objs[c[0]] in PLAYERS and refs[c[1]] == 'OnCollision' and objs[c[-1][0][1]] in PLAYERS:
            for s in subs:
                if s[0] != 0:
                    continue
                sets = [a for a in s[7] if a[0] == -1 and refs[a[1]] == 'SetVar' and a[6][0] == [11, VODA]]
                held = [cd for cd in s[6] if cd[0] == -1 and refs[cd[1]] == 'CompareVar' and cd[-1][0] == [11, VODA]]
                if len(sets) == 1 and len(held) == 1:
                    frm = PLAYER_NUM[held[0][-1][2][1][0]]
                    to = PLAYER_NUM[sets[0][6][1][1][0]]
                    tags[sets[0][3]] = [frm, to, [a[3] for a in s[7] if a is not sets[0]]]
        collect_tags(subs)

for es in d[6]:
    collect_tags(es[1])

# SIDs stay numeric so they round exactly like the runtime's own JSON.parse of data.json
lines = [
    '// generated by tools/gen_powerup_tables.py - do not edit by hand',
    'self.TagModTables = {',
    '    STAT_ACTS: new Map(' + json.dumps([[k, v] for k, v in stat_acts.items()]) + '),',
    '    BUFF_WAITS: new Map(' + json.dumps([[k, v] for k, v in waits.items()]) + '),',
    '    CLONE_JUMPS: new Set(' + json.dumps(clone_jumps) + '),',
    '    CLONE_WAITS: new Set(' + json.dumps(clone_waits) + '),',
    '    JUMP_ACTS: new Map(' + json.dumps([[k, v] for k, v in jump_acts.items()]) + '),',
    '    TAGS: new Map(' + json.dumps([[k, v] for k, v in tags.items()]) + '),',
    '};',
]
open('scripts/mods_tables.js', 'w').write('\n'.join(lines) + '\n')
print('wrote scripts/mods_tables.js:', len(stat_acts), 'stat actions,', len(waits), 'buff waits,', len(clone_jumps), 'clone jumps,', len(jump_acts), 'jump reactions,', len(tags), 'tags')

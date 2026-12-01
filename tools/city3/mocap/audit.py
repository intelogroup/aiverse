# blender <clip>/cipher.blend -b --python audit.py -- <clip dir>  : grade a delivered bake against its own pose.json
# Same joint-level numbers the bake gate uses, for clips baked before the gate existed.
import json
import math
import sys
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view as proj
from mathutils import Vector

d = Path(sys.argv[sys.argv.index('--') + 1])
P = json.loads((d / 'pose.json').read_text())
F, (W, H) = P['frames'], P['size']
s = bpy.context.scene
rig = next(o for o in s.objects if o.type == 'ARMATURE')
PREF = next(p for p in ('mixamorig:', 'mixamorig', '') if rig.pose.bones.get(p + 'Hips'))
MAP = {'Lsh': 11, 'Rsh': 12, 'Lel': 13, 'Rel': 14, 'Lwr': 15, 'Rwr': 16,
       'Lhip': 23, 'Rhip': 24, 'Lkn': 25, 'Rkn': 26, 'Lank': 27, 'Rank': 28}
BON = {'Lsh': 'LeftArm', 'Rsh': 'RightArm', 'Lel': 'LeftForeArm', 'Rel': 'RightForeArm',
       'Lwr': 'LeftHand', 'Rwr': 'RightHand', 'Lhip': 'LeftUpLeg', 'Rhip': 'RightUpLeg',
       'Lkn': 'LeftLeg', 'Rkn': 'RightLeg', 'Lank': 'LeftFoot', 'Rank': 'RightFoot'}
JOINT = (('elbow', 'Lsh', 'Lel', 'Lwr'), ('elbow', 'Rsh', 'Rel', 'Rwr'),
         ('knee', 'Lhip', 'Lkn', 'Lank'), ('knee', 'Rhip', 'Rkn', 'Rank'))
LIM = {'joint2DMedian': 15, 'joint2DP90': 25, 'stepMax': 30, 'fingerStepWarn': 90}
CHAIN = {'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'} | {
    s + n for s in ('Left', 'Right') for n in ('Arm', 'ForeArm', 'Hand', 'UpLeg', 'Leg')}
FINGER_BONES = {'%sHand%s%d' % (s, d, j) for s in ('Left', 'Right')
                for d in ('Thumb', 'Index', 'Middle', 'Ring', 'Pinky') for j in (1, 2, 3)}


def ang(a, b):
    n = (a.length * b.length) or 1e-9
    return math.degrees(math.acos(max(-1.0, min(1.0, a.dot(b) / n))))


e2 = {'knee': [], 'elbow': []}
e3 = {'knee': [], 'elbow': []}
prev, steps, finger_steps = {}, {}, {}
for i in range(min(len(F), s.frame_end)):
    s.frame_set(i + 1)
    pw = {k: Vector(F[i]['world'][j]) for k, j in MAP.items()}
    pi = {k: Vector((F[i]['image'][j][0] * W, F[i]['image'][j][1] * H)) for k, j in MAP.items()}
    rw, rp = {}, {}
    for k, b in BON.items():
        p = rig.matrix_world @ rig.pose.bones[PREF + b].head
        rw[k] = Vector(p[:])
        q = proj(s, s.camera, p)
        rp[k] = Vector((q.x * W, (1 - q.y) * H))
    for tag, a, b, c in JOINT:
        e2[tag].append(abs(ang(pi[a] - pi[b], pi[c] - pi[b]) - ang(rp[a] - rp[b], rp[c] - rp[b])))
        e3[tag].append(abs(ang(pw[a] - pw[b], pw[c] - pw[b]) - ang(rw[a] - rw[b], rw[c] - rw[b])))
    for b in rig.pose.bones:
        short = b.name.replace(PREF, '')
        slot = steps if short in CHAIN else finger_steps if short in FINGER_BONES else None
        if slot is None:
            continue
        q = b.rotation_quaternion.copy()
        if b.name in prev:
            slot[b.name] = max(slot.get(b.name, 0.0),
                               math.degrees(prev[b.name].rotation_difference(q).angle))
        prev[b.name] = q

med = lambda v: sorted(v)[len(v) // 2]
p90 = lambda v: sorted(v)[int(len(v) * .9)]
print('AUDIT frames %d  camera %s  bones %d' % (min(len(F), s.frame_end), s.camera.name, len(rig.pose.bones)))
for tag in ('knee', 'elbow'):
    print('AUDIT %-5s 2D err median %.1f p90 %.1f max %.1f | 3D err median %.1f p90 %.1f' % (
        tag, med(e2[tag]), p90(e2[tag]), max(e2[tag]), med(e3[tag]), p90(e3[tag])))
worst = sorted(steps.items(), key=lambda kv: -kv[1])[:5]
print('AUDIT steps %s' % [(k.replace(PREF, ''), round(v, 1)) for k, v in worst])
fw = max(finger_steps.items(), key=lambda kv: kv[1], default=(None, 0.0))
if fw[0]:
    print('AUDIT fingers %s %.1f deg/frame%s' % (
        fw[0].replace(PREF, ''), fw[1],
        '  WARN > %d' % LIM['fingerStepWarn'] if fw[1] > LIM['fingerStepWarn'] else ''))
bad = []
for tag in ('knee', 'elbow'):
    if med(e2[tag]) > LIM['joint2DMedian'] or p90(e2[tag]) > LIM['joint2DP90']:
        bad.append('%s 2D median %.1f/p90 %.1f > %d/%d' % (
            tag, med(e2[tag]), p90(e2[tag]), LIM['joint2DMedian'], LIM['joint2DP90']))
if worst and worst[0][1] > LIM['stepMax']:
    bad.append('%s step %.1f > %d deg/frame' % (worst[0][0].replace(PREF, ''), worst[0][1], LIM['stepMax']))
print('AUDIT VERDICT %s %s' % ('fail' if bad else 'pass', '; '.join(bad)))
sys.exit(1 if bad else 0)

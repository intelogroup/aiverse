# usage: blender -b --python retarget.py -- <clip dir with pose.json>   (portrait 9:16 clip; MOVING=1 for a handheld camera, after cam.py)  -> cipher.blend, checks.json
# One standing person, one fixed front camera, whole body in frame, no props.
import bpy, json, math, os, sys
from pathlib import Path
from mathutils import Vector, Matrix, Quaternion, Euler
from mathutils.bvhtree import BVHTree
from bpy_extras.object_utils import world_to_camera_view

d = Path(sys.argv[sys.argv.index('--')+1]); data = json.loads((d/'pose.json').read_text())
F, fps, (W, H) = data['frames'], data['fps'], data['size']; N = len(F)
SIDES = ('Left', 'Right')
IDX = {'Left': dict(sh=11, el=13, wr=15, hip=23, kn=25, an=27, heel=29, toe=31),
       'Right': dict(sh=12, el=14, wr=16, hip=24, kn=26, an=28, heel=30, toe=32)}

def smooth(a, sigma):
    rad = int(3*sigma)+1; k = [math.exp(-j*j/(2*sigma*sigma)) for j in range(-rad, rad+1)]; t = sum(k); n = len(a)
    out = a[0]*0 if not isinstance(a[0], float) else 0.0
    return [sum((a[min(max(i+j, 0), n-1)]*k[j+rad] for j in range(-rad, rad+1)), start=a[0]*0)/t for i in range(n)]
def fill(seq):   # linear interpolation over missing frames
    known = [i for i, x in enumerate(seq) if x is not None]; assert known, 'never detected'
    out = []
    for i in range(len(seq)):
        a = max((k for k in known if k <= i), default=known[0]); b = min((k for k in known if k >= i), default=known[-1])
        t = 0 if a == b else (i-a)/(b-a)
        out.append([p.lerp(q, t) for p, q in zip(seq[a], seq[b])])
    return out
def track(seq, sigma):  # frames x points -> smoothed
    cols = [smooth([f[j] for f in seq], sigma) for j in range(len(seq[0]))]
    return [list(r) for r in zip(*cols)]

mpv = lambda p: Vector((p[0], p[2], -p[1]))   # mediapipe camera axes -> Blender, camera at -Y (proper rotation, no mirroring)
world = fill([[mpv(p) for p in f['world']] if 'world' in f else None for f in F])
# one-camera depth squashes a forearm pointing at the lens (0.73 of its length) and tips it sideways:
# keep the clip's median length, take the in-plane part from the picture and only the front/back sign from the model
if __import__('os').environ.get('MOVING') == '1':    # shortcut: still-phone clips never squashed (p10 0.90), left alone
    pts = fill([[Vector((p[0]*W, p[1]*H)) for p in f['image']] if 'image' in f else None for f in F])
    def torso_len(i):
        a = (world[i][11]+world[i][12]-world[i][23]-world[i][24])/2; b = (pts[i][11]+pts[i][12]-pts[i][23]-pts[i][24])/2
        return b.length / max(.05, math.hypot(a.x, a.z))
    ppm = smooth([torso_len(i) for i in range(len(F))], 4.0)
    for el, wr in ((13, 15), (14, 16)):
        L = sorted((w[wr]-w[el]).length for w in world)[len(world)//2]; n_fix = 0
        for i, w in enumerate(world):
            if (w[wr]-w[el]).length > .9*L: continue
            dp = pts[i][wr]-pts[i][el]; v = Vector((dp.x/ppm[i], 0, -dp.y/ppm[i]))
            if v.length > L: v *= L/v.length
            v.y = math.copysign(math.sqrt(max(0, L*L - v.x*v.x - v.z*v.z)), w[wr].y - w[el].y)
            shift = w[el] + v - w[wr]; n_fix += 1
            for j in (wr, wr+2, wr+4, wr+6): w[j] = w[j] + shift
        print('LENGTH', wr, round(L, 3), n_fix, flush=True)
# level the phone's pitch: a standing person's hips sit above the ankles, not in front or behind
lean = sorted(math.atan2(v.y, v.z) for v in ((w[23]+w[24])/2 - (w[27]+w[28])/2 for w in world))[N//2]
fix = Quaternion((1, 0, 0), lean)
# an arm hidden behind the body is only a guess: bridge it (relative to its shoulder) from the frames where it was seen
MOVING = __import__('os').environ.get('MOVING') == '1'     # handheld camera: tilt per frame from cam.json, root stays in place
def occluded(e):     # MOVING: listed for the checks and the report only; the weighted average above handles them
# runs where elbow/wrist visibility drops under .5, widened while it stays under .8
    v = [min(f['vis'][e], f['vis'][e+2]) if 'vis' in f else 0 for f in F]
    out, run = [], []
    for i, x in enumerate(v+[1]):
        if x < (.5 if MOVING else .8): run.append(i)
        else:
            if run and min(v[k] for k in run) < (.2 if MOVING else .5): out += run
            run = []
    return out
hidden = {side: occluded(e) for side, e in (('Left', 13), ('Right', 14))}
for side, sh in (('Left', 11), ('Right', 12)):
    gone = set() if MOVING else set(hidden[side])
    if not gone: continue
    for j in (sh+2, sh+4, sh+6, sh+8, sh+10):
        rel = fill([None if i in gone else [w[j]-w[sh]] for i, w in enumerate(world)])
        for i in gone: world[i][j] = world[i][sh] + rel[i][0]
    print('HIDDEN', side, len(gone), sorted(gone)[:5], sorted(gone)[-5:], flush=True)
fixes = [fix]*len(world)
if MOVING: fixes = [mpv(u).rotation_difference(Vector((0, 0, 1))) for u in json.loads((d/'cam.json').read_text())['up']]
world = track([[q @ p for p in w] for q, w in zip(fixes, world)], 1.2)
if MOVING:   # blurred or half-hidden arms: average each joint (relative to its shoulder) weighted by how well it was seen
    vis = [f.get('vis', [0]*33) for f in F]; raw_w = [list(w) for w in world]
    for sh in (11, 12):
        for j in (sh+2, sh+4, sh+6, sh+8, sh+10):
            seen_j = min(j, sh+4)
            for i in range(len(F)):
                tot = Vector((0, 0, 0)); n = 0.0
                for k in range(max(0, i-8), min(len(F), i+9)):
                    wt = math.exp(-.5*((k-i)/2.0)**2)*(vis[k][seen_j]**4 + .02); tot += (raw_w[k][j]-raw_w[k][sh])*wt; n += wt
                world[i][j] = raw_w[i][sh] + tot/n
def clean_hand(side):
    raw = [[q @ mpv(p) for p in f[side]] if side in f else None for q, f in zip(fixes, F)]
    def axes(h):
        a = (h[9]-h[0]).normalized(); return a, a.cross(h[5]-h[17]).normalized()
    def gap(i, j):
        return max(math.degrees(x.angle(y)) for x, y in zip(axes(raw[i]), axes(raw[j])))
    bad = []   # a detection that disagrees with most of its neighbours is a misread (palm/back flip)
    for i in range(N):
        near = [j for j in range(max(0, i-6), min(N, i+7)) if j != i and raw[j]]
        if raw[i] and len(near) >= 4 and sorted(gap(i, j) for j in near)[len(near)//2] > 50: bad.append(i)
    for i in bad + ([] if MOVING else hidden[side]): raw[i] = None
    print('REJECTED', side, len(bad), bad[:12])
    return track(fill(raw), 1.5)
handlm = {s_: clean_hand(s_) for s_ in SIDES}
img = track(fill([[Vector((p[0]*W, p[1]*H)) for p in f['image']] if 'image' in f else None for f in F]), 1.2)

# ---- rig
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(Path.home()/'Developer/aiverse/apps/console/public/assets/cast-cipher.glb'))
s = bpy.context.scene
r = next(o for o in s.objects if o.type == 'ARMATURE')
body, headmesh = bpy.data.objects['Soldier_body'], bpy.data.objects['Soldier_head']
bpy.data.objects.remove(bpy.data.objects['Icosphere'])
r.animation_data_clear()
for b in r.pose.bones: b.matrix_basis.identity(); b.rotation_mode = 'QUATERNION'
up = bpy.context.view_layer.update; up()
bone = lambda n: r.pose.bones['mixamorig:'+n]
rw = r.matrix_world.copy(); ri = rw.inverted(); basis = rw.to_quaternion()
pos = lambda n: rw @ bone(n).head
rest = {b.name: b.matrix.copy() for b in r.pose.bones}
rpos = {b.name.split(':')[-1]: rw @ b.head for b in r.pose.bones}
def turn(b, q):   # absolute: rest orientation rotated by world quaternion q, attached to the posed parent
    t = (basis.inverted() @ q @ basis).to_matrix().to_4x4() @ rest[b.name]
    t.translation = b.head.copy(); b.matrix = t; up()
def frame(f, n):
    f = f.normalized(); n = (n - f*n.dot(f)).normalized()
    return Matrix((f, n, f.cross(n))).transposed()
def rot(f, n, f0, n0): return (frame(f, n) @ frame(f0, n0).transposed()).to_quaternion()
X, Y, Z = Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1))
FWD = -Y

DIGITS = ('Thumb', 'Index', 'Middle', 'Ring', 'Pinky')
rest_hand = {}
for side in SIDES:
    h, i1, p1 = rpos[side+'Hand'], rpos[side+'HandIndex1'], rpos[side+'HandPinky1']
    fw = (i1+p1)/2 - h; n = fw.cross(i1-p1).normalized(); sign = 1
    if n.dot(rpos[side+'HandThumb2'] - h) < 0: n, sign = -n, -1
    rest_hand[side] = (fw.normalized(), n, sign)
def hand_frame(lm, side):
    fw = (lm[5]+lm[17])/2 - lm[0]
    return fw.normalized(), fw.cross(lm[5]-lm[17]).normalized()*rest_hand[side][2]

L1 = (rpos['LeftLeg']-rpos['LeftUpLeg']).length; L2 = (rpos['LeftFoot']-rpos['LeftLeg']).length
ANKLE_Z = rpos['LeftFoot'].z
torso_rig = (rpos['LeftArm'].z + rpos['RightArm'].z)/2 - rpos['LeftUpLeg'].z
mid = lambda w, a, b: (w[a]+w[b])/2
torso_px = sorted((mid(m, 11, 12) - mid(m, 23, 24)).length for m in img)[N//2]
scale = torso_rig/torso_px      # metres of rig per source pixel
med = lambda a: sorted(a)[len(a)//2]

# head pitch: the nose sits below the ears even when level
pitch0 = med([math.atan2((v := w[0]-mid(w, 7, 8)).z, math.hypot(v.x, v.y)) for w in world])
def torso_q(w, m):
    spine = mid(w, 11, 12) - mid(w, 23, 24)
    pelvis = rot(spine.normalized()*.3 + Z*.7, w[23]-w[24], Z, X)
    chest = rot(spine, w[11]-w[12], Z, X)
    ears = (w[7]-w[8]).copy(); nose = w[0]-mid(w, 7, 8)
    e = m[7]-m[8]; ears.z = ears.z if MOVING else -e.y/e.x*ears.x      # head roll from the picture: the model's own roll sits ~13 deg off
    head = rot(ears, Quaternion(ears.normalized(), pitch0) @ nose, X, FWD)
    return pelvis, chest, head

# forward bend: one-camera model depth reads it far too shallow, so take it from how much the torso shortens in the picture
def ramp(x): return max(0.0, min(1.0, x))
def bend_from(r, k=.12):     # solves r = cos(a)/(1 - k sin(a)); shortcut: k = half torso / camera distance for a full-body phone clip
    return next((a/200 for a in range(24, 158) if math.cos(a/200)/(1-k*math.sin(a/200)) <= r), .785)
assert abs(bend_from(.85)-math.radians(36)) < .08 and bend_from(.85) < bend_from(.8)
dist2 = lambda m, a, b: (m[a]-m[b]).length
torso_r = smooth([(mid(m, 11, 12)-mid(m, 23, 24)).length for m in img], 2.0)
torso_r = [t/sorted(torso_r)[N//2] for t in torso_r]
face = {k: sorted(dist2(m, *k) for m in img)[N//2] for k in ((7, 8), (2, 5))}
face_r = smooth([max(dist2(m, *k)/face[k] for k in face) for m in img], 2.0)
wpitch = [math.atan2(-(v := mid(w, 11, 12)-mid(w, 23, 24)).y, v.z) for w in world]
upright = sorted(wpitch)[N//2]
def torso_target(i):         # radians forward of upright
    if MOVING: return moving_bend[i]
    a = wpitch[i]-upright
    gate = ramp((.95-torso_r[i])/.07) * ramp((face_r[i]-1.04)/.08)    # shorter torso AND face closer to camera
    return a + gate*max(0.0, bend_from(torso_r[i])-a)
fwd_fix = [0.0]*N
if MOVING:   # model pitch minus its standing bias; a front-on bow is topped up from how the torso foreshortens against shoulder width
    sh_yaw = [math.degrees(math.atan2((v := w[11]-w[12]).y, v.x)) for w in world]
    front = [abs(a) < 35 for a in sh_yaw]
    tw = smooth([(mid(m, 11, 12)-mid(m, 23, 24)).length/max(1.0, (m[11]-m[12]).length) for m in img], 1.5)
    nose_drop = smooth([(m[0].y-mid(m, 7, 8).y)/max(1.0, (m[11]-m[12]).length) for m in img], 1.5)
    standing = sorted(tw[i] for i in range(N) if front[i]) or sorted(tw)
    tw_up = standing[int(len(standing)*.8)]
    bias = med([wpitch[i] for i in range(N) if front[i] and tw[i] > .75*tw_up] or wpitch)
    ups_ = json.loads((d/'cam.json').read_text())['up']
    def bow(i):
        a = wpitch[i]-bias
        if not front[i]: return a
        down = math.asin(max(-1, min(1, -ups_[i][2])))
        img_a = math.acos(min(1.0, tw[i]/tw_up*math.cos(down))) - down
        gate = ramp((.8-tw[i]/tw_up)/.2) * ramp((nose_drop[i]-.16)/.06)    # foreshortened AND face turned down
        return a + gate*max(0.0, img_a-a)
    moving_bend = smooth([bow(i) for i in range(N)], 1.5)

# ---- legs: ankle targets and hip path from the picture (planted feet must not slide)
foot_yaw = {s_: med([math.atan2((v := w[IDX[s_]['toe']]-w[IDX[s_]['heel']]).x, -v.y) for w in world]) for s_ in SIDES}
ankle_med = {s_: Vector((med([(w[IDX[s_]['an']]-mid(w, 23, 24)).x for w in world]),
                         med([(w[IDX[s_]['an']]-mid(w, 23, 24)).y for w in world]), 0)) for s_ in SIDES}
leg_world = med([ (mid(w, 23, 24) - mid(w, 27, 28)).length for w in world])
leg_rig = L1 + L2
hipw = (rpos['LeftUpLeg']-rpos['RightUpLeg']).length
wscale = leg_rig/leg_world
targets, planted = {}, {}
for s_ in SIDES:
    path = [m[IDX[s_]['an']] for m in img]
    cx, cy = med([p.x for p in path]), med([p.y for p in path])
    spread = max(math.dist((p.x, p.y), (cx, cy)) for p in path)/torso_px
    planted[s_] = spread < .2
    base = Vector((ankle_med[s_].x*wscale, ankle_med[s_].y*wscale*.5, ANKLE_Z))
    if planted[s_]: targets[s_] = [base]*N
    else:
        dx = smooth([(p.x-cx)*scale for p in path], 3.0); dz = smooth([max(0, cy-p.y)*scale for p in path], 3.0)
        targets[s_] = [base + Vector((dx[i], 0, dz[i])) for i in range(N)]
hx = [mid(m, 23, 24).x for m in img]; ankle_cx = med([mid(m, 27, 28).x for m in img])
rise = [mid(m, 27, 28).y - mid(m, 23, 24).y for m in img]
stand = math.sqrt(max(.01, (leg_rig*.985)**2 - (abs(targets['Left'][0].x-targets['Right'][0].x)-hipw)**2/4)) + ANKLE_Z
top = sorted(rise)[int(N*.9)]
hips_rest_off = rpos['Hips'].z - rpos['LeftUpLeg'].z
hip_path = smooth([Vector(((hx[i]-ankle_cx)*scale, 0, stand + hips_rest_off - max(0, top-rise[i])*scale)) for i in range(N)], 2.0)

if MOVING:     # legs from the model, hip height so the lower foot stands on the floor; no travel across the room
    foot_yaw_t = {s_: smooth([(w[IDX[s_]['toe']]-w[IDX[s_]['heel']]).xy.normalized().to_3d() for w in world], 3.0) for s_ in SIDES}
    rel = {s_: [(w[IDX[s_]['an']]-mid(w, 23, 24))*wscale for w in world] for s_ in SIDES}
    hz = smooth([ANKLE_Z - min(rel[s_][i].z for s_ in SIDES) for i in range(N)], 3.0)
    hip_path = [Vector((0, 0, h + hips_rest_off)) for h in hz]
    for s_ in SIDES:
        targets[s_] = [Vector((rel[s_][i].x, rel[s_][i].y, max(ANKLE_Z, hz[i]+rel[s_][i].z))) for i in range(N)]
        planted[s_] = False

def leg_ik(side, target, pole):
    up_, kn = bone(side+'UpLeg'), bone(side+'Leg')
    hip = rw @ up_.head; delta = target - hip
    dist = min(delta.length, (L1+L2)*.999); u = delta.normalized()
    a = (L1*L1 - L2*L2 + dist*dist)/(2*dist); h = math.sqrt(max(0, L1*L1 - a*a))
    p = (pole - u*pole.dot(u)).normalized()
    knee = hip + u*a + p*h; ankle = hip + u*dist
    down = -Z
    turn(up_, rot(knee-hip, p, down, FWD)); turn(kn, rot(ankle-knee, p, down, FWD))

def limit(qs, step=14):   # cap the turn rate, run both ways and average so there is no lag
    def run(seq):
        out = [seq[0]]
        for q in seq[1:]:
            q = q.copy(); q.make_compatible(out[-1])
            ang = math.degrees(out[-1].rotation_difference(q).angle); ang = min(ang, 360-ang)
            out.append(out[-1].slerp(q, step/ang) if ang > step else q)
        return out
    a, b = run(qs), run(qs[::-1])[::-1]
    for x, y in zip(a, b): y.make_compatible(x)
    return [x.slerp(y, .5) for x, y in zip(a, b)]
PALM = {side: limit([rot(*hand_frame(h, side), *rest_hand[side][:2]) for h in handlm[side]], 9 if MOVING else 14) for side in SIDES}
twist_prev = {}
camup = json.loads((d/'cam.json').read_text())['up'] if MOVING else None
def pose(i):
    w = world[i]
    hips = bone('Hips'); t = rest[hips.name].copy(); t.translation = ri @ hip_path[i]; hips.matrix = t; up()
    pelvis, chest, head = torso_q(w, img[i])
    if MOVING:      # model head pitch is off by tens of degrees from above: use how far the nose sits below the ears in the picture
        m = img[i]; down = math.asin(max(-1, min(1, -camup[i][2])))
        phi = math.asin(max(-1, min(1, (m[0].y-mid(m, 7, 8).y)/(.35*max(1.0, torso_px*.75))))) - down
        flat = (w[0]-mid(w, 7, 8)).xy.normalized().to_3d()
        head = rot(w[7]-w[8], flat*math.cos(phi) - Z*math.sin(phi), X, FWD)
    tip = Quaternion(X, fwd_fix[i]); pelvis, chest = tip @ pelvis, tip @ chest
    turn(hips, pelvis)
    for k, name in enumerate(('Spine', 'Spine1', 'Spine2'), 1): turn(bone(name), pelvis.slerp(chest, k/3))
    for side in SIDES: turn(bone(side+'Shoulder'), chest)
    turn(bone('Neck'), chest.slerp(head, .5 - .5*ramp(fwd_fix[i]/.5))); turn(bone('Head'), head)   # bent over: the neck goes with the chest
    for side in SIDES:
        I = IDX[side]; sg = 1 if side == 'Left' else -1
        yawq = Quaternion(Z, math.atan2(foot_yaw_t[side][i].x, -foot_yaw_t[side][i].y) if MOVING else foot_yaw[side])
        leg_ik(side, targets[side][i], (pelvis @ FWD)*.5 + (yawq @ FWD)*.5)
        turn(bone(side+'Foot'), yawq); turn(bone(side+'ToeBase'), yawq)
        u = (w[I['el']]-w[I['sh']]).normalized(); f = (w[I['wr']]-w[I['el']]).normalized()
        u0 = X*sg
        pole = f - u*f.dot(u); weight = min(1, pole.length/.35)
        fallback = chest @ FWD
        pole = pole.normalized()*weight + (fallback - u*fallback.dot(u)).normalized()*(1-weight)
        qu = rot(u, pole, u0, FWD)
        turn(bone(side+'Arm'), qu)
        fw0, n0, _ = rest_hand[side]
        qh = PALM[side][i]; n = qh @ n0
        swing = (qu @ u0).rotation_difference(f) @ qu
        palm_now = swing @ n0
        want = n - f*n.dot(f); have = palm_now - f*palm_now.dot(f)
        if want.length > .2 and have.length > .2:
            ang = have.angle(want) * (1 if have.cross(want).dot(f) > 0 else -1)
            prev = twist_prev.get(side, ang)
            ang += 2*math.pi*round((prev-ang)/(2*math.pi))      # no wrap at 180 deg
            ang = max(-2.6, min(2.6, ang)); ang = prev + max(-.2, min(.2, ang-prev)); twist_prev[side] = ang
            swing = Quaternion(f, ang*.6) @ swing
        turn(bone(side+'ForeArm'), swing)
        turn(bone(side+'Hand'), qh)
        lm = handlm[side][i]
        for di, digit in enumerate(DIGITS):
            first = 1 + di*4
            for j in range(1, 4):
                b = bone(f'{side}Hand{digit}{j}'); b.matrix_basis.identity(); up()
                nxt = r.pose.bones.get(f'mixamorig:{side}Hand{digit}{j+1}')
                cur = rw @ (nxt.head if nxt else b.tail) - rw @ b.head
                q = cur.rotation_difference(lm[first+j]-lm[first+j-1])
                m = (basis.inverted() @ q @ basis).to_matrix().to_4x4() @ b.matrix
                m.translation = b.head.copy(); b.matrix = m; up()

prior = {}
def key(b, fr):
    q = b.rotation_quaternion.copy()
    if b.name in prior and q.dot(prior[b.name]) < 0: q.negate()
    b.rotation_quaternion = q; prior[b.name] = q.copy(); b.keyframe_insert('rotation_quaternion', frame=fr)
names = ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'] + [s_+n for s_ in SIDES for n in
         ['Shoulder', 'Arm', 'ForeArm', 'Hand', 'UpLeg', 'Leg', 'Foot', 'ToeBase'] + [f'Hand{g}{j}' for g in DIGITS for j in (1, 2, 3)]]
have = []
for i in range(N):           # first pass: where does the rig torso actually point
    pose(i)
    v = (pos('LeftArm')+pos('RightArm')-pos('LeftUpLeg')-pos('RightUpLeg'))/2
    have.append(math.atan2(-v.y, v.z))
fwd_fix[:] = smooth([torso_target(i)-have[i] for i in range(N)], 1.5)
if MOVING:
    low = []
    for i in range(N):
        twist_prev.clear(); pose(i)
        low.append(min(pos(s_+'Foot').z for s_ in SIDES) - ANKLE_Z)
    low = smooth(low, 1.5)
    hip_path = [h - Vector((0, 0, low[i])) for i, h in enumerate(hip_path)]
    for s_ in SIDES: targets[s_] = [Vector((t.x, t.y, max(ANKLE_Z, t.z - low[i]))) for i, t in enumerate(targets[s_])]
# nothing stops a copied arm direction from entering the thick vest: swing the upper arm forward until clear
from mathutils.bvhtree import BVHTree
vgroup = {g.index: g.name.split(':')[-1] for g in body.vertex_groups}
in_torso = [bool(v.groups) and vgroup[max(v.groups, key=lambda g: g.weight).group] in ('Hips', 'Spine', 'Spine1', 'Spine2', 'Neck') for v in body.data.vertices]
def torso_tree():
    ev = body.evaluated_get(bpy.context.evaluated_depsgraph_get()); me = ev.to_mesh(); me.calc_loop_triangles()
    V = [ev.matrix_world @ v.co for v in me.vertices]
    tris = [tuple(t.vertices) for t in me.loop_triangles if all(in_torso[k] for k in t.vertices)]
    ev.to_mesh_clear(); return BVHTree.FromPolygons(V, tris)
def spin(b, q):      # world rotation about the bone's own head
    m = (basis.inverted() @ q @ basis).to_matrix().to_4x4() @ b.matrix
    m.translation = b.head.copy(); b.matrix = m; up()
def move_wrist(side, off):    # two-bone IK on top of the copied pose: wrist moves by off, hand keeps its orientation
    arm, fore, hand = bone(side+'Arm'), bone(side+'ForeArm'), bone(side+'Hand')
    S_, E_, W_ = pos(side+'Arm'), pos(side+'ForeArm'), pos(side+'Hand'); keep = (rw @ hand.matrix).to_quaternion()
    l1, l2 = (E_-S_).length, (W_-E_).length; T = W_ + off
    reach = max(abs(l1-l2)*1.05, min((l1+l2)*.999, (T-S_).length))
    bend_now = (E_-S_).angle(W_-E_); bend_want = math.acos(max(-1, min(1, (reach*reach-l1*l1-l2*l2)/(2*l1*l2))))
    axis = (E_-S_).cross(W_-E_)
    if axis.length > 1e-6: spin(fore, Quaternion(axis.normalized(), bend_want-bend_now))
    spin(arm, (pos(side+'Hand')-S_).rotation_difference(T-S_))
    spin(hand, keep @ (rw @ hand.matrix).to_quaternion().inverted())
def chest_q(): return (rw @ bone('Spine2').matrix).to_quaternion() @ (rw @ rest['mixamorig:Spine2']).to_quaternion().inverted()
def arm_points(side):
    el, wr, tip = pos(side+'ForeArm'), pos(side+'Hand'), pos(side+'HandMiddle2')
    return [el.lerp(wr, t) for t in (.35, .6, .85, 1.0)] + [wr.lerp(tip, .6), tip]
def inside(tree, p):
    loc, nor, _, dist = tree.find_nearest(p)
    return dist < .10 and (p-loc).dot(nor) < CLEAR
CLEAR = .0      # half a forearm: the bone line has to stay this far outside the vest
def push_needed(side, tree):     # how far forward (chest frame) the wrist must go
    total = Vector((0, 0, 0))
    for _ in range(16):
        if not any(inside(tree, p) for p in arm_points(side)): break
        step = chest_q() @ FWD * .01
        move_wrist(side, step); total += FWD * .01
    return total
need = {side: [] for side in SIDES}
twist_prev.clear()
for i in range(N):
    pose(i); tree = torso_tree()
    for side in SIDES: need[side].append(push_needed(side, tree))
for side in SIDES:     # widen then smooth, so the push eases in and out and keeps its peak
    wide = [max(need[side][max(0, i-3):i+4], key=lambda v: v.length) for i in range(N)]
    print('PUSH', side, sum(v.length > .005 for v in need[side]), 'max cm', round(100*max(v.length for v in need[side])), flush=True)
    need[side] = smooth(wide, 1.5)
twist_prev.clear()
print('BEND max target deg', round(math.degrees(max(torso_target(i) for i in range(N)))), flush=True)
for i in range(N):
    pose(i)
    for side in SIDES:
        v = need[side][i]
        if v.length > .001: move_wrist(side, chest_q() @ v)
    for n in names: key(bone(n), i+1)
    bone('Hips').keyframe_insert('location', frame=i+1)
    if i % 100 == 0: print('PROGRESS', i, flush=True)
s.render.fps = round(fps); s.frame_start = 1; s.frame_end = N

# ---- studio, camera matched to the source framing
def mat(n, c):
    m = bpy.data.materials.new(n); m.use_nodes = True
    bs = next(x for x in m.node_tree.nodes if x.type == 'BSDF_PRINCIPLED')
    bs.inputs['Base Color'].default_value = (*c, 1); bs.inputs['Roughness'].default_value = .85; return m
def plane(n, loc, size, color):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc); o = bpy.context.object; o.name = n; o.scale = size; o.data.materials.append(mat(n, color))
plane('floor', (0, 0, -.02), (8, 8, .02), (.32, .2, .09))
plane('wall', (0, 1.5, 1.4), (8, .05, 3), (.6, .58, .52))
wo = bpy.data.worlds.new('w'); s.world = wo; wo.use_nodes = True
bg = next(x for x in wo.node_tree.nodes if x.type == 'BACKGROUND'); bg.inputs['Color'].default_value = (.5, .52, .55, 1); bg.inputs['Strength'].default_value = .7
for loc, e, size in (((-1.6, -2.2, 2.4), 80, 1.5), ((1.8, -1.4, 1.4), 35, 1.2), ((0, .8, 2.3), 40, 1)):
    l = bpy.data.lights.new('a', 'AREA'); l.energy = e; l.size = size
    o = bpy.data.objects.new('a', l); s.collection.objects.link(o); o.location = loc
    o.rotation_euler = (Vector((0, 0, .7))-Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
s.render.resolution_x, s.render.resolution_y = 540, round(540*H/W)
zn, za = [], []
for i in range(0, N, 10):
    s.frame_set(i+1); zn.append(pos('Head').z + .05); za.append((pos('LeftFoot').z + pos('RightFoot').z)/2)
vn = med([m[0].y for m in img])/H; va = med([mid(m, 27, 28).y for m in img])/H
DIST, ZC, SENSOR = 4.0, .8, 32.0
k = (va-vn)*DIST/(med(zn)-med(za)); shift = vn - .5 + k*(med(zn)-ZC)/DIST
def cam(n, loc, rotz, lens, sh):
    c = bpy.data.cameras.new(n); c.sensor_fit = 'VERTICAL'; c.sensor_height = SENSOR; c.lens = lens; c.shift_y = sh
    o = bpy.data.objects.new(n, c); s.collection.objects.link(o); o.location = loc; o.rotation_euler = (math.pi/2, 0, rotz); return o
hipcx = med([p.x for p in hip_path])
k *= .92; shift = .5 + (shift-.5)*.92   # margin so a reaching hand stays in frame
s.camera = cam('front', (-(med(hx)-W/2)*scale + hipcx, -DIST, ZC), 0, k*SENSOR, shift)
cam('side', (-DIST, 0, ZC), -math.pi/2, k*SENSOR, shift)
if MOVING:     # level, fixed, whole body with room for a kick
    for o in (s.camera, bpy.data.objects['side']):
        o.data.lens = DIST*SENSOR/2.5; o.data.shift_y = 0
    s.camera.location.x = 0

# ---- checks against the picture (not against the curves that drove the rig)
def px(p): q = world_to_camera_view(s, cam_, p); return Vector((q.x*W, (1-q.y)*H))
def pxd(p): q = world_to_camera_view(s, s.camera, p); return Vector((q.x*W, (1-q.y)*H))   # delivered camera
cam_ = s.camera
if MOVING:     # compare against the picture through a camera tilted like the phone was
    cam_ = cam('check', (0, -DIST, ZC), 0, DIST*SENSOR/2.5, 0); cam_.rotation_mode = 'QUATERNION'
g = bpy.context.evaluated_depsgraph_get()
def verts(o):
    ev = o.evaluated_get(g); m = ev.to_mesh(); m.calc_loop_triangles()
    vs = [ev.matrix_world @ q.co for q in m.vertices]; tr = [tuple(f.vertices) for f in m.loop_triangles]; ev.to_mesh_clear(); return vs, tr
handv = {s_: [q.index for q in body.data.vertices if any(body.vertex_groups[wg.group].name.startswith(f'mixamorig:{s_}Hand') and wg.weight > .5 for wg in q.groups)] for s_ in SIDES}
SEG = {}; bend = []; wr = {}; ankles = {s_: [] for s_ in SIDES}; soles = []; hits = []; steps = {}; last = {}; openness = {}
joints = {}      # joint angles (not segment directions): what the eye reads as a wrong knee or elbow
def adiff(a, b): return abs(math.degrees(math.atan2(a.x*b.y-a.y*b.x, a.dot(b))))
def jang(a, b): return math.degrees(a.angle(b)) if a.length > 1e-9 and b.length > 1e-9 else 0.0
for i in range(N):
    s.frame_set(i+1); m = img[i]
    if MOVING:
        cam_.location = Vector((0, 0, ZC)) + fixes[i] @ Vector((0, -DIST, 0))
        cam_.rotation_quaternion = fixes[i] @ Euler((math.pi/2, 0, 0)).to_quaternion(); bpy.context.view_layer.update()
    P = {n: px(pos(n)) for n in [s_+x for s_ in SIDES for x in ('Arm', 'ForeArm', 'Hand', 'UpLeg', 'Leg', 'Foot')]}
    for side in SIDES:      # joint angle error straight off the picture vs the same camera on the rig
        I = IDX[side]
        for tag, a, b, c, A, B, C in (('elbow', I['sh'], I['el'], I['wr'], 'Arm', 'ForeArm', 'Hand'),
                                      ('knee', I['hip'], I['kn'], I['an'], 'UpLeg', 'Leg', 'Foot')):
            joints.setdefault(tag, []).append(abs(jang(m[a]-m[b], m[c]-m[b]) -
                                                  jang(pxd(pos(side+A))-pxd(pos(side+B)),
                                                       pxd(pos(side+C))-pxd(pos(side+B)))))
    pairs = {}
    for side in SIDES:
        I = IDX[side]
        for label, a, b, A, B in (('upperarm', 'sh', 'el', 'Arm', 'ForeArm'), ('forearm', 'el', 'wr', 'ForeArm', 'Hand'),
                                  ('thigh', 'hip', 'kn', 'UpLeg', 'Leg'), ('shin', 'kn', 'an', 'Leg', 'Foot')):
            pairs[label+side] = (m[I[b]]-m[I[a]], P[side+B]-P[side+A])
        hipP_ = (P['LeftUpLeg']+P['RightUpLeg'])/2
        tl = (P['LeftArm']+P['RightArm']-P['LeftUpLeg']-P['RightUpLeg']).length/2
        src_u, rig_u = torso_px, tl
        if MOVING:    # the phone moves closer and further, and a bow collapses the torso: per-frame size, same rule both sides
            src_u = max((mid(m, 11, 12)-mid(m, 23, 24)).length, (m[11]-m[12]).length)
            rig_u = max(tl, (P['LeftArm']-P['RightArm']).length)
        wr.setdefault(side, []).append(((m[I['wr']]-mid(m, 23, 24))/src_u, (P[side+'Hand']-hipP_)/rig_u))
        ankles[side].append(pos(side+'Foot'))
        lm = handlm[side][i]
        src_open = sum((lm[t]-lm[0]).length for t in (8, 12, 16, 20))/4/(lm[9]-lm[0]).length
        rig_open = sum((pos(f'{side}Hand{g_}3')-pos(side+'Hand')).length for g_ in DIGITS[1:])/4/(pos(side+'HandMiddle1')-pos(side+'Hand')).length
        openness.setdefault(side, []).append((src_open, rig_open))
        for n in ('Arm', 'ForeArm', 'Hand'):
            q = bone(side+n).rotation_quaternion.copy(); kk = side+n
            if kk in last: steps.setdefault(kk, []).append(math.degrees(q.rotation_difference(last[kk]).angle))
            last[kk] = q
    hipP = (P['LeftUpLeg']+P['RightUpLeg'])/2
    bend.append(((mid(m, 11, 12)-mid(m, 23, 24)).length, ((P['LeftArm']+P['RightArm'])/2-hipP).length,
                 mid(m, 23, 24).y-mid(m, 7, 8).y, hipP.y-px(pos('Head')+Z*.05).y))
    pairs['torso'] = (mid(m, 11, 12)-mid(m, 23, 24), (P['LeftArm']+P['RightArm']-P['LeftUpLeg']-P['RightUpLeg'])/2)
    hq = bone('Head').matrix.to_quaternion() @ rest['mixamorig:Head'].to_quaternion().inverted(); hq = basis @ hq @ basis.inverted()
    pairs['headtilt'] = (m[7]-m[8], px(pos('Head')+hq @ X*.07)-px(pos('Head')-hq @ X*.07))
    for kk, v in pairs.items(): SEG.setdefault(kk.replace('Left', '').replace('Right', ''), []).append((v[0].length, adiff(v[0], v[1])))
    if i % 3 == 0:
        bv, _ = verts(body); hv, ht = verts(headmesh); soles.append(min(q.z for q in bv))
        tree = BVHTree.FromPolygons(hv, ht)
        n_in = 0
        for side in SIDES:
            for j in handv[side][::4]:
                loc, nor, idx, dist = tree.find_nearest(bv[j])
                if dist is not None and dist < .05 and (bv[j]-loc).dot(nor) < -.004: n_in += 1
        if n_in > 3: hits.append(i+1)
def corr(a, b):
    ma, mb = sum(a)/len(a), sum(b)/len(b)
    den = math.sqrt(sum((x-ma)**2 for x in a)*sum((y-mb)**2 for y in b))
    return sum((x-ma)*(y-mb) for x, y in zip(a, b))/den if den else 0
out = {'frames': N, 'phonePitchDeg': math.degrees(lean), 'moving': MOVING, 'plantedFeet': planted, 'hiddenFrames': {k: len(v) for k, v in hidden.items()}, 'maxTorsoFixDeg': round(math.degrees(max(fwd_fix, key=abs)))}
for kk, v in SEG.items():
    longest = sorted(l for l, _ in v)[int(len(v)*.95)]
    errs = sorted(e for l, e in v if l > .4*longest)
    out['angle_'+kk] = [round(errs[len(errs)//2], 1), round(errs[int(len(errs)*.9)], 1)]
# deepest bend vs standing (found per clip): source/rig torso length and head-over-hip height, each as a ratio of its own median
base = [med([b[k] for b in bend]) for k in range(4)]
deep = min(range(N), key=lambda i: torso_r[i]); win = range(max(0, deep-5), min(N, deep+6))
out['bend'] = dict(zip(('frame', 'srcTorso', 'rigTorso', 'srcHead', 'rigHead'), [deep+1] +
                       [round(sum(bend[i][k] for i in win)/len(win)/base[k], 3) for k in range(4)])) if torso_r[deep] < .92 and not MOVING else None   # None: no real bend in this clip
for side in SIDES:
    a = [x for x, _ in wr[side]]; b = [y for _, y in wr[side]]
    seen = [k for k in range(N) if k not in set(hidden[side])]
    a, b = [a[k] for k in seen], [b[k] for k in seen]
    n = len(seen)
    out['wristCorr'+side] = [round(corr([p.x for p in a], [p.x for p in b]), 3), round(corr([p.y for p in a], [p.y for p in b]), 3)]
    out['wristLag'+side] = max(range(-8, 9), key=lambda L: corr([p.y for p in a][10:n-10], [p.y for p in b][10+L:n-10+L]))
    base = ankles[side][0]
    out['footDriftMm'+side] = round(max((p-base).length for p in ankles[side])*1000, 1) if planted[side] else None
    out['handOpenCorr'+side] = round(corr([x for x, _ in openness[side]], [y for _, y in openness[side]]), 3)
out['soleZMm'] = [round(min(soles)*1000, 1), round(max(soles)*1000, 1)]
out['handInHeadFrames'] = [len(hits), hits[:8]]
out['maxJointStepDeg'] = {k_: round(max(v), 1) for k_, v in steps.items()}
out['jumpFrames'] = {k_: [i+2 for i, x in enumerate(v) if x > 20][:10] for k_, v in steps.items()}
for tag, v in joints.items():
    e = sorted(v)
    out['joint2D_'+tag] = [round(e[len(e)//2], 1), round(e[int(len(e)*.9)], 1)]
# ---- gate: a recorded miss is not a check. Nothing is written unless these pass (FORCE=1 overrides)
LIMITS = {'joint2DMedian': 15, 'joint2DP90': 25, 'stepMax': 30, 'soleZ': (-10, 15), 'handInHead': 0}
reasons = []
for tag in ('knee', 'elbow'):
    m_, p_ = out['joint2D_'+tag]
    if m_ > LIMITS['joint2DMedian'] or p_ > LIMITS['joint2DP90']:
        reasons.append('%s joint median %.1f/p90 %.1f > %d/%d deg' % (
            tag, m_, p_, LIMITS['joint2DMedian'], LIMITS['joint2DP90']))
worst = max(out['maxJointStepDeg'].items(), key=lambda kv: kv[1])
if worst[1] > LIMITS['stepMax']:
    reasons.append('%s step %.1f > %d deg/frame' % (worst[0], worst[1], LIMITS['stepMax']))
if out['soleZMm'][0] < LIMITS['soleZ'][0] or out['soleZMm'][1] > LIMITS['soleZ'][1]:
    reasons.append('sole Z %s outside %s mm' % (out['soleZMm'], list(LIMITS['soleZ'])))
if out['handInHeadFrames'][0] > LIMITS['handInHead']:
    reasons.append('hand inside the head on %d frames' % out['handInHeadFrames'][0])
out['gate'] = {'passed': not reasons, 'reasons': reasons, 'limits': LIMITS}
print('GATE', 'pass' if not reasons else 'FAIL ' + '; '.join(reasons), flush=True)
print('CHECK', json.dumps(out)); (d/'checks.json').write_text(json.dumps(out, indent=1))
if reasons and os.environ.get('FORCE') != '1':
    print('REJECTED no cipher.blend written (FORCE=1 to bake it anyway)', flush=True)
    raise SystemExit(1)
s.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=str(d/'cipher.blend'))

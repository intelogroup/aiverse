# blender <clip>/cipher.blend -b --python penetration.py -- <label> : frames where forearm/hand verts sit >1 cm inside the torso mesh
import bpy, json, sys
from mathutils import Vector
from mathutils.bvhtree import BVHTree
s = bpy.context.scene; r = next(o for o in s.objects if o.type == 'ARMATURE'); body = bpy.data.objects['Soldier_body']
names = {g.index: g.name.replace('mixamorig:', '') for g in body.vertex_groups}
def main_group(v):
    return names[max(v.groups, key=lambda g: g.weight).group] if v.groups else ''
grp = [main_group(v) for v in body.data.vertices]
torso = {i for i, g in enumerate(grp) if g in ('Hips', 'Spine', 'Spine1', 'Spine2', 'Neck')}
arm = {side: [i for i, g in enumerate(grp) if g == side+'ForeArm' or g.startswith(side+'Hand')][::4] for side in ('Left', 'Right')}
bad = {'Left': [], 'Right': []}; depth = []
for f in range(1, s.frame_end+1):
    s.frame_set(f); ev = body.evaluated_get(bpy.context.evaluated_depsgraph_get()); m = ev.to_mesh(); m.calc_loop_triangles()
    V = [ev.matrix_world @ v.co for v in m.vertices]
    tris = [tuple(t.vertices) for t in m.loop_triangles if all(i in torso for i in t.vertices)]
    tree = BVHTree.FromPolygons(V, tris); ev.to_mesh_clear()
    for side, ids in arm.items():
        n = 0; worst = 0
        for i in ids:
            loc, nor, _, dist = tree.find_nearest(V[i])
            d = (V[i]-loc).dot(nor)
            if dist < .10 and d < -.01: n += 1; worst = max(worst, -d)
        if n > len(ids)*.04: bad[side].append(f); depth.append(worst)
allf = sorted(set(bad['Left']) | set(bad['Right']))
print('PEN', sys.argv[-1], 'frames', len(allf), 'of', s.frame_end, 'L', len(bad['Left']), 'R', len(bad['Right']), 'maxDepthCm', round(max(depth, default=0)*100, 1))
print('PENLIST', sys.argv[-1], allf)

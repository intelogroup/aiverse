# usage: blender cipher.blend -b --python render.py -- <clip dir> [frames...]
import bpy, sys
from pathlib import Path
a = sys.argv[sys.argv.index('--')+1:]; d = Path(a[0]); s = bpy.context.scene
frames = [int(x) for x in a[1:]] or range(1, s.frame_end+1)
s.render.engine = 'BLENDER_EEVEE'
for view, w in (('front', 540), ('side', 360)):
    s.camera = bpy.data.objects[view]; s.render.resolution_x, s.render.resolution_y = w, w*16//9
    for n, f in enumerate(frames):
        s.frame_set(f); s.render.filepath = str(d/'frames'/f'{view}-{f:04d}.png'); bpy.ops.render.render(write_still=True)
        if n % 60 == 0: print('PROGRESS', view, f, flush=True)

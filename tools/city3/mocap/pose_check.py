# usage: python pose_check.py <clip dir with src.mp4 + pose.json>  -> exit 1 when the extraction is unusable
# Fast gate, about a second, no Blender: coverage, NaNs, one-camera landmarks that collapsed.
# Thresholds and why they exist: docs/procedural-city/30-video-mocap.md
import json
import math
import statistics
import subprocess
import sys
from pathlib import Path

d = Path(sys.argv[1])
P = json.loads((d / 'pose.json').read_text())
F, fps, (W, H) = P['frames'], P['fps'], P['size']
N = len(F)
SEG = {'shoulder': (11, 12), 'hipspan': (23, 24), 'torso': (11, 23),
       'upperArmL': (11, 13), 'foreArmL': (13, 15), 'upperArmR': (12, 14), 'foreArmR': (14, 16),
       'thighL': (23, 25), 'shinL': (25, 27), 'thighR': (24, 26), 'shinR': (26, 28)}
# Collapsed segments are repaired inside the bake (the LENGTH pass rebuilds a squashed forearm from
# the picture); this gate warns and lets the bake's joint gate decide. Only a clip where most of a
# limb is a guess, or one that will not line up with its video, is refused here.
COLLAPSE = .40                          # a frame is collapsed when a segment is this far off its median
CV_WARN, CV_FAIL, HAND_WARN = .15, .55, .60
rows = []


def note(tag, text, level='ok'):
    rows.append((level, tag, text))


st = json.loads(subprocess.run(
    ['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
     'stream=width,height,nb_frames,r_frame_rate', '-of', 'json', str(d / 'src.mp4')],
    capture_output=True, text=True).stdout)['streams'][0]
num, den = st['r_frame_rate'].split('/')
ok = (int(st['nb_frames']) == N and abs(fps - int(num) / int(den)) < .01
      and (int(st['width']), int(st['height'])) == (W, H))
note('coverage', 'video %sx%s %s frames @%s | pose %dx%d %d frames @%s' % (
    st['width'], st['height'], st['nb_frames'], st['r_frame_rate'], W, H, N, fps), 'ok' if ok else 'fail')

nan = [i + 1 for i, f in enumerate(F) if any(
    not all(math.isfinite(q) for p in f.get(k, []) for q in p) for k in ('image', 'world'))]
worldless = [i + 1 for i, f in enumerate(F) if 'world' not in f]
note('nan', '%d frames with a non-finite landmark, %d frames without a pose' % (len(nan), len(worldless)),
     'fail' if nan or len(worldless) > N * .25 else 'ok')

worst_cv, worst = 0.0, ''
collapsed = {}
for name, (a, b) in SEG.items():
    L = [math.dist(F[i]['world'][a], F[i]['world'][b]) for i in range(N) if 'world' in F[i]]
    med = statistics.median(L)
    cv = statistics.pstdev(L) / med if med else 99
    if cv > worst_cv:
        worst_cv, worst = cv, name
    bad = [i + 1 for i in range(N) if 'world' in F[i] and
           abs(math.dist(F[i]['world'][a], F[i]['world'][b]) / med - 1) > COLLAPSE]
    if bad:
        collapsed[name] = bad
note('bones', 'worst CV %.3f (%s), %d segment(s) with frames more than %d%% off their median' % (
    worst_cv, worst, len(collapsed), COLLAPSE * 100),
     'fail' if worst_cv > CV_FAIL else 'warn' if (worst_cv > CV_WARN or collapsed) else 'ok')
if collapsed:
    note('collapsed', ', '.join('%s %d frames e.g. %s' % (k, len(v), v[:6]) for k, v in collapsed.items()),
         'warn')

for side, idx in (('Left', 15), ('Right', 16)):
    have = sum(1 for f in F if side in f)
    low = sum(1 for f in F if f.get('vis', [1] * 33)[idx] < .5)
    note('hand-' + side, '%d/%d frames with hand landmarks, %d with wrist visibility <0.5' % (have, N, low),
         'warn' if have < N * HAND_WARN or low > N * .25 else 'ok')

wall = max(len(v) for v in collapsed.values()) if collapsed else 0
if wall > N * .5:
    note('collapse', 'a segment sits more than %d%% off its median on %d of %d frames: the depth is a guess'
         % (COLLAPSE * 100, wall, N), 'fail')
fails = [r for r in rows if r[0] == 'fail']
for level, tag, text in rows:
    print('POSE %-6s %-10s %s' % (level.upper(), tag, text))
print('POSE VERDICT %s (%d warn)' % ('fail' if fails else 'pass', sum(1 for r in rows if r[0] == 'warn')))
sys.exit(1 if fails else 0)

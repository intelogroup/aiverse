# usage: python cam.py <clip dir with src.mp4 + pose.json>  -> cam.json: true "up" per frame in camera coords (x right, y down, z forward)
# for moving cameras: tilt and roll come from the room's vertical edges. shortcut: needs a room with vertical edges; yaw is not estimated.
import json, math, sys
from pathlib import Path
import cv2, numpy as np
d = Path(sys.argv[1]); P = json.loads((d/'pose.json').read_text()); F = P['frames']; W, H = P['size']
f = 1500*max(W, H)/1920; K = np.array([[f, 0, W/2], [0, f, H/2], [0, 0, 1.0]])
rng = np.random.default_rng(0); lsd = cv2.createLineSegmentDetector()
cap = cv2.VideoCapture(str(d/'src.mp4')); ups, support = [], []
for row in F:
    ok, im = cap.read()
    if not ok: break
    seg = lsd.detect(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY))[0].reshape(-1, 4)
    a, b = seg[:, :2], seg[:, 2:]; v = b-a; ln = np.linalg.norm(v, axis=1)
    keep = (ln > 50) & (np.abs(v[:, 0]) < np.abs(v[:, 1])*math.tan(math.radians(30)))
    if 'image' in row:      # ignore edges on the person
        q = np.array(row['image'])[:, :2]*[W, H]; lo, hi = q.min(0)-40, q.max(0)+40
        m = (a+b)/2; keep &= ~((m > lo) & (m < hi)).all(1)
    a, b, ln = a[keep], b[keep], ln[keep]
    one = np.ones((len(a), 1)); l = np.cross(np.hstack([a, one]), np.hstack([b, one])) @ K   # plane normals
    l /= np.linalg.norm(l, axis=1, keepdims=True)
    best, score = None, 0
    for _ in range(300 if len(l) > 1 else 0):
        i, j = rng.choice(len(l), 2, replace=False); n = np.cross(l[i], l[j]); s = np.linalg.norm(n)
        if s < 1e-6: continue
        n /= s; n *= -np.sign(n[1]) or 1
        if n[1] > -.5: continue                       # camera is never near sideways or straight down
        good = np.abs(l @ n) < .012; sc = ln[good].sum()
        if sc > score: score, best = sc, good
    if best is None or best.sum() < 5: ups.append(None); support.append(0); continue
    n = np.linalg.svd(l[best]*ln[best, None])[2][-1]; n *= -np.sign(n[1])
    ups.append(n); support.append(int(best.sum()))
known = [i for i, u in enumerate(ups) if u is not None]; assert len(known) > len(ups)*.3, 'too few vertical edges'
U = np.array([[np.interp(i, known, [ups[k][c] for k in known]) for c in range(3)] for i in range(len(ups))])
def med(x, r=7): return np.array([np.median(x[max(0, i-r):i+r+1], axis=0) for i in range(len(x))])
U = med(U); g = np.exp(-.5*(np.arange(-12, 13)/5)**2); g /= g.sum()
U = np.array([np.convolve(np.pad(U[:, c], 12, 'edge'), g, 'valid') for c in range(3)]).T
U /= np.linalg.norm(U, axis=1, keepdims=True)
(d/'cam.json').write_text(json.dumps({'up': U.tolist()}))
down = np.degrees(np.arcsin(-U[:, 2])); roll = np.degrees(np.arctan2(U[:, 0], -U[:, 1]))
print('solved', len(known), '/', len(ups), 'median edges', int(np.median(support)))
print('lookDown deg per second', [int(round(x)) for x in down[::30]]); print('roll deg per second', [int(round(x)) for x in roll[::30]])

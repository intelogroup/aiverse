# usage: python preview.py <clip dir with src.mp4 + pose.json [+ cam.json]>   |   python preview.py --selftest
# Look at the extraction BEFORE baking, no Blender. preview.mp4: video + 2D skeleton | 3D from the side | 3D from above.
# preview.png: the 8 most suspect frames. preview.json: the flagged frames. Frame numbers are 1-based.
# red = segment >40 % off its median length (depth collapsed), grey = joint not seen (a guess).
import json, math, sys
from pathlib import Path
import cv2, numpy as np

BONES = [(11, 12), (23, 24), (11, 23), (12, 24), (11, 13), (13, 15), (12, 14), (14, 16), (23, 25), (25, 27), (24, 26), (26, 28), (27, 31), (28, 32), (0, 11), (0, 12)]
LIMBS = BONES[4:12]
COLLAPSE, JUMP, TILT = .40, 30, 10      # COLLAPSE as pose_check.py; JUMP deg/frame; TILT deg from the clip's median up
UP = np.array([0, -1.0, 0])             # camera coords: x right, y down, z away


def to_up(u):
    """rotation matrix taking the unit vector u onto UP"""
    u = u / np.linalg.norm(u); v = np.cross(u, UP); c = u @ UP
    K = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + K + K @ K / (1 + c)


def angle(a, b):
    return math.degrees(math.acos(np.clip(a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9), -1, 1)))


def flags(W, ups):
    """W: frames x 33 x 3. -> collapsed {frame index: [bones]}, jumps {i: [bones]}, tilted {i: deg}"""
    collapsed, jumps, tilted = {}, {}, {}
    for a, b in LIMBS:
        d = W[:, b] - W[:, a]; L = np.linalg.norm(d, axis=1); med = np.median(L)
        for i in np.nonzero(np.abs(L / med - 1) > COLLAPSE)[0]: collapsed.setdefault(int(i), []).append((a, b))
        for i in range(1, len(W)):
            if angle(d[i - 1], d[i]) > JUMP: jumps.setdefault(i, []).append((a, b))
    mid = np.median(ups, axis=0)
    for i, u in enumerate(ups):
        if angle(u, mid) > TILT: tilted[i] = round(angle(u, mid))
    return collapsed, jumps, tilted


def selftest():
    u = np.array([0, -1.0, -1.0]); assert np.allclose(to_up(u) @ (u / np.linalg.norm(u)), UP)
    W = np.zeros((5, 33, 3))
    for a, b in LIMBS: W[:, b] = W[:, a] + [0, .3, 0]
    W[2, 15] = W[2, 13] + [0, .05, 0]          # squashed left forearm
    W[3, 16] = W[3, 14] + [.3, 0, 0]           # right forearm swings 90 deg
    ups = np.tile(UP, (5, 1)); ups[4] = [0, -1, -1]
    c, j, t = flags(W, ups)
    assert list(c) == [2] and c[2] == [(13, 15)], c
    assert (14, 16) in j[3] and (14, 16) in j[4], j
    assert list(t) == [4] and t[4] == 45, t
    print('selftest ok')


def stick(pts2, bad, vis, size):
    im = np.full((size[1], size[0], 3), 30, np.uint8)
    draw(im, pts2, bad, vis)
    return im


def draw(im, p, bad, vis):
    for a, b in BONES:
        col = (0, 0, 255) if (a, b) in bad else (110, 110, 110) if min(vis[a], vis[b]) < .5 else (0, 220, 0) if a % 2 else (255, 180, 0)
        cv2.line(im, tuple(int(v) for v in p[a]), tuple(int(v) for v in p[b]), col, 4, cv2.LINE_AA)


def main(d):
    P = json.loads((d / 'pose.json').read_text()); F = P['frames']; N = len(F)
    have = [i for i, f in enumerate(F) if 'world' in f]
    near = [min(have, key=lambda j: abs(j - i)) for i in range(N)]
    W = np.array([F[j]['world'] for j in near]); I = np.array([F[j]['image'] for j in near])[:, :, :2]
    V = np.array([F[j]['vis'] for j in near])
    cam = d / 'cam.json'
    ups = np.array(json.loads(cam.read_text())['up']) if cam.exists() else np.tile(UP, (N, 1))
    collapsed, jumps, tilted = flags(W, ups)
    size, scale = (540, 960), 400        # px per metre in the 3D panels
    cap = cv2.VideoCapture(str(d / 'src.mp4'))
    out = cv2.VideoWriter(str(d / 'preview.tmp.mp4'), cv2.VideoWriter_fourcc(*'mp4v'), P['fps'], (size[0] * 3, size[1]))
    score = [3 * len(collapsed.get(i, [])) + 2 * len(jumps.get(i, [])) + tilted.get(i, 0) / 10 for i in range(N)]
    picks = []
    for i in sorted(range(N), key=lambda i: -score[i]):
        if score[i] and len(picks) < 8 and all(abs(i - j) > 10 for j in picks): picks.append(i)
    kept = {}
    for i in range(N):
        ok, src = cap.read()
        if not ok: break
        src = cv2.resize(src, size); bad = collapsed.get(i, [])
        draw(src, I[i] * size, bad, V[i])
        w = W[i] @ to_up(ups[i]).T       # y down, floor level once the camera up is applied
        mid = np.array([size[0] / 2, size[1] / 2])
        side = stick(w[:, [2, 1]] * scale + mid, bad, V[i], size)      # camera is on the LEFT of this panel
        top = stick(w[:, [0, 2]] * [scale, -scale] + mid, bad, V[i], size)   # camera is at the BOTTOM
        neck, hip = w[[11, 12]].mean(0), w[[23, 24]].mean(0)
        lean = math.degrees(math.atan2(hip[2] - neck[2], hip[1] - neck[1]))
        for im, text in ((src, f'frame {i + 1}'), (side, f'side  lean fwd {lean:+.0f}'), (top, 'top')):
            cv2.putText(im, text, (12, 32), 0, .8, (255, 255, 255), 2, cv2.LINE_AA)
        if i in tilted: cv2.putText(side, f'CAM TILT OFF {tilted[i]} deg', (12, 66), 0, .8, (0, 0, 255), 2, cv2.LINE_AA)
        if i in jumps: cv2.putText(src, 'JUMP', (12, 66), 0, .8, (0, 0, 255), 2, cv2.LINE_AA)
        row = np.hstack([src, side, top]); out.write(row)
        if i in picks: kept[i] = cv2.resize(row, None, fx=.4, fy=.4)
    out.release()
    import subprocess
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(d / 'preview.tmp.mp4'), '-c:v', 'libx264', '-crf', '23', '-pix_fmt', 'yuv420p', str(d / 'preview.mp4')], check=True)
    (d / 'preview.tmp.mp4').unlink()
    cells = [kept[i] for i in sorted(kept)]
    if cells:
        cells += [np.zeros_like(cells[0])] * (len(cells) % 2)
        cv2.imwrite(str(d / 'preview.png'), np.vstack([np.hstack(cells[k:k + 2]) for k in range(0, len(cells), 2)]))
    rep = {'frames': N, 'noPose': N - len(have), 'collapsed': [i + 1 for i in sorted(collapsed)],
           'jumps': [i + 1 for i in sorted(jumps)], 'camTilted': [i + 1 for i in sorted(tilted)],
           'maxCamTiltDeg': max(tilted.values(), default=0), 'worst': [i + 1 for i in sorted(picks)]}
    (d / 'preview.json').write_text(json.dumps(rep))
    print('PREVIEW frames %d | no pose %d | collapsed %d | 3D jumps %d | camera tilt off %d (max %d deg) | worst %s' % (
        N, rep['noPose'], len(collapsed), len(jumps), len(tilted), rep['maxCamTiltDeg'], rep['worst']))


if __name__ == '__main__':
    selftest() if sys.argv[1] == '--selftest' else main(Path(sys.argv[1]))

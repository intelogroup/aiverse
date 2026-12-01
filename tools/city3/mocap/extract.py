# usage: python extract.py <clip dir with src.mp4>  -> pose.json
import json, sys, math
from pathlib import Path
import cv2, mediapipe as mp
d = Path(sys.argv[1]); models = Path.home()/'.freemocap/skellytracker-models'
v = mp.tasks.vision; base = lambda n: mp.tasks.BaseOptions(model_asset_path=str(models/n))
pose = v.PoseLandmarker.create_from_options(v.PoseLandmarkerOptions(base_options=base('d9347aa2_pose_landmarker_heavy.task'), running_mode=v.RunningMode.VIDEO))
hands = v.HandLandmarker.create_from_options(v.HandLandmarkerOptions(base_options=base('de73a113_hand_landmarker.task'), num_hands=1,
    min_hand_detection_confidence=.3, min_hand_presence_confidence=.3))
cap = cv2.VideoCapture(str(d/'src.mp4')); fps = cap.get(cv2.CAP_PROP_FPS); W, H = int(cap.get(3)), int(cap.get(4))
xyz = lambda l: [[q.x, q.y, q.z] for q in l]
frames = []
while True:
    ok, bgr = cap.read()
    if not ok: break
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    r = pose.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), round(len(frames)*1000/fps))
    row = {}
    if r.pose_landmarks:
        row = {'image': xyz(r.pose_landmarks[0]), 'world': xyz(r.pose_world_landmarks[0]), 'vis': [q.visibility for q in r.pose_landmarks[0]]}
        # crop around each pose wrist: hands are small in a full-body frame, and this also settles which hand is which
        im = row['image']; torso = math.dist((im[11][0]*W, im[11][1]*H), (im[23][0]*W, im[23][1]*H))
        for side, w, k in (('Left', 15, 19), ('Right', 16, 20)):
            cx = (im[w][0]*1.0 + (im[k][0]-im[w][0])*.6)*W; cy = (im[w][1] + (im[k][1]-im[w][1])*.6)*H
            h = int(torso*.45); x0, y0 = max(0, int(cx)-h), max(0, int(cy)-h)
            crop = rgb[y0:y0+2*h, x0:x0+2*h]
            if crop.size == 0: continue
            hr = hands.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=crop.copy()))
            if hr.hand_landmarks:
                wl = hr.hand_landmarks[0][0]
                if math.dist((x0+wl.x*crop.shape[1], y0+wl.y*crop.shape[0]), (im[w][0]*W, im[w][1]*H)) < torso*.35:
                    row[side] = xyz(hr.hand_world_landmarks[0])
    frames.append(row)
    if len(frames) % 100 == 0: print('frame', len(frames), flush=True)
(d/'pose.json').write_text(json.dumps({'fps': fps, 'size': [W, H], 'frames': frames}))
print('DONE', len(frames), 'pose', sum('world' in f for f in frames), 'left hand', sum('Left' in f for f in frames), 'right hand', sum('Right' in f for f in frames))

# video → Cipher mocap (`tools/city3/mocap`)

One phone video to a Cipher animation clip, and a gate that refuses to ship a bad one.
MediaPipe pose + hands, retargeted onto `cast-cipher.glb` in Blender. FreeMoCap the app is not
used, only its cached `.task` models.

Canonical copy of the pipeline that used to live only in `~/.claude/skills/video-mocap/scripts`
(unversioned, and the Nov 26–28 clips were baked from it). The skill now points here.

## Run

```bash
K=tools/city3/mocap                       # from ~/Developer/aiverse
$K/prep.sh <video> <name>                 # -> ~/Developer/city3-downloads/video-to-cipher/<name>/src.mp4
$MOCAP_PY $K/extract.py <clip>            # -> pose.json            (heavy pose model + hand crops)
$MOCAP_PY $K/cam.py <clip>                # -> cam.json             (only for a handheld camera)
MOVING=1 $K/run.sh <clip>                 # -> cipher.blend, checks.json  (refuses on a failed gate)
$K/render.sh <clip> f1 f2 ... && $K/sheet.sh <clip> f1 f2 ...   # look at sheet.png
$K/render.sh <clip> && $K/finish.sh <clip>                      # cipher-final.mp4, cipher-vs-source.mp4
```

`MOCAP_PY` defaults to `~/Developer/city3-downloads/laptop-mocap/.venv/bin/python` (mediapipe, cv2).
Blender always goes through `tools/city3/blender_lock.sh` — one at a time.

| file | what it does |
| --- | --- |
| `prep.sh` | copy the source, transcode to 30 fps 1080-wide `src.mp4` (keeps the `.MOV` for audio) |
| `extract.py` | pose + per-hand crops → `pose.json` (`image`, `world`, `vis`, `Left`/`Right` hands) |
| `cam.py` | per-frame camera `up` from the room's vertical edges → `cam.json` (handheld only) |
| `pose_check.py` | fast gate on `pose.json` alone: coverage, NaNs, collapsed segments, hand coverage |
| `preview.py` | before the bake: video + 2D skeleton, 3D side and top views → `preview.mp4`/`.png`/`.json`; `--selftest` |
| `retarget.py` | the bake: limbs, torso, feet, hands → `cipher.blend` + `checks.json`, gated |
| `run.sh` | pose gate → bake → penetration check; non-zero exit on any gate |
| `audit.py` | grade an already-baked `cipher.blend` against its `pose.json` (same limits as the gate) |
| `penetration.py` | frames where the forearm/hand sits inside the torso mesh |
| `render.py`/`render.sh` | EEVEE stills, front + side |
| `sheet.sh` | `sheet.png`: source / front / side per row |
| `finish.sh` | `cipher-final.mp4`, `cipher-vs-source.mp4`, with the source audio |

## Env

`MOVING=1` handheld camera (needs `cam.json`), `FORCE=1` bake despite a failed gate,
`MOCAP_DIR` output root, `MOCAP_PY` interpreter.

## Gates

| gate | limit | why |
| --- | --- | --- |
| knee / elbow 2D joint error | median ≤ 15°, p90 ≤ 25° | segment directions can each pass while the joint the eye reads is 30° off |
| max bone step | ≤ 30°/frame | 90°/frame steps are visible pops, not fast motion |
| sole Z | −10..15 mm | feet through the floor or floating |
| hand inside head | 0 frames | — |
| penetration | 0 frames with forearm/hand >1 cm inside the torso | |
| `pose_check` | 0 NaN, exact frame/fps/size match, bone CV ≤ 0.30 | a clip where landmarks collapse is a guess |

`checks.json` carries `gate: {passed, reasons, limits}`. On failure `cipher.blend` is **not**
written; the numbers still are, so the miss can be read and fixed.

Full contract, pass bar and traps: `docs/procedural-city/30-video-mocap.md`.

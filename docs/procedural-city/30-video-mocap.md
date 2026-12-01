# 30 — Video to Cipher mocap

A phone video becomes a Cipher clip: MediaPipe pose + hand landmarks, retargeted in Blender, then
gated. Code: `tools/city3/mocap/` (the `video-mocap` skill in `~/.claude/skills` now points there;
the copies that produced the Nov 26–28 clips lived only in that skill and were unversioned).

```
prep.sh → extract.py → [cam.py] → run.sh → render.sh → sheet.sh → finish.sh
```

`MOCAP_PY` is the venv with mediapipe/cv2 (`~/Developer/city3-downloads/laptop-mocap/.venv`).
Blender always goes through `tools/city3/blender_lock.sh`. Clip folders:
`~/Developer/city3-downloads/video-to-cipher/<name>/` (`MOCAP_DIR` overrides).

## Two pass bars, and why the second exists

The original bar graded **segments** (`angle_upperarm`, `angle_shin`, …): the angle between the
source limb direction and the rig's, in screen space. Those can all pass while the **joint** the eye
reads is 30° off, because two segment errors in opposite directions add up at the knee. IMG_0788
passed every segment check (thigh 7.7/18.9, shin 7.3/14.1) with a knee joint 12.6° off at the median
and 32.7° at p90 — visible as straight legs through a crouch.

| bar | metric | limit |
| --- | --- | --- |
| segment (pre-existing) | `angle_*` median / p90 | ≤ 10° / ≤ 25° |
| joint (added) | knee & elbow, image vs projected rig, median / p90 | ≤ 15° / ≤ 25° |
| joint | max bone rotation step, driven chain | ≤ 30°/frame |
| contact | `soleZMm` | −10..+15 mm |
| body | `handInHeadFrames` | 0 |
| body | penetration, forearm/hand >1 cm inside the torso | 0 frames |
| extraction | NaN, frame/fps/size vs `src.mp4` | exact |
| extraction | worst segment CV | warn ≥ 0.15, fail > 0.55 |

The joint limits are calibrated on two shipped clips: IMG_0925 (knee 4.6/13.7, elbow 12.2/22.4, steps
≤ 18°) passes; IMG_0788 (12.6/32.7, 11.2/35.5, step 90.5°) fails. Re-check any old clip without a
rebake: `blender_lock.sh <clip>/cipher.blend -b --python tools/city3/mocap/audit.py -- <clip>`.

`checks.json` carries `gate: {passed, reasons, limits}`. On failure **no `cipher.blend` is written** —
the numbers are, so the miss is readable. `FORCE=1` bakes anyway and records `passed: false`.

## Correction, 2026-12-01: the knee fix below is not in the script

- `retarget.py` was overwritten through the old skill symlink while still untracked, then recovered from
  a 15:16 backup (gate, joint metrics, push, forearm repair). The `PPM` / `DEPTH` / `LIMB` knee aim was
  not in that backup. **Commit this folder** before the next change.
- The knee aim also failed by eye: on IMG_0788 it passes the 2D knee bar but lifts the rear foot off the
  floor (a foot >12 cm up on 119/297 frames, 35 without it): the camera looks down, so a far foot sits
  higher in the picture. A rebuild (54/297, still floats) is in
  `~/Developer/city3-downloads/video-to-cipher/retarget-with-rebuilt-knee.py`. Any leg aim needs a
  planted-foot check in the gate, not only the 2D joint angle.

## Traps found while verifying IMG_0788 (2026-11-28)

- **Segment pass, joint fail.** Above. Grade joints, not segments.
- **The forearm repair pops.** One-camera depth squashes a forearm aimed at the lens; `retarget.py`
  rebuilds it from the picture and takes the front/back **sign** from the model. When the model's
  depth is noisy the sign flips frame to frame — that is where the 90.5°/frame steps on `RightHand`
  and `RightForeArm` (frames 2, 7, 10, 48, 51, 112, 263) come from, not from fast motion.
- **Knee flexion is a distance, not an angle — and that is why it cannot be copied.** A 150° knee and a
  straight one differ by ~6% of hip→ankle reach (0.647 m vs 0.670 m on IMG_0788), so a leg IK'd to an
  ankle target comes out straight no matter how good the depth is. MOVING now aims hip→knee and
  knee→ankle at the joints the picture shows (the `PPM` / `DEPTH` / `LIMB` helpers in `retarget.py`):
  knee error **12.6/32.7 → 1.7/3.8** deg (median/p90), and `soleZMm` **[-4.1, 12.8] → [-0.7, -0.7] mm**
  because the floor correction stopped being smoothed across a dip. Static clips are untouched — every
  new line is behind `if MOVING`.
- **The elbow plane sets the arm's roll, and it has no direction when the arm straightens.**
  `DEBUG_ARM=1` prints, per frame, the step of the frame built from `(u, pole)` next to the steps of
  `u` and `f`: at f26 `qu 78.3, u 7.8, f 19.0` — the sheet says the roll is what moves, not the limb.
  Three attempts and their measurements, so nobody repeats them: (1) raising the straight-arm fallback
  threshold `.35 → .5` took the worst `qu` step 98.8 → 90.8; (2) rate-limiting the perpendicular
  reference to 8°/frame did nothing, because the *magnitude* still collapsed and the blend to the chest
  jumped; (3) rate-limiting the roll itself (a `twist_prev`-style state, 20°/frame) took `qu` 98.8 →
  **44.4** but pushed the forearm's own local step 89 → **155**, i.e. it moved the pop from the shoulder
  to the elbow. Reverted: the arms stay on the model, and the elbow p90 (33.7°) plus the 90.5°/frame
  right hand still fail the gate.
  The next pass should parameterise the roll as a **rate-limited angle about the upper-arm axis** and
  apply it to the arm frame *before* the forearm is aimed at `f`, instead of rate-limiting the arm's
  world orientation (`qu`). That is why attempt 3 backfired: `swing = (qu @ u0).rotation_difference(f) @ qu`
  makes the forearm point at `f` by construction, so a lagged `qu` leaves no error on the forearm's
  *direction* — the lag lands entirely in its local rotation relative to the arm, which is the number
  that jumped. Instrument the forearm's local quaternion (`qu.inverted() @ swing`) before trying again.
- **Finger data is mostly interpolation.** IMG_0788 has hand landmarks on 100/297 (left) and 58/297
  (right) frames; `fill()` bridges the gaps, and finger bones then swing 174°/frame with 180–191°
  total ranges. Use the authored relaxed curl when coverage is under ~60%.
- **`hiddenFrames` had no definition.** `checks.json` said `{Left: 43, Right: 0}`; `pose.json` has 197
  and 239 frames with no hand array at all. A count nobody can recompute is not a check.
- **Artefact freshness is not implied by mtimes.** A blend re-saved after the render does not mean
  the video is stale; re-render one frame and diff (0.3–1.0/255 means the same pose).
- **Landmark orientation.** iPhone `.MOV` carries a −90° display matrix; `prep.sh` has to transpose or
  every 2D check silently compares portrait landmarks against a landscape frame.

## Reporting a clip

Say which frames were filled in rather than tracked (`HIDDEN`), which checks missed, whether the gate
passed or was forced, and whether the result was watched in playback — passing numbers never caught
the two real bugs.

#!/bin/bash
# usage: run.sh <clip dir with pose.json>  -> cipher.blend + checks.json, or a refusal (GATE FAIL)
# The gate is the point of this script: see docs/procedural-city/30-video-mocap.md
set -u
K=$(cd "$(dirname "$0")" && pwd); D=$(cd "$1" && pwd); cd ~/Developer/aiverse
PY=${MOCAP_PY:-$HOME/Developer/city3-downloads/laptop-mocap/.venv/bin/python}; [ -x "$PY" ] || PY=python3
"$PY" "$K/pose_check.py" "$D" || { echo "POSE CHECK FAILED"; exit 1; }
timeout 580 tools/city3/blender_lock.sh -b --python "$K/retarget.py" -- "$D" 2>&1 | grep -E '^(CHECK|REJECTED|GATE|HIDDEN|BEND|LENGTH|PUSH)|Error|Traceback|line [0-9]' | cut -c1-2000
[ ${PIPESTATUS[0]} = 0 ] && [ "$D/checks.json" -nt "$K/retarget.py" ] || { echo "RETARGET FAILED"; exit 1; }
timeout 580 tools/city3/blender_lock.sh "$D/cipher.blend" -b --python "$K/penetration.py" -- "$(basename "$D")" 2>&1 | grep -E '^PEN|Error|Traceback' | cut -c1-900 | tee "$D/penetration.log"
grep -qE '^PEN .* frames 0 of ' "$D/penetration.log" || { echo "PENETRATION FAILED"; exit 1; }
echo "CLIP OK $D"


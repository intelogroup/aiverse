#!/bin/bash
# usage: render.sh <clip dir> [frames...]  (no frames = all; full render ~1.5 s per frame, run in background)
K=$(cd "$(dirname "$0")" && pwd); D=$(cd "$1" && pwd); shift; cd ~/Developer/aiverse
[ $# -eq 0 ] && rm -rf "$D/frames"
timeout 3600 tools/city3/blender_lock.sh "$D/cipher.blend" -b --python "$K/render.py" -- "$D" "$@" > "$D/render.log" 2>&1; rc=$?
grep -E 'Error|Traceback' "$D/render.log" | head -5; echo rc=$rc

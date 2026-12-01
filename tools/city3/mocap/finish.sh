#!/bin/bash
# usage: finish.sh <clip dir>  (after a full render) -> cipher-final.mp4, cipher-vs-source.mp4, with source audio
set -e
D=$(cd "$1" && pwd); SRC=$(ls "$D"/source.* | head -1)
N=$(ffprobe -v error -select_streams v -show_entries stream=nb_frames -of csv=p=0 "$D/src.mp4" | tr -d ,)
[ "$(ls "$D"/frames/front-*.png | wc -l)" -eq "$N" ] || { echo "frames incomplete, run render.sh"; exit 1; }
# iPhone clips carry a spatial track ffmpeg cannot decode first: copy the AAC one
A=$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$SRC" | tr -d , | awk '$0=="aac"{print NR-1; exit}')
AUD=(); MAP=(); if [ -n "$A" ]; then AUD=(-i "$SRC"); fi
V=(-c:v libx264 -crf 19 -pix_fmt yuv420p -movflags +faststart)
[ -n "$A" ] && MAP=(-map 1:a:$A -c:a copy -shortest)
ffmpeg -v error -y -framerate 30 -i "$D/frames/front-%04d.png" "${AUD[@]}" -map 0:v "${MAP[@]}" "${V[@]}" "$D/cipher-final.mp4"
[ -n "$A" ] && MAP=(-map 3:a:$A -c:a copy -shortest)
ffmpeg -v error -y -i "$D/src.mp4" -framerate 30 -i "$D/frames/front-%04d.png" -framerate 30 -i "$D/frames/side-%04d.png" "${AUD[@]}" \
  -filter_complex "[0:v]scale=540:960[a];[2:v]scale=540:960[c];[a][1:v][c]hstack=3,scale=1080:640[o]" -map "[o]" "${MAP[@]}" -r 30 "${V[@]}" "$D/cipher-vs-source.mp4"
for f in cipher-final cipher-vs-source; do echo "$f $(ffprobe -v error -show_entries stream=codec_type,duration -of csv=p=0 "$D/$f.mp4" | tr '\n' ' ')"; done

#!/bin/bash
# usage: prep.sh <video> <clip name>  -> $MOCAP_DIR/<name>/src.mp4 (30 fps), source.<ext> kept for audio
set -e
D=${MOCAP_DIR:-$HOME/Developer/city3-downloads/video-to-cipher}/$2; mkdir -p "$D"
cp "$1" "$D/source.${1##*.}"
ffmpeg -v error -y -i "$1" -map 0:v:0 -an -fps_mode cfr -r 30 -vf scale=1080:-2 -c:v libx264 -crf 17 -pix_fmt yuv420p "$D/src.mp4"
ffprobe -v error -select_streams v -show_entries stream=width,height,nb_frames -of csv=p=0 "$D/src.mp4"
echo "$D"

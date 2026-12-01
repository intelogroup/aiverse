# usage: sheet.sh <clip dir> f1 f2 ... -> sheet.png: source | front | side per row
D=$1; shift; cd "$D"; i=0; rm -f row-*.png
for f in "$@"; do n=$(printf %04d $f); i=$((i+1))
 ffmpeg -v error -y -i src.mp4 -i frames/front-$n.png -i frames/side-$n.png -filter_complex "[0:v]select=eq(n\,$((f-1))),scale=360:640[a];[1:v]scale=360:640[b];[2:v]scale=360:640[c];[a][b][c]hstack=3" -frames:v 1 row-$(printf %02d $i).png
done
ffmpeg -v error -y -i row-%02d.png -vf tile=1x$# -frames:v 1 sheet.png; rm row-*.png

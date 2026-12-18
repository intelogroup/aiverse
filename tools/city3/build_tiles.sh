#!/bin/bash
# Split the Bazaar world + collision GLBs into streamable tiles and verify them against the monolith. Run after build_bazaar_pass.sh.
# Output: apps/console/public/assets/tiles/ (content-hashed GLBs + tex/ + col/ + districts.json). The monolith stays the pipeline's source.
set -eo pipefail; cd "$(dirname "$0")/../.."
A=apps/console/public/assets; T=$A/tiles
# split_lod.mjs caps far-LOD textures with slim_textures.py (Pillow); the Vercel build image has python3 but no Pillow
python3 -c "import PIL" 2>/dev/null || python3 -m pip install -q --user Pillow 2>/dev/null || python3 -m pip install -q --user --break-system-packages Pillow
TEA="tea:-41,-88,-9,-69"   # interiors/index.json tea rect [-37.5,-84.5,-12.5,-72.5] + 3.5 m: door, lift and structure in one tile
# repeated street props (trees, lanterns, stall crates) become GPU instances on a temp copy; split + verify read it, the far LOD reads the plain source
INST=/tmp/world-city3-inst.glb; bun tools/city3/instance_world.mjs $A/world-city3.glb $INST
bun tools/city3/split_world.mjs $INST $T --core-half=9 --hero="$TEA" | { grep -vE '^prune|^  t' || true; }
bun tools/city3/split_world.mjs $A/world-city3-collision.glb $T/col --layout=$T/tiles.json | { grep -E '^textures|Error' || true; }
rmdir $T/col/tex 2>/dev/null || true
bun tools/city3/split_shell.mjs $A/world-shell.glb $T
bun tools/city3/split_lod.mjs $A/world-city3.glb $T > /tmp/split_lod.log 2>&1 || { grep -E '^far|Error' /tmp/split_lod.log; exit 1; }   # textured far view (needs tiles.json); fails the build over its 10 MB budget
grep -E '^lod|^kept|^removed' /tmp/split_lod.log
python3 tools/city3/low_textures.py $T/tex   # <=256 px twins of the jpg/png textures: the core opens its overlay on these (deferTextures.ts)
bun tools/city3/verify_tiles.mjs $INST $T | tail -2
bun tools/city3/verify_tiles.mjs $A/world-city3-collision.glb $T/col | tail -2
bun tools/city3/tiles_manifest.mjs $A

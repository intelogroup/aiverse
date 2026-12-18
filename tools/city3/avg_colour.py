#!/usr/bin/env python3
"""Average sRGB colour of each image file given on argv; prints a JSON list of [r,g,b] in 0..1. Used by house_lods.mjs to flatten far-house textures."""
import json, sys
from PIL import Image
out = []
for p in sys.argv[1:]:
    im = Image.open(p).convert("RGB").resize((1, 1), Image.BOX)
    out.append([c / 255 for c in im.getpixel((0, 0))])
print(json.dumps(out))

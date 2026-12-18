#!/usr/bin/env python3
"""Write a <=256 px twin of every jpg/png tile texture at tex/low/<same name>. The console's core tile loads these first
(deferTextures.ts lowUrlFor), opens its load overlay, then sharpens to the full textures. KTX2 files are already small and skipped.
  python3 tools/city3/low_textures.py apps/console/public/assets/tiles/tex [--max 256]
  python3 tools/city3/low_textures.py --selftest
"""
import argparse
import io
import os
import sys

from PIL import Image


def low_bytes(raw, ext, cap):
    img = Image.open(io.BytesIO(raw)); img.load()
    w, h = img.size
    if max(w, h) > cap:
        k = cap / max(w, h); img = img.resize((max(1, round(w * k)), max(1, round(h * k))), Image.LANCZOS)
    b = io.BytesIO()
    if ext == "jpg":
        img.convert("RGB").save(b, "JPEG", quality=70)
    else:
        img.save(b, "PNG", optimize=True)
    return b.getvalue()


def run(tex_dir, cap):
    out = os.path.join(tex_dir, "low"); os.makedirs(out, exist_ok=True)
    n = tot = 0
    for name in sorted(os.listdir(tex_dir)):
        ext = name.rsplit(".", 1)[-1]
        if ext not in ("jpg", "png"):
            continue
        data = low_bytes(open(os.path.join(tex_dir, name), "rb").read(), ext, cap)
        open(os.path.join(out, name), "wb").write(data); n += 1; tot += len(data)
    print(f"low textures: {n} files, {tot / 1e6:.2f} MB")
    return n


def selftest():
    for ext, mode in (("jpg", "RGB"), ("png", "RGBA")):
        b = io.BytesIO(); Image.new(mode, (1024, 512), (10, 20, 30) + ((255,) if mode == "RGBA" else ())).save(b, "PNG" if ext == "png" else "JPEG")
        out = Image.open(io.BytesIO(low_bytes(b.getvalue(), ext, 256)))
        assert out.size == (256, 128), out.size
        assert (ext == "png") == (out.format == "PNG")
    print("selftest ok")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("dir", nargs="?"); ap.add_argument("--max", type=int, default=256); ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        selftest()
    elif a.dir:
        sys.exit(0 if run(a.dir, a.max) > 0 else 1)
    else:
        ap.error("dir required")

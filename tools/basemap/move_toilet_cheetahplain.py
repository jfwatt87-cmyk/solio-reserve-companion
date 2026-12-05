# ONE-OFF, ALREADY APPLIED (5 Dec 2026) - kept as the record of the edit. Do NOT re-run: it reads
# src/assets/solio-truenorth.jpg, which now holds the result, so a second run would lift the wrong pixels.
#
# Moves the painted toilet dot at Cheetah Plain about 150 m north-north-east onto the real toilet
# (-0.195117, 36.902866: James stood at it with the phone on 5 Dec 2026; the position was read off his
# screenshot, fitted to the four numbered rings round it, residual about 2 m). Geometry and georeference
# untouched. The edited JPEG and a before/after picture are written beside this script; the JPEG was then
# copied over the basemap and the tiles re-cut with make_tiles.py.
import os, subprocess
import numpy as np
from PIL import Image, ImageFilter
Image.MAX_IMAGE_PIXELS = None
R = os.path.expanduser("~/Code/mettux/solio-reserve-companion/src/assets/")
HERE = os.path.dirname(os.path.abspath(__file__))
im = Image.open(R + "solio-truenorth.jpg")
X0, Y0, S = 1280, 3280, 208                      # work window in the full image; all three are multiples of 16
I = np.asarray(im.convert("RGB").crop((X0, Y0, X0 + S, Y0 + S))).astype(np.float32)
NX, NY = 1387.3 - X0, 3370.7 - Y0                # the real toilet, in the window
yy, xx = np.mgrid[:S, :S]
soft = lambda mask, px: np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(px))).astype(np.float32)[:, :, None] / 255

# the painted dot: everything orange or brown in the window (roads are grey, the ground is pale)
r, g, b = I[..., 0], I[..., 1], I[..., 2]
dot = (r - b > 60) & (r > 90)
assert 1500 < dot.sum() < 2300, f"expected one dot of about 1,800 px, got {dot.sum()}"
cx, cy = xx[dot].mean(), yy[dot].mean()
rad = np.sqrt(dot.sum() / np.pi) + 1.5         # the colour test misses the blended outer edge: the rim ends at 24.3 px
dist = np.hypot(xx - cx, yy - cy)
assert dist[dot].max() < rad + 1, "the orange and brown pixels are not one round dot"
ring = np.median(I[(dist > rad - 5) & (dist < rad - 2)], axis=0)   # the dark rim's colour

# 1. old dot -> bare ground: a feathered copy of the clean ground 60 px to its right
SH = 60
src = (np.hypot(xx - (cx + SH), yy - cy) < rad + 10)
assert not ((I[src].max(1) - I[src].min(1) > 25).any() or (I[src].min(1) < 200).any()), "the patch to copy from is not bare ground"
a = soft(dist < rad + 6, 2.5)
O = I * (1 - a) + np.roll(I, -SH, axis=1) * a

# 2. the dot at the real place: its own pixels inside, the rim colour at the edge (the old edge is blended
#    with pale ground, which would show as a light fringe over the grey track it now sits on)
dy, dx = int(round(NY - cy)), int(round(NX - cx))
moved = np.roll(np.roll(I, dy, axis=0), dx, axis=1)
nd = np.hypot(xx - (cx + dx), yy - (cy + dy))
fg = np.where((nd < rad - 2.5)[:, :, None], moved, ring)
a = soft(nd < rad, 0.7)
O = O * (1 - a) + fg * a
O = np.clip(O + 0.5, 0, 255).astype(np.uint8)
print("toilet dot", (round(X0 + cx, 1), round(Y0 + cy, 1)), "->", (round(X0 + cx + dx, 1), round(Y0 + cy + dy, 1)), "radius", round(rad, 1))

# Lossless install: re-encode only the 16px-aligned block round the edit and drop it in with jpegtran.
I8 = I.astype(np.uint8)
ch = np.nonzero((I8 != O).any(2))
RX0, RY0 = ch[1].min() // 16 * 16, ch[0].min() // 16 * 16
RX1, RY1 = -(-(ch[1].max() + 1) // 16) * 16, -(-(ch[0].max() + 1) // 16) * 16
RX0, RY0, RX1, RY1 = RX0 + X0, RY0 + Y0, RX1 + X0, RY1 + Y0
Image.fromarray(O[RY0 - Y0:RY1 - Y0, RX0 - X0:RX1 - X0]).save(HERE + "/region.jpg", qtables=im.quantization, subsampling=2)
with open(HERE + "/solio-truenorth.new.jpg", "wb") as fh:
    subprocess.run(["jpegtran", "-copy", "all", "-drop", f"+{RX0}+{RY0}", HERE + "/region.jpg", R + "solio-truenorth.jpg"], stdout=fh, check=True)
os.remove(HERE + "/region.jpg")
a = np.asarray(im.convert("RGB")).astype(int)
b = np.asarray(Image.open(HERE + "/solio-truenorth.new.jpg").convert("RGB")).astype(int)
d = np.abs(a - b).max(2); d[RY0 - 2:RY1 + 2, RX0 - 2:RX1 + 2] = 0   # 2 px: chroma upsampling smooths across the block edge
assert a.shape == b.shape and d.max() == 0, "pixels changed outside the block"
print("block", RX0, RY0, RX1, RY1, "- outside it: identical")
both = np.concatenate([a[Y0:Y0 + S, X0:X0 + S], b[Y0:Y0 + S, X0:X0 + S]], axis=1).astype(np.uint8)
Image.fromarray(both).resize((S * 6, S * 3), Image.LANCZOS).save(HERE + "/toilet-cheetahplain-before-after.png")

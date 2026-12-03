# ONE-OFF (2 Dec 2026) - record of the edit. Do NOT re-run once applied (the label detection would fail).
#
# After the runway moved and the Reception dot was added, the painted word "AIRSTRIP" sat directly above the
# Reception dot and read as its name. This moves the word up beside the runway and letters "RECEPTION" to the
# left of the dot (Baskerville SemiBold: the closest installed match to the map's lettering, IoU 0.77 against
# the painted "AIRSTRIP"; colour sampled from it). Geometry and georeference untouched.
# Writes solio-truenorth.new.jpg beside this script; copy it over the basemap and re-cut with make_tiles.py.
import os, subprocess, cv2, numpy as np
from PIL import Image, ImageDraw, ImageFont
Image.MAX_IMAGE_PIXELS = None
HERE = os.path.dirname(os.path.abspath(__file__))
R = os.path.join(HERE, "..", "..", "src", "assets") + "/"
im = Image.open(R + "solio-truenorth.jpg")
I = cv2.cvtColor(np.array(im.convert("RGB")), cv2.COLOR_RGB2BGR)
O = I.copy()
DOT = (830, 5219)                      # Reception dot (add_reception_dot.py)
NEW = (650, 4846)                      # top-left of the moved AIRSTRIP label: blank paper above the runway's west half

# 1. the painted label
x1, y1, x2, y2 = 727, 5122, 940, 5153
p = 6
L = I[y1 - p:y2 + p, x1 - p:x2 + p]
hsv = cv2.cvtColor(L, cv2.COLOR_BGR2HSV)
ink = ((hsv[:, :, 1] > 70) & (hsv[:, :, 2] < 190) & (hsv[:, :, 0] < 25))
assert 1500 < ink.sum() < 4000, ink.sum()
brown = np.median(L[ink], 0)
paper = np.median(L[~cv2.dilate(ink.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)], 0)
# per-pixel ink coverage from how far each pixel is from paper towards ink (keeps the soft edges)
alpha = np.clip(((paper - L.astype(float)) @ (paper - brown)) / ((paper - brown) @ (paper - brown)), 0, 1)
alpha[~cv2.dilate(ink.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)] = 0
alpha = alpha[:, :, None]

# 2. erase it where it was: feathered copy of blank paper from 250 px to the left
src = I[y1 - p:y2 + p, x1 - p - 250:x2 + p - 250].astype(float)
assert src.min() > 170, "erase source is not blank paper"
f = np.zeros(src.shape[:2], np.float32); f[2:-2, 2:-2] = 1; f = cv2.GaussianBlur(f, (5, 5), 0)[:, :, None]
O[y1 - p:y2 + p, x1 - p:x2 + p] = (src * f + L * (1 - f)).astype(np.uint8)

# 3. paint it at the new spot (ink over the paper that is there)
h, w = L.shape[:2]
roi = O[NEW[1]:NEW[1] + h, NEW[0]:NEW[0] + w]
assert roi.min() > 170, "new label spot is not blank paper"
roi[:] = (brown * alpha + roi * (1 - alpha)).astype(np.uint8)

# 4. "RECEPTION", 80 % of the AIRSTRIP cap height, right-aligned 22 px left of the dot
font = 4                               # Baskerville.ttc face 4 = SemiBold
assert ImageFont.truetype("/System/Library/Fonts/Supplemental/Baskerville.ttc", 200, index=font).getname() == ("Baskerville", "SemiBold")
cap = round((y2 - y1) * 0.8)
l, t, r, b = ImageFont.truetype("/System/Library/Fonts/Supplemental/Baskerville.ttc", 200, index=font).getbbox("RECEPTION")
big = Image.new("L", (r - l, b - t), 0)
ImageDraw.Draw(big).text((-l, -t), "RECEPTION", fill=255, font=ImageFont.truetype("/System/Library/Fonts/Supplemental/Baskerville.ttc", 200, index=font))
tw = round((r - l) * cap / (b - t))
ta = cv2.GaussianBlur(cv2.resize(np.array(big), (tw, cap), interpolation=cv2.INTER_AREA).astype(np.float32) / 255, (0, 0), 0.5)[:, :, None]
tx, ty = DOT[0] - 22 - tw, DOT[1] - cap // 2
roi = O[ty:ty + cap, tx:tx + tw]
assert roi.min() > 170, "RECEPTION spot is not blank paper"
roi[:] = (brown * ta + roi * (1 - ta)).astype(np.uint8)
print("AIRSTRIP ->", NEW, "| RECEPTION at", (tx, ty), "size", (tw, cap))

# Lossless install: re-encode only the 16px-aligned block round the edit and drop it in with jpegtran.
ch = np.nonzero((I != O).any(2))
RX0, RY0 = ch[1].min() // 16 * 16, ch[0].min() // 16 * 16
RX1, RY1 = -(-(ch[1].max() + 1) // 16) * 16, -(-(ch[0].max() + 1) // 16) * 16
Image.fromarray(cv2.cvtColor(O[RY0:RY1, RX0:RX1], cv2.COLOR_BGR2RGB)).save(HERE + "/region.jpg", qtables=im.quantization, subsampling=2)
with open(HERE + "/solio-truenorth.new.jpg", "wb") as fh:
    subprocess.run(["jpegtran", "-copy", "all", "-drop", f"+{RX0}+{RY0}", HERE + "/region.jpg", R + "solio-truenorth.jpg"], stdout=fh, check=True)
os.remove(HERE + "/region.jpg")
a = np.asarray(im.convert("RGB")).astype(int)
b = np.asarray(Image.open(HERE + "/solio-truenorth.new.jpg").convert("RGB")).astype(int)
d = np.abs(a - b).max(2); d[RY0 - 2:RY1 + 2, RX0 - 2:RX1 + 2] = 0   # 2 px: chroma upsampling smooths across the block edge
assert a.shape == b.shape and d.max() == 0, "pixels changed outside the block"
print("block", RX0, RY0, RX1, RY1, "- outside it: identical")
cv2.imwrite(HERE + "/labels_check.png", cv2.cvtColor(b[4780:5380, 480:1180].astype(np.uint8), cv2.COLOR_RGB2BGR))

# ONE-OFF (2 Dec 2026) - record of the edit. Do NOT re-run once applied: it reads
# src/assets/solio-truenorth.jpg, which then holds the result, and the strip detection would fail.
#
# Moves the painted runway symbol out of the paper margin (where the main office really stands) and lays
# it along the real runway: ends read off satellite imagery, entrance pinned on site (-0.246227, 36.887076).
# The AIRSTRIP label is not moved. Geometry and georeference untouched. Outputs are written beside this
# script; the JPEG is then copied over the basemap and the tiles re-cut with make_tiles.py.
import json, math, os, subprocess, cv2, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
R = os.path.expanduser("~/Code/mettux/solio-reserve-companion/src/assets/")
HERE = os.path.dirname(os.path.abspath(__file__))
m = json.load(open(R + "solio-truenorth.json"))["merc2px"]
def px(lat, lng):
    E = math.radians(lng) * 6378137
    N = math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * 6378137
    return m[0] * E + m[1] * N + m[2], m[3] * E + m[4] * N + m[5]
NW, SE, GATE = px(-0.240240, 36.874888), px(-0.245970, 36.886754), px(-0.246227, 36.887076)
im = Image.open(R + "solio-truenorth.jpg")
I = cv2.cvtColor(np.array(im.convert("RGB")), cv2.COLOR_RGB2BGR)

# 1. the painted strip: neutral mid-grey pixels in the margin window below the label
wx, wy = 700, 5170
W = I[wy:wy + 100, wx:wx + 280].astype(int)
grey = (np.abs(W[:, :, 0] - W[:, :, 2]) < 12) & (W.mean(axis=2) > 120) & (W.mean(axis=2) < 190)
ys, xs = np.where(grey)
x1, x2, y1, y2 = wx + xs.min(), wx + xs.max() + 1, wy + ys.min(), wy + ys.max() + 1
assert 200 < x2 - x1 < 240 and 40 < y2 - y1 < 70, (x1, x2, y1, y2)
S = I[y1:y2, x1:x2].copy()

# 2. erase it: feathered copy of blank paper from 250 px to the left
O = I.copy()
p = 8
src = I[y1 - p:y2 + p, x1 - p - 250:x2 + p - 250].astype(float)
a = np.zeros(src.shape[:2], np.float32); a[3:-3, 3:-3] = 1; a = cv2.GaussianBlur(a, (7, 7), 0)[:, :, None]
dst = O[y1 - p:y2 + p, x1 - p:x2 + p].astype(float)
O[y1 - p:y2 + p, x1 - p:x2 + p] = (src * a + dst * (1 - a)).astype(np.uint8)

# 3. lay the strip along the true runway: real length, 30 px wide (the real 70 m would be 19 px, too thin to read)
L = int(math.hypot(SE[0] - NW[0], SE[1] - NW[1])); T = 30
S2 = cv2.resize(S, (L, T), interpolation=cv2.INTER_AREA)
ang = math.degrees(math.atan2(SE[1] - NW[1], SE[0] - NW[0]))
cx, cy = (NW[0] + SE[0]) / 2, (NW[1] + SE[1]) / 2
M = cv2.getRotationMatrix2D((L / 2, T / 2), -ang, 1.0); M[0, 2] += cx - L / 2; M[1, 2] += cy - T / 2
size = (I.shape[1], I.shape[0])
layer = cv2.warpAffine(S2, M, size, flags=cv2.INTER_CUBIC)
alpha = cv2.warpAffine(np.full((T, L), 255, np.uint8), M, size, flags=cv2.INTER_LINEAR)[:, :, None] / 255.0
O = (layer * alpha + O * (1 - alpha)).astype(np.uint8)
print("runway px", [round(v) for v in NW + SE], "len", L, "angle", round(ang, 1), "gate", [round(v) for v in GATE])

# before/after for the eye
ch = np.nonzero((I != O).any(2))
bx0, bx1, by0, by1 = ch[1].min(), ch[1].max(), ch[0].min(), ch[0].max()
X0, Y0 = max(bx0 - 150, 0), max(by0 - 150, 0); X1, Y1 = bx1 + 250, by1 + 150
A, B = I[Y0:Y1, X0:X1].copy(), O[Y0:Y1, X0:X1].copy()
cv2.circle(B, (round(GATE[0]) - X0, round(GATE[1]) - Y0), 12, (255, 0, 255), 2, cv2.LINE_AA)
cv2.imwrite(HERE + "/runway_preview.png", np.hstack([A, np.full((A.shape[0], 8, 3), 0, np.uint8), B]))

# Lossless install: re-encode ONLY a 16px-aligned block around the edit (same quantisation tables) and drop it
# into the original JPEG with jpegtran, so every other block of the basemap stays bit-identical.
RX0, RY0 = bx0 // 16 * 16, by0 // 16 * 16
RX1, RY1 = -(-(bx1 + 1) // 16) * 16, -(-(by1 + 1) // 16) * 16
reg = Image.fromarray(cv2.cvtColor(O[RY0:RY1, RX0:RX1], cv2.COLOR_BGR2RGB))
reg.save(HERE + "/region.jpg", qtables=im.quantization, subsampling=2)
with open(HERE + "/solio-truenorth.new.jpg", "wb") as f:
    subprocess.run(["jpegtran", "-copy", "all", "-drop", f"+{RX0}+{RY0}", HERE + "/region.jpg", R + "solio-truenorth.jpg"], stdout=f, check=True)
print("block", RX0, RY0, RX1, RY1)
a = np.asarray(im.convert("RGB")).astype(int)
b = np.asarray(Image.open(HERE + "/solio-truenorth.new.jpg").convert("RGB")).astype(int)
assert a.shape == b.shape
d = np.abs(a - b).max(2); d[RY0 - 2:RY1 + 2, RX0 - 2:RX1 + 2] = 0
assert d.max() == 0, f"pixels changed outside the block: {np.count_nonzero(d)}"
print("outside the block: identical")

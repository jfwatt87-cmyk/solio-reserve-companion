# ONE-OFF, ALREADY APPLIED (1 Dec 2026) - kept as the record of the edit. Do NOT re-run: it reads
# src/assets/solio-truenorth.jpg, which now holds the result, so a second run would lift the wrong pixels.
#
# Moves painted circle 14 (Rhino Orphanage) about 400 m south onto the real buildings (-0.2440, 36.8972,
# checked on site against satellite imagery) and ends the spur road there: the gate on the river-road side is
# the only way in. Geometry and georeference untouched. Outputs (edited JPEG, region, before/after) are written
# beside this script; the JPEG was then copied over the basemap and the tiles re-cut with make_tiles.py.
import cv2, numpy as np, os
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
R = os.path.expanduser("~/Code/mettux/solio-reserve-companion/src/assets/")
HERE = os.path.dirname(os.path.abspath(__file__))
im = Image.open(R + "solio-truenorth.jpg")
X0, Y0, S = 1100, 4666, 500
A = cv2.cvtColor(np.array(im.crop((X0, Y0, X0 + S, Y0 + S)).convert("RGB")), cv2.COLOR_RGB2BGR)
cx, cy, r = 251, 194, 47           # painted circle 14 in the crop (full image 1351,4860)
bx, by = 244, 324                  # the real buildings: -0.2440, 36.8972 through merc2px (full image 1344,4990)
yy, xx = np.mgrid[:S, :S]
disc = lambda x, y, rr: ((xx - x) ** 2 + (yy - y) ** 2 <= rr * rr)

# painted roads: long low-saturation grey strokes
hsv = cv2.cvtColor(A, cv2.COLOR_BGR2HSV)
road = ((hsv[:, :, 1] < 45) & (hsv[:, :, 2] > 70) & (hsv[:, :, 2] < 150)).astype(np.uint8)
n, lab, stats, _ = cv2.connectedComponentsWithStats(road, connectivity=8)
road = np.isin(lab, [i for i in range(1, n) if stats[i, 4] > 200]).astype(np.uint8)
road = cv2.dilate(road, np.ones((3, 3), np.uint8)).astype(bool)

# 1. old circle -> forest: feathered copy of pure forest from the strip below (no Poisson, so no dark bleed)
sx, sy = 172, 325
alpha = cv2.GaussianBlur(disc(cx, cy, r + 3).astype(np.float32), (0, 0), 3)[:, :, None]
tex = np.roll(np.roll(A, cy - sy, 0), cx - sx, 1)
B = (A * (1 - alpha) + tex * alpha).astype(np.uint8)

# 2. the gate on the south side is the only way in: the spur ends at the orphanage, so erase it north of there
box = (xx > 225) & (xx < 320) & (yy > 205) & (yy < by + 20)
cand = (road & box & ~disc(bx, by, r - 4)).astype(np.uint8)
n2, lab2 = cv2.connectedComponents(cand, connectivity=8)
hit = set(np.unique(lab2[disc(cx, cy, r + 6) & (cand > 0)])) - {0}   # only the stroke that ran into the old circle
assert len(hit) == 1, f"expected one spur stroke, got {len(hit)}"
stub = np.isin(lab2, list(hit))
keep = road & ~disc(cx, cy, r + 1) & ~stub
B[keep] = A[keep]
sm = cv2.dilate(stub.astype(np.uint8), np.ones((7, 7), np.uint8)).astype(bool)
blue = (hsv[:, :, 0] > 95) & (hsv[:, :, 0] < 125) & (hsv[:, :, 1] > 90)
bad = (sm | road | cv2.dilate(blue.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)).astype(np.uint8)
_, lab = cv2.distanceTransformWithLabels(bad, cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
ys, xs = np.nonzero(bad == 0)
lut = np.zeros((lab.max() + 1, 2), int); lut[lab[ys, xs]] = np.c_[ys, xs]
fy, fx = lut[lab[sm]].T
B[sm] = B[fy, fx]
soft = cv2.GaussianBlur(B, (7, 7), 0); B[sm] = soft[sm]

# 3. circle 14 onto the buildings
st = np.roll(np.roll(A, by - cy, 0), bx - cx, 1)
B[disc(bx, by, r - 2)] = st[disc(bx, by, r - 2)]

assert (B[:3] == A[:3]).all() and (B[-3:] == A[-3:]).all() and (B[:, :3] == A[:, :3]).all() and (B[:, -3:] == A[:, -3:]).all(), "edit reached the crop edge"
cv2.imwrite(HERE + "/preview.png", cv2.resize(np.hstack([A, np.full((S, 6, 3), 255, np.uint8), B]), None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC))
# Lossless install: re-encode ONLY a 16px-aligned block around the edit (same quantisation tables) and drop it into
# the original JPEG with jpegtran, so every other block of the basemap stays bit-identical (no generation loss).
import subprocess
RX0, RY0, RX1, RY1 = 1264, 4784, 1440, 5056
assert all(v % 16 == 0 for v in (RX0, RY0, RX1, RY1))
reg = Image.fromarray(cv2.cvtColor(B, cv2.COLOR_BGR2RGB)).crop((RX0 - X0, RY0 - Y0, RX1 - X0, RY1 - Y0))
reg.save(HERE + "/region.jpg", qtables=im.quantization, subsampling=2)
with open(HERE + "/solio-truenorth.new.jpg", "wb") as f:
    subprocess.run(["jpegtran", "-copy", "all", "-drop", f"+{RX0}+{RY0}", HERE + "/region.jpg", R + "solio-truenorth.jpg"], stdout=f, check=True)
ch = np.nonzero((A != B).any(2))
print("changed px box (full image): x", X0 + ch[1].min(), X0 + ch[1].max(), "y", Y0 + ch[0].min(), Y0 + ch[0].max())
assert RX0 <= X0 + ch[1].min() and X0 + ch[1].max() < RX1 and RY0 <= Y0 + ch[0].min() and Y0 + ch[0].max() < RY1, "edit outside the dropped block"
a = np.asarray(Image.open(R + "solio-truenorth.jpg").convert("RGB")).astype(int)
b = np.asarray(Image.open(HERE + "/solio-truenorth.new.jpg").convert("RGB")).astype(int)
assert a.shape == b.shape
d = np.abs(a - b).max(2); d[RY0 - 2:RY1 + 2, RX0 - 2:RX1 + 2] = 0
assert d.max() == 0, f"pixels changed outside the block: {np.count_nonzero(d)}"
print("outside the block: identical")

# ONE-OFF (2 Dec 2026) - record of the edit. Do NOT re-run once applied (the dot and label detection would fail).
# Run after add_reception_dot.py and label_airstrip_reception.py.
#
# The painted Main Gate dot sat about 380 m south of the real gate (-0.246250, 36.887612, pinned on site).
# This:
#   - lifts the dot to the real gate and repaints what it used to cover (paper, grass, boundary, river);
#   - removes the painted stub that ran south-west from the old dot into the margin (it led nowhere);
#   - paints the track from Reception to the Main Gate (the `reception-track` connector), so the two dots
#     are joined the way they are on the ground;
#   - moves the words "MAIN" / "GATE" to the reserve side of the new dot, clear of that track.
# Geometry and georeference untouched.
# Writes solio-truenorth.new.jpg beside this script; copy it over the basemap and re-cut with make_tiles.py.
import json, math, os, subprocess, cv2, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
HERE = os.path.dirname(os.path.abspath(__file__))
R = os.path.join(HERE, "..", "..", "src", "assets") + "/"
m = json.load(open(R + "solio-truenorth.json"))["merc2px"]
def px(lng, lat):
    E = math.radians(lng) * 6378137
    N = math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * 6378137
    return m[0] * E + m[1] * N + m[2], m[3] * E + m[4] * N + m[5]
GATE = (36.887612, -0.246250)
NX, NY = (round(v) for v in px(*GATE))
im = Image.open(R + "solio-truenorth.jpg")
I = cv2.cvtColor(np.array(im.convert("RGB")), cv2.COLOR_RGB2BGR)
O = I.copy()
hsvI = cv2.cvtColor(I, cv2.COLOR_BGR2HSV)
def brown(x0, y0, x1, y1):
    h = hsvI[y0:y1, x0:x1]
    return (h[:, :, 1] > 70) & (h[:, :, 2] < 190) & (h[:, :, 0] < 25)

# 1. the painted dot
gx, gy, r = 1064, 5194, 34
dm = brown(gx - r, gy - r, gx + r, gy + r).astype(np.uint8)
n, lab, st, cen = cv2.connectedComponentsWithStats(dm)
k = 1 + np.argmax(st[1:, 4]); dm = (lab == k)
assert 1500 < dm.sum() < 2600, dm.sum()
D = I[gy - r:gy + r, gx - r:gx + r].copy()
da = cv2.GaussianBlur(dm.astype(np.float32), (0, 0), 0.7)[:, :, None]
ocx, ocy = gx - r + cen[k][0], gy - r + cen[k][1]

# 2. repaint what the dot covered. Colours are sampled from the painting next to it.
def med(x0, y0, x1, y1):
    return np.median(I[y0:y1, x0:x1].reshape(-1, 3), 0)
grass, edge = med(1110, 5100, 1150, 5140), med(1054, 5118, 1057, 5124)
rp = I[5250:5270, 1060:1095].reshape(-1, 3).astype(int)
river, road = np.median(rp[rp[:, 0] - rp[:, 2] > 60], 0), med(1081, 5116, 1083, 5124)
assert grass.min() > 215 and edge[1] > edge[2] and river[0] > river[2] + 60 and road.max() < 125
hole = cv2.dilate(dm.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
yy, xx = np.nonzero(hole); yy += gy - r; xx += gx - r
B0, B1 = (1062.0, 5163.0), (1079.0, 5229.0)                 # boundary line through the old dot
side = (xx - B0[0]) * (B1[1] - B0[1]) - (yy - B0[1]) * (B1[0] - B0[0])   # > 0: reserve side (east)
paper = I[yy, xx - 110]                                       # blank paper 110 px to the west, same rows
assert paper.min() > 170, "paper source is not blank"
O[yy, xx] = np.where((side > 0)[:, None], grass, paper).astype(np.uint8)
S = 8
def stroke(img, pts, col, w):
    cv2.polylines(img, [np.round(np.array(pts) * 2 ** S).astype(np.int32)], False, [float(c) for c in col], w, cv2.LINE_AA, shift=S)
layer = O.copy()
stroke(layer, [B0, B1], edge, 4)
stroke(layer, [(1090, 5205), (1081, 5212), (1073, 5222), (1071, 5232)], river, 4)
keep = np.zeros(I.shape[:2], bool); keep[yy, xx] = True
keep = cv2.dilate(keep.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
soft = cv2.GaussianBlur(layer, (0, 0), 0.6)
O[keep] = soft[keep]

# 3. the stub that ran from the old dot into the margin, and its nub on the reserve side: grey strokes -> ground
def grey(x0, y0, x1, y1):
    P = O[y0:y1, x0:x1].astype(int)
    g = ((P.max(2) - P.min(2) < 30) & (P.mean(2) < 185)).astype(np.uint8)
    return cv2.dilate(g, np.ones((5, 5), np.uint8)).astype(bool)
x0, y0, x1, y1 = 940, 5196, 1058, 5308
g = grey(x0, y0, x1, y1)
assert 300 < g.sum() < 2500, g.sum()
src = I[y0:y1, x0 - 110:x1 - 110]
assert src[g].min() > 170, "paper source is not blank"
O[y0:y1, x0:x1][g] = src[g]
x0, y0, x1, y1 = 1082, 5178, 1093, 5193
g = grey(x0, y0, x1, y1)
O[y0:y1, x0:x1][g] = grass.astype(np.uint8)

# 4. the track Reception -> Main Gate, in the road grey, under the dots
conn = json.load(open(os.path.join(HERE, "..", "roads", "connectors.bridges.geojson")))
tr = next(f for f in conn["features"] if f["properties"].get("fix") == "reception-track")["geometry"]["coordinates"]
pts = [px(*c) for c in tr]
i_gate = min(range(len(pts)), key=lambda i: math.hypot(pts[i][0] - NX, pts[i][1] - NY))
pts = pts[:i_gate] + [(NX, NY)]
layer = O.copy()
stroke(layer, pts, road, 4)
layer = cv2.GaussianBlur(layer, (0, 0), 0.6)
dots = ((hsvI[:, :, 1] > 70) & (hsvI[:, :, 2] < 190) & (hsvI[:, :, 0] < 25)).astype(np.uint8)
near = np.zeros(I.shape[:2], np.uint8)                        # only the stroke and 2 px round it, never the whole blurred layer
stroke(near, pts, [255], 4)
ch = (cv2.dilate(near, np.ones((5, 5), np.uint8)) > 0) & ~cv2.dilate(dots, np.ones((3, 3), np.uint8)).astype(bool)
O[ch] = layer[ch]

# 5. the dot at the real gate
roi = O[NY - r:NY + r, NX - r:NX + r]
sh = (int(round(ocx)) - gx, int(round(ocy)) - gy)             # centre the blob, not the crop
Dc = np.roll(np.roll(D, -sh[1], 0), -sh[0], 1); ac = np.roll(np.roll(da, -sh[1], 0), -sh[0], 1)
roi[:] = (Dc * ac + roi * (1 - ac)).astype(np.uint8)

# 6. the words MAIN / GATE: stacked as painted, at 75 % (the gap between the road and the forest is 110 px), on the reserve side of the new dot
def word(x0, y0, x1, y1):
    p = 4
    L = I[y0 - p:y1 + p, x0 - p:x1 + p]
    ink = brown(x0 - p, y0 - p, x1 + p, y1 + p)
    assert 800 < ink.sum() < 3500, ink.sum()
    br = np.median(L[ink], 0)
    pa = np.array([236.0, 240.0, 241.0])
    a = np.clip(((pa - L.astype(float)) @ (pa - br)) / ((pa - br) @ (pa - br)), 0, 1)
    a[~cv2.dilate(ink.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)] = 0
    # erase: inked pixels take blank paper from 130 px to the west, same rows (the river beside them stays)
    bad = cv2.dilate(ink.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    src = I[y0 - p:y1 + p, x0 - p - 130:x1 + p - 130]
    assert src[bad].min() > 170, "paper source is not blank"
    tgt = O[y0 - p:y1 + p, x0 - p:x1 + p]
    tgt[bad] = src[bad]
    return br, cv2.resize(a, None, fx=0.75, fy=0.75, interpolation=cv2.INTER_AREA)[:, :, None]
tx, ty = NX + 40, NY - 52
for br, a in (word(945, 5301, 1070, 5338), word(945, 5357, 1071, 5395)):
    h, w = a.shape[:2]
    roi = O[ty:ty + h, tx:tx + w]
    assert roi.min() > 200, "label spot is not open grass"
    roi[:] = (br * a + roi * (1 - a)).astype(np.uint8)
    ty += 42
print("Main Gate dot", (round(ocx), round(ocy)), "->", (NX, NY))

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

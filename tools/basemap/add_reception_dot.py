# ONE-OFF (2 Dec 2026) - record of the edit. Do NOT re-run once applied (it would paint a second dot on top).
#
# Paints a dot for Reception (the main office, -0.249477, 36.879993, pinned on site) in the paper margin:
# a 60 % copy of the painted Main Gate dot. No label, no road. Geometry and georeference untouched.
# Writes solio-truenorth.new.jpg beside this script; copy it over the basemap and re-cut with make_tiles.py.
import json, math, os, subprocess, cv2, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
HERE = os.path.dirname(os.path.abspath(__file__))
R = os.path.join(HERE, "..", "..", "src", "assets") + "/"
m = json.load(open(R + "solio-truenorth.json"))["merc2px"]
E = math.radians(36.879993) * 6378137
N = math.log(math.tan(math.pi / 4 + math.radians(-0.249477) / 2)) * 6378137
cx, cy = round(m[0] * E + m[1] * N + m[2]), round(m[3] * E + m[4] * N + m[5])
im = Image.open(R + "solio-truenorth.jpg")
I = cv2.cvtColor(np.array(im.convert("RGB")), cv2.COLOR_RGB2BGR)
O = I.copy()

# the Main Gate dot: the big brown blob round (1064, 5194)
gx, gy, r = 1064, 5194, 34
D = I[gy - r:gy + r, gx - r:gx + r]
hsv = cv2.cvtColor(D, cv2.COLOR_BGR2HSV)
mask = ((hsv[:, :, 1] > 90) & (hsv[:, :, 2] < 170) & (hsv[:, :, 0] < 25)).astype(np.uint8)
n, lab, st, _ = cv2.connectedComponentsWithStats(mask)
mask = (lab == 1 + np.argmax(st[1:, 4])).astype(np.float32)
assert 1200 < mask.sum() < 3000, mask.sum()
s = 0.6
d2 = cv2.resize(D, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
a2 = cv2.resize(mask, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)[:, :, None]
h = d2.shape[0] // 2
roi = O[cy - h:cy - h + d2.shape[0], cx - h:cx - h + d2.shape[1]]
assert roi.min() > 180, "reception spot is not blank paper"
roi[:] = (d2 * a2 + roi * (1 - a2)).astype(np.uint8)
print("reception dot at", cx, cy)

# Lossless install: re-encode only the 16px-aligned block round the dot and drop it in with jpegtran.
ch = np.nonzero((I != O).any(2))
RX0, RY0 = ch[1].min() // 16 * 16, ch[0].min() // 16 * 16
RX1, RY1 = -(-(ch[1].max() + 1) // 16) * 16, -(-(ch[0].max() + 1) // 16) * 16
Image.fromarray(cv2.cvtColor(O[RY0:RY1, RX0:RX1], cv2.COLOR_BGR2RGB)).save(HERE + "/region.jpg", qtables=im.quantization, subsampling=2)
with open(HERE + "/solio-truenorth.new.jpg", "wb") as f:
    subprocess.run(["jpegtran", "-copy", "all", "-drop", f"+{RX0}+{RY0}", HERE + "/region.jpg", R + "solio-truenorth.jpg"], stdout=f, check=True)
os.remove(HERE + "/region.jpg")
a = np.asarray(im.convert("RGB")).astype(int)
b = np.asarray(Image.open(HERE + "/solio-truenorth.new.jpg").convert("RGB")).astype(int)
d = np.abs(a - b).max(2); d[RY0 - 2:RY1 + 2, RX0 - 2:RX1 + 2] = 0   # 2 px: chroma upsampling smooths across the block edge
assert a.shape == b.shape and d.max() == 0, "pixels changed outside the block"
print("block", RX0, RY0, RX1, RY1, "- outside it: identical")
cv2.imwrite(HERE + "/reception_dot_check.png", cv2.cvtColor(b[cy - 250:cy + 150, cx - 300:cx + 400].astype(np.uint8), cv2.COLOR_RGB2BGR))

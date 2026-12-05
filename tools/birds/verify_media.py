#!/usr/bin/env python3
"""Check the bird photos and calls in public/birds/ against Solio's list. Exit 1 if anything is wrong.

    python3 tools/birds/verify_media.py

Every bird must have a photo that opens at card size, with a credit. A call is optional, but one that is listed
must exist, last at least 4 seconds, not be near-silent, and carry a credit. Stray files are reported too.
"""
import json, re, subprocess, sys, unicodedata
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "public" / "birds"
progress = ROOT / "tools" / "birds" / ".progress.json"  # present only while a download is part-way
meta = json.loads((progress if progress.exists() else ROOT / "src" / "data" / "birdMedia.json").read_text(encoding="utf-8"))
src = (ROOT / "src" / "data" / "checklist.ts").read_text(encoding="utf-8")
names = re.findall(r'"([^"\n]+)"', src[src.index("const SHEET"):src.index("export const MAMMALS")])
titles = set(re.findall(r'title: "([^"]+)"', src))
names = [n for n in names if n not in titles]


def slug(n):
    s = unicodedata.normalize("NFKD", n).encode("ascii", "ignore").decode().lower().replace("'", "")
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")


bad, silent_ok, calls, short = [], 0, 0, []
for n in names:
    k, m = slug(n), meta.get(slug(n)) or {}
    jpg, mp3 = OUT / f"{k}.jpg", OUT / f"{k}.mp3"
    try:
        with Image.open(jpg) as im:
            im.load()
            if im.size != (360, 270):
                bad.append(f"{n}: photo is {im.size}, not 360x270")
    except Exception as e:
        bad.append(f"{n}: no usable photo ({type(e).__name__})")
    if not (m.get("photo") or {}).get("by"):
        bad.append(f"{n}: photo has no credit")
    if not m.get("audio"):
        if mp3.exists():
            bad.append(f"{n}: call file with no credit")
        continue
    if not mp3.exists():
        bad.append(f"{n}: call listed but the file is missing")
        continue
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(mp3), "-af", "volumedetect", "-f", "null", "-"],
                       capture_output=True, text=True).stderr
    secs = sum(float(x) * 60 ** i for i, x in enumerate(reversed(re.search(r"Duration: ([\d:.]+)", r).group(1).split(":"))))
    mean = float(re.search(r"mean_volume: ([-\d.]+)", r).group(1))
    calls += 1
    if secs < 4:
        bad.append(f"{n}: call is only {secs:.1f} s")
    elif secs < 7.5:
        short.append(f"{n} {secs:.1f} s")
    if mean < -35:
        bad.append(f"{n}: call is near-silent ({mean:.0f} dB)")
    if not m["audio"].get("by") or not m["audio"].get("licence"):
        bad.append(f"{n}: call has no credit")

known = {slug(n) for n in names}
bad += [f"stray file {f.name}" for f in sorted(OUT.iterdir()) if f.stem not in known]
nc = sum(1 for m in meta.values() if "NC" in ((m.get("audio") or {}).get("licence") or ""))
print(f"{len(names)} birds: {len(names) - sum('photo' in b and 'credit' not in b for b in bad)} photos, {calls} calls "
      f"({nc} non-commercial, testing only), {len(names) - calls} without a call")
if short:
    print("calls between 4 and 7.5 s (kept): " + ", ".join(short))
print("\n".join(bad) if bad else "all checks passed")
sys.exit(1 if bad else 0)

#!/usr/bin/env python3
"""Fetch one photo and one short call clip per bird on Solio's list, from Wikimedia Commons.

    python3 tools/birds/fetch_media.py            # resolve, download, write src/data/birdMedia.json
    python3 tools/birds/fetch_media.py --dry      # resolve only: print what each name matched
    python3 tools/birds/fetch_media.py --search-calls   # also search Commons for calls (slow, throttled)
    python3 tools/birds/fetch_media.py --test-nc        # testing only: fill gaps with non-commercial calls
    python3 tools/birds/fetch_media.py --redo-photos    # save the tall and square photos again, whole

Each printed name -> its English Wikipedia article -> the Wikidata species -> a Commons photo and sound.
Only freely reusable files are taken (CC BY, CC BY-SA, CC0, public domain; never NC or ND), and the
author and licence of each go into birdMedia.json for the credits list the licences require.
Where Commons has no call and a xeno-canto API key is in ~/.config/solio/xeno_canto_key, xeno-canto is
tried next, again taking only freely reusable recordings; tools/birds/xeno_canto_survey.tsv then lists how
many recordings each species has there and how many are free. The key never goes in this repo.
Files already in public/birds/ are kept, so a re-run only fills gaps. Needs ffmpeg and Pillow.
"""
import html, io, json, re, subprocess, sys, time, unicodedata, urllib.parse, urllib.request
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "public" / "birds"
META = ROOT / "src" / "data" / "birdMedia.json"
UA = "bird-checklist-builder/0.1 (offline field checklist; python-urllib)"
KEY_FILE = Path.home() / ".config" / "solio" / "xeno_canto_key"  # outside the repo and any synced folder
XC_KEY = KEY_FILE.read_text().strip() if KEY_FILE.exists() else ""
PROGRESS = ROOT / "tools" / "birds" / ".progress.json"
SURVEY = ROOT / "tools" / "birds" / "xeno_canto_survey.tsv"
DRY = "--dry" in sys.argv
REDO_PHOTOS = "--redo-photos" in sys.argv
# Fill the gaps with non-commercial (CC BY-NC-SA) recordings so the feature can be tried with a full set.
# FOR TESTING ONLY: tools/deploy-prod.sh refuses to release while any of these are in birdMedia.json.
TEST_NC = "--test-nc" in sys.argv
SEARCH = "--search-calls" in sys.argv  # slow: also search Commons for a call where the species page lists none

# Printed names whose Wikipedia article is under another title, or is not the species seen in Kenya.
# These are trusted as they stand, so the "is it a species" check is skipped for them.
# Photos chosen by hand where the species page's own photo is not under a licence this app can use.
PHOTO = {
    "Yellow-throated Longclaw": "Yellow-throated longclaw (Macronyx croceus).jpg",
    "Thrush Nightingale": "Luscinia luscinia, Jönköping, Sweden 1.jpg",
}

# Authors written by hand where the Commons page records none in the usual place (read off the page itself).
BY = {
    "Cape crow.jpg": "Steve Nova",
    "Gelbschnabelente Anas undulata 0505273 Wikiausschnitt.jpg": "BS Thurner Hof",
    "Tauraco hartlaubi.jpg": "Daph Chloe (uploader)",  # the page names no author, only who uploaded it
    "Lanner Falcon 800.jpg": "Sannse",
    "Poicephalus meyeri -Zimbabwe -two-8-3c.jpg": "Oce Eeco and Snowmanradio",
    "Poicephalus gulielmi -Birds of Eden -South Africa-8a-3c.jpg": "Graham and Snowmanradio",
}
FLICKR = {"francesco_veronesi": "Francesco Veronesi", "rainbirder": "Steve Garvie", "dkeats": "Derek Keats"}


def tidy_by(by, name=""):
    """The author's name alone. Commons often gives a sentence, a link, or the name with a home town."""
    if name.replace("_", " ") in BY:
        return BY[name.replace("_", " ")]
    by = re.sub(r"\s+", " ", by).strip()
    m = re.match(r"This [Pp]hoto was taken by (.+?)\. Feel", by)
    if m:
        return m.group(1)
    m = re.match(r"https?://(?:www\.)?flickr\.com/photos/([^/\s]+)", by)
    if m:
        return FLICKR.get(m.group(1), "Flickr user " + m.group(1))
    return re.sub(r"\s*\(.*$|\s+from\s.*$", "", by)[:80] or "Unknown author"


assert tidy_by("Derek Keats from Johannesburg, South Africa") == "Derek Keats"
assert tidy_by("Dick Daniels (http://theworldbirds.org/)") == "Dick Daniels"
assert tidy_by("This Photo was taken by Timothy A. Gonsalves. Feel free to use") == "Timothy A. Gonsalves"
assert tidy_by("https://www.flickr.com/photos/dkeats/") == "Derek Keats"
assert tidy_by("", "Cape_crow.jpg") == "Steve Nova" and tidy_by("") == "Unknown author"

TITLE = {
    "Common Fiscal": "Northern fiscal",
    "Cattle Egret": "Western cattle egret",
    "Black-chested Snake-Eagle": "Black-chested snake eagle",
    "Ruff": "Ruff (bird)",
    "Barn Owl": "Western barn owl",
    "African Hoopoe": "African hoopoe",
    "Northern Ant-eater-Chat": "Northern anteater chat",
    "White-browed Scrub-Robin": "White-browed scrub robin",
    "Spotted Palm-Thrush": "Spotted palm thrush",
    "Kenya White-eye": "Pale white-eye",  # "also known as the Kenya white-eye"; to confirm against the field guide
    "Yellow-spotted Bush-Sparrow": "Yellow-spotted bush sparrow",
    "Grey-capped Social-Weaver": "Grey-capped social weaver",
    "Quailfinch": "African quailfinch",
    "Red-fronted Tinkerbird": "Northern red-fronted tinkerbird",  # the Kenyan one since the split
    "Red-rumped Swallow": "African red-rumped swallow",
}


def get(url, params=None, raw=False):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    for attempt in range(6):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=60) as r:
                data = r.read()
            return data if raw else json.loads(data)
        except Exception as e:  # throttled or flaky: wait and retry
            if attempt == 5:
                raise
            wait = min(int(getattr(e, "headers", None) and e.headers.get("Retry-After") or 0) or 20 * (attempt + 1), 120)
            print(f"  {e} from {urllib.parse.urlsplit(url).netloc}: waiting {wait}s", flush=True)
            time.sleep(wait)


def chunks(xs, n=50):
    xs = list(xs)
    return [xs[i:i + n] for i in range(0, len(xs), n)]


def slug(name):  # must match searchKey() in src/data/checklist.ts
    s = unicodedata.normalize("NFD", name)
    s = "".join(c for c in s if not unicodedata.combining(c)).lower().replace("'", "").replace("’", "")
    return re.sub(r"[^a-z0-9]+", " ", s).strip().replace(" ", "-")


def sheet_names():
    src = (ROOT / "src" / "data" / "checklist.ts").read_text(encoding="utf-8")
    body = src[src.index("const SHEET"):src.index("// The sheet's mammals")]
    return [n for block in re.findall(r"names: \[(.*?)\]", body, re.S) for n in re.findall(r'"([^"]+)"', block)]


def wikipedia(names):
    """name -> (article title, wikidata id, lead image file name or None)"""
    out = {}
    for group in chunks(names):
        titles = [TITLE.get(n, n) for n in group]
        q = get("https://en.wikipedia.org/w/api.php", {
            "action": "query", "format": "json", "redirects": 1, "titles": "|".join(titles),
            "prop": "pageprops|pageimages", "ppprop": "wikibase_item", "piprop": "name", "pilimit": 50})["query"]
        hop = {}
        for key in ("normalized", "redirects"):
            for m in q.get(key, []):
                hop[m["from"]] = m["to"]
        pages = {p["title"]: p for p in q["pages"].values()}
        for n, t in zip(group, titles):
            for _ in range(3):
                t = hop.get(t, t)
            p = pages.get(t, {})
            out[n] = (t, p.get("pageprops", {}).get("wikibase_item"), p.get("pageimage"))
    return out


def wikidata(qids, trusted=()):
    """qid -> {sci, species?, image, audio}"""
    out = {}
    for group in chunks(qids):
        ents = get("https://www.wikidata.org/w/api.php", {
            "action": "wbgetentities", "format": "json", "ids": "|".join(group), "props": "claims"})["entities"]
        for qid, e in ents.items():
            def first(prop):
                for c in e.get("claims", {}).get(prop, []):
                    v = c.get("mainsnak", {}).get("datavalue", {}).get("value")
                    if v is not None:
                        return v
            rank = first("P105") or {}
            out[qid] = {"sci": first("P225"), "species": rank.get("id") == "Q7432" or qid in trusted,
                        "image": first("P18"), "audio": first("P51")}
    return out


def commons_info(files):
    """file name -> {url, thumb, licence, by, page}"""
    out = {}
    for group in chunks(files, 40):
        q = get("https://commons.wikimedia.org/w/api.php", {
            "action": "query", "format": "json", "titles": "|".join("File:" + f for f in group),
            "prop": "imageinfo", "iiprop": "url|extmetadata|mime|size", "iiurlwidth": 500})["query"]
        back = {m["to"]: m["from"] for m in q.get("normalized", [])}
        for p in q.get("pages", {}).values():
            ii = (p.get("imageinfo") or [None])[0]
            if not ii:
                continue
            em = ii.get("extmetadata", {})
            by = re.sub(r"<[^>]+>", "", html.unescape(em.get("Artist", {}).get("value", ""))).strip()
            name = back.get(p["title"], p["title"])[5:]
            out[name] = {"url": ii["url"], "thumb": ii.get("thumburl"), "mime": ii.get("mime", ""),
                         "shape": ii.get("width", 4) / (ii.get("height") or 3),  # width over height
                         "licence": em.get("LicenseShortName", {}).get("value", ""),
                         "by": tidy_by(by, name), "page": ii.get("descriptionurl", "")}
    return out


def free(licence):
    lic = licence.upper().replace("-", " ")
    if "NC" in lic.split() or "ND" in lic.split():
        return False
    return lic.startswith(("CC BY", "CC0", "PUBLIC DOMAIN", "PD"))


def search_audio(sci):
    """A Commons sound file whose title carries the scientific name (mostly xeno-canto uploads)."""
    hits = get("https://commons.wikimedia.org/w/api.php", {
        "action": "query", "format": "json", "list": "search", "srnamespace": 6, "srlimit": 5,
        "srsearch": f'intitle:"{sci}" filetype:audio'})["query"]["search"]
    for h in hits:
        if sci.lower() in h["title"].lower().replace("_", " "):
            return h["title"][5:]


def xeno_canto(sci):
    """Best usable recording of a species on xeno-canto, and a note of what is there in all.

    Most of xeno-canto is "non-commercial" (BY-NC-SA, BY-NC-ND). Normally only BY-SA, BY and CC0 recordings are
    taken; with --test-nc, BY-NC-SA ones are allowed too. Never "no derivatives": the clip is a cut.
    Best first: xeno-canto's own quality grade (A to E), then free before non-commercial, then no other species
    calling in the background, then recorded in Kenya or next door.
    """
    gen, sp = sci.split()[:2]  # a subspecies name has three words; xeno-canto wants the species
    d = get("https://xeno-canto.org/api/3/recordings", {"query": f"gen:{gen} sp:{sp}", "key": XC_KEY, "per_page": 500})
    lic = lambda r: (re.search(r"licenses/([a-z-]+)", r.get("lic") or "") or [0, "cc0"])[1]
    recs = [r for r in d.get("recordings", []) if r.get("file") and "nd" not in lic(r)]
    is_free = lambda r: "nc" not in lic(r)
    note = f"{sum(map(is_free, recs))} free of {d.get('numRecordings', 0)}"
    if not TEST_NC:
        recs = [r for r in recs if is_free(r)]
    if not recs:
        return None, note

    def seconds(r):
        parts = [int(x) for x in (r.get("length") or "0:0").split(":")]
        return sum(x * 60 ** k for k, x in enumerate(reversed(parts)))

    near = ("Kenya", "Tanzania", "Uganda", "Ethiopia")
    grade = lambda r: "ABCDE".find(r.get("q") or "E") % 5
    recs.sort(key=lambda r: (seconds(r) < 4, grade(r), seconds(r) > 60, not is_free(r), bool(r.get("also") and any(r["also"])),
                             r.get("cnt") not in near))
    r = recs[0]
    v = re.search(r"licenses/[a-z-]+/([\d.]+)", r.get("lic") or "")
    return {"url": r["file"], "by": r.get("rec") or "Unknown recordist", "good": grade(r) <= 1,
            "licence": f"CC {lic(r).upper()} {v.group(1)}" if v else "CC0",
            "page": "https:" + r["url"] if r["url"].startswith("//") else r["url"]}, note


WIDE = 1.25  # width over height; a photo narrower than this is shown whole


def save_photo(info, dest):
    from PIL import Image, ImageFilter, ImageOps
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(get(info["thumb"], raw=True)))).convert("RGB")
    card = (360, 270)  # 4:3
    if im.width / im.height >= WIDE:
        im = ImageOps.fit(im, card, Image.LANCZOS, centering=(0.5, 0.35))  # trimmed a little at the sides
    else:
        # Tall or square: cutting it to the card took the bird's head off (5 Dec 2026). The whole photo goes
        # in the middle, over a blurred copy of itself so the card has no blank bars.
        back = ImageOps.fit(im, card, Image.LANCZOS).filter(ImageFilter.GaussianBlur(16)).point(lambda v: v * 0.82)
        whole = ImageOps.contain(im, card, Image.LANCZOS)
        back.paste(whole, ((card[0] - whole.width) // 2, (card[1] - whole.height) // 2))
        im = back
    im.save(dest, "JPEG", quality=68, optimize=True, progressive=True)


def loudest_start(levels, n):
    """Index where the n consecutive levels with the most sound begin."""
    if len(levels) <= n:
        return 0
    total = best = sum(levels[:n])
    at = 0
    for k in range(n, len(levels)):
        total += levels[k] - levels[k - n]
        if total > best:
            best, at = total, k - n + 1
    return at


assert loudest_start([0, 0, 9, 9, 0, 1], 2) == 2 and loudest_start([5], 3) == 0


def save_clip(info, dest):
    """The 8 seconds of a recording with the most sound in them, as a small mono MP3 that plays on every phone.

    The whole original is downloaded first (with retries): reading it as a stream let a throttled server end it
    early, which left clips a fraction of a second long. Recordings often open with a pause, so the clip is cut
    from the loudest stretch of the first three minutes, not from the start. "Loudest" ignores sound below
    300 Hz, and the clip drops sound below 180 Hz: wind and handling rumble otherwise swamp the bird.
    """
    import array, tempfile
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "original"
        src.write_bytes(get(info["url"], raw=True))
        step = 0.25  # seconds per level
        pcm = subprocess.run(["ffmpeg", "-v", "error", "-t", "180", "-i", str(src), "-vn", "-ac", "1", "-ar", "8000",
                              "-af", "highpass=f=300,highpass=f=300", "-f", "s16le", "-"], capture_output=True).stdout
        samples = array.array("h", pcm[: len(pcm) // 2 * 2])
        per = int(8000 * step)
        levels = [sum(x * x for x in samples[k:k + per]) for k in range(0, len(samples) - per + 1, per)]
        length = len(samples) / 8000
        if length < 2:
            return False
        start = max(0.0, loudest_start(levels, int(8 / step)) * step - 0.25)
        dur = min(8.0, length - start)
        cut = ["-ss", f"{start:.2f}", "-t", f"{dur:.2f}", "-i", str(src), "-vn", "-ac", "1", "-ar", "22050"]
        chain = f"highpass=f=180,loudnorm=I=-18:TP=-2,afade=t=in:d=0.15,afade=t=out:st={dur - 0.6:.2f}:d=0.6"
        # Levelling leaves thin or sparse calls too quiet for a phone outdoors: lift the clip so its loudest
        # moment sits just under full volume.
        heard = subprocess.run(["ffmpeg", "-hide_banner", *cut, "-af", chain + ",volumedetect", "-f", "null", "-"],
                               capture_output=True, text=True).stderr
        peak = re.search(r"max_volume: ([-\d.]+)", heard)
        lift = min(max(0.0, -2.0 - float(peak.group(1))), 24.0) if peak else 0.0
        r = subprocess.run(["ffmpeg", "-v", "error", "-y", *cut, "-b:a", "40k", "-af", f"{chain},volume={lift:.1f}dB",
                            str(dest)], capture_output=True)
    made = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(dest)],
                          capture_output=True, text=True).stdout.strip() if dest.exists() else ""
    if r.returncode != 0 or float(made or 0) < dur - 0.5:
        dest.unlink(missing_ok=True)
        return False
    return True


def redo_photos():
    """Same photos, same credits: download the tall and square ones again from the Commons file named in
    birdMedia.json and save them whole. Wide photos are left alone."""
    meta = json.loads(META.read_text(encoding="utf-8"))
    files = {k: urllib.parse.unquote(m["photo"]["src"].split("/wiki/File:", 1)[1]) for k, m in meta.items() if m.get("photo")}
    info = commons_info(set(files.values()))
    files = {k: f for k, f in files.items() if info[f]["shape"] < WIDE}
    failed = []
    for i, (key, f) in enumerate(sorted(files.items()), 1):
        try:
            save_photo(info[f], OUT / f"{key}.jpg")
            time.sleep(2.5)  # Wikimedia's file server throttles bursts hard
        except Exception as e:
            failed.append(key)
            print(f"  photo failed for {key}: {e}")
        if i % 20 == 0:
            print(f"{i}/{len(files)}", flush=True)
    print(f"{len(files) - len(failed)} tall or square photos saved again whole; failed: {', '.join(failed) or 'none'}")


def main():
    if REDO_PHOTOS:
        return redo_photos()
    names = sheet_names()
    wp = wikipedia(names)
    wd = wikidata({q for _, q, _ in wp.values() if q}, {wp[n][1] for n in TITLE if n in wp})
    problems = []
    for n in names:
        title, qid, _ = wp[n]
        d = wd.get(qid or "", {})
        if not d.get("sci") or not d.get("species"):
            problems.append(f"{n} -> {title} ({qid}): not a species article")
    if DRY:
        for n in names:
            title, qid, img = wp[n]
            d = wd.get(qid or "", {})
            print(f"{n:34} {d.get('sci') or '?':30} photo={'y' if img or d.get('image') else '-'} audio={'y' if d.get('audio') else '-'}  [{title}]")
    if problems:
        print("\nNeeds an entry in TITLE:\n  " + "\n  ".join(problems))
    if DRY:
        return

    OUT.mkdir(parents=True, exist_ok=True)
    old = json.loads(META.read_text(encoding="utf-8")) if META.exists() else {}
    if PROGRESS.exists():  # a run that was stopped part-way
        old.update(json.loads(PROGRESS.read_text(encoding="utf-8")))
    audio_pick = {}
    for n in names:
        d = wd.get(wp[n][1] or "", {})
        if not d.get("sci") or not d.get("species"):
            continue
        key = slug(n)
        if (OUT / f"{key}.mp3").exists() and old.get(key, {}).get("audio"):
            continue
        audio_pick[n] = d.get("audio")
        if not audio_pick[n] and SEARCH:
            audio_pick[n] = search_audio(d["sci"])
            print(f"  searched for a call: {n} -> {audio_pick[n] or 'none'}", flush=True)
            time.sleep(1.5)  # Commons throttles search hard
    print(f"{len(names)} names matched; reading file details from Commons", flush=True)
    photo_pick = {n: [PHOTO[n]] if n in PHOTO else [f for f in (wp[n][2], wd.get(wp[n][1] or "", {}).get("image")) if f]
                  for n in names}
    info = commons_info({f for fs in photo_pick.values() for f in fs} | {f for f in audio_pick.values() if f})

    meta, survey = {}, []
    photo_turn = threading.Lock()  # one photo at a time: Wikimedia's file server throttles bursts hard

    def one(n):
        key = slug(n)
        d = wd.get(wp[n][1] or "", {})
        m = {"sci": d.get("sci") if d.get("species") else None,
             "photo": old.get(key, {}).get("photo"), "audio": old.get(key, {}).get("audio")}
        jpg, mp3 = OUT / f"{key}.jpg", OUT / f"{key}.mp3"
        if m["sci"] and not (jpg.exists() and m["photo"]):
            m["photo"] = None
            for f in photo_pick[n]:
                fi = info.get(f)
                if fi and fi["thumb"] and fi["mime"].startswith("image/") and free(fi["licence"]):
                    try:
                        with photo_turn:
                            if not jpg.exists():  # a run that was stopped leaves photos without their credit
                                save_photo(fi, jpg)
                                time.sleep(2.5)
                        m["photo"] = {"by": fi["by"], "licence": fi["licence"], "src": fi["page"]}
                        break
                    except Exception as e:
                        print(f"  photo failed for {n}: {e}")
        if m["sci"] and not (mp3.exists() and m["audio"]):
            m["audio"] = None
            fi = info.get(audio_pick.get(n) or "")
            fi = fi if fi and free(fi["licence"]) else None
            xc = None
            if XC_KEY:
                try:
                    xc, note = xeno_canto(m["sci"])
                    survey.append(f"{n}\t{m['sci']}\t{note}")
                except Exception as e:
                    print(f"  xeno-canto failed for {n}: {e}")
            # A well-graded xeno-canto recording first, then the one on the species page, then any other.
            order = [xc, fi] if xc and xc["good"] else [fi, xc]
            for c in filter(None, order):
                try:
                    if save_clip(c, mp3):
                        m["audio"] = {"by": c["by"], "licence": c["licence"], "src": c["page"]}
                        break
                except Exception as e:
                    print(f"  call failed for {n}: {e}")
        return key, m

    # Four birds at a time: the slow part is each recording's download, not the work on this Mac.
    with ThreadPoolExecutor(4) as pool:
        for i, (n, (key, m)) in enumerate(zip(names, pool.map(one, names)), 1):
            meta[key] = m
            # Progress is kept after every bird in a file the app does not read; the app's own file is rewritten only
            # now and then, because each rewrite makes a running dev server reload the page (and stops a playing call).
            PROGRESS.write_text(json.dumps({**old, **meta}, ensure_ascii=False), encoding="utf-8")
            if i % 40 == 0:
                META.write_text(json.dumps({**old, **meta}, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
            print(f"{i:3}/{len(names)} {n:34} photo={'y' if m['photo'] else '-'} audio={'y' if m['audio'] else '-'}", flush=True)
    META.write_text(json.dumps(meta, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    if survey:
        SURVEY.write_text("bird\tspecies\txeno-canto recordings\n" + "\n".join(survey) + "\n", encoding="utf-8")
        print(f"xeno-canto licence survey -> {SURVEY}")
    PROGRESS.unlink(missing_ok=True)
    got = lambda k: sum(1 for m in meta.values() if m[k])
    print(f"\n{len(meta)} birds: {got('sci')} matched, {got('photo')} photos, {got('audio')} clips -> {META.relative_to(ROOT)}")


if __name__ == "__main__":
    main()

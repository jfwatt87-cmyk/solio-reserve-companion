#!/usr/bin/env python3
"""Compile the water-crossing registry (Road Status slice A, spec rev 2 sections 3.2 and 9).

    python3 tools/roads/build_water_crossings.py           # regenerate src/data/waterCrossings.ts
    python3 tools/roads/build_water_crossings.py --check   # CI guard: fail on any drift

James's rule (D123): every place a road crosses the river is a crossing; the six named
bridges are all-vehicle, every other crossing is a ford. Callan (D125): the fords are all
"crossable with a good 4x4", so they ship baked as 4x4 only, with no backend.

Derived from the SHIPPED graph (src/data/roads.gis.ts) and Callan's river layer, then checked
against water_crossings.json. Guards (all fatal):
  1. every derived crossing matches exactly one numbered D124 reference, and every reference
     is matched (a road regeneration that moves, adds or loses a crossing fails here);
  2. each named bridge sits on exactly one reference;
  3. every crossing edge is identified by a node pair no other edge shares (the stable key
     maps to node pairs, never to the runtime edge index);
  4. no edge crosses at both a bridge and a ford (it could not be graded honestly);
  5. --check: the committed waterCrossings.ts is byte-identical to a fresh build.
"""

import json
import re
import sys
from pathlib import Path

from export_v2_geojson import dist_m, load_lines, px_world

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ROADS_TS = ROOT / "src" / "data" / "roads.gis.ts"
RIVER = HERE / "river.geojson"
SOURCE = HERE / "water_crossings.json"
OUT = ROOT / "src" / "data" / "waterCrossings.ts"


def intersect(p1, p2, p3, p4):
    """Crossing point of segments p1p2 and p3p4 (lng/lat, planar at reserve scale) or None."""
    (x1, y1), (x2, y2), (x3, y3), (x4, y4) = p1, p2, p3, p4
    d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
    if abs(d) < 1e-15:
        return None
    t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d
    u = ((x1 - x3) * (y1 - y2) - (y1 - y3) * (x1 - x2)) / d
    if 0 <= t <= 1 and 0 <= u <= 1:
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))
    return None


def load_edges() -> list[tuple[str, str, list[tuple[float, float]]]]:
    src = ROADS_TS.read_text()
    nodes = {m.group(1): px_world(float(m.group(2)), float(m.group(3)))
             for m in re.finditer(r'\{ id: "([^"]+)", pixel: \{ x: ([\d.]+), y: ([\d.]+) \} \}', src)}
    edges = []
    for m in re.finditer(r'\{\s*a: "([^"]+)",\s*b: "([^"]+)",(.*?)\n  \},', src, re.S):
        a, b, body = m.group(1), m.group(2), m.group(3)
        via = [px_world(float(x), float(y)) for x, y in re.findall(r"\{ x: ([\d.]+), y: ([\d.]+) \}", body)]
        edges.append((a, b, [nodes[a], *via, nodes[b]]))
    return edges


def build() -> tuple[str, list[str]]:
    cfg = json.loads(SOURCE.read_text())
    problems: list[str] = []
    edges = load_edges()
    river = [seg for line, _ in load_lines(RIVER) for seg in zip(line, line[1:])]

    # every edge x river intersection
    hits = []  # (point, edge index)
    for i, (_, _, pts) in enumerate(edges):
        for p, q in zip(pts, pts[1:]):
            for c, d in river:
                if max(p[0], q[0]) < min(c[0], d[0]) or min(p[0], q[0]) > max(c[0], d[0]):
                    continue
                if max(p[1], q[1]) < min(c[1], d[1]) or min(p[1], q[1]) > max(c[1], d[1]):
                    continue
                x = intersect(p, q, c, d)
                if x:
                    hits.append((x, i))

    # cluster within cluster_m (single link), like the D124 analysis
    clusters: list[list[tuple]] = []
    for h in hits:
        near = [c for c in clusters if any(dist_m(h[0], o[0]) <= cfg["cluster_m"] for o in c)]
        merged = [h] + [o for c in near for o in c]
        clusters = [c for c in clusters if c not in near] + [merged]

    refs = {r["n"]: (r["lng"], r["lat"]) for r in cfg["references"]}
    bridges = {b["name"]: (b["lng"], b["lat"]) for b in cfg["bridges"]}

    # guard 2: each bridge on exactly one reference
    bridge_of: dict[int, str] = {}
    for name, at in bridges.items():
        on = [n for n, r in refs.items() if dist_m(at, r) <= cfg["bridge_m"]]
        if len(on) != 1:
            problems.append(f"bridge {name} sits on {len(on)} references (want 1): {on}")
        for n in on:
            bridge_of[n] = name

    # guard 1: clusters <-> references, one to one
    by_ref: dict[int, list[tuple]] = {}
    for c in clusters:
        cx = sum(p[0][0] for p in c) / len(c)
        cy = sum(p[0][1] for p in c) / len(c)
        near = [n for n, r in refs.items() if dist_m((cx, cy), r) <= cfg["match_m"]]
        if len(near) != 1:
            problems.append(f"crossing at {cy:.6f},{cx:.6f} matches {len(near)} references (want 1): {near}")
            continue
        if near[0] in by_ref:
            problems.append(f"reference #{near[0]} matched by two separate crossings")
        by_ref[near[0]] = c
    for n in refs:
        if n not in by_ref:
            problems.append(f"reference #{n} has no crossing on the shipped graph")

    # guard 3: node pairs unique
    pair_count: dict[tuple[str, str], int] = {}
    for a, b, _ in edges:
        k = tuple(sorted((a, b)))
        pair_count[k] = pair_count.get(k, 0) + 1

    grade_of_edge: dict[int, set[str]] = {}
    rows = []
    for n in sorted(by_ref):
        c = by_ref[n]
        kind = "bridge" if n in bridge_of else "ford"
        edge_ids = sorted({i for _, i in c})
        pairs = []
        for i in edge_ids:
            a, b, _ = edges[i]
            k = tuple(sorted((a, b)))
            if pair_count[k] != 1:
                problems.append(f"W{n:02d}: edge {a}-{b} shares its node pair with another edge (ambiguous)")
            pairs.append(k)
            grade_of_edge.setdefault(i, set()).add(kind)
        cx = sum(p[0][0] for p in c) / len(c)
        cy = sum(p[0][1] for p in c) / len(c)
        rows.append((n, kind, bridge_of.get(n, ""), cy, cx, pairs))

    # guard 4
    for i, kinds in grade_of_edge.items():
        if len(kinds) > 1:
            a, b, _ = edges[i]
            problems.append(f"edge {a}-{b} crosses at both a bridge and a ford")

    lines = [
        "/**",
        " * GENERATED by tools/roads/build_water_crossings.py — DO NOT EDIT BY HAND.",
        " *",
        " * Every place a shipped road crosses the river (D123), keyed by its number in the",
        " * review pack Callan answered on 2026-07-24 (D124/D125). The six named bridges are",
        " * all-vehicle; every other crossing is a ford, baked as 4x4 only (Road Status spec",
        " * rev 2, slice A). Edges are named by node pair, never by runtime edge index.",
        " */",
        "",
        'import type { LatLng } from "../lib/geo";',
        "",
        'export type WaterCrossingKind = "ford" | "bridge";',
        "",
        "export interface WaterCrossing {",
        '  /** Stable key: "W" + the review-pack number. */',
        "  key: string;",
        "  kind: WaterCrossingKind;",
        '  /** Bridge name; "" for a ford. */',
        "  name: string;",
        "  /** Where the road meets the river (centre of the crossing). */",
        "  at: LatLng;",
        "  /** The road edges that cross here, as [nodeA, nodeB] pairs. */",
        "  edges: [string, string][];",
        "}",
        "",
        "export const WATER_CROSSINGS: WaterCrossing[] = [",
    ]
    for n, kind, name, lat, lng, pairs in rows:
        ps = ", ".join(f'["{a}", "{b}"]' for a, b in pairs)
        lines.append(f'  {{ key: "W{n:02d}", kind: "{kind}", name: "{name}", '
                     f"at: {{ lat: {lat:.7f}, lng: {lng:.7f} }}, edges: [{ps}] }},")
    lines.append("];")
    return "\n".join(lines) + "\n", problems


def main() -> None:
    text, problems = build()
    for p in problems:
        print(f"  FAIL  {p}")
    if problems:
        sys.exit(f"{len(problems)} water-crossing guard(s) failed")
    fords = text.count('kind: "ford"')
    bridges = text.count('kind: "bridge"')
    if "--check" in sys.argv:
        same = OUT.exists() and OUT.read_text() == text
        print(f"  {'PASS' if same else 'FAIL'}  waterCrossings.ts matches a fresh build "
              f"({fords} fords, {bridges} bridges)")
        if not same:
            sys.exit("waterCrossings.ts is stale: run python3 tools/roads/build_water_crossings.py")
        return
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}: {fords} fords, {bridges} bridges")


if __name__ == "__main__":
    main()

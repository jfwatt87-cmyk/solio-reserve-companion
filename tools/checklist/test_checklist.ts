/**
 * Checks on the bird checklist data and the tick storage:
 *
 *     npm run test:checklist     # exit 0 = all pass
 *
 * Run after any change to src/data/checklist.ts or src/lib/seenLog.ts.
 */

import { CHECKLIST, CHECKLIST_IDS, matches, searchKey } from "../../src/data/checklist";
import { SEEN_KEY, loadSeen, saveSeen, type StorageLike } from "../../src/lib/seenLog";
import { COLOURS, SIZES, TRAITS } from "../../src/data/birdTraits";
import birdMedia from "../../src/data/birdMedia.json";

declare const process: { exit(code: number): never };

const failures: string[] = [];
function check(name: string, ok: boolean, detail: string): void {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
  if (!ok) failures.push(name);
}

function memStore(initial?: string): StorageLike & { raw(): string | null } {
  let v: string | null = initial ?? null;
  return { getItem: () => v, setItem: (_k, s) => { v = s; }, removeItem: () => { v = null; }, raw: () => v };
}

// 1. The list is the size of Solio's sheet, as counted from the photo of 4 Dec 2026.
const counts = CHECKLIST.map((g) => g.items.length);
const expected = [6, 33, 35, 12, 15, 15, 20, 39, 23, 31, 20, 29, 38];
check("group sizes", counts.join() === expected.join(), counts.join(" "));
const all = CHECKLIST.flatMap((g) => g.items);
check("total", all.length === 316, `${all.length} species`);

// 2. Ids are unique slugs; names are unique.
check("unique ids", CHECKLIST_IDS.size === all.length, `${CHECKLIST_IDS.size} ids for ${all.length} rows`);
check("id shape", all.every((i) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(i.id)), "lower-case words joined by hyphens");
check("unique names", new Set(all.map((i) => i.name)).size === all.length, "no name printed twice");

// 2b. Every bird has a size and at least one colour from the picker, and no trait is left over for a bird
// that is not on the list. Every bird has an entry in the media file, matched to a species.
const sizes: readonly string[] = SIZES.map((x) => x.id);
const colourSet: readonly string[] = COLOURS;
const badTraits = all.filter((i) => !sizes.includes(i.size) || i.colours.length === 0 || i.colours.some((c) => !colourSet.includes(c)));
check("traits", badTraits.length === 0, badTraits.length ? badTraits.map((i) => i.name).join(", ") : "a size and colours for every bird");
const names = new Set(all.map((i) => i.name));
const strays = Object.keys(TRAITS).filter((n) => !names.has(n));
check("no stray traits", strays.length === 0 && Object.keys(TRAITS).length === all.length, strays.join(", ") || "one entry per bird");
const media = birdMedia as Record<string, { sci: string | null }>;
// Every photo and call names who made it, where it is from and a licence the app can link to, as the licences ask.
type Credit = { by: string; licence: string; src: string } | null;
const uncredited = Object.entries(birdMedia as Record<string, { photo: Credit; audio: Credit }>).filter(([, m]) =>
  [m.photo, m.audio].some(
    (c) => c && !(c.by && !/unknown|https?:/i.test(c.by) && /^https:\/\/(commons\.wikimedia|xeno-canto)\.org\//.test(c.src) && /^(CC0|Public domain|CC BY(-NC)?(-SA)? \d\.\d)$/.test(c.licence)),
  ),
);
check("credits", uncredited.length === 0, uncredited.map(([id]) => id).join(", ") || "an author, a source and a licence for every photo and call");
const unmatched = all.filter((i) => !media[i.id]?.sci);
check("media", unmatched.length === 0 && Object.keys(media).length === all.length, unmatched.map((i) => i.name).join(", ") || "every bird matched to a species");
const pick = (size: string, colours: string[]) => all.filter((i) => i.size === size && colours.every((c) => (i.colours as string[]).includes(c))).map((i) => i.name);
check("picker", pick("xl", ["grey", "yellow"]).includes("Grey Crowned-Crane") && pick("s", ["yellow", "black"]).includes("Village Weaver"), "crane and weaver found by size and colour");

// 3. Search forgives accents, apostrophes, hyphens, case and word order.
const find = (q: string) => all.filter((i) => matches(i, q)).map((i) => i.name);
check("accents", find("ruppell").join() === "Rüppell's Vulture,Rüppell's Starling", find("ruppell").join());
check("apostrophes", find("darnaud").join() === "D'Arnaud's Barbet", find("darnaud").join());
check("word order", find("EAGLE fish").join() === "African Fish-Eagle", find("EAGLE fish").join());
check("hyphens", find("go away").join() === "White-bellied Go-away-bird", find("go away").join());
check("no match", find("penguin").length === 0, "penguin finds nothing");
check("search key", searchKey("  Rüppell's Fish-Eagle ") === "ruppells fish eagle", searchKey("  Rüppell's Fish-Eagle "));

// 4. Storage round trip, and only ids are stored.
const s = memStore();
const picked = new Set(["bateleur", "kori-bustard"]);
check("save", saveSeen(s, picked), "saveSeen returns true");
check("round trip", [...loadSeen(s, CHECKLIST_IDS)].sort().join() === "bateleur,kori-bustard", s.raw() ?? "null");
check("stored keys", Object.keys(JSON.parse(s.raw()!)).join() === "v,ids", "only v and ids, no time or place");
saveSeen(s, new Set());
check("empty list removes the entry", s.raw() === null, `${SEEN_KEY} removed`);

// 5. Bad or foreign data gives an empty set without throwing.
for (const bad of ["not json", "null", '{"v":2,"ids":["bateleur"]}', '{"v":1,"ids":"bateleur"}', '{"v":1,"ids":[1,2]}']) {
  check(`corrupt: ${bad}`, loadSeen(memStore(bad), CHECKLIST_IDS).size === 0, "empty set");
}
check("unknown ids dropped", [...loadSeen(memStore('{"v":1,"ids":["bateleur","lion"]}'), CHECKLIST_IDS)].join() === "bateleur", "lion (not a bird) dropped");

// 6. Storage that is missing or throws never breaks the app.
const broken: StorageLike = {
  getItem: () => { throw new Error("blocked"); },
  setItem: () => { throw new Error("quota"); },
  removeItem: () => { throw new Error("blocked"); },
};
check("throwing store: load", loadSeen(broken, CHECKLIST_IDS).size === 0, "empty set");
check("throwing store: save", saveSeen(broken, picked) === false, "returns false");
check("no store", loadSeen(null, CHECKLIST_IDS).size === 0 && saveSeen(null, picked) === false, "empty set, false");

console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join(", ")}` : "\nAll checklist checks pass.");
process.exit(failures.length ? 1 : 0);

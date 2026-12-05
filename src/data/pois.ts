/**
 * Points of interest — visitor destinations the app can navigate to.
 * `nodeId` ties each POI onto the road network for routing.
 */

import { pixelWorld } from "./reserve";
import type { LatLng } from "../lib/geo";
import type { Pixel } from "../lib/georef";

export type PoiKind =
  | "gate"
  | "reception"
  | "lodge"
  | "orphanage"
  | "airstrip"
  | "viewpoint"
  | "waterhole"
  | "picnic"
  | "toilet"
  | "bridge"
  | "hide"
  | "plain";

export interface Poi {
  id: string;
  name: string;
  kind: PoiKind;
  pixel: Pixel;
  /** "" when the place has no point on the road network (a plain is an area): no drive distance, no navigation. */
  nodeId: string;
  blurb: string;
  /** Its number on the painted map (1 to 28) and where that number circle is painted. */
  num?: number;
  circle?: Pixel;
}

// Positions digitised from the real georeferenced map (base-image pixels).
export const POIS: Poi[] = [
  {
    id: "gate",
    name: "Main Gate",
    kind: "gate",
    pixel: { x: 601, y: 2614 },
    nodeId: "gate",
    blurb: "Reception, check-in and conservation fees.",
  },
  {
    id: "rhinogate",
    name: "Rhino Gate",
    kind: "gate",
    pixel: { x: 2044, y: 906 },
    nodeId: "rhinogate",
    blurb: "North-eastern entrance to the reserve.",
  },
  {
    id: "reception",
    name: "Reception",
    kind: "reception",
    pixel: { x: 481, y: 2668 },
    nodeId: "reception",
    blurb: "Main office, where your visit starts.",
  },
  {
    id: "airstrip",
    name: "Airstrip",
    kind: "airstrip",
    pixel: { x: 568, y: 2600 },
    nodeId: "airstrip",
    blurb: "Fly-in arrivals and departures.",
  },
  {
    id: "lodge",
    name: "Solio Lodge",
    kind: "lodge",
    pixel: { x: 869, y: 2406 },
    nodeId: "lodge",
    num: 13,
    circle: { x: 867.5, y: 2402.8 },
    blurb: "Guest lodge with views to the Aberdares.",
  },
  {
    id: "jw",
    name: "JW Marriott",
    kind: "lodge",
    pixel: { x: 778, y: 1900 },
    nodeId: "jw",
    num: 12,
    circle: { x: 777.3, y: 1896.0 },
    blurb: "Safari lodge on the western plains.",
  },
  {
    id: "orphanage",
    name: "Solio Rhino Orphanage",
    kind: "orphanage",
    pixel: { x: 751, y: 2577 },
    nodeId: "orphanage",
    num: 14,
    circle: { x: 749.3, y: 2576.4 },
    blurb: "Rescues and rewilds orphaned rhino.",
  },
  {
    id: "kingfisher",
    name: "Kingfisher Dam",
    kind: "waterhole",
    pixel: { x: 952, y: 1055 },
    nodeId: "kingfisher",
    num: 10,
    circle: { x: 931.4, y: 1083.1 },
    blurb: "Northern dam.",
  },
  {
    id: "yellowthorn",
    name: "Yellow Thorn Spring & Dam",
    kind: "waterhole",
    pixel: { x: 1594, y: 1237 },
    nodeId: "yellowthorn",
    num: 7,
    circle: { x: 1623.1, y: 1216.1 },
    blurb: "Spring-fed dam.",
  },
  {
    id: "naribo",
    name: "Naribo Springs",
    kind: "waterhole",
    pixel: { x: 1814, y: 1013 },
    nodeId: "naribo",
    num: 8,
    circle: { x: 1824.3, y: 1043.2 },
    blurb: "Eastern springs.",
  },
  {
    id: "choroa",
    name: "Choroa Dam",
    kind: "waterhole",
    pixel: { x: 1601, y: 1610 },
    nodeId: "choroa",
    num: 9,
    circle: { x: 1612.5, y: 1582.6 },
    blurb: "Central dam.",
  },
  // Middle Bridge is read off Jen's revised artwork via warp+merc2px (D102, artwork-v2-qa/poi-proof-pack).
  // Cheetah Plain is where James stood at the real toilet with the phone on 5 Dec 2026 (-0.195117, 36.902866):
  // the artwork had it 151 m too far south-south-west.
  {
    id: "toilet-middlebridge",
    name: "Toilet · Middle Bridge",
    kind: "toilet",
    pixel: { x: 1318.3, y: 1560.9 },
    nodeId: "toilet-middlebridge",
    blurb: "Toilet stop beside Middle Bridge.",
  },
  {
    id: "toilet-cheetahplain",
    name: "Toilet · Cheetah Plain",
    kind: "toilet",
    pixel: { x: 839.7, y: 1758.4 },
    nodeId: "toilet-cheetahplain",
    blurb: "Toilet stop on the west side of Cheetah Plain.",
  },
];

/**
 * The other 21 numbered places on the painted map. A plain or the hide has no painted symbol to sit on, so its pin
 * stands on top of its number circle (the tip touches the circle's top edge). Kept apart from POIS so the staff tools and the database seed, which read POIS, do not change.
 * A bridge's position is the real crossing (data/waterCrossings.ts), not the painted number beside it.
 */
export const LEGEND_POIS: Poi[] = [
  { id: "bridge-tharua", name: "Tharua Bridge", kind: "bridge", num: 1, pixel: { x: 1152.7, y: 957.0 }, circle: { x: 1143.8, y: 878.6 }, nodeId: "g196", blurb: "Bridge." },
  { id: "bridge-browns", name: "Browns Bridge", kind: "bridge", num: 2, pixel: { x: 1476.6, y: 1190.9 }, circle: { x: 1430.3, y: 1153.9 }, nodeId: "g104", blurb: "Bridge." },
  { id: "bridge-martins", name: "Martins Bridge", kind: "bridge", num: 3, pixel: { x: 1396.7, y: 1278.2 }, circle: { x: 1439.5, y: 1303.8 }, nodeId: "g179", blurb: "Bridge." },
  { id: "bridge-middle", name: "Middle Bridge", kind: "bridge", num: 4, pixel: { x: 1243.1, y: 1672.1 }, circle: { x: 1277.0, y: 1683.6 }, nodeId: "g31", blurb: "Bridge." },
  { id: "bridge-kifaru", name: "Kifaru Bridge", kind: "bridge", num: 5, pixel: { x: 1125.2, y: 2038.6 }, circle: { x: 1158.4, y: 2048.6 }, nodeId: "g155", blurb: "Bridge." },
  { id: "bridge-waterbuck", name: "Waterbuck Bridge", kind: "bridge", num: 6, pixel: { x: 807.2, y: 2529.8 }, circle: { x: 843.9, y: 2541.5 }, nodeId: "g36", blurb: "Bridge." },
  { id: "sunken-hide", name: "Sunken Hide", kind: "hide", num: 11, pixel: { x: 805.1, y: 1564.6 }, circle: { x: 805.1, y: 1580.6 }, nodeId: "", blurb: "Hide." },
  { id: "oryx-plain", name: "Oryx Plain", kind: "plain", num: 15, pixel: { x: 716.4, y: 965.2 }, circle: { x: 716.4, y: 987.2 }, nodeId: "", blurb: "Grassland plain." },
  { id: "twiga-plain", name: "Twiga Plain", kind: "plain", num: 16, pixel: { x: 1014.4, y: 1342.6 }, circle: { x: 1014.4, y: 1364.6 }, nodeId: "", blurb: "Grassland plain." },
  { id: "kongoni-plain", name: "Kongoni Plain", kind: "plain", num: 17, pixel: { x: 1498.6, y: 1106.7 }, circle: { x: 1498.6, y: 1128.7 }, nodeId: "", blurb: "Grassland plain." },
  { id: "eland-ridge", name: "Eland Ridge", kind: "plain", num: 18, pixel: { x: 1733.6, y: 1127.0 }, circle: { x: 1733.6, y: 1149.0 }, nodeId: "", blurb: "Grassland plain." },
  { id: "carissa-plain", name: "Carissa Plain", kind: "plain", num: 19, pixel: { x: 1814.0, y: 872.2 }, circle: { x: 1814.0, y: 894.2 }, nodeId: "", blurb: "Grassland plain." },
  { id: "naro-moru-plain", name: "Naro Moru Plain", kind: "plain", num: 20, pixel: { x: 2150.8, y: 1018.5 }, circle: { x: 2150.8, y: 1040.5 }, nodeId: "", blurb: "Grassland plain." },
  { id: "top-plain", name: "Top Plain", kind: "plain", num: 21, pixel: { x: 1809.4, y: 1340.4 }, circle: { x: 1809.4, y: 1362.4 }, nodeId: "", blurb: "Grassland plain." },
  { id: "ngiri-plain", name: "Ngiri Plain", kind: "plain", num: 22, pixel: { x: 1594.4, y: 1357.8 }, circle: { x: 1594.4, y: 1379.8 }, nodeId: "", blurb: "Grassland plain." },
  { id: "buffalo-plain", name: "Buffalo Plain", kind: "plain", num: 23, pixel: { x: 1471.6, y: 1575.9 }, circle: { x: 1471.6, y: 1597.9 }, nodeId: "", blurb: "Grassland plain." },
  { id: "cheetah-plain", name: "Cheetah Plain", kind: "plain", num: 24, pixel: { x: 966.4, y: 1768.4 }, circle: { x: 966.4, y: 1790.4 }, nodeId: "", blurb: "Grassland plain." },
  { id: "pofu-plain", name: "Pofu Plain", kind: "plain", num: 25, pixel: { x: 934.6, y: 2158.5 }, circle: { x: 934.6, y: 2180.5 }, nodeId: "", blurb: "Grassland plain." },
  { id: "patas-plain", name: "Patas Plain", kind: "plain", num: 26, pixel: { x: 1479.9, y: 898.7 }, circle: { x: 1479.9, y: 920.7 }, nodeId: "", blurb: "Grassland plain." },
  { id: "mara-plain", name: "Mara Plain", kind: "plain", num: 27, pixel: { x: 717.2, y: 1636.6 }, circle: { x: 717.2, y: 1658.6 }, nodeId: "", blurb: "Grassland plain." },
  { id: "zebra-plain", name: "Zebra Plain", kind: "plain", num: 28, pixel: { x: 731.9, y: 2217.9 }, circle: { x: 731.9, y: 2239.9 }, nodeId: "", blurb: "Grassland plain." },
];

/** Every place a guest can tap: the pins and the painted numbers. */
export const PLACES: Poi[] = [...POIS, ...LEGEND_POIS];

export function poiWorld(p: Poi): LatLng {
  return pixelWorld(p.pixel.x, p.pixel.y);
}

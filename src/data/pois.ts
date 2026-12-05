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
  | "toilet";

export interface Poi {
  id: string;
  name: string;
  kind: PoiKind;
  pixel: Pixel;
  nodeId: string;
  blurb: string;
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
    blurb: "Guest lodge with views to the Aberdares.",
  },
  {
    id: "jw",
    name: "JW Marriott",
    kind: "lodge",
    pixel: { x: 778, y: 1900 },
    nodeId: "jw",
    blurb: "Safari lodge on the western plains.",
  },
  {
    id: "orphanage",
    name: "Solio Rhino Orphanage",
    kind: "orphanage",
    pixel: { x: 751, y: 2577 },
    nodeId: "orphanage",
    blurb: "Rescues and rewilds orphaned rhino.",
  },
  {
    id: "kingfisher",
    name: "Kingfisher Dam",
    kind: "waterhole",
    pixel: { x: 952, y: 1055 },
    nodeId: "kingfisher",
    blurb: "Northern dam.",
  },
  {
    id: "yellowthorn",
    name: "Yellow Thorn Spring & Dam",
    kind: "waterhole",
    pixel: { x: 1594, y: 1237 },
    nodeId: "yellowthorn",
    blurb: "Spring-fed dam.",
  },
  {
    id: "naribo",
    name: "Naribo Springs",
    kind: "waterhole",
    pixel: { x: 1814, y: 1013 },
    nodeId: "naribo",
    blurb: "Eastern springs.",
  },
  {
    id: "choroa",
    name: "Choroa Dam",
    kind: "waterhole",
    pixel: { x: 1601, y: 1610 },
    nodeId: "choroa",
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

export function poiWorld(p: Poi): LatLng {
  return pixelWorld(p.pixel.x, p.pixel.y);
}

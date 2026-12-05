/**
 * PROOF OF CONCEPT — road sections as the local server and the phone both see them.
 * Shared by tools/poc/server.ts and the poc pages; never imported by the guest app.
 */
import type { RoadNetwork } from "../lib/routing";
import { pointToPathMeters, type LatLng } from "../lib/geo";

// shortcut: reads the network's private adjacency and uses the runtime edge index as the id, as the
// ops demo does. Both sides build the same network from the same file, so the ids agree. The real
// build needs road ids that survive a rebuild of the road data (reports spec, package R5).
type RawAdj = Map<string, { to: string; edgeId: number; geom: LatLng[]; distanceM: number }[]>;
const rawAdj = (n: RoadNetwork) => (n as unknown as { adj: RawAdj }).adj;

export interface Edge { id: number; geom: LatLng[]; lengthM: number }

export function edgesOf(net: RoadNetwork): Map<number, Edge> {
  const out = new Map<number, Edge>();
  for (const links of rawAdj(net).values()) {
    for (const l of links) if (!out.has(l.edgeId)) out.set(l.edgeId, { id: l.edgeId, geom: l.geom, lengthM: l.distanceM });
  }
  return out;
}

/** Any road that enters the circle at all: nothing may cut through a blocked area. */
export const edgesInCircle = (edges: Map<number, Edge>, centre: LatLng, radiusM: number): number[] =>
  [...edges.values()].filter((e) => pointToPathMeters(centre, e.geom) <= radiusM).map((e) => e.id);

/** Takes road sections out of a network (pass a fresh one: it is changed in place). */
export function withoutEdges(net: RoadNetwork, blocked: Iterable<number>): RoadNetwork {
  const set = new Set(blocked);
  const adj = rawAdj(net);
  for (const [node, links] of adj) adj.set(node, links.filter((l) => !set.has(l.edgeId)));
  return net;
}

export type Effect = "road" | "area" | "care";
export const REPORT_TYPES = { tree: "Fallen tree", flood: "Flood water", mud: "Muddy terrain", other: "Something else" } as const;
export type ReportType = keyof typeof REPORT_TYPES;
export const HELP_KINDS = { stuck: "Stuck", broken: "Broken down", lost: "Lost", hurt: "Someone is hurt" } as const;
export type HelpKind = keyof typeof HELP_KINDS;
export const RADII = [500, 1000, 2000, 3000];

/**
 * Position simulation. Because reviewers won't physically be in Laikipia, the
 * PoC can drive a vehicle along a path at a set speed. The same component reads
 * real device GPS when "Use my GPS" is enabled — the rest of the app cannot
 * tell the difference.
 */

import { bearingDeg, distanceMeters, type LatLng } from "./geo";

export interface Pose {
  pos: LatLng;
  heading: number;
}

/** Cumulative arc-length lookup along a polyline. */
export function pathLength(path: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) total += distanceMeters(path[i - 1], path[i]);
  return total;
}

/** Arrival radius (m) on real GPS — around the POI, and around the route's end. */
export const ARRIVE_M = 45;

/**
 * Whether `pos` has reached the END of `path`: within `radiusM` of the final
 * point AND with route progress `alongM` inside the last `radiusM` of the line.
 * `alongM` must be monotone progress (projectOnPathFrom), not a global
 * projection: on a route that passes its own end on the way out to a stop and
 * back, the global nearest segment can be the return leg, and arrival would
 * fire on the outbound pass.
 */
export function atPathEnd(pos: LatLng, path: LatLng[], alongM: number, radiusM: number): boolean {
  return (
    path.length >= 2 &&
    distanceMeters(pos, path[path.length - 1]) < radiusM &&
    alongM >= pathLength(path) - radiusM
  );
}

/**
 * Real-GPS arrival: at the END of the route, or within ARRIVE_M of the POI on
 * the final approach. The POI radius only counts once the remaining route is no
 * longer than ARRIVE_M, or the POI's own distance from the route's end if that
 * is more. A POI
 * close to the road (the airstrip entrance, 25 m) is otherwise "reached" when a
 * multi-stop route merely drives past it on the way to a stop beyond it.
 */
export function arrivedAt(pos: LatLng, poi: LatLng, path: LatLng[], alongM: number): boolean {
  if (atPathEnd(pos, path, alongM, ARRIVE_M)) return true;
  if (distanceMeters(pos, poi) >= ARRIVE_M) return false;
  if (path.length < 2) return true;
  return pathLength(path) - alongM <= Math.max(ARRIVE_M, distanceMeters(poi, path[path.length - 1]));
}

/** Interpolate a pose at `distM` metres along `path` (clamped to its ends). */
export function poseAlong(path: LatLng[], distM: number): Pose {
  if (path.length === 0) return { pos: { lat: 0, lng: 0 }, heading: 0 };
  if (path.length === 1) return { pos: path[0], heading: 0 };
  let remaining = Math.max(0, distM);
  for (let i = 1; i < path.length; i++) {
    const seg = distanceMeters(path[i - 1], path[i]);
    if (remaining <= seg || i === path.length - 1) {
      const t = seg === 0 ? 0 : Math.min(1, remaining / seg);
      const a = path[i - 1];
      const b = path[i];
      return {
        pos: { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t },
        heading: bearingDeg(a, b),
      };
    }
    remaining -= seg;
  }
  return { pos: path[path.length - 1], heading: 0 };
}

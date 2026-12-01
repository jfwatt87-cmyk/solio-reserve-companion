/**
 * DEMO ONLY — made-up guests for the ops-console demonstration (ops-demo.html).
 * No real people, numbers or vehicles. Never imported by the guest app.
 */

/** Solio admits 4x4s only (1 Dec 2026); the type is kept so a check-in still records it. */
export type Vehicle = "4x4";
/** live: reporting now · stale: reported earlier, quiet since · none: checked in, phone has no data
 *  · unshared: location sharing declined · unopened: checked in at the desk, app never opened */
export type Signal = "live" | "stale" | "none" | "unshared" | "unopened";

export interface Guest {
  id: string;
  party: string;
  people: number;
  vehicle: Vehicle;
  car: string;
  phone: string;
  /** Day visitor (must leave by gate closing) or staying at a lodge on the reserve. */
  stay: "day" | "lodge";
  /** Minutes since midnight. */
  checkedInMin: number;
  gate: string;
  /** How they were checked in. */
  checkIn: "auto" | "desk";
  signal: Signal;
  /** Road-node ids: where the drive started and where it is heading. */
  from?: string;
  to?: string;
  /** How far along that drive the last known position is (0..1). */
  frac?: number;
  lastSeenMin?: number;
  plan?: { dueMin: number };
  sos?: { type: "stuck" | "emergency"; atMin: number; note: string; acked: boolean };
  /** Staff have picked up an overdue alert. */
  overdueAck?: boolean;
  /** Back at the lodge, or left the reserve: accounted for. */
  returned?: boolean;
  returnedMin?: number;
  /** Staff vehicle sent to this party. */
  helper?: string;
  linkCode?: string;
}

export const START_MIN = 15 * 60 + 40;

export const GUESTS: Guest[] = [
  {
    id: "g1", party: "Otieno party", people: 4, vehicle: "4x4", car: "Green Land Cruiser", phone: "+254 700 000 101", stay: "lodge",
    checkedInMin: 8 * 60 + 5, gate: "Main Gate", checkIn: "auto", signal: "live",
    from: "lodge", to: "kingfisher", frac: 0.35, plan: { dueMin: 17 * 60 },
  },
  {
    id: "g2", party: "Bianchi family", people: 3, vehicle: "4x4", car: "Silver Prado", phone: "+254 700 000 102", stay: "day",
    checkedInMin: 13 * 60 + 20, gate: "Main Gate", checkIn: "auto", signal: "live",
    from: "gate", to: "yellowthorn", frac: 0.2, plan: { dueMin: 17 * 60 },
  },
  {
    id: "g3", party: "Van der Berg party", people: 2, vehicle: "4x4", car: "White Land Cruiser", phone: "+254 700 000 103", stay: "day",
    checkedInMin: 9 * 60 + 10, gate: "Rhino Gate", checkIn: "auto", signal: "none",
    from: "rhinogate", to: "naribo", frac: 0, lastSeenMin: 9 * 60 + 10, plan: { dueMin: 16 * 60 + 30 },
  },
  {
    id: "g4", party: "Kamau and guests", people: 5, vehicle: "4x4", car: "Sand-coloured Land Rover", phone: "+254 700 000 104", stay: "lodge",
    checkedInMin: 10 * 60 + 30, gate: "Main Gate", checkIn: "auto", signal: "stale",
    from: "lodge", to: "choroa", frac: 0.6, lastSeenMin: 13 * 60 + 5, plan: { dueMin: 14 * 60 },
  },
  {
    id: "g5", party: "Lindqvist party", people: 2, vehicle: "4x4", car: "Blue Fortuner", phone: "+254 700 000 105", stay: "day",
    checkedInMin: 12 * 60 + 45, gate: "Main Gate", checkIn: "auto", signal: "stale",
    from: "jw", to: "toilet-cheetahplain", frac: 0.7, lastSeenMin: 15 * 60 + 31, plan: { dueMin: 17 * 60 },
    sos: { type: "stuck", atMin: 15 * 60 + 31, note: "Wheel in soft ground, everyone fine", acked: false },
  },
  {
    id: "g6", party: "Okafor party", people: 2, vehicle: "4x4", car: "Black pickup", phone: "+254 700 000 106", stay: "lodge",
    checkedInMin: 11 * 60 + 20, gate: "Main Gate", checkIn: "auto", signal: "unshared",
  },
  {
    id: "g7", party: "Dubois family", people: 4, vehicle: "4x4", car: "Red Hilux", phone: "+254 700 000 107", stay: "day",
    checkedInMin: 12 * 60, gate: "Main Gate", checkIn: "auto", signal: "stale",
    from: "lodge", to: "yellowthorn", frac: 0.5, lastSeenMin: 15 * 60 + 28, plan: { dueMin: 17 * 60 },
  },
  {
    id: "g8", party: "Nakamura party", people: 2, vehicle: "4x4", car: "Grey Pajero", phone: "+254 700 000 108", stay: "lodge",
    checkedInMin: 14 * 60 + 15, gate: "Front desk", checkIn: "desk", signal: "unopened", linkCode: "SOL-4821",
  },
  {
    id: "g9", party: "Mensah party", people: 3, vehicle: "4x4", car: "White Hilux", phone: "+254 700 000 109", stay: "day",
    checkedInMin: 8 * 60 + 40, gate: "Main Gate", checkIn: "auto", signal: "stale", returned: true, returnedMin: 14 * 60 + 20,
  },
  {
    id: "g10", party: "Rossi family", people: 4, vehicle: "4x4", car: "Blue Land Cruiser", phone: "+254 700 000 110", stay: "day",
    checkedInMin: 9 * 60 + 30, gate: "Rhino Gate", checkIn: "auto", signal: "stale", returned: true, returnedMin: 15 * 60 + 5,
  },
];

/** The seven fords the main routes depend on: closing one of these cuts places off (Crossing Control spec 2.2). */
export const CORE_FORDS = ["W03", "W04", "W11", "W12", "W17", "W20", "W26"];

export const SEED_HISTORY: { min: number; who: string; text: string }[] = [
  { min: 6 * 60 + 10, who: "Callan (manager)", text: "Wet conditions switched off" },
  { min: 6 * 60 + 12, who: "Callan (manager)", text: "All crossings confirmed open" },
  { min: 9 * 60 + 10, who: "Automatic", text: "Van der Berg party arrived, Rhino Gate" },
  { min: 14 * 60 + 15, who: "Front desk", text: "Nakamura party checked in, link code SOL-4821" },
  { min: 14 * 60 + 20, who: "Automatic", text: "Mensah party left, Main Gate" },
  { min: 15 * 60 + 5, who: "Automatic", text: "Rossi family left, Rhino Gate" },
  { min: 15 * 60 + 31, who: "Automatic", text: "Lindqvist party: stuck, needs assistance. Sent to the duty phone" },
];

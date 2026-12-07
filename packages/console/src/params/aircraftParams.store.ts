import { atom } from "nanostores";

import type { Controls } from "@/setup/surfaces";

// The aircraft's flight settings as AircraftSim states them: what its `board upload` sends to the board, and the
// rule it keeps the board's own params by (gs aircraft.py runs AircraftSim's `board params --json` and sends the
// answer as `aircraft_params`). The console parses no px4.toml of its own: the Setup badges, the params editor's
// markers and gs's Preflight line all read this one answer.

export interface BoardOwnedRule { prefixes: string[]; except: string[] }

export interface AircraftParamsMessage {
	type: "aircraft_params";
	name: string | null;
	file: string | null;
	/** What `board upload` sends, or null with `reason`. */
	params: Record<string, number> | null;
	boardOwned: BoardOwnedRule | null;
	/** The control surfaces' kinematics and outputs (AircraftSim's `controls`), or null: no surface model. */
	controls?: Controls | null;
	reason: string | null;
}

export const $aircraftParams = atom<AircraftParamsMessage | null>(null);

/** AircraftSim's rule, applied: the board's own param (a calibration and the like), never the aircraft's. */
export function boardOwnedBy(name: string, rule: BoardOwnedRule): boolean {
	return rule.prefixes.some((p) => name.startsWith(p)) && !rule.except.some((p) => name.startsWith(p));
}

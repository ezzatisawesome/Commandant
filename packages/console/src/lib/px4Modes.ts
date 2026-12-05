// PX4 flight modes as custom_mode main/sub pairs, mirroring the decode in gs/bridge.py (`decode_mode`).
// `sub` only matters for AUTO (4). `full` is the name gs puts in the frame's `mode`.

export interface Px4Mode { main: number; sub: number; full: string }

/** Every name an operator types for a mode, lower-case, to its pair. */
export const PX4_MODES: Record<string, Px4Mode> = {
	manual: { main: 1, sub: 0, full: "MANUAL" },
	altctl: { main: 2, sub: 0, full: "ALTCTL" },
	altitude: { main: 2, sub: 0, full: "ALTCTL" },
	posctl: { main: 3, sub: 0, full: "POSCTL" },
	position: { main: 3, sub: 0, full: "POSCTL" },
	acro: { main: 5, sub: 0, full: "ACRO" },
	offboard: { main: 6, sub: 0, full: "OFFBOARD" },
	stabilized: { main: 7, sub: 0, full: "STABILIZED" },
	ready: { main: 4, sub: 1, full: "AUTO.READY" },
	takeoff: { main: 4, sub: 2, full: "AUTO.TAKEOFF" },
	hold: { main: 4, sub: 3, full: "AUTO.LOITER" },
	loiter: { main: 4, sub: 3, full: "AUTO.LOITER" },
	mission: { main: 4, sub: 4, full: "AUTO.MISSION" },
	auto: { main: 4, sub: 4, full: "AUTO.MISSION" },
	rtl: { main: 4, sub: 5, full: "AUTO.RTL" },
	land: { main: 4, sub: 6, full: "AUTO.LAND" },
	precland: { main: 4, sub: 9, full: "AUTO.PRECLAND" },
};

/** A mode by any of its names: "loiter", "HOLD", "AUTO.LOITER", "auto.rtl". */
export function px4Mode(word: string): Px4Mode | null {
	const w = word.toLowerCase();
	// Own keys only: `constructor` or `__proto__` would otherwise resolve from Object.prototype.
	if (Object.hasOwn(PX4_MODES, w)) return PX4_MODES[w];
	const full = Object.values(PX4_MODES).find((m) => m.full.toLowerCase() === w);
	return full ?? null;
}

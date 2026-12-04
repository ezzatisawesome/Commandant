// Navigation lights as seen from the ground at night: red left, green right, white tail, white strobes on both tips. They fade out by day.

/** Where each light sits in the model frame (m: x aft, y right, z up), read off solar-airplane.glb (wingtips at y = +-3 m). */
export const NAV_LIGHTS = [
	{ at: [0.12, -3.05, 0.02], color: "red" },
	{ at: [0.12, 3.05, 0.02], color: "green" },
	{ at: [2.53, 0.0, 0.3], color: "white" },
] as const;
export const STROBES: ReadonlyArray<readonly [number, number, number]> = [[0.16, -3.05, 0.02], [0.16, 3.05, 0.02]];

/** Daylight (0 night, 1 full day) at which the lights start to show, and at which they are at full strength. */
const SHOW_FROM = 0.6, FULL_AT = 0.2;

/** How strongly the lights show for this much daylight, 0..1. */
export function navLightAlpha(daylight: number | undefined): number {
	const day = daylight ?? 1;
	return Math.min(1, Math.max(0, (SHOW_FROM - day) / (SHOW_FROM - FULL_AT)));
}

/** One strobe flash every this many seconds, lasting `STROBE_ON_S`: long enough to be caught at 15 Hz. */
export const STROBE_PERIOD_S = 1.2;
export const STROBE_ON_S = 0.1;

/** Whether the strobe is lit `seconds` into the flight. */
export function strobeOn(seconds: number): boolean {
	const t = ((seconds % STROBE_PERIOD_S) + STROBE_PERIOD_S) % STROBE_PERIOD_S;
	return t < STROBE_ON_S;
}

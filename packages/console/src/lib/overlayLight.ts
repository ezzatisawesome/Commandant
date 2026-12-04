import { Color } from "cesium";

import { $aircraftStore } from "@/stores/aircraft.store";

// Overlays drawn into the world -- the horizontal plane, the fence's walls --
// are unlit, so at night they glowed at full daylight brightness over a dark
// field. They follow the sim's `daylight` instead: full by day, down to
// NIGHT_FLOOR at night, where a safety readout still reads but no longer glares.
// With no sim sending daylight they stay as they were.
export const NIGHT_FLOOR = 0.35;

export function overlayLight(daylight: number | undefined = $aircraftStore.get()?.daylight): number {
	if (daylight === undefined || !Number.isFinite(daylight)) return 1;
	return NIGHT_FLOOR + (1 - NIGHT_FLOOR) * Math.min(1, Math.max(0, daylight));
}

/** `c` dimmed by the overlay light, its alpha kept. */
export function dimmed(c: Color, result: Color = new Color(), k: number = overlayLight()): Color {
	result.red = c.red * k;
	result.green = c.green * k;
	result.blue = c.blue * k;
	result.alpha = c.alpha;
	return result;
}

import { Color } from "cesium";

import { $aircraftStore } from "@/stores/aircraft.store";

// World overlays (the horizontal plane, the fence's walls) are unlit, so they follow the sim's `daylight` down to NIGHT_FLOOR instead of glaring at night.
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

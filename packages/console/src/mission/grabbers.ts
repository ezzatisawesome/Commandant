// Drag maths for the on-globe grabbers, free of Cesium so it is unit-testable.
// Screen "up" is the projected local vertical, not screen Y: the caller projects two points ALT_SAMPLE_M apart and we resolve the drag along that vector.

export interface Vec2 {
	x: number;
	y: number;
}

/** How far apart (metres) the two projected altitude samples are taken. */
export const ALT_SAMPLE_M = 100;

/** Altitude floor/ceiling for a dragged waypoint, metres (relative to home). */
export const ALT_MIN_M = 0;
export const ALT_MAX_M = 30000;

/** Radius floor/ceiling for a dragged loiter or circle-fence radius, metres. */
export const RADIUS_MIN_M = 5;
export const RADIUS_MAX_M = 100000;

export function clampAlt(alt: number): number {
	if (!Number.isFinite(alt)) return ALT_MIN_M;
	return Math.min(ALT_MAX_M, Math.max(ALT_MIN_M, alt));
}

export function clampRadius(r: number): number {
	if (!Number.isFinite(r)) return RADIUS_MIN_M;
	return Math.min(RADIUS_MAX_M, Math.max(RADIUS_MIN_M, r));
}

/** Ring size (m) of a stored radius. A loiter radius is SIGNED (negative = counter-clockwise): clamping the raw value drew a -75 m orbit as a 5 m ring. */
export function ringRadiusM(stored: number): number {
	return clampRadius(Math.abs(stored));
}

/** True when a stored loiter radius means a counter-clockwise orbit. */
export function isCounterClockwise(stored: number | undefined): boolean {
	return Number.isFinite(stored) && (stored as number) < 0;
}

/** A resized ring's radius, keeping the item's turn direction: writing the bare magnitude made every edited CCW loiter clockwise on upload. */
export function resizedRadius(previous: number | undefined, magnitudeM: number): number {
	const r = clampRadius(Math.abs(magnitudeM));
	return isCounterClockwise(previous) ? -r : r;
}

/** Metres of altitude for a mouse move projected onto `up` = screen(alt + sampleM) - screen(alt), px with Y down; 0 when the vertical is degenerate (top-down camera). */
export function altDeltaFromDrag(drag: Vec2, up: Vec2, sampleM: number = ALT_SAMPLE_M): number {
	const len2 = up.x * up.x + up.y * up.y;
	// Under ~1 px of travel per sample the projection is noise: one pixel of jitter would swing the altitude by hundreds of metres.
	if (!Number.isFinite(len2) || len2 < 1) return 0;
	const along = (drag.x * up.x + drag.y * up.y) / len2;
	const delta = along * sampleM;
	return Number.isFinite(delta) ? delta : 0;
}

/** Apply a drag to a starting altitude, clamped. Convenience for the layers. */
export function altFromDrag(startAlt: number, drag: Vec2, up: Vec2, sampleM: number = ALT_SAMPLE_M): number {
	return clampAlt(startAlt + altDeltaFromDrag(drag, up, sampleM));
}

/** Round a dragged value to a readable step (250 m, not 247.83 m); steps coarsen with magnitude. */
export function snap(value: number): number {
	const abs = Math.abs(value);
	const step = abs < 50 ? 1 : abs < 500 ? 5 : abs < 5000 ? 25 : 100;
	return Math.round(value / step) * step;
}

/** The `params` key a kind's radius grabber edits (loiter orbit = param3, waypoint accept radius = param2), or null when it has none. */
export function radiusParamKey(kind: string): string | null {
	if (kind === "loiter_unlim" || kind === "loiter_time" || kind === "loiter_turns"
		|| kind === "loiter_to_alt") return "radius";
	if (kind === "waypoint") return "acceptRadius";
	return null;
}

/** Default radius (m) shown for a kind that has no explicit one yet. */
export function defaultRadius(kind: string): number {
	return kind === "waypoint" ? 25 : 150;
}

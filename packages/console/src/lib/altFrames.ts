// Two altitudes, and which one a mission item means: `alt` is above MEAN SEA
// LEVEL, `relativeAlt` above HOME, and a mission item uploads as above-home.
// MEASURED on the live vehicle: alt 206.9 m MSL against relativeAlt 97.8 m, so
// waypoints seeded from `alt` flew 109 m TOO HIGH. Cesium draws at MSL, so a
// plan is converted with homeAltM = alt - relativeAlt, here and nowhere else.

export interface AltSource {
	alt?: number;
	relativeAlt?: number;
}

const num = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

/** Elevation of HOME above mean sea level. Null (never 0) until the vehicle
 *  has reported both altitudes: an unknown home is not sea level. */
export function homeAltM(f: AltSource | null | undefined): number | null {
	const a = num(f?.alt);
	const r = num(f?.relativeAlt);
	if (a === null || r === null) return null;
	return a - r;
}

/** The altitude to AUTHOR a new mission item with: above home. Falls back to
 *  MSL only with no relative altitude, and says which it returned. */
export function authoringAltM(f: AltSource | null | undefined): { alt: number; relative: boolean } {
	const r = num(f?.relativeAlt);
	if (r !== null) return { alt: Math.max(0, r), relative: true };
	const a = num(f?.alt);
	return { alt: a !== null ? Math.max(0, a) : 0, relative: false };
}

/** A mission item's above-home altitude as the MSL height Cesium draws at.
 *  With home unknown the plan sits visibly low; what is uploaded is unaffected. */
export function drawHeightM(itemAltM: number | undefined, home: number | null): number {
	const a = num(itemAltM) ?? 0;
	return home === null ? a : a + home;
}

/** Inverse of drawHeightM: an MSL height picked off the globe, as above-home. */
export function toRelativeM(mslM: number, home: number | null): number {
	const a = num(mslM) ?? 0;
	return home === null ? a : a - home;
}

// Terrain height under the aircraft from the terrain provider, not `globe.getHeight`, which answers from the camera's tiles. MEASURED
// parked at 105 m AGL: camera 0.3 km 343 ft, 200 km 320 ft, 2000 km 1003 ft, first seconds 151 845 ft. The globe is used when it agrees.

/** Distance the aircraft may move before a new sample is asked for, m. */
export const PROBE_REFRESH_M = 15;
/** A sample is only an answer within this distance of where it was taken, m. */
export const PROBE_VALID_M = 60;
/** The globe's height is believed when within this of the probe's, m. Measured: the globe was 4 m out with the camera at 20 km and
 *  7 m out at 200 km, against clearance bands at 30 and 100 m. */
export const PROBE_AGREE_M = 10;
/** At most one request per this interval, ms. */
export const PROBE_MIN_INTERVAL_MS = 1000;

export type HeightFetch = (latDeg: number, lonDeg: number) => Promise<number | undefined>;

/** Flat-earth metres between two nearby points; exact enough at tens of metres. */
function nearM(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const k = 111_320;
	const dy = (lat2 - lat1) * k;
	const dx = (lon2 - lon1) * k * Math.cos((lat1 * Math.PI) / 180);
	return Math.hypot(dx, dy);
}

export interface TerrainProbe {
	/** Terrain height here, m, or null when unknown. `globeM` is the globe's own (camera-dependent) answer, if any. */
	heightAt(latDeg: number, lonDeg: number, globeM: number | null): number | null;
}

/** `fetchHeight` asks the terrain provider; null means there is none (offline), and the globe's answer is passed through. */
export function createTerrainProbe(
	fetchHeight: HeightFetch | null,
	now: () => number = () => Date.now(),
): TerrainProbe {
	let sample: { lat: number; lon: number; h: number } | null = null;
	let inFlight = false;
	let lastAskedAt = -Infinity;

	function refresh(lat: number, lon: number) {
		if (!fetchHeight || inFlight || now() - lastAskedAt < PROBE_MIN_INTERVAL_MS) return;
		inFlight = true;
		lastAskedAt = now();
		fetchHeight(lat, lon)
			.then((h) => {
				if (typeof h === "number" && Number.isFinite(h)) sample = { lat, lon, h };
			})
			// A failed fetch keeps the previous sample, which ages out by distance.
			.catch(() => {})
			.finally(() => { inFlight = false; });
	}

	return {
		heightAt(lat, lon, globeM) {
			if (!fetchHeight) return globeM;
			const moved = sample ? nearM(sample.lat, sample.lon, lat, lon) : Infinity;
			if (moved > PROBE_REFRESH_M) refresh(lat, lon);
			// No sample near here: unknown, rather than the globe's unchecked guess.
			if (!sample || moved > PROBE_VALID_M) return null;
			if (globeM !== null && Math.abs(globeM - sample.h) <= PROBE_AGREE_M) return globeM;
			return sample.h;
		},
	};
}

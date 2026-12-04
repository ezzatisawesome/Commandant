// Derived flight state (terrain clearance, wind, sun, fence proximity, wing
// loads), computed once per HUD tick and shared. The maths is lib/flightGeometry.

import { atom } from "nanostores";

import {
	sunPosition, fenceProximity, aglM, clearanceBand, distanceM, angleDiffDeg,
	type Wind, type SunPosition, type FenceProximity, type ClearanceBand, isNum,
	groupAgeMs, GROUP_STALE_MS,
} from "@/lib/flightGeometry";
import { wingLoadNow, type WingLoadNow } from "@/lib/wingLoads";
import { $hudFrame } from "@/stores/aircraft.store";
import { $modelMeta } from "@/stores/modelMeta.store";
import { $vehicleFence } from "@/stores/geo.store";
import { $linkState } from "@/stores/link.store";

export interface DerivedState {
	/** Height above ground, metres. null until terrain tiles cover the aircraft. */
	aglM: number | null;
	clearance: ClearanceBand;
	/** Terrain elevation under the aircraft, metres MSL. */
	terrainM: number | null;
	wind: Wind | null;
	/** Course over ground, degrees true. */
	trackDeg: number | null;
	sun: SunPosition | null;
	fence: FenceProximity | null;
	/** Horizontal distance to the commanded setpoint, metres. On fixed-wing PX4
	 *  a loiter's setpoint is the orbit CENTRE, so about one radius is correct
	 *  and kilometres is a fault. */
	targetDistM: number | null;
	/** The wing's root loads now, from the load factor and the model's 1 g
	 *  loading (lib/wingLoads); null without either. */
	wingLoad: WingLoadNow | null;
}

export const EMPTY_DERIVED: DerivedState = {
	aglM: null, clearance: "unknown", terrainM: null,
	wind: null, trackDeg: null, sun: null, fence: null, targetDistM: null, wingLoad: null,
};

export const $derived = atom<DerivedState>(EMPTY_DERIVED);

// Terrain height comes from the globe's tiles; the Cesium layer publishes it here.
let terrainSampler: (() => number | null) | null = null;
export function setTerrainSampler(fn: (() => number | null) | null) {
	terrainSampler = fn;
}

/** Drop all derived state: on a link loss as well as a lost fix, stale
 *  geometry must not be presented as current. */
export function resetDerived(): void {
	clearIdleTimer();
	if ($derived.get() !== EMPTY_DERIVED) $derived.set(EMPTY_DERIVED);
}

/** How long derived geometry may go without a recompute before it is dropped.
 *  When frames stop ARRIVING (a half-open socket on a field WiFi link) nothing
 *  else clears it, and the last AGL and fence distance stayed on screen as
 *  current for the whole outage. Two stale periods: a 10 Hz hiccup cannot blank it. */
export const DERIVED_IDLE_MS = 2 * GROUP_STALE_MS;

let idleTimer: ReturnType<typeof setTimeout> | null = null;
function clearIdleTimer(): void {
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}
function armIdleTimer(): void {
	clearIdleTimer();
	idleTimer = setTimeout(resetDerived, DERIVED_IDLE_MS);
}

/** Recompute from the current frame. Called on each $hudFrame change. */
export function recomputeDerived(): void {
	const f = $hudFrame.get();
	// A disconnected frame is not a position report, even with a stale lat/lon.
	if (!f || !f.connected || !isNum(f.lat) || !isNum(f.lon)) {
		resetDerived();
		return;
	}

	// Track is the EKF velocity's (computed in gs), not differenced positions.
	const trackDeg = isNum(f.trackDeg) ? f.trackDeg : null;

	const terrainM = terrainSampler ? terrainSampler() : null;
	const agl = aglM(f.alt, terrainM ?? undefined);

	// Attitude yaw over `heading`, which on some stacks is course over ground
	// and would make the drift angle degenerate.
	const headingDeg = isNum(f.yaw)
		? ((f.yaw * 180) / Math.PI + 360) % 360
		: (isNum(f.heading) ? f.heading : null);

	// Wind is PX4's EKF2 estimate (WIND_COV) with its uncertainty; null until
	// the estimator has one, and the UI shows a dash.
	const wind: Wind | null = (isNum(f.windSpeed) && isNum(f.windFromDeg))
		? {
			fromDeg: f.windFromDeg,
			speedMps: f.windSpeed,
			// Drift is still geometry, not an estimate: track minus heading.
			driftDeg: (headingDeg !== null && trackDeg !== null)
				? angleDiffDeg(trackDeg, headingDeg) : 0,
			sigmaMps: isNum(f.windSigma) ? f.windSigma : undefined,
			ageMs: groupAgeMs(f.ages, "wind") ?? undefined,
		}
		: null;

	// Sun from the SIMULATED instant: the sim owns time-of-day.
	const sun = isNum(f.sunEpochMs) ? sunPosition(f.sunEpochMs, f.lat, f.lon) : null;

	$derived.set({
		aglM: agl,
		clearance: clearanceBand(agl),
		terrainM: terrainM ?? null,
		wind, trackDeg, sun,
		// Against the fence the VEHICLE is enforcing, never the draft: the draft
		// turned the strip red for a boundary never uploaded. Unknown is `null`.
		fence: fenceProximity(f.lat, f.lon, $vehicleFence.get() ?? []),
		targetDistM: (isNum(f.targetLat) && isNum(f.targetLon))
			? distanceM(f.lat, f.lon, f.targetLat, f.targetLon)
			: null,
		wingLoad: wingLoadNow(f, $modelMeta.get()?.loads),
	});

	// Geometry stays on screen only while frames keep proving it current.
	armIdleTimer();
}

/** Wire the recompute to its inputs. Returns an unsubscribe. */
export function startDerived(): () => void {
	const offs = [
		$hudFrame.listen(recomputeDerived),
		$vehicleFence.listen(recomputeDerived),
		// Not `alive` drops the geometry at once. The socket's close path resets
		// too: this subscription exists only while the HUD is mounted.
		$linkState.listen((state) => { if (state !== "alive") resetDerived(); }),
	];
	return () => { offs.forEach((o) => o()); clearIdleTimer(); };
}

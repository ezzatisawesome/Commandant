import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import {
	$derived, startDerived, setTerrainSampler, resetDerived,
	EMPTY_DERIVED, DERIVED_IDLE_MS,
} from "@/stores/derived.store";
import { $hudFrame, pushFrame } from "@/stores/aircraft.store";
import { $fenceItems, setFenceItems, setVehicleFence } from "@/stores/geo.store";
import { GROUP_STALE_MS, groupAgeMs } from "@/lib/flightGeometry";
import { $linkState } from "@/stores/link.store";
import type { TelemetryFrame } from "@/types/app";
import { LAT, LON, M_PER_DEG, frameAt } from "./helpers/fixtures";

const GROUND = 111;

const frame = (over: Partial<TelemetryFrame> = {}) => frameAt(1000, 0, over);

let stop: (() => void) | null = null;
beforeEach(() => {
	$hudFrame.set(null); $fenceItems.set([]); setVehicleFence(null); $derived.set(EMPTY_DERIVED);
	setTerrainSampler(null);
	$linkState.set("alive");
	pushFrame(frame({ t: 0, connected: false }));
	resetDerived();          // module-level bookkeeping is not per-test state
	stop = startDerived();
});
afterEach(() => { vi.useRealTimers(); stop?.(); stop = null; setTerrainSampler(null); });

describe("terrain clearance", () => {
	it("reports AGL once terrain is available, and the band with it", () => {
		setTerrainSampler(() => GROUND);
		pushFrame(frame({ t: 10_000, alt: 233 }));
		const d = $derived.get();
		expect(d.terrainM).toBe(GROUND);
		expect(d.aglM).toBeCloseTo(122, 6);          // the 400 ft we command
		expect(d.clearance).toBe("ok");
	});

	it("is honest about not knowing before tiles load", () => {
		pushFrame(frame({ t: 11_000 }));
		expect($derived.get().aglM).toBeNull();
		expect($derived.get().clearance).toBe("unknown");
	});

	it("escalates the band as clearance shrinks", () => {
		setTerrainSampler(() => GROUND);
		pushFrame(frame({ t: 12_000, alt: GROUND + 20 }));
		expect($derived.get().clearance).toBe("critical");
		pushFrame(frame({ t: 12_100, alt: GROUND + 60 }));
		expect($derived.get().clearance).toBe("low");
	});
});

describe("wind and track come from the autopilot, not from here", () => {
	// Measured: differencing GPS fixes (1.3 m apart, 1.5 m of noise) fabricated 8.6 m/s of wind
	// in still air. Track now comes from GLOBAL_POSITION_INT vx/vy, wind from WIND_COV.

	it("reads track straight from the frame", () => {
		pushFrame(frame({ t: 20_000, trackDeg: 123.4 }));
		expect($derived.get().trackDeg).toBeCloseTo(123.4, 6);
	});

	it("reads the estimator's wind, including its uncertainty", () => {
		pushFrame(frame({
			t: 21_000, trackDeg: 0, yaw: 0,
			windSpeed: 4.2, windFromDeg: 270, windSigma: 0.8,
		}));
		const w = $derived.get().wind!;
		expect(w.speedMps).toBeCloseTo(4.2, 6);
		expect(w.fromDeg).toBeCloseTo(270, 6);
		expect(w.sigmaMps).toBeCloseTo(0.8, 6);
	});

	it("shows no wind at all until the estimator has one", () => {
		// PX4 emits WIND_COV only once EKF2 has an estimate; the old code invented a number here.
		pushFrame(frame({ t: 22_000, trackDeg: 90, yaw: 1.57, airspeed: 13, groundspeed: 13 }));
		expect($derived.get().wind).toBeNull();
	});

	it("carries the estimate's age through, so a stopped WIND_COV can be shown as cold", () => {
		// When WIND_COV stops, gs re-broadcasts the last value in every frame; only the age tells.
		pushFrame(frame({
			t: 23_000, trackDeg: 0, yaw: 0,
			windSpeed: 4.2, windFromDeg: 270,
			dataAgeMs: 40,                                   // the LINK is fine
			ages: { position: 40, wind: 240_000 },           // the stream is not
		}));
		const w = $derived.get().wind!;
		expect(w.ageMs).toBe(240_000);
		expect(w.speedMps).toBeCloseTo(4.2, 6);              // the value is kept
		expect(w.ageMs!).toBeGreaterThan(GROUP_STALE_MS);
	});

	it("leaves the age undefined when the daemon does not report one", () => {
		// An older gs sends no `ages`; absent must not read as zero, i.e. fresh.
		pushFrame(frame({ t: 24_000, trackDeg: 0, yaw: 0, windSpeed: 4.2, windFromDeg: 270 }));
		expect($derived.get().wind!.ageMs).toBeUndefined();
	});

	it("groupAgeMs tells 'never seen' apart from 'seen a while ago'", () => {
		expect(groupAgeMs(undefined, "wind")).toBeNull();        // older daemon
		expect(groupAgeMs({ position: 10 }, "wind")).toBeNull();  // never seen
		expect(groupAgeMs({ wind: 0 }, "wind")).toBe(0);          // seen just now
		expect(groupAgeMs({ wind: 240_000 }, "wind")).toBe(240_000);
	});

	it("still computes drift, which is geometry rather than an estimate", () => {
		// Nose north, tracking 045: pushed 45 degrees right of the nose.
		pushFrame(frame({
			t: 23_000, yaw: 0, trackDeg: 45, windSpeed: 10, windFromDeg: 270,
		}));
		expect($derived.get().wind!.driftDeg).toBeCloseTo(45, 6);
	});

	it("needs no history, so there is nothing to leak across a reconnect", () => {
		pushFrame(frame({ t: 24_000, trackDeg: 90, windSpeed: 5, windFromDeg: 180 }));
		expect($derived.get().wind).not.toBeNull();
		pushFrame({ t: 24_100, connected: false });       // link drops
		expect($derived.get()).toEqual(EMPTY_DERIVED);
		// One frame is enough to be correct again: no baseline to re-accumulate.
		pushFrame(frame({ t: 24_200, trackDeg: 270, windSpeed: 3, windFromDeg: 90 }));
		expect($derived.get().trackDeg).toBeCloseTo(270, 6);
		expect($derived.get().wind!.speedMps).toBeCloseTo(3, 6);
	});
});

describe("sun", () => {
	it("uses the SIMULATED instant, not the wall clock", () => {
		// Local midnight at this longitude, whatever the real time of the test run.
		pushFrame(frame({ t: 30_000, sunEpochMs: Date.UTC(2026, 5, 22, 8, 8) }));
		expect($derived.get().sun!.elevationDeg).toBeLessThan(0);
		// Local noon on the same day: high.
		pushFrame(frame({ t: 30_100, sunEpochMs: Date.UTC(2026, 5, 21, 20, 8) }));
		expect($derived.get().sun!.elevationDeg).toBeGreaterThan(70);
	});
	it("is null when the sim provides no clock", () => {
		pushFrame(frame({ t: 31_000 }));
		expect($derived.get().sun).toBeNull();
	});
});

describe("fence proximity is about the fence the VEHICLE is enforcing", () => {
	// Computed from the draft, it went green when the draft was dragged outward while PX4 still enforced the small fence.
	const square = [
		{ seq: 0, kind: "fence_inclusion" as const, lat: 37.39, lon: -122.16 },
		{ seq: 1, kind: "fence_inclusion" as const, lat: 37.39, lon: -122.14 },
		{ seq: 2, kind: "fence_inclusion" as const, lat: 37.41, lon: -122.14 },
		{ seq: 3, kind: "fence_inclusion" as const, lat: 37.41, lon: -122.16 },
	];

	it("quantifies the nearest boundary instead of just drawing it", () => {
		setVehicleFence(square);
		pushFrame(frame({ t: 40_000, lat: 37.4099, lon: -122.15 }));
		const p = $derived.get().fence!;
		expect(p.distanceM).toBeLessThan(20);
		expect(p.violated).toBe(false);
	});

	it("flags a breach of an inclusion fence", () => {
		setVehicleFence(square);
		pushFrame(frame({ t: 41_000, lat: 37.42, lon: -122.15 }));
		expect($derived.get().fence!.violated).toBe(true);
	});

	it("recomputes when the vehicle's fence changes, not only when it moves", () => {
		pushFrame(frame({ t: 42_000, lat: 37.40, lon: -122.15 }));
		expect($derived.get().fence).toBeNull();
		setVehicleFence(square);                     // aircraft has not moved
		expect($derived.get().fence).not.toBeNull();
	});

	it("ignores the draft entirely — drawing a fence is not uploading one", () => {
		setVehicleFence(null);
		setFenceItems(square);                       // drawn, never uploaded
		pushFrame(frame({ t: 43_000, lat: 37.42, lon: -122.15 }));
		expect($derived.get().fence).toBeNull();     // unknown, not "breached"
	});

	it("a draft dragged outward does not clear a breach of the live fence", () => {
		// The dangerous direction: PX4 still enforces `square` and the aircraft is outside it.
		setVehicleFence(square);
		pushFrame(frame({ t: 44_000, lat: 37.42, lon: -122.15 }));
		expect($derived.get().fence!.violated).toBe(true);
		setFenceItems([
			{ seq: 0, kind: "fence_inclusion" as const, lat: 37.30, lon: -122.30 },
			{ seq: 1, kind: "fence_inclusion" as const, lat: 37.30, lon: -122.00 },
			{ seq: 2, kind: "fence_inclusion" as const, lat: 37.50, lon: -122.00 },
			{ seq: 3, kind: "fence_inclusion" as const, lat: 37.50, lon: -122.30 },
		]);
		pushFrame(frame({ t: 45_000, lat: 37.42, lon: -122.15 }));
		expect($derived.get().fence!.violated).toBe(true);
	});
});


describe("no fix", () => {
	it("resets everything rather than reporting stale geometry", () => {
		setTerrainSampler(() => GROUND);
		pushFrame(frame({ t: 50_000, trackDeg: 0, windSpeed: 5, windFromDeg: 180 }));
		expect($derived.get().wind).not.toBeNull();
		pushFrame({ t: 50_200, connected: true });   // fix lost
		expect($derived.get()).toEqual(EMPTY_DERIVED);
	});
});

describe("tracking error", () => {
	it("measures the gap between the aircraft and its commanded setpoint", () => {
		// A fixed-wing loiter setpoint is the orbit CENTRE: one radius apart is correct, kilometres is a decoding bug.
		pushFrame(frame({
			t: 60_000, lat: LAT, lon: LON,
			targetLat: LAT + 805 / M_PER_DEG, targetLon: LON,
		}));
		expect($derived.get().targetDistM).toBeCloseTo(805, -1);
	});

	it("is null when no setpoint is present, rather than zero", () => {
		pushFrame(frame({ t: 61_000, lat: LAT, lon: LON }));
		expect($derived.get().targetDistM).toBeNull();
	});
});

describe("a gap must not leave stale geometry on screen", () => {
	// resetDerived had NO production caller: a socket drop delivers no frame, so $derived held
	// its last AGL, wind, fence and target distance, undimmed, for the whole outage.
	const geo = () => {
		setTerrainSampler(() => GROUND);
		pushFrame(frame({
			t: 20_000, alt: GROUND + 120, windSpeed: 6, windFromDeg: 270,
			targetLat: LAT + 0.01, targetLon: LON,
		}));
		const d = $derived.get();
		expect(d.aglM).not.toBeNull();
		expect(d.wind).not.toBeNull();
		expect(d.targetDistM).not.toBeNull();
	};

	it("drops everything when the link stops being alive", () => {
		geo();
		// What the socket's close path does: "lost", with no frame behind it.
		$linkState.set("lost");
		expect($derived.get()).toEqual(EMPTY_DERIVED);
	});

	it("drops everything when frames simply stop, with no close and no frame", () => {
		// A half-open socket: nothing arrives and no close event comes; only a watchdog catches it.
		vi.useFakeTimers();
		$linkState.set("alive");
		geo();
		vi.advanceTimersByTime(DERIVED_IDLE_MS - 1);
		expect($derived.get().aglM).not.toBeNull();   // not yet: a 10 Hz hiccup
		vi.advanceTimersByTime(2);
		expect($derived.get()).toEqual(EMPTY_DERIVED);
	});

	it("keeps the geometry alive while frames keep arriving", () => {
		vi.useFakeTimers();
		$linkState.set("alive");
		geo();
		for (let i = 0; i < 6; i++) {
			vi.advanceTimersByTime(DERIVED_IDLE_MS - 100);
			pushFrame(frame({ t: 30_000 + i * 1000, alt: GROUND + 120 }));
			expect($derived.get().aglM).not.toBeNull();
		}
	});

	it("stops watching once the HUD unmounts", () => {
		// The watchdog must not outlive the subscription that armed it.
		vi.useFakeTimers();
		$linkState.set("alive");
		geo();
		stop?.(); stop = null;
		expect(vi.getTimerCount()).toBe(0);
	});
});

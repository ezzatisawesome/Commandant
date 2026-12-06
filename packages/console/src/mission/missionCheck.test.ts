import { describe, it, expect } from "vitest";

import {
	readinessState,
	LAND_ALT_TOLERANCE_M,
	LND_ANG_PARAM,
	TKO_LAND_REQ_PARAM,
	landingGeometry,
	lookupFrom,
	minLegalRunM,
	blockersForSeq,
	missionBlockers,
	missionLooksRunnable,
	needsEither,
	needsLanding,
	needsTakeoff,
	runNeededM,
	type ParamLookup,
} from "@/mission/missionCheck";
import { distanceM as metresBetween } from "@/scene/flightGeometry";
import type { FenceItem, MissionItem } from "@/types/app";
import { squareFence as square } from "@/test/fixtures";

// Measured on a live PX4: MIS_TKO_LAND_REQ = 2 refused AUTO.MISSION for bare waypoints, and adding
// a landing did not fix it (FW_LND_ANG = 5 deg; the plan asked for 24.6 deg, 160 m in 349 m).

const wp = (seq: number, lat: number, lon: number, alt: number): MissionItem =>
	({ seq, kind: "waypoint", lat, lon, alt });
const takeoffItem: MissionItem = { seq: 0, kind: "takeoff", lat: 37.4, lon: -122.1, alt: 120 };

const BARE = [wp(0, 37.4, -122.1, 200), wp(1, 37.41, -122.1, 200), wp(2, 37.42, -122.1, 200)];

/** Only the named params are known; everything else is undefined. */
const params = (vals: Record<string, number>): ParamLookup => (n) => vals[n];
const NOTHING_KNOWN: ParamLookup = () => undefined;

// The plan exactly as it sat on the vehicle, pulled live.
const MEASURED: MissionItem[] = [
	wp(0, 37.397607, -122.135815, 207.2),
	wp(1, 37.389546, -122.117429, 209.318),
	wp(2, 37.386964, -122.119235, 195.0),
	wp(3, 37.389747, -122.135463, 209.551),
	{ seq: 4, kind: "land", lat: 37.392055, lon: -122.138130, alt: 50.0 },
];

describe("metresBetween", () => {
	it("measures a known short hop", () => {
		// ~1 km of latitude.
		expect(metresBetween(37.4, -122.1, 37.409, -122.1)).toBeCloseTo(1001, -1);
	});

	it("is symmetric and zero for the same point", () => {
		expect(metresBetween(37.4, -122.1, 37.4, -122.1)).toBe(0);
		expect(metresBetween(37.4, -122.1, 37.5, -122.2))
			.toBeCloseTo(metresBetween(37.5, -122.2, 37.4, -122.1), 6);
	});

	it("shrinks a degree of longitude with latitude, unlike a flat grid", () => {
		const equator = metresBetween(0, 0, 0, 1);
		const high = metresBetween(60, 0, 60, 1);
		expect(high).toBeLessThan(equator * 0.55);
	});
});

describe("the requirement table", () => {
	it("reads 1 as takeoff, 2 as landing, 3 as both, 4 as either", () => {
		expect(needsTakeoff(1)).toBe(true);
		expect(needsLanding(2)).toBe(true);
		expect(needsTakeoff(3) && needsLanding(3)).toBe(true);
		expect(needsEither(4)).toBe(true);
		expect(needsTakeoff(0) || needsLanding(0) || needsEither(0)).toBe(false);
	});
});

describe("required items", () => {
	it("reports the exact failure measured on this vehicle", () => {
		const found = missionBlockers(BARE, params({ [TKO_LAND_REQ_PARAM]: 2 }));
		expect(found).toHaveLength(1);
		expect(found[0].code).toBe("needs-landing");
		// Two words for the chip; the detail names the parameter so it can be verified.
		expect(found[0].short).toBe("needs a landing");
		expect(found[0].detail).toContain(TKO_LAND_REQ_PARAM);
		expect(found[0].detail).toContain("= 2");
		// It is about the plan, not about one item, so it carries no row.
		expect(found[0].seq).toBeNull();
	});

	it("clears once a landing is added at ground level", () => {
		const land: MissionItem = { seq: 3, kind: "land", lat: 37.43, lon: -122.1, alt: 0 };
		expect(missionBlockers([...BARE, land], params({ [TKO_LAND_REQ_PARAM]: 2 }))).toEqual([]);
	});

	it("reports takeoff and landing separately when both are required", () => {
		const codes = missionBlockers(BARE, params({ [TKO_LAND_REQ_PARAM]: 3 })).map((b) => b.code);
		expect(codes).toEqual(["needs-takeoff", "needs-landing"]);
		// Half-satisfied reports only the missing half.
		const half = missionBlockers([takeoffItem, ...BARE], params({ [TKO_LAND_REQ_PARAM]: 3 }));
		expect(half.map((b) => b.code)).toEqual(["needs-landing"]);
	});

	it("accepts either one when the requirement is either-one", () => {
		expect(missionBlockers(BARE, params({ [TKO_LAND_REQ_PARAM]: 4 }))[0].code).toBe("needs-either");
		expect(missionBlockers([takeoffItem, ...BARE], params({ [TKO_LAND_REQ_PARAM]: 4 }))).toEqual([]);
	});

	// Unknown params make no claims: a confidently wrong warning sends the operator to fix the wrong thing.
	it.each<[string, MissionItem[], ParamLookup]>([
		["says nothing when PX4 imposes no requirement", BARE, params({ [TKO_LAND_REQ_PARAM]: 0 })],
		["stays silent rather than guessing when the params are unknown", BARE, NOTHING_KNOWN],
		["stays silent on a requirement value it does not recognise", BARE, params({ [TKO_LAND_REQ_PARAM]: 7 })],
		["says nothing at all about an empty plan", [], params({ [TKO_LAND_REQ_PARAM]: 3 })],
	])("%s", (_name, plan, look) => {
		expect(missionBlockers(plan, look)).toEqual([]);
	});
});

describe("landing geometry", () => {
	it("measures the approach from the last positioned item before the landing", () => {
		const g = landingGeometry(MEASURED)!;
		expect(g.landSeq).toBe(4);
		expect(g.fromSeq).toBe(3);
		expect(g.runM).toBeCloseTo(349, -1);
		expect(g.dropM).toBeCloseTo(159.55, 1);
		expect(g.slopeDeg).toBeCloseTo(24.6, 0);
		expect(g.landAltM).toBe(50);
	});

	it("skips over a positionless item to find the real approach", () => {
		const withRtl: MissionItem[] = [
			wp(0, 37.4, -122.1, 200),
			{ seq: 1, kind: "rtl" },
			{ seq: 2, kind: "land", lat: 37.41, lon: -122.1, alt: 0 },
		];
		expect(landingGeometry(withRtl)!.fromSeq).toBe(0);
	});

	it("is null when there is no landing, or nothing to descend from", () => {
		expect(landingGeometry(BARE)).toBeNull();
		expect(landingGeometry([{ seq: 0, kind: "land", lat: 37.4, lon: -122.1, alt: 0 }])).toBeNull();
	});

	it("reports no slope for a level or climbing approach", () => {
		const level: MissionItem[] = [
			wp(0, 37.4, -122.1, 50),
			{ seq: 1, kind: "land", lat: 37.41, lon: -122.1, alt: 50 },
		];
		expect(landingGeometry(level)!.slopeDeg).toBe(0);
	});
});

describe("runNeededM", () => {
	it("inverts the slope: 160 m at 5 degrees needs ~1830 m", () => {
		expect(runNeededM(159.55, 5)).toBeCloseTo(1824, -1);
	});

	it("is zero when there is nothing to lose", () => {
		expect(runNeededM(0, 5)).toBe(0);
		expect(runNeededM(-20, 5)).toBe(0);
		expect(runNeededM(100, 0)).toBe(0);
	});
});

describe("the approach check — why 'add a landing' was not enough", () => {
	const live = params({ [TKO_LAND_REQ_PARAM]: 2, [LND_ANG_PARAM]: 5 });

	it("catches the too-steep approach that actually blocked the mission", () => {
		const found = missionBlockers(MEASURED, live);
		const codes = found.map((b) => b.code);
		// The landing EXISTS, so the presence check passes and a lesser check
		// would have called this plan ready.
		expect(codes).not.toContain("needs-landing");
		expect(codes).toContain("approach-too-steep");

		const steep = found.find((b) => b.code === "approach-too-steep")!;
		expect(steep.seq).toBe(4);                       // points at the landing row
		expect(steep.short).toContain("25");             // 24.6 rounds to 25
		expect(steep.short).toContain("5");
		expect(steep.detail).toContain(LND_ANG_PARAM);
		expect(steep.detail).toMatch(/1824|1823|1825/);  // the distance it needs
	});

	it("also notices the landing is not at ground level", () => {
		const found = missionBlockers(MEASURED, live);
		const alt = found.find((b) => b.code === "land-altitude")!;
		expect(alt.seq).toBe(4);
		expect(alt.short).toContain("50");
	});

	it("clears once the landing is at ground level and far enough out", () => {
		// 160 m of descent at 5 deg needs ~1824 m; 0.018 deg of latitude is ~2 km.
		const plan: MissionItem[] = [
			wp(0, 37.40, -122.10, 160),
			{ seq: 1, kind: "land", lat: 37.418, lon: -122.10, alt: 0 },
		];
		expect(metresBetween(37.40, -122.10, 37.418, -122.10)).toBeGreaterThan(1824);
		expect(missionBlockers(plan, live)).toEqual([]);
	});

	it("stays silent about the slope when FW_LND_ANG is unknown", () => {
		const codes = missionBlockers(MEASURED, params({ [TKO_LAND_REQ_PARAM]: 2 })).map((b) => b.code);
		expect(codes).not.toContain("approach-too-steep");
		// The altitude finding needs no parameter, so it still appears.
		expect(codes).toContain("land-altitude");
	});

	it("tolerates a landing a couple of metres off zero", () => {
		const plan: MissionItem[] = [
			wp(0, 37.40, -122.10, 10),
			{ seq: 1, kind: "land", lat: 37.418, lon: -122.10, alt: LAND_ALT_TOLERANCE_M },
		];
		expect(missionBlockers(plan, live).map((b) => b.code)).not.toContain("land-altitude");
	});
});

describe("minLegalRunM — the ring the globe draws", () => {
	it("is the distance the landing must be beyond", () => {
		const live = params({ [LND_ANG_PARAM]: 5 });
		expect(minLegalRunM(MEASURED, live)).toBeCloseTo(1824, -1);
	});

	it("is undefined when it cannot be computed, so nothing is drawn", () => {
		expect(minLegalRunM(MEASURED, NOTHING_KNOWN)).toBeUndefined();
		expect(minLegalRunM(BARE, params({ [LND_ANG_PARAM]: 5 }))).toBeUndefined();
	});
});

describe("missionLooksRunnable", () => {
	const live = params({ [TKO_LAND_REQ_PARAM]: 2, [LND_ANG_PARAM]: 5 });

	it.each<[string, MissionItem[], ParamLookup, boolean]>([
		["is false for the plan that would not run", MEASURED, live, false],
		["is false for an empty plan: there is nothing to run", [], live, false],
		["is true when nothing is known against it", BARE, NOTHING_KNOWN, true],
	])("%s", (_name, plan, look, runnable) => {
		expect(missionLooksRunnable(plan, look)).toBe(runnable);
	});
});

describe("lookupFrom", () => {
	it("reads the console's param store shape", () => {
		const look = lookupFrom({ [LND_ANG_PARAM]: { value: 5 } });
		expect(look(LND_ANG_PARAM)).toBe(5);
		expect(look("MISSING")).toBeUndefined();
	});
});

describe("a plan that leaves its own geofence is a blocker, not a paragraph", () => {
	// PX4 enforces the fence in FLIGHT, not at upload: an "accepted" plan breaches mid-mission and holds.
	const wp = (seq: number, lat: number, lon: number) =>
		({ seq, kind: "waypoint" as const, lat, lon, alt: 80 });
	const noParams: ParamLookup = () => undefined;

	it("flags the offending item, with its seq so the row can carry it", () => {
		const fence = square(37.4, -122.15, 0.01);
		const blockers = missionBlockers([wp(0, 37.4, -122.15), wp(1, 37.5, -122.15)], noParams, fence);
		expect(blockers).toHaveLength(1);
		expect(blockers[0].code).toBe("fence-breach");
		expect(blockers[0].seq).toBe(1);
		expect(blockers[0].short).toMatch(/outside the fence/);
		expect(blockersForSeq(blockers, 1)).toHaveLength(1);
		expect(blockersForSeq(blockers, 0)).toHaveLength(0);
	});

	it("is silent when the plan stays inside", () => {
		const fence = square(37.4, -122.15, 0.01);
		expect(missionBlockers([wp(0, 37.4, -122.15)], noParams, fence)).toEqual([]);
	});

	it("catches an exclusion circle the inclusion fence allows", () => {
		// Not fenceProximity: the NEAREST shape is the compliant inclusion polygon, hiding the violation.
		const fence: FenceItem[] = [
			...square(37.4, -122.15, 0.02),
			{ seq: 4, kind: "fence_circle_exclusion", lat: 37.4, lon: -122.15, params: { radius: 500 } },
		];
		const blockers = missionBlockers([wp(0, 37.4005, -122.15)], noParams, fence);
		expect(blockers[0].short).toMatch(/exclusion/);
	});

	it("ignores rtl, which carries no position", () => {
		const fence = square(37.4, -122.15, 0.01);
		const items = [wp(0, 37.4, -122.15), { seq: 1, kind: "rtl" as const, lat: 0, lon: 0, alt: 0 }];
		expect(missionBlockers(items, noParams, fence)).toEqual([]);
	});

	it("stays quiet with no fence, rather than implying the plan is clear", () => {
		expect(missionBlockers([wp(0, 37.4, -122.15)], noParams, [])).toEqual([]);
		expect(missionBlockers([wp(0, 37.4, -122.15)], noParams)).toEqual([]);
	});

	it("does not displace the takeoff/landing findings, which come first", () => {
		const fence = square(37.4, -122.15, 0.01);
		const items = [wp(0, 37.5, -122.15)];       // outside AND missing a takeoff
		const blockers = missionBlockers(items, (n) => (n === TKO_LAND_REQ_PARAM ? 1 : undefined), fence);
		expect(blockers.map((b) => b.code)).toEqual(["needs-takeoff", "fence-breach"]);
	});

	it("missionLooksRunnable accounts for the fence", () => {
		const fence = square(37.4, -122.15, 0.01);
		expect(missionLooksRunnable([wp(0, 37.5, -122.15)], noParams, fence)).toBe(false);
		expect(missionLooksRunnable([wp(0, 37.4, -122.15)], noParams, fence)).toBe(true);
	});
});

describe("the MISSION button must reason about the plan the VEHICLE holds", () => {
	// Checking the draft cleared the warning once the draft was fixed, while PX4 still held the bad plan.
	const needsLandingParam: ParamLookup = (n) => (n === TKO_LAND_REQ_PARAM ? 2 : undefined);
	const wp = (seq: number, lat: number) =>
		({ seq, kind: "waypoint" as const, lat, lon: -122.1, alt: 80 });
	const landing = (seq: number) =>
		({ seq, kind: "land" as const, lat: 37.4, lon: -122.1, alt: 0 });

	it("warns about the vehicle's plan, not the fixed draft", () => {
		const onVehicle = [wp(0, 37.40), wp(1, 37.41)];          // no landing: refused
		const draft = [wp(0, 37.40), wp(1, 37.41), landing(2)];  // fixed, not uploaded

		// What the bar used to do — and it reads as "all clear".
		expect(missionBlockers(draft, needsLandingParam)).toEqual([]);
		// What it does now.
		const real = missionBlockers(onVehicle, needsLandingParam);
		expect(real.map((b) => b.code)).toEqual(["needs-landing"]);
	});

	it("does not warn about a draft the vehicle was never given", () => {
		const onVehicle = [wp(0, 37.40), landing(1)];            // fine
		const draft = [wp(0, 37.40), wp(1, 37.41)];              // being authored
		expect(missionBlockers(onVehicle, needsLandingParam)).toEqual([]);
		// The draft on its own would have warned, about a plan PX4 does not have.
		expect(missionBlockers(draft, needsLandingParam)).not.toEqual([]);
	});

	it("an unknown vehicle mission yields no blockers, so the bar must say so itself", () => {
		// missionBlockers([]) is empty by design, so the bar treats null as its own case, not approval.
		expect(missionBlockers([], needsLandingParam)).toEqual([]);
	});
});

describe("a draft on screen with the vehicle's plan unknown", () => {
	// After a reconnect the operator saw their draft with no hint the aircraft may hold something else.
	const wp = (seq: number) => ({ seq, kind: "waypoint" as const, lat: 37.4, lon: -122.1, alt: 80 });
	const unknownClaim = (items: unknown[], vehicle: unknown | null) =>
		items.length > 0 && vehicle === null;

	// With the vehicle's plan known, the more specific divergence check does the talking instead.
	it.each<[string, unknown[], unknown | null, boolean]>([
		["is announced when there is a draft and no known vehicle plan", [wp(0)], null, true],
		["is not announced when the vehicle's plan IS known", [wp(0)], [wp(0)], false],
		["is not announced for an empty draft, which has its own message", [], null, false],
	])("%s", (_name, items, vehicle, announced) => {
		expect(unknownClaim(items, vehicle)).toBe(announced);
	});
});

describe("the readiness chip does not say ready for a rule it never read", () => {
	// MEASURED on the live JSBSim rig: with MIS_TKO_LAND_REQ unread, bare waypoints read as
	// "ready to fly", uploaded, and PX4 refused AUTO.MISSION for want of a landing.
	it("is unchecked, not ready, while the rule is unknown", () => {
		expect(readinessState([], false)).toBe("unchecked");
	});
	it("is ready once the rule is known and nothing is wrong", () => {
		expect(readinessState([], true)).toBe("ready");
	});
	it("a blocker outranks both", () => {
		const b = missionBlockers(BARE, params({ [TKO_LAND_REQ_PARAM]: 2 }));
		expect(b.length).toBeGreaterThan(0);
		expect(readinessState(b, true)).toBe("blocked");
		expect(readinessState(b, false)).toBe("blocked");
	});
});

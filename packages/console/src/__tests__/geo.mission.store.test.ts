import { describe, it, expect, beforeEach } from "vitest";

import type { FenceItem } from "@/types/app";

import {
	$fenceItems, addFencePoint, fenceItemsForPush, clearFence, removeFenceItem,
	setFenceItems, fenceGeometryProblem,
	setVehicleFence, fenceMatchesVehicle, updateFenceItem,
	$geoEdit, setPlacingTarget,
} from "@/stores/geo.store";
import {
	$missionItems, addWaypoint, removeItem, reorderItem, clearMission, updateItem,
	$planRead, markPlanRead, clearPlanRead, $missionEdit,
	setMissionItems, setVehicleMission, missionMatchesVehicle,
} from "@/stores/mission.store";
import { squareFence } from "./helpers/fixtures";

describe("fence push shaping", () => {
	beforeEach(() => clearFence());
	it("stamps vertexCount per contiguous polygon run; circles keep radius", () => {
		addFencePoint("fence_inclusion", 1, 1);
		addFencePoint("fence_inclusion", 1, 2);
		addFencePoint("fence_inclusion", 2, 2);
		addFencePoint("fence_circle_exclusion", 5, 5);
		addFencePoint("fence_exclusion", 3, 3);
		addFencePoint("fence_exclusion", 3, 4);
		const out = fenceItemsForPush();
		expect(out.slice(0, 3).map((i) => i.params?.vertexCount)).toEqual([3, 3, 3]);
		expect(out[3].params?.radius).toBe(100);
		expect(out[3].params?.vertexCount).toBeUndefined();
		expect(out.slice(4).map((i) => i.params?.vertexCount)).toEqual([2, 2]);
		expect(out.map((i) => i.seq)).toEqual([0, 1, 2, 3, 4, 5]);
	});
	it("resequences after a delete", () => {
		addFencePoint("fence_inclusion", 1, 1);
		addFencePoint("fence_inclusion", 1, 2);
		removeFenceItem(0);
		expect($fenceItems.get().map((i) => i.seq)).toEqual([0]);
	});
});

describe("mission store", () => {
	beforeEach(() => clearMission());
	it("keeps seq == list order through add/remove/reorder", () => {
		addWaypoint(1, 1, 50);
		addWaypoint(2, 2, 50);
		addWaypoint(3, 3, 50);
		reorderItem(2, -1);
		expect($missionItems.get().map((i) => [i.seq, i.lat])).toEqual([[0, 1], [1, 3], [2, 2]]);
		reorderItem(0, -1); // no-op at the top
		expect($missionItems.get()[0].lat).toBe(1);
		removeItem(1);
		expect($missionItems.get().map((i) => i.seq)).toEqual([0, 1]);
	});
	it("updateItem patches in place", () => {
		addWaypoint(1, 1, 50);
		updateItem(0, { alt: 80 });
		expect($missionItems.get()[0].alt).toBe(80);
	});
});

describe("a fence that is not a fence is refused at authoring time (gs fault H13)", () => {
	it("a polygon with fewer than 3 vertices is named, with its seq", () => {
		setFenceItems([]);
		addFencePoint("fence_inclusion", 37.4, -122.2);
		expect(fenceGeometryProblem()).toMatch(/1 vertex .*needs 3/);
		addFencePoint("fence_inclusion", 37.41, -122.2);
		expect(fenceGeometryProblem()).toMatch(/2 vertexes .*needs 3/);
		addFencePoint("fence_inclusion", 37.41, -122.1);
		expect(fenceGeometryProblem()).toBeNull();
	});

	it("says which polygon, when there are several", () => {
		setFenceItems([]);
		for (const [la, lo] of [[1, 1], [1, 2], [2, 2]]) addFencePoint("fence_inclusion", la, lo);
		addFencePoint("fence_exclusion", 5, 5);
		addFencePoint("fence_exclusion", 5, 6);
		const problem = fenceGeometryProblem();
		expect(problem).toMatch(/exclusion/);
		expect(problem).toMatch(/#3/);        // the run starts at seq 3
	});

	it("a circle with no radius is refused", () => {
		setFenceItems([{ seq: 0, kind: "fence_circle_inclusion", lat: 1, lon: 1, params: { radius: 0 } }]);
		expect(fenceGeometryProblem()).toMatch(/no radius/);
		setFenceItems([{ seq: 0, kind: "fence_circle_inclusion", lat: 1, lon: 1, params: { radius: 150 } }]);
		expect(fenceGeometryProblem()).toBeNull();
	});

	it("an empty fence is not a geometry problem (there is nothing to upload)", () => {
		setFenceItems([]);
		expect(fenceGeometryProblem()).toBeNull();
	});

	it("circles and polygons mix without confusing the run detection", () => {
		setFenceItems([]);
		addFencePoint("fence_circle_exclusion", 9, 9);   // defaults to radius 100
		for (const [la, lo] of [[1, 1], [1, 2], [2, 2]]) addFencePoint("fence_inclusion", la, lo);
		expect(fenceGeometryProblem()).toBeNull();
	});
});

describe("an empty plan panel must not claim the vehicle has no plan", () => {
	// An empty panel read as "the aircraft has no mission" when it meant "nobody has asked".
	beforeEach(() => clearPlanRead());

	it("starts as not-read, because nothing has been asked yet", () => {
		expect($planRead.get()).toEqual({ mission: false, fence: false, rally: false });
	});

	it("a readback is what makes an empty plan mean 'the vehicle has none'", () => {
		markPlanRead("mission");
		expect($planRead.get().mission).toBe(true);
		expect($planRead.get().fence).toBe(false);   // asked about one plane only
	});

	it("each plane is tracked separately, since each is pulled separately", () => {
		markPlanRead("fence");
		markPlanRead("rally");
		expect($planRead.get()).toEqual({ mission: false, fence: true, rally: true });
	});

	it("a reconnect takes the claim back", () => {
		// What the vehicle holds may have changed while nobody was listening.
		markPlanRead("mission");
		markPlanRead("fence");
		clearPlanRead();
		expect($planRead.get()).toEqual({ mission: false, fence: false, rally: false });
	});
});

describe("the draft and what the vehicle is flying are different things", () => {
	// Edits renumber the draft 0..n-1, while PX4's current seq indexes the VEHICLE's mission:
	// applied to a diverged draft, the globe highlights a point the aircraft is not flying toward.
	const wp = (seq: number, lat: number) =>
		({ seq, kind: "waypoint" as const, lat, lon: -122.1, alt: 80 });
	/** A draft the vehicle was just read back as holding. */
	const readBack = (read = [wp(0, 37.40), wp(1, 37.41)]) => {
		setMissionItems(read);
		setVehicleMission(read);
	};

	beforeEach(() => { clearMission(); setVehicleMission(null); });

	it("an unread vehicle mission is not a match, because it is not known", () => {
		setMissionItems([wp(0, 37.40), wp(1, 37.41)]);
		expect(missionMatchesVehicle()).toBe(false);
	});

	it("a readback makes the draft match", () => {
		readBack();
		expect(missionMatchesVehicle()).toBe(true);
	});

	it("inserting a waypoint renumbers the draft and breaks the match", () => {
		// The exact failure: PX4 flies toward seq 1, which is 37.41 before the insert and 37.40 after.
		readBack();
		addWaypoint(37.39, -122.1, 80);
		setMissionItems([$missionItems.get()[2], ...$missionItems.get().slice(0, 2)]);
		expect($missionItems.get()[1].lat).toBe(37.40);   // was 37.41 on the vehicle
		expect(missionMatchesVehicle()).toBe(false);
	});

	it("dragging a waypoint breaks the match, since that is where it will go", () => {
		readBack();
		updateItem(1, { lat: 37.60 });
		expect(missionMatchesVehicle()).toBe(false);
	});

	it("a cosmetic difference is not worth disclaiming the whole plan over", () => {
		const read = [wp(0, 37.40), wp(1, 37.41)];
		setMissionItems(read.map((it) => ({ ...it, params: { acceptRadius: 60 } })));
		setVehicleMission(read);
		expect(missionMatchesVehicle()).toBe(true);
	});

	it("a deletion breaks the match", () => {
		readBack([wp(0, 37.40), wp(1, 37.41), wp(2, 37.42)]);
		removeItem(1);
		expect(missionMatchesVehicle()).toBe(false);
	});
});

describe("the drawn fence and the enforced fence", () => {
	const square = (d: number) => squareFence(37.4, -122.15, d);

	beforeEach(() => { clearFence(); setVehicleFence(null); });

	it("an unread vehicle fence is not a match", () => {
		setFenceItems(square(0.01));
		expect(fenceMatchesVehicle()).toBe(false);
	});

	it("a readback makes them match", () => {
		const read = square(0.01);
		setFenceItems(read);
		setVehicleFence(read);
		expect(fenceMatchesVehicle()).toBe(true);
	});

	it("dragging a vertex breaks the match — that is where the boundary moves", () => {
		const read = square(0.01);
		setFenceItems(read);
		setVehicleFence(read);
		updateFenceItem(1, { lat: 37.5 });
		expect(fenceMatchesVehicle()).toBe(false);
	});

	it("resizing a circle breaks the match", () => {
		const circle: FenceItem[] = [{
			seq: 0, kind: "fence_circle_exclusion", lat: 37.4, lon: -122.15,
			params: { radius: 300 },
		}];
		setFenceItems(circle);
		setVehicleFence(circle);
		expect(fenceMatchesVehicle()).toBe(true);
		updateFenceItem(0, { params: { radius: 900 } });
		expect(fenceMatchesVehicle()).toBe(false);
	});
});

describe("one globe, one click, one placing target", () => {
	// Found by a browser end-to-end test: with both "Edit map" toggles on, every fence click
	// also appended a waypoint, so an uploaded mission diverged from the vehicle.
	it("turning on fence placing turns off mission placing", () => {
		setPlacingTarget("mission");
		expect($missionEdit.get()).toBe(true);
		expect($geoEdit.get()).toBe(false);
		setPlacingTarget("fence");
		expect($missionEdit.get()).toBe(false);
		expect($geoEdit.get()).toBe(true);
	});

	it("and the other way round", () => {
		setPlacingTarget("fence");
		setPlacingTarget("mission");
		expect($geoEdit.get()).toBe(false);
		expect($missionEdit.get()).toBe(true);
	});

	it("null turns both off, for leaving edit mode entirely", () => {
		setPlacingTarget("mission");
		setPlacingTarget(null);
		expect($missionEdit.get()).toBe(false);
		expect($geoEdit.get()).toBe(false);
	});

	it("both can never be on at once, whatever the order", () => {
		for (const t of ["mission", "fence", null, "fence", "mission"] as const) {
			setPlacingTarget(t);
			expect($missionEdit.get() && $geoEdit.get()).toBe(false);
		}
	});
});

describe("a plan read back with commands this console has no kind for", () => {
	it("does not place them on the globe", async () => {
		const { kindHasPosition, isKnownKind } = await import("@/stores/mission.store");
		// gs reports DO_CHANGE_SPEED as cmd_178 with lat = lon = 0: plotted, the route ran through 0 N 0 E.
		expect(kindHasPosition("cmd_178")).toBe(false);
		expect(isKnownKind("cmd_178")).toBe(false);
		expect(kindHasPosition("rtl")).toBe(false);
		expect(isKnownKind("rtl")).toBe(true);
		for (const k of ["takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_turns", "land"]) {
			expect(kindHasPosition(k), k).toBe(true);
		}
	});
	it("describes a loiter's orbit: radius, direction, and how long", async () => {
		const { loiterSummary } = await import("@/stores/mission.store");
		expect(loiterSummary({ seq: 1, kind: "loiter_unlim", params: { radius: -75 } })).toBe("r 75 m CCW");
		expect(loiterSummary({ seq: 2, kind: "loiter_turns", params: { radius: 100, turns: 3 } })).toBe("r 100 m · 3 turns");
		expect(loiterSummary({ seq: 3, kind: "loiter_time", params: { radius: 60, seconds: 120 } })).toBe("r 60 m · 120 s");
		expect(loiterSummary({ seq: 4, kind: "waypoint", params: { acceptRadius: 20 } })).toBe("");
		expect(loiterSummary({ seq: 5, kind: "loiter_unlim" })).toBe("");
	});
});

describe("items stacked over one point", () => {
	it("counts the earlier items at the same place, so their labels can be laid out in a column", async () => {
		const { stackIndex } = await import("@/stores/mission.store");
		const items = [
			{ seq: 0, kind: "takeoff" as const, lat: 37.4, lon: -122.1, alt: 60 },
			{ seq: 1, kind: "loiter_turns" as const, lat: 37.41, lon: -122.1, alt: 150 },
			{ seq: 2, kind: "loiter_turns" as const, lat: 37.41, lon: -122.1, alt: 120 },
			{ seq: 3, kind: "rtl" as const },
			{ seq: 4, kind: "loiter_time" as const, lat: 37.41, lon: -122.1, alt: 90 },
		];
		expect([0, 1, 2, 3, 4].map((s) => stackIndex(items, s))).toEqual([0, 0, 1, 0, 2]);
	});
});

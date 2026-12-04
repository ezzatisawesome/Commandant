import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// A controllable stand-in for the browser WebSocket (as in telemetry.test.ts).
class FakeWS {
	static instances: FakeWS[] = [];
	static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
	readyState = 0;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	constructor(public url: string) { FakeWS.instances.push(this); }
	send(s: string) { this.sent.push(s); }
	close() { this.readyState = FakeWS.CLOSED; this.onclose?.(); }
	open() { this.readyState = FakeWS.OPEN; this.onopen?.(); }
	recv(obj: unknown) { this.onmessage?.({ data: JSON.stringify(obj) }); }
	lastSent() { return JSON.parse(this.sent[this.sent.length - 1]); }
}
(globalThis as { WebSocket?: unknown }).WebSocket = FakeWS;

import { TelemetryClient } from "@/services/telemetry";
import { fromPlan, toPlan } from "@/lib/planFile";
import { radiusParamKey } from "@/lib/grabbers";
import { defaultChangeSpeed, uploadBlockedReason } from "@/components/flight/MissionPanel";
import {
	$missionCurrent, $missionItems, $planRead, $vehicleMission,
	addSpeedChange, adoptVehicleMission, clearMission, clearPlanRead, draftDiffersFromVehicle,
	isKnownKind, isLoiterKind, kindHasPosition, loiterSummary, missionItemProblem,
	missionMatchesVehicle, receiveVehicleMission, reorderItem, sameMission, setMissionItems,
	setVehicleMission, speedNote, speedSummary, updateItem,
} from "@/stores/mission.store";
import type { MissionItem } from "@/types/app";

// A speed sweep over descending circles, as gs reports it.
const SWEEP: MissionItem[] = [
	{ seq: 0, kind: "takeoff", lat: 37.4015, lon: -122.154, alt: 20 },
	{ seq: 1, kind: "change_speed", params: { speedType: 0, speed: 9.7 } },
	{ seq: 2, kind: "loiter_to_alt", lat: 37.4005, lon: -122.1548, alt: 90, params: { radius: -75 } },
	{ seq: 3, kind: "change_speed", params: { speedType: 1, speed: 12 } },
	{ seq: 4, kind: "loiter_to_alt", lat: 37.4005, lon: -122.1548, alt: 60, params: { radius: -75, exitXtrack: 1 } },
	{ seq: 5, kind: "rtl" },
];
const copy = (items: MissionItem[]): MissionItem[] => items.map((it) => ({ ...it, params: it.params ? { ...it.params } : undefined }));

beforeEach(() => { clearMission(); clearPlanRead(); setVehicleMission(null); });

describe("change_speed and loiter_to_alt are kinds the console authors", () => {
	it("a speed change is known, and has no place", () => {
		expect(isKnownKind("change_speed")).toBe(true);
		expect(kindHasPosition("change_speed")).toBe(false);
		expect(isLoiterKind("change_speed")).toBe(false);
	});

	it("a loiter-to-altitude is placed, is a loiter, and its ring is its radius", () => {
		expect(isKnownKind("loiter_to_alt")).toBe(true);
		expect(kindHasPosition("loiter_to_alt")).toBe(true);
		expect(isLoiterKind("loiter_to_alt")).toBe(true);
		expect(radiusParamKey("loiter_to_alt")).toBe("radius");
		expect(loiterSummary(SWEEP[2])).toBe("r 75 m CCW");
	});

	it("a plan holding them no longer blocks Upload as unknown", () => {
		const unknownKinds = SWEEP.filter((it) => !isKnownKind(it.kind)).map((it) => it.kind);
		expect(uploadBlockedReason({ live: true, commander: true, count: SWEEP.length, unknownKinds })).toBeNull();
	});

	it("says a speed in words, airspeed unless told otherwise", () => {
		expect(speedSummary(SWEEP[1])).toBe("airspeed 9.7 m/s");
		expect(speedSummary(SWEEP[3])).toBe("groundspeed 12 m/s");
		expect(speedSummary({ seq: 0, kind: "change_speed", params: { speed: 14 } })).toBe("airspeed 14 m/s");
		expect(speedSummary({ seq: 0, kind: "change_speed", params: { speed: 0 } })).toBe("speed not set");
		expect(speedSummary(SWEEP[0])).toBe("");
	});

	it("writes a speed change on the item that follows it, and on no other", () => {
		expect(speedNote(SWEEP, 2)).toBe("airspeed 9.7 m/s");
		expect(speedNote(SWEEP, 4)).toBe("groundspeed 12 m/s");
		expect(speedNote(SWEEP, 0)).toBe("");
		// Two in a row: the later one is the speed the aircraft sets off at.
		const two: MissionItem[] = [
			SWEEP[0], { seq: 1, kind: "change_speed", params: { speedType: 0, speed: 9 } },
			{ seq: 2, kind: "change_speed", params: { speedType: 0, speed: 11 } },
			{ seq: 3, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 50 },
			{ seq: 4, kind: "waypoint", lat: 37.41, lon: -122.1, alt: 50 },
		];
		expect(speedNote(two, 3)).toBe("airspeed 11 m/s");
		expect(speedNote(two, 4)).toBe("");
	});

	it("adds a speed change as a command, with no lat/lon to plot", () => {
		setMissionItems(copy(SWEEP.slice(0, 1)));
		addSpeedChange(11);
		const added = $missionItems.get()[1];
		expect(added).toEqual({ seq: 1, kind: "change_speed", params: { speedType: 0, speed: 11 } });
		expect("lat" in added).toBe(false);
		// It moves with the row arrows, and the list stays 0..n-1.
		reorderItem(1, -1);
		expect($missionItems.get().map((it) => [it.seq, it.kind])).toEqual([[0, "change_speed"], [1, "takeoff"]]);
	});

	it("a new speed change starts at the airspeed PX4 is trimmed to, or unset", () => {
		expect(defaultChangeSpeed(() => 9.7)).toBe(9.7);
		expect(defaultChangeSpeed(() => undefined)).toBe(0);
	});

	it("names the row of a speed change with no speed, before the round trip", () => {
		expect(missionItemProblem(SWEEP)).toBeNull();
		const unset = copy(SWEEP);
		unset[3].params = { speedType: 0, speed: 0 };
		const why = missionItemProblem(unset);
		expect(why).toMatch(/item 3 \(change_speed\): set a speed/);
		expect(uploadBlockedReason({ live: true, commander: true, count: 6, itemProblem: why })).toBe(why);
	});
});

describe(".plan files carry a speed change and a loiter-to-altitude as QGroundControl writes them", () => {
	const home: [number, number, number] = [37.39983, -122.15328, 46];

	it("exports DO_CHANGE_SPEED as a MAV_FRAME_MISSION SimpleItem with no altitude keys", () => {
		const q = toPlan({ mission: SWEEP, fence: [], rally: [] }, home);
		const speed = q.mission.items[1];
		expect(speed).toEqual({
			type: "SimpleItem", command: 178, frame: 2,
			params: [0, 9.7, -1, 0, 0, 0, 0], autoContinue: true, doJumpId: 2,
		});
		expect(q.mission.items[3].params).toEqual([1, 12, -1, 0, 0, 0, 0]);
	});

	it("exports LOITER_TO_ALT with its radius in param2 and the exit flag in param4", () => {
		const q = toPlan({ mission: SWEEP, fence: [], rally: [] }, home);
		const lta = q.mission.items[4];
		expect(lta.command).toBe(31);
		expect(lta.frame).toBe(3);
		expect(lta.params).toEqual([0, -75, 0, 1, 37.4005, -122.1548, 60]);
		expect(lta.Altitude).toBe(60);
	});

	it("round-trips the whole sweep through a file unchanged", () => {
		const text = JSON.stringify(toPlan({ mission: SWEEP, fence: [], rally: [] }, home));
		const r = fromPlan(text);
		if ("error" in r) throw new Error(r.error);
		expect(sameMission(r.plan.mission, SWEEP)).toBe(true);
		expect(r.plan.mission[1]).toEqual(SWEEP[1]);
		expect(r.plan.mission[4]).toEqual(SWEEP[4]);
	});

	it("opens a QGroundControl plan that changes speed (it used to be refused)", () => {
		const q = toPlan({ mission: [SWEEP[0]], fence: [], rally: [] }, home);
		// As QGC writes it: frame 2, seven params, speed type 1 = groundspeed.
		(q.mission.items as unknown[]).push({
			autoContinue: true, command: 178, doJumpId: 2, frame: 2,
			params: [1, 15, -1, 0, 0, 0, 0], type: "SimpleItem",
		});
		const r = fromPlan(JSON.stringify(q));
		if ("error" in r) throw new Error(r.error);
		expect(r.plan.mission[1]).toEqual({ seq: 1, kind: "change_speed", params: { speedType: 1, speed: 15 } });
	});

	it("refuses a speed change that does not say its speed, or its type", () => {
		const bad = (params: (number | null)[]) => {
			const q = toPlan({ mission: [SWEEP[0]], fence: [], rally: [] }, home);
			(q.mission.items as unknown[]).push({
				autoContinue: true, command: 178, doJumpId: 2, frame: 2, params, type: "SimpleItem" });
			return fromPlan(JSON.stringify(q));
		};
		expect(bad([0, -1, 50, 0, 0, 0, 0])).toEqual({ error: expect.stringMatching(/mission item 2: change-speed has no speed/) });
		expect(bad([0, null, -1, 0, 0, 0, 0])).toEqual({ error: expect.stringMatching(/no speed/) });
		expect(bad([3, 12, -1, 0, 0, 0, 0])).toEqual({ error: expect.stringMatching(/type 3 is not airspeed/) });
	});
});

describe("the vehicle's plan arrives without a Download, and never costs a draft", () => {
	it("an empty draft takes the vehicle's plan, so a monitoring console draws it", () => {
		expect(receiveVehicleMission(copy(SWEEP))).toBe(true);
		expect($missionItems.get()).toHaveLength(6);
		expect($vehicleMission.get()).toHaveLength(6);
		expect($planRead.get().mission).toBe(true);
		expect(missionMatchesVehicle()).toBe(true);        // so the current item is highlighted
		expect(draftDiffersFromVehicle()).toBe(false);
	});

	it("a draft nobody edited follows the vehicle when its plan changes", () => {
		receiveVehicleMission(copy(SWEEP));
		const next = copy(SWEEP.slice(0, 3));
		expect(receiveVehicleMission(next)).toBe(true);
		expect($missionItems.get()).toHaveLength(3);
	});

	it("an edited draft stays the draft, and is flagged as differing", () => {
		receiveVehicleMission(copy(SWEEP));
		updateItem(2, { alt: 120 });                          // unsaved work
		const edited = $missionItems.get();
		expect(receiveVehicleMission(copy(SWEEP.slice(0, 3)))).toBe(false);
		expect($missionItems.get()).toEqual(edited);
		expect($vehicleMission.get()).toHaveLength(3);
		expect(draftDiffersFromVehicle()).toBe(true);
		expect(missionMatchesVehicle()).toBe(false);          // no execution highlight on it
	});

	it("an edit to a radius alone is unsaved work too", () => {
		receiveVehicleMission(copy(SWEEP));
		updateItem(2, { params: { radius: -90 } });
		expect(receiveVehicleMission(copy(SWEEP))).toBe(false);
		expect($missionItems.get()[2].params?.radius).toBe(-90);
	});

	it("a draft authored before anything was read is never replaced", () => {
		setMissionItems([{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }]);
		expect(receiveVehicleMission(copy(SWEEP))).toBe(false);
		expect($missionItems.get()).toHaveLength(1);
		expect(draftDiffersFromVehicle()).toBe(true);
		// One click shows the vehicle's instead, with no radio transfer.
		adoptVehicleMission();
		expect($missionItems.get()).toHaveLength(6);
		expect(draftDiffersFromVehicle()).toBe(false);
	});

	it("a different speed is a different plan; a leftover lat on a command is not", () => {
		const draft = copy(SWEEP);
		draft[5] = { seq: 5, kind: "rtl", lat: 37.4, lon: -122.1, alt: 50 };   // converted from a waypoint
		const held = copy(SWEEP);
		held[5] = { seq: 5, kind: "rtl", lat: 0, lon: 0, alt: 0 };             // as gs reads it back
		expect(missionMatchesVehicle(draft, held)).toBe(true);
		draft[1].params = { speedType: 0, speed: 11 };
		expect(missionMatchesVehicle(draft, held)).toBe(false);
	});
});

describe("vehicle_mission on the socket", () => {
	let client: TelemetryClient;
	const ws = () => FakeWS.instances[FakeWS.instances.length - 1];
	beforeEach(() => {
		vi.useFakeTimers();
		FakeWS.instances = [];
		$missionCurrent.set(null);
		client = new TelemetryClient("ws://test:8790");
	});
	afterEach(() => { client.disconnect(); vi.useRealTimers(); });

	it("a console that connects late draws the plan and highlights the current item", () => {
		client.connect(); ws().open();
		ws().recv({ type: "vehicle_mission", count: 6, items: SWEEP });
		ws().recv({ type: "mission_current", seq: 2 });
		expect($missionItems.get()).toHaveLength(6);
		expect($missionCurrent.get()).toBe(2);
		expect(missionMatchesVehicle()).toBe(true);
	});

	it("does not touch an operator's draft", () => {
		client.connect(); ws().open();
		setMissionItems([{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }]);
		ws().recv({ type: "vehicle_mission", count: 6, items: SWEEP });
		expect($missionItems.get()).toHaveLength(1);
		expect($vehicleMission.get()).toHaveLength(6);
		expect(draftDiffersFromVehicle()).toBe(true);
	});

	it("after an upload, the readback gs broadcasts leaves the draft matching", async () => {
		client.connect(); ws().open();
		setMissionItems(copy(SWEEP));
		const p = client.pushMission($missionItems.get());
		const id = ws().lastSent().id;
		ws().recv({ type: "vehicle_mission", count: 6, items: SWEEP });
		ws().recv({ type: "mission_ack", id, ok: true, result: 0, text: "accepted, and read back the same" });
		expect((await p).ok).toBe(true);
		expect(missionMatchesVehicle()).toBe(true);
		expect(draftDiffersFromVehicle()).toBe(false);
	});

	it("a refused upload whose readback differs shows the vehicle's plan as different", async () => {
		client.connect(); ws().open();
		setMissionItems(copy(SWEEP));
		const p = client.pushMission($missionItems.get());
		const id = ws().lastSent().id;
		const held = copy(SWEEP);
		held[1].params = { speedType: 0, speed: 11 };
		ws().recv({ type: "vehicle_mission", count: 6, items: held });
		ws().recv({ type: "mission_ack", id, ok: false, result: -1,
			text: "the vehicle holds a different plan than was sent: item 1 (change_speed): speed sent 9.7, read back 11" });
		expect((await p).ok).toBe(false);
		expect($missionItems.get()[1].params?.speed).toBe(9.7);     // the draft is kept
		expect(draftDiffersFromVehicle()).toBe(true);
	});
});

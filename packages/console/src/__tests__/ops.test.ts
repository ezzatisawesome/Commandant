import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { FakeWS } from "./helpers/fakeWs";
(globalThis as { WebSocket?: unknown }).WebSocket = FakeWS;

import {
	EMPTY_PLAN, apparentArcmin, debriefMarkdown, fromOpsFile, lineOfSight, lookAngles, missionPath,
	dragHead, eyePitchRad, zoomFovyRad, newFault, planProblem, solarNoonMs, samePlan, stationReport, tPlus, toOpsFile,
	type OpsPlan, type PracticeState,
} from "@/lib/ops";
import {
	$opsDraft, $opsShared, $opsEdit, $practice, $practiceMode, addStation, autoShare, receiveSharedPlan,
} from "@/stores/ops.store";
import { $missionEdit } from "@/stores/mission.store";
import { $geoEdit, setPlacingTarget } from "@/stores/geo.store";
import { $globeAuthoring } from "@/stores/authoring.store";
import { $commander } from "@/stores/link.store";
import { TelemetryClient } from "@/services/telemetry";
import type { MissionItem } from "@/types/app";

// ~111 m per 0.001 degree of latitude.
const FLAT = () => 100;

describe("seeing it", () => {
	it("measures range, bearing and elevation from an eye to a target", () => {
		const a = lookAngles({ lat: 37, lon: -122, alt: 101.7 }, { lat: 37.009, lon: -122, alt: 201.7 });
		expect(a.groundM).toBeCloseTo(1000.8, 0);
		expect(a.bearingDeg).toBeCloseTo(0, 3);
		// 100 m up at 1 km, less the 0.08 m the earth drops away over it.
		expect(a.elevDeg).toBeCloseTo(5.7, 1);
	});

	it("a 7 m wingspan at 800 m subtends about 30′, roughly the Moon", () => {
		expect(apparentArcmin(7, 800)).toBeCloseTo(30.1, 0);
		expect(apparentArcmin(7, 0)).toBe(Infinity);
	});

	it("a ridge between eye and aircraft blocks the line, and unknown terrain is not clear", () => {
		const eye = { lat: 37, lon: -122, alt: 101.7 };
		const low = { lat: 37.01, lon: -122, alt: 130 };
		const ridge = (lat: number) => (lat > 37.004 && lat < 37.006 ? 160 : 100);
		expect(lineOfSight(eye, low, FLAT)).toBe(true);
		expect(lineOfSight(eye, low, ridge)).toBe(false);
		expect(lineOfSight(eye, low, (lat) => (lat > 37.005 ? undefined : 100))).toBeNull();
	});

	it("samples a mission's legs and loiter circles at MSL", () => {
		const items: MissionItem[] = [
			{ seq: 0, kind: "takeoff", lat: 37, lon: -122, alt: 30 },
			{ seq: 1, kind: "waypoint", lat: 37.004, lon: -122, alt: 80 },
			{ seq: 2, kind: "loiter_unlim", lat: 37.004, lon: -122, alt: 80, params: { radius: 100 } },
			{ seq: 3, kind: "rtl" },
		];
		const path = missionPath(items, 100);
		expect(path[0]).toMatchObject({ seq: 0, alt: 130 });
		expect(path.some((p) => p.seq === 1 && p.alt === 180)).toBe(true);
		const circle = path.filter((p) => p.seq === 2);
		const far = Math.max(...circle.map((p) => Math.abs(p.lat - 37.004)));
		expect(far * 111_320).toBeCloseTo(100, -1);
	});

	it("reports the legs a station cannot see, by waypoint", () => {
		const items: MissionItem[] = [
			{ seq: 0, kind: "takeoff", lat: 37, lon: -122, alt: 30 },
			{ seq: 1, kind: "waypoint", lat: 37.02, lon: -122, alt: 30 },   // 2.2 km out
		];
		const st = { id: "s", role: "pic" as const, name: "", lat: 37, lon: -122, eyeM: 1.7 };
		const hill = (lat: number) => (lat > 37.008 && lat < 37.009 ? 200 : 100);
		const r = stationReport(st, 100, missionPath(items, 100), 1000, 7, hill);
		expect(r.beyondVlos).toEqual([1]);
		expect(r.blocked).toEqual([1]);
		expect(r.maxRangeM).toBeGreaterThan(2000);
	});

	it("the ground view keeps the horizon in frame while the aircraft fits", () => {
		const rad = (d: number) => (d * Math.PI) / 180;
		const deg = (r: number) => (r * 180) / Math.PI;
		const fovy = rad(60);
		// Low aircraft: aim at it (the horizon is in frame anyway).
		expect(deg(eyePitchRad(rad(5), fovy))).toBeCloseTo(5);
		// 35 degrees up, the case that showed an empty black sky: the aircraft
		// stays clear of the heading tape and the horizon stays in frame, above
		// the telemetry strip (bottom 15 %).
		const p = deg(eyePitchRad(rad(35), fovy));
		expect(35 - p).toBeLessThanOrEqual(60 * (0.5 - 0.18) + 1e-9);
		const horizonFromBottom = (30 - p) / 60;   // the frame spans p-30..p+30 degrees
		expect(horizonFromBottom).toBeGreaterThan(0.15);
		// A 36-degree-tall frame cannot hold both, so it tips up after the
		// aircraft and the horizon goes; why the ground view is 60 degrees tall.
		expect(deg(eyePitchRad(rad(35), rad(36)))).toBeGreaterThan(36 / 2);
		// Overhead: tip up after it rather than lose it.
		expect(deg(eyePitchRad(rad(80), fovy))).toBeCloseTo(80 - 60 * 0.32);
		// Binoculars aim straight at it.
		expect(deg(eyePitchRad(rad(35), fovy, true))).toBeCloseTo(35);
	});

	it("a drag turns the head the way the scene moves, a pixel per pixel", () => {
		const rad = (d: number) => (d * Math.PI) / 180;
		const deg = (r: number) => (r * 180) / Math.PI;
		const fovy = zoomFovyRad(1);
		expect(deg(fovy)).toBeCloseTo(60);
		// 7x: tan(30)/7, about 9.4 degrees tall.
		expect(deg(zoomFovyRad(7))).toBeCloseTo(9.42, 1);
		expect(deg(zoomFovyRad(0.5))).toBeCloseTo(60);   // never wider than the eye
		// Dragging right by half the frame height looks 30 degrees left,
		// wrapping through north.
		const h = dragHead({ heading: rad(10), pitch: 0 }, 400, 0, fovy, 800);
		expect(deg(h.heading)).toBeCloseTo(340);
		// Dragging down looks up, and stops short of straight up.
		expect(deg(dragHead({ heading: 0, pitch: 0 }, 0, 200, fovy, 800).pitch)).toBeCloseTo(15);
		expect(deg(dragHead({ heading: 0, pitch: rad(80) }, 0, 800, fovy, 800).pitch)).toBeLessThan(90);
		// The same drag through 7x glasses turns the head 7x less (near enough).
		const glass = dragHead({ heading: 0, pitch: 0 }, 0, 100, zoomFovyRad(7), 800);
		expect(deg(glass.pitch)).toBeCloseTo(9.42 / 8, 1);
	});

	it("solar noon at the field is about 8:09 pm UTC", () => {
		const t = new Date(solarNoonMs(-122.15, new Date(Date.UTC(2026, 10, 30, 8))));
		expect(t.toISOString()).toBe("2026-11-30T20:08:36.000Z");
	});

	it("T+ reads like a mission clock", () => {
		expect(tPlus(252)).toBe("T+04:12");
		expect(tPlus(3725)).toBe("T+1:02:05");
		expect(tPlus(null)).toBe("T+—");
	});
});

describe("the plan", () => {
	const plan: OpsPlan = {
		...EMPTY_PLAN, name: "Coyote Hill",
		stations: [{ id: "s1", role: "vo", name: "North VO", lat: 37.4, lon: -122.1, eyeM: 1.7 }],
		faults: [{ ...newFault("gust", "f1"), trigger: { at: "time", s: 240 } }],
	};

	it("round-trips through its file", () => {
		const r = fromOpsFile(toOpsFile(plan));
		expect("plan" in r && samePlan(r.plan, plan)).toBe(true);
		expect(fromOpsFile("{}")).toEqual({ error: "not a Commandant ops file" });
		expect(fromOpsFile("nope")).toEqual({ error: "not JSON" });
	});

	it("refuses what gs would, by name", () => {
		expect(planProblem(plan)).toBeNull();
		const gusty = { ...plan, faults: [{ ...plan.faults[0], params: { ...plan.faults[0].params, speedMps: 80 } }] };
		expect(planProblem(gusty)).toMatch(/speed/);
		const latched = { ...plan, faults: [{ ...newFault("link_loss", "x"), params: { durationS: 0 } }] };
		expect(planProblem(latched)).toMatch(/lasts/);
	});
});

describe("stores", () => {
	beforeEach(() => {
		$opsDraft.set(EMPTY_PLAN);
		$opsShared.set(null);
		setPlacingTarget(null);
	});

	it("placing stations is exclusive with placing waypoints and fence vertices", () => {
		setPlacingTarget("mission");
		setPlacingTarget("ops");
		expect([$missionEdit.get(), $geoEdit.get(), $opsEdit.get()]).toEqual([false, false, true]);
		// ...and the dock keeps its panel open while placing, as for the others.
		expect($globeAuthoring.get()).toBe(true);
	});

	it("a console with no plan of its own adopts the shared one; one with a draft keeps it", () => {
		const shared = { ...EMPTY_PLAN, name: "shared", stations: [{ id: "a", role: "pic" as const, name: "", lat: 1, lon: 2, eyeM: 1.7 }] };
		receiveSharedPlan(shared);
		expect($opsDraft.get().name).toBe("shared");
		addStation("vo", 1, 2);
		receiveSharedPlan({ ...shared, name: "changed" });
		expect($opsDraft.get().name).toBe("shared");
		expect($opsShared.get()?.name).toBe("changed");
		// A console that does not hold command follows the commander's plan.
		$commander.set(false);
		receiveSharedPlan({ ...shared, name: "the commander's" });
		expect($opsDraft.get().name).toBe("the commander's");
		$commander.set(null);
	});

	it("shares the draft by itself, once edits settle, and only from the commander", async () => {
		vi.useFakeTimers();
		const pushed: string[] = [];
		const stop = autoShare(async (p) => { pushed.push(p.name); }, 100);
		addStation("pic", 1, 2);
		$opsDraft.set({ ...$opsDraft.get(), name: "a" });
		$opsDraft.set({ ...$opsDraft.get(), name: "ab" });
		await vi.advanceTimersByTimeAsync(150);
		expect(pushed).toEqual(["ab"]);   // one push for the burst
		// Already what gs holds: nothing to send.
		$opsShared.set($opsDraft.get());
		await vi.advanceTimersByTimeAsync(150);
		expect(pushed).toEqual(["ab"]);
		// Not the commander, or a plan gs would refuse: nothing sent.
		$commander.set(false);
		$opsDraft.set({ ...$opsDraft.get(), name: "c" });
		await vi.advanceTimersByTimeAsync(150);
		$commander.set(null);
		$opsDraft.set({ ...$opsDraft.get(), name: "d", vlosM: 5 });
		await vi.advanceTimersByTimeAsync(150);
		expect(pushed).toEqual(["ab"]);
		stop();
		vi.useRealTimers();
	});
});

describe("the client", () => {
	let client: TelemetryClient;
	const ws = () => FakeWS.instances[FakeWS.instances.length - 1];
	beforeEach(() => {
		vi.useFakeTimers();
		FakeWS.instances = [];
		$opsDraft.set(EMPTY_PLAN);
		client = new TelemetryClient("ws://test:8790");
		client.connect();
		ws().open();
	});
	afterEach(() => { client.disconnect(); vi.useRealTimers(); });

	it("shares a plan and resolves with gs's answer", async () => {
		const p = client.pushOps({ ...EMPTY_PLAN, name: "x" });
		const sent = JSON.parse(ws().sent[ws().sent.length - 1]);
		expect(sent).toMatchObject({ type: "ops_push", plan: { name: "x" } });
		ws().recv({ type: "ops_ack", id: sent.id, ok: false, text: "not commander" });
		await expect(p).resolves.toEqual({ ok: false, text: "not commander" });
	});

	it("takes the plan, the session and the practice flag from gs", () => {
		ws().recv({ type: "ops", plan: { ...EMPTY_PLAN, name: "day" } });
		expect($opsShared.get()?.name).toBe("day");
		const s: PracticeState = { enabled: true, active: true, clockUpMs: 5000, events: [], modes: [] };
		ws().recv({ type: "practice", ...s });
		expect($practice.get()?.active).toBe(true);
		ws().recv({ type: "telemetry", t: 1, linkState: "alive", practice: true });
		expect($practiceMode.get()).toBe(true);
		ws().recv({ type: "telemetry", t: 2, linkState: "alive" });
		expect($practiceMode.get()).toBe(false);
	});

	it("forgets the shared plan across a reconnect, since gs may have restarted", () => {
		ws().recv({ type: "ops", plan: { ...EMPTY_PLAN, name: "day" } });
		ws().close();
		vi.advanceTimersByTime(2000);
		ws().open();
		expect($opsShared.get()).toBeNull();
		expect($practice.get()).toBeNull();
	});

	it("a practice request settles on a dropped link instead of hanging", async () => {
		const p = client.practice("fault_fire", "f1");
		expect(JSON.parse(ws().sent[ws().sent.length - 1])).toMatchObject({ type: "fault_fire", faultId: "f1" });
		ws().close();
		await expect(p).rejects.toThrow("link closed");
	});
});

describe("debrief", () => {
	it("says what fired when, and how the crew did", () => {
		const plan: OpsPlan = { ...EMPTY_PLAN, faults: [{ ...newFault("link_loss", "f1"), label: "Link drop on approach" }] };
		const md = debriefMarkdown(plan, {
			enabled: true, active: false, clockUpMs: 0,
			events: [{ faultId: "f1", state: "cleared", how: "on schedule", firedAtS: 252,
				verdict: { state: "pass", mode: "AUTO.RTL", withinS: 30, responseS: 11.2 } }],
			modes: [{ atS: 0, mode: "AUTO.MISSION" }, { atS: 263, mode: "AUTO.RTL" }],
		});
		expect(md).toContain("| Link drop on approach | T+04:12 (on schedule) | ✓ AUTO.RTL in 11.2s |");
		expect(md).toContain("T+00:00 AUTO.MISSION → T+04:23 AUTO.RTL");
	});
});

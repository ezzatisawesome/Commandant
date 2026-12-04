import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { uploadBlockedReason } from "@/components/flight/MissionPanel";
import { $globeAuthoring, shouldDismissOnOutsideClick } from "@/stores/authoring.store";
import { $missionEdit, clearMission } from "@/stores/mission.store";
import { $geoEdit, clearFence } from "@/stores/geo.store";

// Uploads are commander-only in gs: with authority held by another tab, every upload came back
// "rejected" with nothing on screen saying why and no way to ask for it back.

describe("uploadBlockedReason", () => {
	it("permits an upload when there is a plan, a link and authority", () => {
		expect(uploadBlockedReason({ live: true, commander: true, count: 3 })).toBeNull();
	});

	it("names an empty plan first, since it is the only case the operator caused", () => {
		expect(uploadBlockedReason({ live: true, commander: true, count: 0 }))
			.toMatch(/nothing to upload/);
		// Even with no link, "add waypoints" is the more useful next step.
		expect(uploadBlockedReason({ live: false, commander: false, count: 0 }))
			.toMatch(/nothing to upload/);
	});

	it("names a dead link", () => {
		expect(uploadBlockedReason({ live: false, commander: true, count: 2 }))
			.toMatch(/no link/);
	});

	it("names lost command authority — the cause that looked like a broken button", () => {
		expect(uploadBlockedReason({ live: true, commander: false, count: 2 }))
			.toMatch(/another console holds command/);
	});

	it("treats unknown authority optimistically, as the rest of the UI does", () => {
		// null means an older gs never answered the claim; the ack is the real authority either way.
		expect(uploadBlockedReason({ live: true, commander: null, count: 2 })).toBeNull();
	});

	it("always gives a reason whenever it blocks", () => {
		for (const live of [true, false]) {
			for (const commander of [true, false, null]) {
				for (const count of [0, 2]) {
					const reason = uploadBlockedReason({ live, commander, count });
					// The whole point is that a disabled button is never silent.
					if (reason !== null) expect(reason.length).toBeGreaterThan(0);
				}
			}
		}
	});
});

describe("the dock does not dismiss a panel that is being used on the globe", () => {
	beforeEach(() => {
		$missionEdit.set(false);
		$geoEdit.set(false);
		clearMission();
		clearFence();
	});
	afterEach(() => {
		$missionEdit.set(false);
		$geoEdit.set(false);
	});

	it("dismisses on an outside click when nothing is being authored", () => {
		expect($globeAuthoring.get()).toBe(false);
		expect(shouldDismissOnOutsideClick($globeAuthoring.get())).toBe(true);
	});

	// Placing a waypoint IS a click on the globe: dismissing on it closed the panel holding Upload.
	it.each([
		["mission", $missionEdit],
		["geo", $geoEdit],
	])("holds the panel open while %s edit is on", (_name, $edit) => {
		$edit.set(true);
		expect($globeAuthoring.get()).toBe(true);
		expect(shouldDismissOnOutsideClick($globeAuthoring.get())).toBe(false);
	});

	it("resumes dismissing as soon as edit mode is turned off", () => {
		$missionEdit.set(true);
		$missionEdit.set(false);
		expect(shouldDismissOnOutsideClick($globeAuthoring.get())).toBe(true);
	});
});

// The client-side half: authority has to be re-askable, and a rejected upload
// has to tell the store it lost authority so the panel can offer to take it.
describe("command authority is visible and recoverable", () => {
	// Rebuilt per test with a fresh module registry, clear of viewmode.test.ts's envs mock.
	let FakeWS: typeof import("./helpers/fakeWs").FakeWS;
	let client: import("@/services/telemetry").TelemetryClient;
	let $commander: typeof import("@/stores/link.store").$commander;

	beforeEach(async () => {
		vi.resetModules();
		vi.useFakeTimers();
		const mod = await import("./helpers/fakeWs");
		FakeWS = mod.FakeWS;
		FakeWS.instances = [];
		(globalThis as { WebSocket?: unknown }).WebSocket = FakeWS;
		({ $commander } = await import("@/stores/link.store"));
		const { TelemetryClient } = await import("@/services/telemetry");
		client = new TelemetryClient("ws://hub.test/mav");
		$commander.set(null);
	});
	afterEach(() => { client.disconnect(); vi.useRealTimers(); });

	const ws = () => FakeWS.instances[FakeWS.instances.length - 1];
	const sentTypes = () => ws().sent.map((s) => JSON.parse(s).type as string);
	const lastOfType = (t: string) =>
		ws().sent.map((s) => JSON.parse(s)).reverse().find((m) => m.type === t);

	it("claims authority on connect", () => {
		client.connect();
		ws().open();
		expect(sentTypes()).toContain("claim");
	});

	it.each([
		{ name: "records the grant, so the panel can enable Upload", ok: true, result: 0, text: "commander" },
		{ name: "records a refusal, so the panel can say who has command", ok: false, result: -1, text: "not commander" },
	])("$name", ({ ok, result, text }) => {
		client.connect();
		ws().open();
		const claim = lastOfType("claim");
		ws().recv({ type: "ack", id: claim.id, ok, result, text });
		expect($commander.get()).toBe(ok);
	});

	it("can ask again and report the outcome", async () => {
		client.connect();
		ws().open();
		const first = lastOfType("claim");
		ws().recv({ type: "ack", id: first.id, ok: false, result: -1, text: "not commander" });
		expect($commander.get()).toBe(false);

		// The other tab has since closed; without a re-ask the only cure was to hunt it down.
		const again = client.takeCommand();
		const second = lastOfType("claim");
		expect(second.id).not.toBe(first.id);
		ws().recv({ type: "ack", id: second.id, ok: true, result: 0, text: "commander" });
		await expect(again).resolves.toBe(true);
		expect($commander.get()).toBe(true);
	});

	it("resolves false — not throws — when authority is still held elsewhere", async () => {
		client.connect();
		ws().open();
		const p = client.takeCommand();
		const claim = lastOfType("claim");
		ws().recv({ type: "ack", id: claim.id, ok: false, result: -1, text: "not commander" });
		await expect(p).resolves.toBe(false);
	});

	// An upload's ack is the only place a loss of authority shows up; mirroring it lets the panel
	// offer "Take command". `before: true` is stale: granted at connect, lost since. In the last
	// row PX4 NAKed the plan itself, and the console still holds command.
	it.each([
		{ name: "learns from a rejected mission upload that it is not the commander", plane: "mission", before: true, ok: false, result: -1, text: "not commander", after: false },
		{ name: "learns the same from a rejected fence upload", plane: "fence", before: true, ok: false, result: -1, text: "not commander", after: false },
		{ name: "confirms authority from an accepted upload", plane: "mission", before: null, ok: true, result: 0, text: "accepted", after: true },
		{ name: "does not mistake an unrelated rejection for lost authority", plane: "mission", before: true, ok: false, result: 3, text: "unsupported", after: true },
	])("$name", async ({ plane, before, ok, result, text, after }) => {
		client.connect();
		ws().open();
		$commander.set(before);
		const p = plane === "fence"
			? client.pushFence([{ seq: 0, kind: "fence_inclusion", lat: 1, lon: 2 }])
			: client.pushMission([{ seq: 0, kind: "waypoint", lat: 1, lon: 2, alt: 50 }]);
		const push = lastOfType(`${plane}_push`);
		ws().recv({ type: `${plane}_ack`, id: push.id, ok, result, text });
		expect((await p).ok).toBe(ok);
		expect($commander.get()).toBe(after);
	});

	it("keeps waiting while a long upload is still making progress", async () => {
		// A plan over a lossy radio: PX4 pulls items one round trip at a time,
		// so the whole transfer outlasts MISSION_TIMEOUT_MS while every gap is short.
		client.connect();
		ws().open();
		const p = client.pushMission([{ seq: 0, kind: "waypoint", lat: 1, lon: 2, alt: 50 }]);
		let settled: string | null = null;
		p.then(() => { settled = "acked"; }, (e: Error) => { settled = e.message; });
		const push = lastOfType("mission_push");
		for (let seq = 0; seq < 30; seq++) {
			vi.advanceTimersByTime(1000);
			ws().recv({ type: "mission_progress", phase: "upload", seq, count: 200 });
		}
		await Promise.resolve();
		expect(settled).toBeNull();
		ws().recv({ type: "mission_ack", id: push.id, ok: true, result: 0, text: "accepted" });
		await p;
		expect(settled).toBe("acked");
	});

	it("still times out a transfer that has gone silent", async () => {
		client.connect();
		ws().open();
		const p = client.pushMission([{ seq: 0, kind: "waypoint", lat: 1, lon: 2, alt: 50 }]);
		ws().recv({ type: "mission_progress", phase: "upload", seq: 0, count: 200 });
		vi.advanceTimersByTime(21000);
		await expect(p).rejects.toThrow("timeout");
	});
});

describe("set current is only offered on a row known to be the vehicle's item", () => {
	it("refuses while the draft differs from, or was never compared with, the vehicle's plan", async () => {
		const { setCurrentBlockedReason } = await import("@/components/flight/MissionPanel");
		expect(setCurrentBlockedReason({ live: true, vehicleKnown: true, matches: true })).toBeNull();
		// Reordered or edited since: row 3 here is not the vehicle's item 3.
		expect(setCurrentBlockedReason({ live: true, vehicleKnown: true, matches: false })).toMatch(/differs/);
		expect(setCurrentBlockedReason({ live: true, vehicleKnown: false, matches: false })).toMatch(/Download/);
		expect(setCurrentBlockedReason({ live: false, vehicleKnown: true, matches: true })).toMatch(/no link/);
	});
	it("says which kinds stop an upload rather than letting gs refuse it", () => {
		const r = uploadBlockedReason({ live: true, commander: true, count: 4, unknownKinds: ["cmd_178", "cmd_178"] });
		expect(r).toMatch(/cmd_178/);
		expect(r!.match(/cmd_178/g)).toHaveLength(1);
		expect(uploadBlockedReason({ live: true, commander: true, count: 4, unknownKinds: [] })).toBeNull();
	});
});

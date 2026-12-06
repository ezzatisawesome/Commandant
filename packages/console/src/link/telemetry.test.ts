import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { ColdWS, FakeWS, installWs, ws } from "@/test/fakeWs";
import { TelemetryClient } from "@/link/telemetry";
import { $aircraftStore, $trailStore, $historyStore, pushFrame } from "@/link/aircraft.store";
import { $derived, EMPTY_DERIVED } from "@/shell/derived.store";
import { Cartesian3 } from "cesium";
import { $linkState, $commander, $gsReachable } from "@/link/link.store";
import { $params, $paramsStale } from "@/params/params.store";
import { $missionCurrent, $missionProgress, $missionReached, $missionItems, setMissionItems, $planRead, clearPlanRead, $vehicleMission, setVehicleMission, missionMatchesVehicle } from "@/mission/mission.store";
import { $logLines, $statusTexts, clearLog } from "@/log/log.store";

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	installWs(ColdWS);
	$aircraftStore.set(null); $trailStore.set([]); $params.set({});
	$historyStore.set([]); $derived.set(EMPTY_DERIVED);
	$missionCurrent.set(null); $missionReached.set(null); $missionProgress.set(null);
	clearLog(); clearPlanRead(); setVehicleMission(null); setMissionItems([]);
	client = new TelemetryClient("ws://test:8790");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

/** The link drops, the backoff fires and the socket reopens. */
const reconnect = () => {
	ws().close();
	vi.advanceTimersByTime(5000);
	ws().open();
};

describe("message routing", () => {
	it("routes telemetry (typed and legacy untyped) to the store, and claims on open", () => {
		client.connect();
		expect($linkState.get()).toBe("connecting");
		ws().open();
		expect(ws().lastSent().type).toBe("claim");
		ws().recv({ type: "telemetry", t: 1, connected: true, linkState: "alive", lat: 1, lon: 2, alt: 3 });
		expect($aircraftStore.get()?.lat).toBe(1);
		expect($linkState.get()).toBe("alive");
		ws().recv({ t: 2, connected: true, lat: 5, lon: 2, alt: 3 });
		expect($aircraftStore.get()?.lat).toBe(5);
	});
	it("says whether gs itself is reachable, apart from whether a vehicle is", () => {
		// "connecting" is also a healthy daemon with no vehicle; the empty state tells them apart.
		client.connect();
		expect($gsReachable.get()).toBe(false);
		ws().open();
		expect($gsReachable.get()).toBe(true);
		ws().recv({ type: "telemetry", t: 1, connected: false, linkState: "connecting" });
		expect($linkState.get()).toBe("connecting");
		expect($gsReachable.get()).toBe(true);
		ws().close();
		expect($gsReachable.get()).toBe(false);
		vi.advanceTimersByTime(15000);          // the retry dials again
		expect($linkState.get()).toBe("connecting");
		expect($gsReachable.get()).toBe(false);
	});
	it("drops unknown message types instead of treating them as telemetry", () => {
		client.connect(); ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, linkState: "alive", lat: 1, lon: 2, alt: 3 });
		ws().recv({ type: "pong" });
		expect($aircraftStore.get()?.lat).toBe(1);
		expect($linkState.get()).toBe("alive");
	});
	it("survives junk: non-string data, null JSON, arrays", () => {
		client.connect(); ws().open();
		expect(() => {
			ws().onmessage?.({ data: new Blob() });
			ws().recv("null");
			ws().recv("42");
			ws().recv("[1,2]");
			ws().recv("{not json");
		}).not.toThrow();
	});
	it("writes a `params` batch into the store in one go and ignores a malformed one", () => {
		client.connect(); ws().open();
		let n = 0; const unsub = $params.listen(() => n++);
		ws().recv({ type: "params", items: [{ name: "A", value: 1, ptype: 9, index: 0, count: 2 }, { name: "B", value: 2, ptype: 6, index: 1, count: 2 }] });
		ws().recv({ type: "params" });
		unsub();
		expect(n).toBe(1);
		expect($params.get().B.value).toBe(2);
	});
});

describe("one log", () => {
	it("puts each STATUSTEXT in the one log once: the Logs panel, the feed and the alerts read the same line", () => {
		client.connect(); ws().open();
		ws().recv({ type: "statustext", severity: 2, t: 5, source: "pack", pack: 2, node: 41,
			what: "Pack 2 locked out.", now: "off", do: "Wait.", text: "Pack 2 locked out. Now: off Do: Wait." });
		expect($logLines.get()).toHaveLength(1);
		expect($logLines.get()[0].text).toBe("Pack 2 locked out.");
		// The feed and the alerts show the whole sentence, as gs said it.
		expect($statusTexts.get()).toEqual([{ id: $logLines.get()[0].key, severity: 2, t: 5, text: "Pack 2 locked out. Now: off Do: Wait." }]);
	});
});

describe("command acks", () => {
	it("resolves on the matching id and ignores strangers", async () => {
		client.connect(); ws().open();
		const p = client.sendCommand("arm");
		const { id } = ws().lastSent();
		ws().recv({ type: "ack", id: "someone-else", ok: true, result: 0, text: "accepted" });
		ws().recv({ type: "ack", id, ok: true, result: 0, text: "accepted" });
		await expect(p).resolves.toMatchObject({ ok: true });
	});
	it("rejects with timeout after 5 s, but an interim in-progress ack re-arms to 20 s", async () => {
		client.connect(); ws().open();
		const p1 = client.sendCommand("takeoff");
		vi.advanceTimersByTime(5001);
		await expect(p1).rejects.toThrow("timeout");

		const p2 = client.sendCommand("takeoff");
		const { id } = ws().lastSent();
		vi.advanceTimersByTime(4000);
		ws().recv({ type: "ack", id, ok: true, result: 5, text: "in progress", final: false });
		vi.advanceTimersByTime(10_000); // well past the original 5 s
		ws().recv({ type: "ack", id, ok: true, result: 0, text: "accepted" });
		await expect(p2).resolves.toMatchObject({ result: 0 });
	});
	it("rejects when not connected and fails all pending on close", async () => {
		await expect(client.sendCommand("arm")).rejects.toThrow("not connected");
		client.connect(); ws().open();
		const p = client.sendCommand("arm");
		ws().close();
		await expect(p).rejects.toThrow("link closed");
	});
	it("mirrors the claim verdict into $commander", () => {
		client.connect(); ws().open();
		const { id } = ws().lastSent();
		ws().recv({ type: "ack", id, ok: false, result: -1, text: "not commander" });
		expect($commander.get()).toBe(false);
	});
});

describe("reconnect", () => {
	it("backs off with growth and keeps the trail on a socket drop", () => {
		client.connect(); ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, linkState: "alive", lat: 1, lon: 2, alt: 3 });
		ws().recv({ type: "telemetry", t: 2, connected: true, linkState: "alive", lat: 1.001, lon: 2, alt: 3 });
		const trailLen = $trailStore.get().length;
		expect(trailLen).toBeGreaterThan(0);
		$missionCurrent.set(4);

		ws().close();
		expect($linkState.get()).toBe("lost");
		expect($trailStore.get().length).toBe(trailLen); // not wiped
		expect($aircraftStore.get()?.lat).toBe(1.001);    // last frame kept
		expect(FakeWS.instances).toHaveLength(1);
		vi.advanceTimersByTime(1300);                     // ≤ 1.2 s jittered first retry
		expect(FakeWS.instances).toHaveLength(2);
		ws().close();                                     // fails again: longer wait
		vi.advanceTimersByTime(1300);
		expect(FakeWS.instances).toHaveLength(2);
		vi.advanceTimersByTime(1500);
		expect(FakeWS.instances).toHaveLength(3);
		ws().open();                                      // live-execution state is reset on a new session
		expect($missionCurrent.get()).toBeNull();
	});
	it("keeps retrying when the WebSocket constructor throws", () => {
		FakeWS.throwOnConstruct = true;
		client.connect();
		expect(FakeWS.instances).toHaveLength(0);
		FakeWS.throwOnConstruct = false;
		vi.advanceTimersByTime(1300);
		expect(FakeWS.instances).toHaveLength(1);
	});
	it("connect() is idempotent while a socket is live", () => {
		client.connect(); client.connect();
		expect(FakeWS.instances).toHaveLength(1);
	});
	it("disconnect() stops the retry loop", () => {
		client.connect(); ws().close();
		client.disconnect();
		vi.advanceTimersByTime(60_000);
		expect(FakeWS.instances).toHaveLength(1);
	});
});

describe("pushFrame integration", () => {
	it("a frame missing a fix leaves the previous position for Cesium", () => {
		pushFrame({ t: 1, connected: true, lat: 1, lon: 2, alt: 3 });
		pushFrame({ t: 2, connected: true });
		expect($aircraftStore.get()?.lat).toBeUndefined(); // latest is latest; overlays hide
	});
});


describe("a vehicle reboot clears what it invalidates (gs fault H16)", () => {
	// Telemetry keeps flowing across a reboot, but PX4 reverts unsaved params: the cache cannot be vouched for.
	const reboot = (over = {}) =>
		({ type: "vehicle_reboot", bootMs: 120, t: 1_700_000_000_000, aborted: [], ...over });

	it("drops the param cache", () => {
		client.connect(); ws().open();
		ws().recv({ type: "params", items: [{ name: "FW_AIRSPD_TRIM", value: 15, ptype: 9, index: 3 }] });
		expect(Object.keys($params.get())).toHaveLength(1);
		ws().recv(reboot());
		expect($params.get()).toEqual({});
	});

	it("says so in the log the operator is already reading", () => {
		client.connect(); ws().open();
		ws().recv(reboot());
		const texts = $statusTexts.get().map((e) => e.text);
		expect(texts.some((t) => /rebooted/i.test(t))).toBe(true);
		expect(texts.some((t) => /re-read/i.test(t))).toBe(true);
	});

	it("clears mission execution state, which belongs to the run that ended", () => {
		client.connect(); ws().open();
		ws().recv({ type: "mission_current", seq: 4 });
		ws().recv({ type: "mission_reached", seq: 3 });
		expect($missionCurrent.get()).toBe(4);
		ws().recv(reboot());
		expect($missionCurrent.get()).toBeNull();
		expect($missionReached.get()).toBeNull();
		expect($missionProgress.get()).toBeNull();
	});

	it("is not treated as telemetry, and does not blank the HUD", () => {
		client.connect(); ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, lat: 37.4, lon: -122.1, alt: 100 });
		expect($aircraftStore.get()?.lat).toBe(37.4);
		ws().recv(reboot());
		expect($aircraftStore.get()?.lat).toBe(37.4);
		expect($linkState.get()).not.toBe("lost");
	});
});

describe("command authority can actually be taken (gs fault H20)", () => {
	// Measured: a pocketed phone held command forever, because its socket never drops.
	it("bids without forcing on connect, so a page load cannot steal command", () => {
		client.connect();
		ws().open();
		const claim = ws().lastSent();
		expect(claim.type).toBe("claim");
		expect(claim.force).toBeUndefined();
	});

	it("forces only when the operator pressed Take command", () => {
		client.connect();
		ws().open();
		client.takeCommand().catch(() => {});
		const claim = ws().lastSent();
		expect(claim.type).toBe("claim");
		expect(claim.force).toBe(true);
	});

	it("notes authority only from answers to its own requests", async () => {
		client.connect();
		ws().open();
		ws().recv({ type: "commander", held: false, text: "another console took command" });
		expect($commander.get()).toBe(false);
		// Another console's acks (or ones broadcast with no asker) say nothing about this one.
		for (const type of ["mission_current_ack", "mission_ack", "fence_ack", "practice_ack", "cal_ack", "flash_ack"]) {
			ws().recv({ type, id: "someone-elses", ok: true, result: 0, text: "accepted" });
		}
		expect($commander.get()).toBe(false);
		// A jump to an item carries an id, and its own refusal moves nothing to "commander".
		const jump = client.setCurrentMissionItem(3);
		const sent = ws().lastSent();
		expect(sent.type).toBe("mission_set_current");
		expect(typeof sent.id).toBe("string");
		ws().recv({ type: "mission_current_ack", id: sent.id, ok: true, result: 0, text: "asked for waypoint 3" });
		await expect(jump).resolves.toMatchObject({ ok: true });
		expect($commander.get()).toBe(true);
	});

	it("greys out when told another console took over", () => {
		client.connect();
		ws().open();
		ws().recv({ type: "ack", id: JSON.parse(ws().sent[0]).id, ok: true, result: 0, text: "commander" });
		expect($commander.get()).toBe(true);
		ws().recv({ type: "commander", held: false, text: "another console took command" });
		expect($commander.get()).toBe(false);
		expect($statusTexts.get().some((e) => /took command/.test(e.text))).toBe(true);
	});

	it("a commander notice is not treated as telemetry", () => {
		client.connect();
		ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, lat: 37.4, lon: -122.1, alt: 100 });
		ws().recv({ type: "commander", held: false });
		expect($aircraftStore.get()?.lat).toBe(37.4);
	});
});


describe("stream control is a write to the vehicle, not a display preference (gs fault H22)", () => {
	// Sent fire-and-forget, gs's refusal or clamp of SET_MESSAGE_INTERVAL was invisible.
	it("carries an id so the outcome comes back", () => {
		client.connect(); ws().open();
		// Swallowed: teardown rejects it, and an unhandled rejection exits the suite non-zero.
		client.setStream(375, 25).catch(() => {});
		const sent = ws().lastSent();
		// The ordinary command path, which gs acks; the old `{type:"stream"}` it never did.
		expect(sent.type).toBe("command");
		expect(sent.name).toBe("set_message_interval");
		expect(typeof sent.id).toBe("string");
		expect(sent.args).toMatchObject({ msgId: 375, hz: 25 });
	});

	it.each([
		{ what: "a refusal from a console that does not hold command", hz: 25, ok: false, result: -1, text: "not commander" },
		{ what: "a rate clamped to the link budget", hz: 50, ok: true, result: 0, text: "capped at 1.9 Hz" },
	])("surfaces $what", async ({ hz, ok, result, text }) => {
		client.connect(); ws().open();
		const p = client.setStream(375, hz);
		const id = ws().lastSent().id;
		ws().recv({ type: "ack", id, ok, result, text });
		await expect(p).resolves.toMatchObject({ ok, text });
	});
});

describe("a reconnect does not vouch for what it could not see", () => {
	it("marks the param cache unverified on reconnect, but not on first connect", () => {
		client.connect(); ws().open();
		ws().recv({ type: "params", items: [{ name: "FW_AIRSPD_TRIM", value: 15, ptype: 9, index: 1 }] });
		expect($paramsStale.get()).toBe(false);   // first connect vouches for itself

		reconnect();
		// gs cannot report a reboot it did not witness, so the gap is the doubt.
		expect($paramsStale.get()).toBe(true);
		expect(Object.keys($params.get())).toHaveLength(1);  // values kept
	});

	it("leaves the operator's own mission draft alone across a reconnect", () => {
		// The plan is the operator's work, not a read of the vehicle.
		client.connect(); ws().open();
		setMissionItems([{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }]);
		reconnect();
		expect($missionItems.get()).toHaveLength(1);
	});
});

describe("asking the daemon what it decided (gs `status`)", () => {
	// A one-off diagnostic, not a store to poll: a telemetry radio has no room for idle traffic.
	const reply = {
		type: "status", endpoint: "serial:/dev/ttyUSB0:57600",
		linkBudgetBps: 3456, linkBudgetPinned: false,
		paramFetch: "paced", vehicle: [1, 1], linkState: "alive", dataAgeMs: 42,
		streamAges: { position: 42 }, commanderHeld: true, clients: 2,
		pendingCommands: 0, pendingParamSets: 0, paramRefresh: null,
		missionOp: null, linkReopens: 0, handlerErrors: 0, upMs: 1234,
		version: "0.1.0", relay: null,
	};

	it("resolves with what the daemon inferred about the link", async () => {
		client.connect(); ws().open();
		const p = client.status();
		expect(ws().lastSent().type).toBe("status");
		ws().recv(reply);
		await expect(p).resolves.toMatchObject({
			endpoint: "serial:/dev/ttyUSB0:57600",
			paramFetch: "paced",
		});
	});

	it("is not treated as telemetry, and does not blank the HUD", () => {
		client.connect(); ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, lat: 37.4, lon: -122.1, alt: 100 });
		ws().recv(reply);                       // nobody asked; must be harmless
		expect($aircraftStore.get()?.lat).toBe(37.4);
	});

	it("rejects rather than hanging when the socket is not open", async () => {
		await expect(client.status()).rejects.toThrow(/not connected/);
	});
});

describe("plan readback state across a reconnect", () => {
	it("a mission readback marks the plane read; a reconnect takes it back", () => {
		client.connect(); ws().open();
		expect($planRead.get().mission).toBe(false);
		ws().recv({ type: "mission", count: 0, items: [] });
		// Count 0 from a READBACK is real information: the vehicle has no mission.
		expect($planRead.get().mission).toBe(true);

		reconnect();
		expect($planRead.get().mission).toBe(false);
	});

	it("fence and rally readbacks mark their own planes", () => {
		client.connect(); ws().open();
		ws().recv({ type: "fence", count: 0, items: [] });
		expect($planRead.get()).toMatchObject({ mission: false, fence: true, rally: false });
		ws().recv({ type: "rally", count: 0, items: [] });
		expect($planRead.get()).toMatchObject({ fence: true, rally: true });
	});
});


describe("teardown settles every kind of outstanding request", () => {
	// Measured: an unsettled `status` (no id, so not in `pending`) passed 349 tests and exited non-zero.
	it.each([
		{ when: "when the link goes", end: () => ws().close(), error: /link closed/ },
		{ when: "on disconnect, where no timer fires", end: () => client.disconnect(), error: /disconnected/ },
	])("rejects an in-flight status request $when", async ({ end, error }) => {
		client.connect(); ws().open();
		const p = client.status();
		end();
		await expect(p).rejects.toThrow(error);
	});
});

describe("the console records what the vehicle holds, separately from the draft", () => {
	it("a readback is a moment the two provably agree", () => {
		client.connect(); ws().open();
		expect($vehicleMission.get()).toBeNull();     // unknown, not empty
		ws().recv({ type: "mission", count: 1,
			items: [{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }] });
		expect($vehicleMission.get()).toHaveLength(1);
		expect(missionMatchesVehicle()).toBe(true);
	});

	it("an accepted upload records what was SENT, not the draft at ack time", async () => {
		// The operator may keep editing during the seconds a radio handshake takes.
		client.connect(); ws().open();
		const sent = [{ seq: 0, kind: "waypoint" as const, lat: 37.4, lon: -122.1, alt: 80 }];
		const p = client.pushMission(sent);
		const id = ws().lastSent().id;
		setMissionItems([{ seq: 0, kind: "waypoint", lat: 37.9, lon: -122.1, alt: 80 }]);
		ws().recv({ type: "mission_ack", id, ok: true, result: 0, text: "accepted" });
		await p;
		expect($vehicleMission.get()![0].lat).toBe(37.4);   // what was sent
		expect(missionMatchesVehicle()).toBe(false);         // the draft moved on
	});

	it("a REJECTED upload records nothing — the vehicle did not take it", async () => {
		client.connect(); ws().open();
		const p = client.pushMission([{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }]);
		const id = ws().lastSent().id;
		ws().recv({ type: "mission_ack", id, ok: false, result: 13, text: "invalid param" });
		await p;
		expect($vehicleMission.get()).toBeNull();
	});

	it("a reconnect makes what the vehicle holds unknown again", () => {
		client.connect(); ws().open();
		ws().recv({ type: "mission", count: 1,
			items: [{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }] });
		expect($vehicleMission.get()).not.toBeNull();
		reconnect();
		expect($vehicleMission.get()).toBeNull();
	});
});

describe("a socket drop is a gap, and the gap must show", () => {
	// A socket drop sends no `connected:false` frame, so the trail chorded across
	// the outage and the derived readouts stayed on screen as current.
	const frame = (over: Record<string, unknown> = {}) => ({
		type: "telemetry", t: 1, connected: true, linkState: "alive",
		lat: 37.4, lon: -122.1, alt: 100, ...over,
	});

	it("breaks the trail and the history on the next connected frame", () => {
		client.connect(); ws().open();
		ws().recv(frame());
		const preGap = new Cartesian3(1, 2, 3);
		$trailStore.set([preGap]);
		$historyStore.set([{ t: 1, connected: true } as never]);

		reconnect();                        // no `connected:false` frame follows
		ws().recv(frame({ t: 2 }));

		// The post-gap fix may seed a fresh path; nothing from before the gap survives.
		expect($trailStore.get()).not.toContain(preGap);
		expect($historyStore.get().some((h) => h.t === 1)).toBe(false);
	});

	it("does not break the trail while frames keep flowing", () => {
		client.connect(); ws().open();
		ws().recv(frame());
		const pts = [new Cartesian3(1, 2, 3)];
		$trailStore.set(pts);
		ws().recv(frame({ t: 2 }));
		expect($trailStore.get()).toBe(pts);
	});

	it("drops derived geometry on the close, without waiting for a frame", () => {
		client.connect(); ws().open();
		ws().recv(frame());
		$derived.set({ ...EMPTY_DERIVED, aglM: 122, clearance: "ok" });
		ws().close();
		expect($derived.get()).toEqual(EMPTY_DERIVED);
	});
});

describe("the aircraft's flight settings come from gs, which asks AircraftSim", () => {
	it("keeps the aircraft_params gs sends, and drops them with the link", async () => {
		const { $aircraftParams, boardOwnedBy } = await import("@/params/aircraftParams.store");
		client.connect(); ws().open();
		const rule = { prefixes: ["CAL_", "TC_"], except: ["CAL_AIR_"] };
		ws().recv({ type: "aircraft_params", name: "rev7", file: "/x/px4.toml", params: { FW_AIRSPD_TRIM: 11 }, boardOwned: rule, reason: null });
		expect($aircraftParams.get()?.params).toEqual({ FW_AIRSPD_TRIM: 11 });
		expect(boardOwnedBy("CAL_GYRO0_ID", rule)).toBe(true);
		expect(boardOwnedBy("CAL_AIR_TUBELEN", rule)).toBe(false);
		expect(boardOwnedBy("RC1_MIN", rule)).toBe(false);
		ws().close();
		expect($aircraftParams.get()).toBeNull();
	});
});

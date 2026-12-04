import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// A controllable stand-in for the browser WebSocket.
class FakeWS {
	static instances: FakeWS[] = [];
	static throwOnConstruct = false;
	static OPEN = 1; static CLOSED = 3; static CONNECTING = 0;
	readyState = 0;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	constructor(public url: string) {
		if (FakeWS.throwOnConstruct) throw new Error("SecurityError");
		FakeWS.instances.push(this);
	}
	send(s: string) { this.sent.push(s); }
	close() { this.readyState = FakeWS.CLOSED; this.onclose?.(); }
	// test helpers
	open() { this.readyState = FakeWS.OPEN; this.onopen?.(); }
	recv(obj: unknown) { this.onmessage?.({ data: typeof obj === "string" ? obj : JSON.stringify(obj) }); }
	lastSent() { return JSON.parse(this.sent[this.sent.length - 1]); }
}
(globalThis as { WebSocket?: unknown }).WebSocket = FakeWS;

import { TelemetryClient } from "@/services/telemetry";
import { $aircraftStore, $trailStore, $historyStore, pushFrame } from "@/stores/aircraft.store";
import { $derived, EMPTY_DERIVED } from "@/stores/derived.store";
import { Cartesian3 } from "cesium";
import { $linkState, $commander, $gsReachable } from "@/stores/link.store";
import { $params, $paramsStale } from "@/stores/params.store";
import { $missionCurrent, $missionProgress, $missionReached, $missionItems, setMissionItems, $planRead, clearPlanRead, $vehicleMission, setVehicleMission, missionMatchesVehicle } from "@/stores/mission.store";
import { $statusTexts, clearStatus } from "@/stores/statustext.store";

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	FakeWS.instances = [];
	FakeWS.throwOnConstruct = false;
	$aircraftStore.set(null); $trailStore.set([]); $params.set({});
	$historyStore.set([]); $derived.set(EMPTY_DERIVED);
	$missionCurrent.set(null); $missionReached.set(null); $missionProgress.set(null);
	clearStatus(); clearPlanRead(); setVehicleMission(null); setMissionItems([]);
	client = new TelemetryClient("ws://test:8790");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

const ws = () => FakeWS.instances[FakeWS.instances.length - 1];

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
		// "connecting" is both a console dialling a daemon that is not running
		// and a healthy daemon with no vehicle; the empty state tells them apart.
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
	// On a bench or in HITL the autopilot restarts constantly — every restart,
	// every flash. Telemetry keeps flowing, so this is not a lost link, but PX4
	// reverts anything that was not saved: a cached param value can no longer be
	// vouched for, and showing it tells the operator an edit was applied when the
	// vehicle has dropped it.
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
	// The hub's premise is "join the WiFi, open the page", so several people do,
	// and the first to load held command until its socket dropped. A phone in a
	// pocket with the page open keeps answering gs's 5 s pings, so its socket
	// never drops and the pilot at the laptop could not get authority.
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
	// It sends SET_MESSAGE_INTERVAL, which changes what the vehicle transmits,
	// for every client, out of a finite link budget — so gs gates it on command
	// authority and may clamp the rate. Sent fire-and-forget, a refusal or a
	// clamp was invisible and the operator just saw nothing happen.
	it("carries an id so the outcome comes back", () => {
		client.connect(); ws().open();
		// Swallow the rejection: teardown fails every outstanding request, and
		// an unhandled one makes the whole suite exit non-zero while still
		// reporting every test as passed.
		client.setStream(375, 25).catch(() => {});
		const sent = ws().lastSent();
		// It rides the ordinary command path now, rather than the old
		// `{type:"stream"}` message gs never acked: that is what makes the id
		// worth carrying, because something actually answers under it.
		expect(sent.type).toBe("command");
		expect(sent.name).toBe("set_message_interval");
		expect(typeof sent.id).toBe("string");
		expect(sent.args).toMatchObject({ msgId: 375, hz: 25 });
	});

	it("surfaces a refusal from a console that does not hold command", async () => {
		client.connect(); ws().open();
		const p = client.setStream(375, 25);
		const id = ws().lastSent().id;
		ws().recv({ type: "ack", id, ok: false, result: -1, text: "not commander" });
		await expect(p).resolves.toMatchObject({ ok: false, text: "not commander" });
	});

	it("surfaces a rate clamped to the link budget", async () => {
		client.connect(); ws().open();
		const p = client.setStream(375, 50);
		const id = ws().lastSent().id;
		ws().recv({ type: "ack", id, ok: true, result: 0, text: "capped at 1.9 Hz" });
		await expect(p).resolves.toMatchObject({ ok: true, text: "capped at 1.9 Hz" });
	});
});

describe("a reconnect does not vouch for what it could not see", () => {
	it("marks the param cache unverified on reconnect, but not on first connect", () => {
		client.connect(); ws().open();
		ws().recv({ type: "params", items: [{ name: "FW_AIRSPD_TRIM", value: 15, ptype: 9, index: 1 }] });
		expect($paramsStale.get()).toBe(false);   // first connect vouches for itself

		ws().close();                              // the link drops
		vi.advanceTimersByTime(5000);              // backoff fires, socket reopens
		ws().open();
		// gs cannot report a reboot it did not witness, so the gap is the doubt.
		expect($paramsStale.get()).toBe(true);
		expect(Object.keys($params.get())).toHaveLength(1);  // values kept
	});

	it("leaves the operator's own mission draft alone across a reconnect", () => {
		// The plan is their work, not a read of the vehicle — losing it to a
		// WiFi blip would be worse than showing it.
		client.connect(); ws().open();
		setMissionItems([{ seq: 0, kind: "waypoint", lat: 37.4, lon: -122.1, alt: 80 }]);
		ws().close();
		vi.advanceTimersByTime(5000);
		ws().open();
		expect($missionItems.get()).toHaveLength(1);
	});
});

describe("asking the daemon what it decided (gs `status`)", () => {
	// A diagnostic for a person with a question during a day-in-the-life run,
	// not a store to poll: a 1 Hz poll of this is exactly the idle traffic a
	// telemetry radio has no room for.
	const reply = {
		type: "status", endpoint: "serial:/dev/ttyUSB0:57600",
		configuredEndpoint: "auto", linkBudgetBps: 3456, linkBudgetPinned: false,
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
			configuredEndpoint: "auto",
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
		// Count 0 from a READBACK is real information: the vehicle has no
		// mission. That is exactly what an unasked panel could not say.
		expect($planRead.get().mission).toBe(true);

		ws().close();
		vi.advanceTimersByTime(5000);
		ws().open();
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
	// A request left unsettled is not a failing test — it is a suite that passes
	// 349 tests and still exits non-zero, which is exactly how this went
	// unnoticed until one command checked the exit code instead of grepping the
	// count. `status` has no id on the wire, so it is not in `pending` and had
	// to be settled explicitly.
	it("rejects an in-flight status request when the link goes", async () => {
		client.connect(); ws().open();
		const p = client.status();
		ws().close();
		await expect(p).rejects.toThrow(/link closed/);
	});

	it("rejects an in-flight status request on disconnect, where no timer fires", async () => {
		client.connect(); ws().open();
		const p = client.status();
		client.disconnect();
		await expect(p).rejects.toThrow(/disconnected/);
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
		// Over a radio the handshake takes seconds, and the operator may keep
		// editing during it. Recording the draft as it stands when the ack lands
		// would claim the vehicle holds something it was never sent.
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
		ws().close();
		vi.advanceTimersByTime(5000);
		ws().open();
		expect($vehicleMission.get()).toBeNull();
	});
});

describe("a socket drop is a gap, and the gap must show", () => {
	// onopen was always careful about this edge — it invalidates the mission, the
	// param table and the plan panes — and deliberately left the trail and the
	// derived geometry to the stores. Both of those clear on a frame that says
	// `connected:false`, and a console<->gs socket drop produces no frames at
	// all. So the rising edge never fired on reconnect: the flown path chorded
	// straight from where the aircraft was when the WiFi died to where it had got
	// to when the WiFi came back (anything under TRAIL_JUMP_M joins rather than
	// splitting, by design), the sparklines spliced the two sides into one
	// continuous series, and AGL/wind/fence/target distance stayed on screen as
	// current for the whole outage without even being dimmed.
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

		ws().close();                       // no `connected:false` frame follows
		vi.advanceTimersByTime(5000);
		ws().open();
		ws().recv(frame({ t: 2 }));

		// The post-gap fix may seed a fresh path, but nothing from before the gap
		// survives to be chorded to.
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

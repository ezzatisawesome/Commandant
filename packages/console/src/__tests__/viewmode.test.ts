import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The hosted build must be read-only by construction. These tests force VIEW
// mode and assert the client transmits NOTHING, no matter what is called on it.
vi.mock("@/lib/envs", () => ({
	IS_VIEW: true,
	MODE: "view",
	default: { MAVLINK_WS_ENDPOINT: "ws://relay.test/watch", CESIUM_KEY: "", PROD: false },
}));

import { installWs, ws } from "./helpers/fakeWs";
import { TelemetryClient } from "@/services/telemetry";
import { $aircraftStore } from "@/stores/aircraft.store";
import { $commander } from "@/stores/link.store";

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	installWs();
	client = new TelemetryClient("ws://relay.test/watch");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

describe("view mode is read-only by construction", () => {
	it("sends nothing on connect — not even a claim", () => {
		client.connect();
		ws().open();
		expect(ws().sent).toEqual([]);
		expect($commander.get()).toBe(false);
	});

	it("every outbound method is suppressed", async () => {
		client.connect();
		ws().open();
		const attempts = [
			client.sendCommand("arm"),
			client.sendCommand("disarm"),
			client.sendCommand("takeoff", { alt: 50 }),
			client.setParam("NAV_RCL_ACT", 0, 6),
			client.pushMission([]),
			client.pushFence([]),
			client.pushRally([]),
			client.takeCommand(),
			// A stream rate change is a command now, so it settles like one.
			client.setStream(30, 10),
			client.commandPack(41, "on"),
		];
		client.refreshParams();
		client.pullMission();
		client.setCurrentMissionItem(2);
		expect(ws().sent).toEqual([]);
		// They must settle IMMEDIATELY: send() drops the frame in view mode, and a push awaiting an ack
		// that cannot come sat on a spinner for the 20 s mission timeout, then reported "timeout".
		const settled = await Promise.allSettled(attempts);
		expect(settled.every((s) => s.status === "rejected")).toBe(true);
		for (const s of settled) {
			if (s.status === "rejected") expect(String(s.reason)).toContain("read-only view");
		}
	});

	it("still receives and renders telemetry normally", () => {
		client.connect();
		ws().open();
		ws().recv({ type: "telemetry", t: 1, connected: true, linkState: "alive", lat: 37.4, lon: -122.1, alt: 90 });
		expect($aircraftStore.get()?.lat).toBe(37.4);
		expect(ws().sent).toEqual([]);
	});
});

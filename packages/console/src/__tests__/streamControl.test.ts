import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { ColdWS, installWs, ws } from "./helpers/fakeWs";
import { readSrc } from "./helpers/source";
import { TelemetryClient } from "@/services/telemetry";

// Fire-and-forget `{type:"stream"}` made a rate the autopilot refused look like one it took.

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	installWs(ColdWS);
	client = new TelemetryClient("ws://test:8790");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

describe("stream control goes out as a tracked command", () => {
	it("sends set_message_interval with an id, not a bare stream message", () => {
		client.connect(); ws().open();
		// Swallowed: teardown closes the socket, which fails every in-flight command.
		client.setStream(30, 10).catch(() => {});
		const sent = ws().lastSent();
		expect(sent.type).toBe("command");
		expect(sent.name).toBe("set_message_interval");
		expect(sent.args).toMatchObject({ msgId: 30, hz: 10 });
		// An id is what lets gs route the ack back to this console.
		expect(typeof sent.id).toBe("string");
		expect(sent.id.length).toBeGreaterThan(0);
	});

	// The refusal row is the case the whole change exists for.
	it.each([
		{ name: "resolves with the autopilot's result", msgId: 30, hz: 10, ok: true, result: 0, text: "accepted" },
		{ name: "reports a refusal as ok:false WITH the reason, rather than resolving silently", msgId: 375, hz: 50, ok: false, result: 3, text: "unsupported" },
	])("$name", async ({ msgId, hz, ok, result, text }) => {
		client.connect(); ws().open();
		const p = client.setStream(msgId, hz);
		const { id } = ws().lastSent();
		ws().recv({ type: "ack", id, ok, result, text });
		await expect(p).resolves.toMatchObject({ ok, text });
	});

	it("rejects on timeout and when there is no link", async () => {
		await expect(client.setStream(30, 10)).rejects.toThrow("not connected");
		client.connect(); ws().open();
		const p = client.setStream(30, 10);
		vi.advanceTimersByTime(5001);
		await expect(p).rejects.toThrow("timeout");
	});

	it("passes 0 through as the rate, leaving 'off' for gs to encode", () => {
		// The Hz -> microseconds mapping (0 -> -1) lives in gs's build_command alone.
		client.connect(); ws().open();
		client.setStream(147, 0).catch(() => {});
		expect(ws().lastSent().args).toMatchObject({ msgId: 147, hz: 0 });
	});
});

describe("the panel says what happened", () => {
	const PANEL = readSrc("components", "flight", "CommandsPanel.tsx");

	it("writes the outcome to the status log", () => {
		// A rate change is worth finding later, when the strip looks wrong.
		expect(PANEL).toContain("pushStatus(");
		// Severity carries the verdict: 6 is info, 4 is a warning.
		expect(PANEL).toMatch(/pushStatus\(ack\.ok \? 6 : 4/);
	});

	it("shows the result inline and awaits it before clearing busy", () => {
		expect(PANEL).toContain("await telemetryClient.setStream(");
		expect(PANEL).toContain("setStreamStatus({ ok: ack.ok, text });");
		expect(PANEL).toContain("finally");
	});

	it("reports the ack's own text rather than assuming success", () => {
		expect(PANEL).toContain('ack.text || (ack.ok ? "accepted" : "rejected")');
	});

	it("gates Apply on authority, now that the rate change is a command", () => {
		// gs rejects a non-commander's command; the gate also NAMES why the button is dead.
		expect(PANEL).toContain('linkState !== "alive" ? "no link to the vehicle"');
		expect(PANEL).toContain('commander === false ? "another console holds command"');
		expect(PANEL).toContain("disabled={streamBlocked !== null || streamBusy}");
	});
});

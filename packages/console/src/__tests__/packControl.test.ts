import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { ColdWS, installWs, ws } from "./helpers/fakeWs";
import { readSrc } from "./helpers/source";
import { TelemetryClient } from "@/services/telemetry";
import { packCommandBlocked, packResultText, packTiles, PACK_ACTIONS } from "@/lib/packs";

// Operators needed QGroundControl to turn a pack back on after a lockout; the console now sends it.

describe("what a pack's control may do", () => {
	it("names why it is dead: no link, another console, or no node id to address", () => {
		expect(packCommandBlocked("stale", true, 41)).toBe("no link to the vehicle");
		expect(packCommandBlocked("alive", false, 41)).toBe("another console holds command");
		expect(packCommandBlocked("alive", true, null)).toBe("gs has not said this pack's node id");
		// An older gs that never said who holds command is treated optimistically, as the stream control is.
		expect(packCommandBlocked("alive", null, 41)).toBeNull();
	});

	it("does not refuse 'on' while armed: turning a pack back on after a lockout is the recovery", () => {
		// No armed argument at all: PX4 refuses 'off' itself while armed, and the ack says why.
		expect(packCommandBlocked.length).toBe(3);
		expect(PACK_ACTIONS.map((a) => a.action)).toEqual(["on", "off", "clear"]);
		expect(PACK_ACTIONS[0].title).toContain("Allowed while armed");
	});

	it("addresses a pack by the node id gs reported", () => {
		const [p] = packTiles({ t: 0, connected: true, pack3Node: 42, pack3State: "lockout" });
		expect([p.pack, p.node]).toEqual([3, 42]);
		const [q] = packTiles({ t: 0, connected: true, pack3State: "active" });
		expect(q.node).toBeNull();
	});

	it.each([
		["keeps gs's own answer, which already names the pack", 2, "on" as const,
			"Pack 2 (node 41) on: accepted; it is now on", "Pack 2 (node 41) on: accepted; it is now on"],
		["names the pack on a refusal before it reached the pack", 2, "on" as const,
			"not commander", "Pack 2 on: not commander"],
		["says 'clear faults' for clear", 5, "clear" as const, "timeout", "Pack 5 clear faults: timeout"],
		["does not take pack 1's answer for pack 12's", 1, "off" as const,
			"Pack 12 (node 51) off: accepted; it is now off", "Pack 1 off: Pack 12 (node 51) off: accepted; it is now off"],
	])("%s", (_name, pack, action, text, line) => {
		expect(packResultText(pack, action, text)).toBe(line);
	});
});

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	installWs(ColdWS);
	client = new TelemetryClient("ws://test:8790");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

describe("a pack command goes out as a tracked command", () => {
	it("sends name 'pack' with the node and the action, under an id", () => {
		client.connect(); ws().open();
		client.commandPack(41, "clear").catch(() => {});
		const sent = ws().lastSent();
		expect(sent).toMatchObject({ type: "command", name: "pack", args: { node: 41, action: "clear" } });
		expect(typeof sent.id).toBe("string");
	});

	it("resolves with gs's words, including a refusal", async () => {
		client.connect(); ws().open();
		const p = client.commandPack(41, "off");
		const { id } = ws().lastSent();
		const text = "Pack 2 (node 41) off: the vehicle is armed and PX4 does not switch a pack off while armed; disarm first";
		ws().recv({ type: "ack", id, ok: false, result: 2, text });
		await expect(p).resolves.toMatchObject({ ok: false, text });
	});

	it("outwaits gs's 6 s wait for the pack before calling it a timeout", async () => {
		client.connect(); ws().open();
		const p = client.commandPack(41, "on");
		const { id } = ws().lastSent();
		vi.advanceTimersByTime(6500);       // a plain command would have timed out at 5 s
		ws().recv({ type: "ack", id, ok: true, result: 0, text: "Pack 2 (node 41) on: accepted; it is now on" });
		await expect(p).resolves.toMatchObject({ ok: true });
		const late = client.commandPack(41, "on");
		vi.advanceTimersByTime(9001);
		await expect(late).rejects.toThrow("timeout");
	});
});

describe("the control is where the packs are, and only in the cockpit", () => {
	const STRIP = readSrc("components", "flight", "TelemetryStrip.tsx");
	const CONTROL = readSrc("components", "flight", "PackControl.tsx");

	it("is never rendered in the read-only view", () => {
		expect(STRIP).toMatch(/packs\.map\(\(p\) => IS_VIEW \? \(\s*<Cell /);
		expect(STRIP).toContain("<PackControl key={p.pack} tile={p}>");
	});

	it("asks before turning a pack off, since that removes power", () => {
		expect(CONTROL).toContain('action === "off" ? setConfirming(true) : send(action)');
		expect(CONTROL).toContain("PACK_OFF_CONFIRM");
	});

	it("shows the result inline and writes it to the status log", () => {
		expect(CONTROL).toContain("setStatus({ ok: ack.ok, text });");
		expect(CONTROL).toMatch(/pushStatus\(ack\.ok \? 6 : 4/);
		expect(CONTROL).toContain("disabled={blocked !== null || busy !== null}");
	});
});

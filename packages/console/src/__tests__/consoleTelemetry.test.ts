import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { FakeWS, installWs, ws } from "./helpers/fakeWs";
import { TelemetryClient } from "@/services/telemetry";
import { $clientName, $commander } from "@/stores/link.store";

let client: TelemetryClient;
beforeEach(() => {
	vi.useFakeTimers();
	installWs(FakeWS);
	$clientName.set("");
	client = new TelemetryClient("ws://test:8790");
});
afterEach(() => { client.disconnect(); vi.useRealTimers(); });

const sentOfType = (type: string) => ws().sent.map((s) => JSON.parse(s)).filter((m) => m.type === type);

describe("the /console page's protocol additions", () => {
	it("claims with the console's name, and without one when unset", () => {
		$clientName.set("you@laptop");
		client.connect();
		ws().open();
		expect(sentOfType("claim")[0]).toMatchObject({ type: "claim", name: "you@laptop" });
		expect(sentOfType("claim")[0].force).toBeUndefined();
		client.disconnect();
		$clientName.set("");
		client.connect();
		ws().open();
		expect(sentOfType("claim")[0].name).toBeUndefined();
	});

	it("sends a built message under the caller's id and resolves with its ack", async () => {
		client.connect();
		ws().open();
		const p = client.sendWire({ type: "command", id: "abc", name: "arm", args: { force: false }, via: "script a.cmd run 1 line 2" });
		expect(ws().lastSent()).toEqual({ type: "command", id: "abc", name: "arm", args: { force: false }, via: "script a.cmd run 1 line 2" });
		// A cmd_log for the same request is not its answer.
		ws().recv({ type: "cmd_log", cmd: "abc", phase: "sent", t: 1 });
		ws().recv({ type: "ack", id: "abc", ok: true, result: 0, text: "accepted" });
		await expect(p).resolves.toEqual({ ok: true, text: "accepted", result: 0 });
		const q = client.sendWire({ type: "command_raw", id: "r1", command: 192, params: [0, 0, 0, 0, 0, 0, 0] });
		ws().recv({ type: "ack", id: "r1", ok: false, result: -1, text: "not commander" });
		await expect(q).resolves.toMatchObject({ ok: false });
		expect($commander.get()).toBe(false);
		const s = client.sendWire({ type: "param_set", id: "p1", name: "X", value: 1 });
		ws().recv({ type: "param_ack", id: "p1", name: "X", value: 1, ok: true, text: "set" });
		await expect(s).resolves.toEqual({ ok: true, text: "set" });
		const m = client.sendWire({ type: "mission_set_current", id: "m1", seq: 3 });
		ws().recv({ type: "mission_current_ack", id: "m1", ok: true, result: 0, text: "asked for waypoint 3" });
		await expect(m).resolves.toEqual({ ok: true, text: "asked for waypoint 3" });
		await expect(client.sendWire({ type: "bogus", id: "x" })).rejects.toThrow(/cannot send/);
	});

	it("lists, reads and saves scripts; a refusal comes back as script_ack", async () => {
		client.connect();
		ws().open();
		const l = client.listScripts();
		const id = ws().lastSent().id;
		expect(ws().lastSent()).toEqual({ type: "scripts_list", id });
		ws().recv({ type: "scripts", id, items: [{ name: "a.cmd", lines: 3 }] });
		await expect(l).resolves.toMatchObject({ ok: true, items: [{ name: "a.cmd", lines: 3 }] });
		const g = client.getScript("a.cmd");
		ws().recv({ type: "script", id: ws().lastSent().id, name: "a.cmd", text: "arm\n" });
		await expect(g).resolves.toMatchObject({ ok: true, body: "arm\n" });
		const s = client.saveScript("b.cmd", "land\n");
		expect(ws().lastSent()).toMatchObject({ type: "script_save", name: "b.cmd", text: "land\n" });
		ws().recv({ type: "script_ack", id: ws().lastSent().id, ok: false, text: "no scripts folder" });
		await expect(s).resolves.toEqual({ ok: false, text: "no scripts folder" });
	});

	it("hands every non-telemetry message to listeners, and warns on none of the new types", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		client.connect();
		ws().open();
		const heard: string[] = [];
		const off = client.onMessage((m) => heard.push(m.type));
		ws().recv({ type: "telemetry", t: 1, connected: true });
		ws().recv({ type: "cmd_log", cmd: "a", phase: "sent" });
		ws().recv({ type: "cmd_history", items: [] });
		ws().recv({ type: "scripts", items: [] });
		ws().recv({ type: "statustext", severity: 6, text: "hi", t: 1 });
		off();
		ws().recv({ type: "statustext", severity: 6, text: "again", t: 1 });
		expect(heard).toEqual(["cmd_log", "cmd_history", "scripts", "statustext"]);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});
});

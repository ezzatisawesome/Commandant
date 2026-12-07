import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The session with a fake gs: every message it sends is recorded; replies and cmd_logs are pushed by hand.
type Msg = { type: string } & Record<string, unknown>;
const fake = vi.hoisted(() => {
	const listeners = new Set<(m: Msg) => void>();
	return {
		listeners,
		sent: [] as Msg[],
		replies: new Map<string, (r: { ok: boolean; text: string }) => void>(),
		claim: { ok: true, text: "" } as { ok: boolean; text: string },
		script: "",
		push(m: Msg) { for (const fn of [...listeners]) fn(m); },
	};
});

vi.mock("@/link/telemetry", () => ({
	telemetryClient: {
		onMessage: (fn: (m: Msg) => void) => { fake.listeners.add(fn); return () => fake.listeners.delete(fn); },
		connect: () => {},
		disconnect: () => {},
		sendWire: (msg: Msg & { id: string }) => {
			fake.sent.push(msg);
			return new Promise((resolve) => fake.replies.set(msg.id, resolve));
		},
		listScripts: () => Promise.resolve({ ok: true, text: "", items: [] }),
		getScript: () => Promise.resolve({ ok: true, text: "", body: fake.script }),
		claimIfFree: () => Promise.resolve(true),
		takeCommandReply: () => Promise.resolve(fake.claim),
	},
}));

import { CONFIRM_TTL_MS, cancelConfirm, inFlightNow, startConsoleSession, startScript, submit, takeCommand, vehicleContext } from "@/commands/consoleSession";
import { $aircraftStore } from "@/link/aircraft.store";
import { $commander, $gsReachable, loseCommand } from "@/link/link.store";
import { $tokenRequired } from "@/link/token.store";
import { $cmdLogs, $localLines, $promptConfirm, $run, readHistory } from "@/commands/console.store";
import { SENT_EXPIRY_MS } from "@/commands/lines";
import type { TelemetryFrame } from "@/types/app";

const flush = () => new Promise((r) => setTimeout(r, 0));
const lastLocal = () => $localLines.get()[$localLines.get().length - 1]?.text ?? "";
const frame = (f: Partial<TelemetryFrame>) => $aircraftStore.set(f as TelemetryFrame);

let stop: () => void;
beforeEach(() => {
	fake.sent.length = 0;
	fake.replies.clear();
	$cmdLogs.set([]);
	$localLines.set([]);
	$commander.set(true);
	$gsReachable.set(true);
	frame({ armed: true, landedState: "in_air", mode: "AUTO.LOITER" });
	stop = startConsoleSession();
});
afterEach(async () => {
	stop();
	vi.useRealTimers();
	// Answer whatever is still out, so no MAV_CMD stays held into the next test.
	for (const r of fake.replies.values()) r({ ok: false, text: "test over" });
	await flush();
});

describe("one command per MAV_CMD in flight", () => {
	it("holds a MAV_CMD from the moment it is sent, before gs echoes `sent`", async () => {
		submit("mode rtl");
		expect(fake.sent).toHaveLength(1);
		submit("hold");                      // also DO_SET_MODE (176): gs has not logged the first yet
		expect(fake.sent).toHaveLength(1);
		expect(lastLocal()).toMatch(/MAV_CMD 176 is still waiting/);
		// gs logs it, PX4 answers: the MAV_CMD is free again.
		const id = fake.sent[0].id as string;
		fake.push({ type: "cmd_log", cmd: id, phase: "sent", mavCmd: 176, t: 1 });
		fake.replies.get(id)!({ ok: true, text: "accepted" });
		fake.push({ type: "cmd_log", cmd: id, phase: "final", ok: true, t: 2 });
		await flush();
		submit("hold");
		expect(fake.sent).toHaveLength(2);
	});

	it("frees it when the send fails without gs logging it", async () => {
		submit("mode rtl");
		fake.replies.get(fake.sent[0].id as string)!({ ok: false, text: "timeout" });
		await flush();
		submit("mode loiter");
		expect(fake.sent).toHaveLength(2);
	});
});

describe("the prompt's confirmation", () => {
	it("expires after 30 s and says so", () => {
		vi.useFakeTimers();
		submit("disarm");
		expect($promptConfirm.get()?.word).toBe("DISARM");
		vi.advanceTimersByTime(CONFIRM_TTL_MS);
		expect($promptConfirm.get()).toBeNull();
		expect(lastLocal()).toMatch(/Confirmation expired after 30 s: disarm not sent/);
		submit("DISARM");                    // too late: nothing is waiting for it
		expect(fake.sent).toHaveLength(0);
	});

	it("asks again when the vehicle changed what the command needs", () => {
		frame({ armed: true, landedState: "on_ground" });
		submit("disarm");
		expect($promptConfirm.get()?.title).toBe("disarm");
		frame({ armed: true, landedState: "in_air" });
		submit("DISARM");
		expect(fake.sent).toHaveLength(0);
		expect($promptConfirm.get()?.title).toMatch(/airborne/);
		submit("DISARM");
		expect(fake.sent).toHaveLength(1);
	});

	it("needs the mode's name for a stick mode", () => {
		submit("mode posctl");
		expect($promptConfirm.get()?.word).toBe("POSCTL");
		submit("POSCTL");
		expect(fake.sent[0]).toMatchObject({ name: "set_mode", args: { main: 3, sub: 0 } });
	});
});

describe("a running script aborts when command is lost", () => {
	async function running() {
		fake.script = "mode rtl\nwait 60s\n";
		await startScript("a.cmd", true);
		expect($run.get()?.state).toBe("running");
	}

	it("when another console takes command, with the commander message's text", async () => {
		await running();
		// telemetry.ts: the reason first, then $commander, then the listeners hear the message.
		loseCommand(false, "ops@pi took command");
		fake.push({ type: "commander", held: false, text: "ops@pi took command" });
		expect($run.get()?.state).toBe("aborted");
		expect($run.get()?.note).toBe("command authority lost: ops@pi took command");
	});

	it("when the link to gs drops", async () => {
		await running();
		$gsReachable.set(false);
		loseCommand(null, "lost the link to gs");
		expect($run.get()?.state).toBe("aborted");
		expect($run.get()?.note).toBe("lost the link to gs");
	});

	it("when authority becomes unknown", async () => {
		await running();
		loseCommand(null, "lost the link to gs");
		expect($run.get()?.state).toBe("aborted");
		expect($run.get()?.note).toMatch(/lost the link to gs/);
	});
});

describe("Take command", () => {
	it("prints why a claim was refused", async () => {
		fake.claim = { ok: false, text: "needs the hub token" };
		$tokenRequired.set(true);
		expect(await takeCommand()).toBe(false);
		expect(lastLocal()).toMatch(/command needs the hub token/);
		$tokenRequired.set(false);
		fake.claim = { ok: false, text: "busy" };
		await takeCommand();
		expect(lastLocal()).toBe("Take command refused: busy");
		fake.claim = { ok: true, text: "" };
	});
});

describe("cmd_history on connect", () => {
	it("merges with a cmd_log heard just before it", () => {
		fake.push({ type: "cmd_log", cmd: "live", phase: "sent", mavCmd: 400, t: 50 });
		fake.push({ type: "cmd_history", items: [{ cmd: "old", phase: "sent", mavCmd: 176, t: 10 }, { cmd: "old", phase: "final", ok: true, t: 20 }] });
		expect($cmdLogs.get().map((c) => c.cmd)).toEqual(["old", "old", "live"]);
	});
});

describe("a lost final cannot hold a MAV_CMD (review finding 1)", () => {
	it("after a reconnect, cmd_history replaces a `sent` it does not carry, and disarm goes", async () => {
		const now = Date.now();
		fake.push({ type: "cmd_log", cmd: "old-1", phase: "sent", mavCmd: 400, params: [0], t: now - 1000 });
		expect(inFlightNow().get(400)).toBe("old-1");
		$gsReachable.set(false);                 // gs restarted
		$gsReachable.set(true);
		fake.push({ type: "cmd_history", items: [] });
		expect(inFlightNow().has(400)).toBe(false);
		submit("disarm");
		submit("DISARM");
		expect(fake.sent.some((m) => m.name === "disarm")).toBe(true);
	});

	it("a `sent` heard on this socket with no final stops counting after SENT_EXPIRY_MS", () => {
		const now = Date.now();
		fake.push({ type: "cmd_log", cmd: "stale", phase: "sent", mavCmd: 400, params: [0], t: now - SENT_EXPIRY_MS - 1 });
		fake.push({ type: "cmd_history", items: [] });
		expect(inFlightNow().has(400)).toBe(false);
		fake.push({ type: "cmd_log", cmd: "fresh", phase: "sent", mavCmd: 400, params: [0], t: now });
		expect(inFlightNow().get(400)).toBe("fresh");
	});
});

describe("scripts re-decide danger at send time (review findings 2, 3)", () => {
	it("a disarm that waited for a busy arm asks for DISARM once the arm completed", async () => {
		frame({ armed: false, landedState: "on_ground", mode: "AUTO.LOITER" });
		fake.script = "disarm\n";
		fake.push({ type: "cmd_log", cmd: "arm-1", phase: "sent", mavCmd: 400, params: [1], t: Date.now() });
		await startScript("x.cmd", true);
		await flush();
		expect($run.get()?.state).toBe("running");
		frame({ armed: true, landedState: "in_air", mode: "AUTO.TAKEOFF" });
		fake.push({ type: "cmd_log", cmd: "arm-1", phase: "final", ok: true, result: 0, t: Date.now() });
		await flush();
		expect(fake.sent).toHaveLength(0);
		expect($run.get()?.state).toBe("confirm");
		expect($run.get()?.confirm?.word).toBe("DISARM");
	});

	it("a script's confirmation lapses after 30 s, says so in Commands, and the word no longer sends", async () => {
		vi.useFakeTimers();
		frame({ armed: false, landedState: "on_ground", mode: "AUTO.LOITER" });
		fake.script = "arm\n";
		await startScript("y.cmd", true);
		expect($run.get()?.state).toBe("confirm");
		await vi.advanceTimersByTimeAsync(CONFIRM_TTL_MS);
		expect($run.get()?.state).toBe("stopped");
		expect($localLines.get().some((l) => /confirmation \(ARM\) expired after 30 s/.test(l.text))).toBe(true);
		submit("ARM");                       // now an ordinary `arm`: it asks afresh, nothing goes
		expect(fake.sent).toHaveLength(0);
		expect($promptConfirm.get()?.word).toBe("ARM");
	});
});

describe("the prompt's history never holds a confirmation (review finding 4)", () => {
	it("keeps parsed commands, not confirm words or lines that do not parse", () => {
		globalThis.localStorage?.removeItem("cmdt:console:history");
		submit("ARM");                       // a stray word: parses as arm, asks ARM
		submit("nonsense verb");             // answers (cancels) the question
		submit("DISARM");                    // stray, nothing waiting
		submit("blorp");                     // does not parse
		submit("mode loiter");
		const h = readHistory();
		expect(h).not.toContain("ARM");
		expect(h).not.toContain("DISARM");
		expect(h).not.toContain("blorp");
		expect(h).toContain("mode loiter");
	});
});

describe("a command typed while a script waits at its confirmation (review finding 5)", () => {
	it("aborts the script, says so, and is handled as usual", async () => {
		frame({ armed: false, landedState: "on_ground", mode: "AUTO.LOITER" });
		fake.script = "arm\n";
		await startScript("z.cmd", true);
		expect($run.get()?.state).toBe("confirm");
		submit("mode loiter");
		expect($run.get()?.state).toBe("aborted");
		expect($localLines.get().some((l) => /typed while script run \d+ waited at line 1: the script is aborted/.test(l.text))).toBe(true);
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]).toMatchObject({ name: "set_mode" });
		expect(fake.sent.some((m) => m.name === "arm")).toBe(false);
	});

	it("a dangerous command typed instead asks its own confirmation", async () => {
		frame({ armed: true, landedState: "in_air", mode: "AUTO.LOITER" });
		fake.script = "mode posctl\n";
		await startScript("w.cmd", true);
		expect($run.get()?.confirm?.word).toBe("POSCTL");
		submit("disarm");
		expect($run.get()?.state).toBe("aborted");
		expect($promptConfirm.get()?.word).toBe("DISARM");
		expect(fake.sent).toHaveLength(0);
	});

	it("a typo or a wrong word does not abort it", async () => {
		frame({ armed: false, landedState: "on_ground", mode: "AUTO.LOITER" });
		fake.script = "arm\n";
		await startScript("v.cmd", true);
		submit("blorp");
		submit("DISARM");
		expect($run.get()?.state).toBe("confirm");
		expect(lastLocal()).toMatch(/still waits at line 1/);
	});
});

describe("armed unknown (review finding 6)", () => {
	it("is not disarmed: disarm with no telemetry asks for DISARM", () => {
		$aircraftStore.set(null as unknown as TelemetryFrame);
		expect(vehicleContext().armed).toBeUndefined();
		submit("disarm");
		expect($promptConfirm.get()?.word).toBe("DISARM");
		expect(fake.sent).toHaveLength(0);
	});
});

describe("the inline confirmation: Enter, Esc, or typing on", () => {
	beforeEach(() => {
		frame({ armed: false, landedState: "on_ground", mpptNodes: [124, 125], packNodes: [43, 44] });
	});

	it("an everyday one goes on Enter with the prompt empty", () => {
		submit("mppt a off");
		expect($promptConfirm.get()).toMatchObject({ level: "enter", word: "OFF", title: "MPPT A (node 124) output off" });
		expect(fake.sent).toHaveLength(0);
		submit("");
		expect(fake.sent[0]).toMatchObject({ name: "mppt", args: { node: 124, field: "output", value: 0 } });
		expect($promptConfirm.get()).toBeNull();
	});

	it("Esc cancels it", () => {
		submit("mppt a off");
		cancelConfirm();
		expect($promptConfirm.get()).toBeNull();
		submit("");
		expect(fake.sent).toHaveLength(0);
	});

	it("typing the next command cancels it, says so, and runs the new line as usual", () => {
		submit("mppt a off");
		submit("mppt b mode track");
		expect($localLines.get().some((l) => l.text === "Cancelled the pending mppt a off: nothing sent")).toBe(true);
		expect(fake.sent).toHaveLength(0);
		expect($promptConfirm.get()).toMatchObject({ text: "mppt b mode track", level: "enter", word: "SET" });
		submit("");
		expect(fake.sent[0]).toMatchObject({ args: { node: 125, field: "algorithm", value: 3 } });
	});

	it("a dangerous one keeps its word: an empty Enter does nothing, the word sends it", () => {
		submit("arm");
		expect($promptConfirm.get()).toMatchObject({ level: "word", word: "ARM" });
		submit("");
		expect(fake.sent).toHaveLength(0);
		expect($promptConfirm.get()?.word).toBe("ARM");
		submit("ARM");
		expect(fake.sent[0]).toMatchObject({ name: "arm" });
	});

	it("the echo names the device", async () => {
		submit("pack 5 on");
		const id = fake.sent[0].id as string;
		const { $mine } = await import("@/commands/console.store");
		expect($mine.get()[id]).toBe("pack 5 on · pack 5 (node 44)");
	});
});

describe("mppt a on through the session: the limit, then the output", () => {
	it("sends vout_set = the board's UAVCAN_MPPT_VMAX, waits for its final, then output on, and says both", async () => {
		const { $params } = await import("@/params/params.store");
		$params.set({ UAVCAN_MPPT_VMAX: { name: "UAVCAN_MPPT_VMAX", value: 25.2, ptype: 9, index: 0 } });
		frame({ armed: false, landedState: "on_ground", mpptNodes: [124, 125] });
		submit("mppt a on");
		expect($promptConfirm.get()).toBeNull();
		await flush();
		expect(fake.sent).toHaveLength(1);
		expect(fake.sent[0]).toMatchObject({ name: "mppt", args: { node: 124, field: "vout_set", value: 25.2 } });
		const a = fake.sent[0].id as string;
		fake.push({ type: "cmd_log", cmd: a, phase: "sent", mavCmd: 31010, params: [124, 2, 25.2, 0, 0, 0, 0], t: 1 });
		fake.replies.get(a)!({ ok: true, text: "confirmed" });
		fake.push({ type: "cmd_log", cmd: a, phase: "final", ok: true, result: 0, text: "confirmed", t: 2 });
		await flush(); await flush();
		expect(fake.sent).toHaveLength(2);
		expect(fake.sent[1]).toMatchObject({ args: { node: 124, field: "output", value: 1 } });
		const b = fake.sent[1].id as string;
		fake.push({ type: "cmd_log", cmd: b, phase: "sent", mavCmd: 31010, params: [124, 1, 1, 0, 0, 0, 0], t: 3 });
		fake.replies.get(b)!({ ok: true, text: "confirmed" });
		fake.push({ type: "cmd_log", cmd: b, phase: "final", ok: true, result: 0, text: "confirmed", t: 4 });
		await flush(); await flush();
		expect(lastLocal()).toBe("MPPT A (node 124) on: limit 25.2 V ✓ → output on ✓");
		$params.set({});
	});
});

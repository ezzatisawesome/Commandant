import { describe, it, expect, beforeEach } from "vitest";

import { ScriptRunner, FINAL_TIMEOUT_MS, ACK_FALLBACK_MS, CONFIRM_TTL_MS, type RunSnapshot, type RunnerTransport } from "@/lib/console/runner";
import { toWire, type Action, type ParseContext } from "@/lib/console/parse";

// A fake transport: a hand-driven clock, a record of every send, and the vehicle state as plain fields.
class Fake implements RunnerTransport {
	sent: { action: Action; id: string; via: string; wire: unknown }[] = [];
	ctx: ParseContext = { armed: false, landedState: "on_ground" };
	modeNow: string | null = "AUTO.LOITER";
	alt: number | null = 0;
	busy = new Set<number>();
	untracked: { ok: boolean; text: string } = { ok: true, text: "done" };
	ack: { ok: boolean; text: string } | null = null;   // null: the ack never comes
	reject: string | null = null;
	now = 0;
	timers: { at: number; fn: () => void; id: number }[] = [];
	private n = 0;
	execute(action: Action, id: string, via: string) {
		this.sent.push({ action, id, via, wire: toWire(action, id, via) });
		if (this.reject) return Promise.reject(new Error(this.reject));
		if (action.kind === "command" || action.kind === "raw" || action.kind === "param_set") {
			return this.ack ? Promise.resolve(this.ack) : new Promise<{ ok: boolean; text: string }>(() => {});
		}
		return Promise.resolve(this.untracked);
	}
	context() { return this.ctx; }
	mode() { return this.modeNow; }
	altAboveHome() { return this.alt; }
	inFlightMavCmds() { return this.busy; }
	newId() { return `id${++this.n}`; }
	setTimer(fn: () => void, ms: number) { const id = ++this.n; this.timers.push({ at: this.now + ms, fn, id }); return id; }
	clearTimer(h: unknown) { this.timers = this.timers.filter((t) => t.id !== h); }
	clock() { return this.wall ?? this.now; }
	wall: number | null = null;   // set to move the wall clock without firing timers (a backgrounded tab)
	advance(ms: number) {
		const end = this.now + ms;
		for (;;) {
			const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			this.timers = this.timers.filter((t) => t !== due);
			this.now = due.at;
			due.fn();
		}
		this.now = end;
	}
	last() { return this.sent[this.sent.length - 1]; }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

let t: Fake;
let snaps: RunSnapshot[];
let r: ScriptRunner;
const snap = () => snaps[snaps.length - 1];
const final = (ok = true, text = "accepted") => r.onCmdLog({ cmd: t.last().id, phase: "final", ok, text });

beforeEach(() => {
	t = new Fake();
	snaps = [];
	r = new ScriptRunner(t, (s) => snaps.push(s));
});

describe("script runner", () => {
	it("runs one line at a time, each waiting for its final cmd_log, tagged with via", async () => {
		r.load("trim.cmd", "# trim check\nparam set FW_AIRSPD_TRIM 11.5\nstream VFR_HUD 10\n", 4);
		r.run();
		expect(t.sent).toHaveLength(1);
		expect(t.last().wire).toMatchObject({ type: "param_set", name: "FW_AIRSPD_TRIM", value: 11.5, via: "script trim.cmd run 4 line 2" });
		// An interim or another console's log does not move it on.
		r.onCmdLog({ cmd: t.last().id, phase: "interim", ok: true });
		r.onCmdLog({ cmd: "someone-else", phase: "final", ok: true });
		expect(t.sent).toHaveLength(1);
		final();
		expect(t.sent).toHaveLength(2);
		expect(t.last().via).toBe("script trim.cmd run 4 line 3");
		expect(snap().lineStates[2]).toBe("done");
		expect(snap().current).toBe(3);
		final();
		expect(snap().state).toBe("done");
		await flush();
	});

	it("stops on the first ok:false, and on a refusal", () => {
		r.load("a.cmd", "land\nrtl\n", 1);
		r.run();
		final(false, "denied");
		expect(snap().state).toBe("stopped");
		expect(snap().note).toBe("line 1 (land): denied");
		expect(snap().lineStates[1]).toBe("failed");
		expect(snap().lineStates[2]).toBe("pending");
		expect(t.sent).toHaveLength(1);

		r.load("a.cmd", "land\nrtl\n", 2);
		r.run();
		r.onCmdLog({ cmd: t.last().id, phase: "refused", text: "not commander" });
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/not commander/);
	});

	it("stops on a timeout when no final ever comes", () => {
		r.load("a.cmd", "takeoff 30\nrtl\n", 1);
		r.run();
		t.advance(FINAL_TIMEOUT_MS - 1);
		expect(snap().state).toBe("running");
		t.advance(1);
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/no final answer/);
	});

	it("takes the requester's ack when an older gs sends no cmd_log", async () => {
		t.ack = { ok: true, text: "accepted" };
		r.load("a.cmd", "land\n", 1);
		r.run();
		await flush();
		t.advance(ACK_FALLBACK_MS);
		expect(snap().state).toBe("done");
	});

	it("stops when a line never leaves (not connected) and on a bad line", async () => {
		t.reject = "not connected";
		r.load("a.cmd", "land\n", 1);
		r.run();
		await flush();
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/not connected/);

		t.reject = null;
		r.load("b.cmd", "land\nfrobnicate\nrtl\n", 1);
		r.run();
		final();
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/line 2 .*unknown verb/);
		expect(t.sent.filter((s) => s.action.kind === "command" && s.action.name === "rtl")).toHaveLength(0);
	});

	it("aborts when command authority is lost", () => {
		r.load("a.cmd", "land\nrtl\n", 1);
		r.run();
		r.onCommander(false, "another console took command");
		expect(snap().state).toBe("aborted");
		expect(snap().note).toMatch(/command authority lost/);
		final();          // a late final changes nothing
		expect(t.sent).toHaveLength(1);
		expect(snap().state).toBe("aborted");
	});

	it("never sends while a command with the same MAV_CMD is in flight", () => {
		t.busy = new Set([176]);
		r.load("a.cmd", "mode loiter\n", 1);
		r.run();
		expect(t.sent).toHaveLength(0);
		expect(snap().note).toMatch(/MAV_CMD 176/);
		r.onCmdLog({ cmd: "other", phase: "final", ok: true });   // still busy
		expect(t.sent).toHaveLength(0);
		t.busy = new Set();
		r.onCmdLog({ cmd: "other", phase: "final", ok: true });
		expect(t.sent).toHaveLength(1);
		final();
		expect(snap().state).toBe("done");
	});

	it("waits for a confirmation word on a dangerous line, even in a script", () => {
		r.load("a.cmd", "arm\nmode mission\n", 1);
		r.run();
		expect(t.sent).toHaveLength(0);
		expect(snap().state).toBe("confirm");
		expect(snap().confirm).toMatchObject({ word: "ARM", line: 1, code: "arm" });
		expect(snap().lineStates[1]).toBe("confirm");
		expect(r.confirmWord("arm")).toBe(false);        // the word exactly as shown
		expect(t.sent).toHaveLength(0);
		expect(r.confirmWord("ARM")).toBe(true);
		expect(t.last().wire).toMatchObject({ name: "arm", via: "script a.cmd run 1 line 1" });
		final();
		expect(t.last().wire).toMatchObject({ name: "set_mode" });
	});

	it("abort at a confirmation sends nothing", () => {
		r.load("a.cmd", "pack 41 off\n", 1);
		r.run();
		expect(snap().confirm?.word).toBe("OFF");
		r.abort("Esc");
		expect(snap().state).toBe("aborted");
		expect(t.sent).toHaveLength(0);
	});

	it("waits: time, mode from telemetry, altitude, and a wait timeout", () => {
		r.load("a.cmd", "wait 2s\nwait mode RTL 10s\nwait alt>55\n", 1);
		r.run();
		t.advance(1999);
		expect(snap().current).toBe(1);
		t.advance(1);
		expect(snap().current).toBe(2);
		t.modeNow = "AUTO.RTL";
		r.onTelemetry();
		expect(snap().current).toBe(3);
		t.alt = 56;
		r.onTelemetry();
		expect(snap().state).toBe("done");

		t.modeNow = "AUTO.LOITER";
		r.load("b.cmd", "wait mode LAND 5s\n", 2);
		r.run();
		t.advance(5000);
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/timeout after 5s/);
	});

	it("a wait already met passes at once", () => {
		r.load("a.cmd", "wait mode HOLD 30s\n", 1);
		r.run();
		expect(snap().state).toBe("done");
	});

	it("steps one line at a time", async () => {
		t.untracked = { ok: true, text: "mission: 3 items" };
		r.load("a.cmd", "mission pull\nland\n", 1);
		r.step();
		await flush();
		expect(snap().state).toBe("paused");
		expect(snap().lineStates[1]).toBe("done");
		expect(t.sent).toHaveLength(1);
		r.step();
		expect(t.sent).toHaveLength(2);
		final();
		expect(snap().state).toBe("done");
	});

	it("untracked lines (mission, faults) finish on their own answer", async () => {
		t.untracked = { ok: false, text: "fault injection is off" };
		r.load("a.cmd", "fault gps loss 30s\nland\n", 1);
		r.run();
		await flush();
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/injection is off/);
		expect(t.sent[0].wire).toMatchObject({ type: "fault_inject" });
	});

	it("refuses `run` and dry runs inside a script", () => {
		r.load("a.cmd", "run b.cmd\n", 1);
		r.run();
		expect(snap().state).toBe("stopped");
		r.load("a.cmd", "? land\n", 1);
		r.run();
		expect(snap().note).toMatch(/dry run/);
	});

	it("re-decides a busy line's danger when it finally goes: a disarm parsed while disarmed asks once an arm completed", () => {
		t.busy = new Set([400]);                       // an arm is in flight
		r.load("a.cmd", "disarm\n", 1);
		r.run();
		expect(snap().state).toBe("running");
		expect(t.sent).toHaveLength(0);
		t.ctx = { armed: true, landedState: "in_air" }; // the arm completed
		t.busy = new Set();
		r.onCmdLog({ cmd: "arm-1", phase: "final", ok: true });
		expect(t.sent).toHaveLength(0);
		expect(snap().state).toBe("confirm");
		expect(snap().confirm?.word).toBe("DISARM");
		expect(r.confirmWord("DISARM")).toBe(true);
		expect(t.last().wire).toMatchObject({ name: "disarm" });
	});

	it("asks again when a confirmed line's question changed before it went", () => {
		t.ctx = { armed: true, landedState: "on_ground" };
		r.load("a.cmd", "disarm\n", 1);
		r.run();
		expect(snap().confirm?.title).toBe("disarm");
		t.busy = new Set([400]);                       // confirmed, but its MAV_CMD is busy
		expect(r.confirmWord("DISARM")).toBe(true);
		expect(t.sent).toHaveLength(0);
		t.ctx = { armed: true, landedState: "in_air" }; // now it may be airborne: a different question
		t.busy = new Set();
		r.onTelemetry();
		expect(t.sent).toHaveLength(0);
		expect(snap().state).toBe("confirm");
		expect(snap().confirm?.title).toMatch(/airborne/);
		expect(snap().note).toMatch(/vehicle changed/);
		expect(r.confirmWord("DISARM")).toBe(true);
		expect(t.sent).toHaveLength(1);
	});

	it("a confirmed line whose question did not change goes after the busy wait without asking again", () => {
		r.load("a.cmd", "arm\n", 1);
		r.run();
		t.busy = new Set([400]);
		expect(r.confirmWord("ARM")).toBe(true);
		expect(t.sent).toHaveLength(0);
		t.busy = new Set();
		r.onTelemetry();
		expect(t.last().wire).toMatchObject({ name: "arm" });
	});

	it("a script's confirmation lapses after CONFIRM_TTL_MS and the run stops, sending nothing", () => {
		r.load("a.cmd", "arm\n", 1);
		r.run();
		t.advance(CONFIRM_TTL_MS - 1);
		expect(snap().state).toBe("confirm");
		t.advance(1);
		expect(snap().state).toBe("stopped");
		expect(snap().note).toMatch(/confirmation \(ARM\) expired after 30 s/);
		expect(r.confirmWord("ARM")).toBe(false);
		expect(t.sent).toHaveLength(0);
	});

	it("a late word is refused by the wall clock even if the lapse timer was delayed", () => {
		r.load("a.cmd", "arm\n", 1);
		r.run();
		t.wall = t.now + CONFIRM_TTL_MS;               // the tab slept: the timer has not fired yet
		expect(r.confirmWord("ARM")).toBe(false);
		expect(snap().state).toBe("stopped");
		expect(t.sent).toHaveLength(0);
	});
});

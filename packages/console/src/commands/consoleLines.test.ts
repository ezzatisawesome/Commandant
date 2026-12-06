import { describe, it, expect } from "vitest";

import { ALL_KINDS, clock, commandLines, inFlight, passesFilter, passesKinds, readKinds, toggleKind, practiceLines, readCmdLog, statusLine, MARK, SENT_EXPIRY_MS, type CmdLog } from "@/commands/lines";
import { FINAL_TIMEOUT_MS } from "@/commands/runner";
import { splitScript } from "@/commands/script";
import { $cmdLogs, addCmdLog, cmdSocketOpened, pastRunsSummary, setCmdHistory } from "@/commands/console.store";
import { EMPTY_PLAN, type PracticeState } from "@/ops/ops";

const T = new Date(2026, 11, 5, 14, 2, 19, 880).getTime();

describe("cmd_log to Commands lines", () => {
	const logs: CmdLog[] = [
		{ cmd: "c42", phase: "sent", by: "ops@pi", via: null, asked: "command set_mode", mavCmd: 176, params: [1, 4, 3, 0, 0, 0, 0], t: T },
		{ cmd: "c42", phase: "interim", ok: true, result: 0, text: "accepted; waiting for AUTO.LOITER", t: T + 161 },
		{ cmd: "c42", phase: "final", ok: true, result: 0, text: "mode now AUTO.LOITER", t: T + 1353 },
		{ cmd: "c43", phase: "sent", by: "you@laptop", asked: "command takeoff", mavCmd: 22, t: T + 2000 },
		{ cmd: "c43", phase: "resent", try: 2, t: T + 3000 },
		{ cmd: "c43", phase: "final", ok: false, result: -1, text: "timeout", t: T + 5000 },
		{ cmd: "p17", phase: "sent", by: "you@laptop", via: "script trim.cmd run 4 line 2", asked: "param_set", name: "FW_AIRSPD_TRIM", value: 11.5, t: T + 6000 },
		{ cmd: "c44", phase: "refused", by: "ops@pi", asked: "command arm", text: "not commander", t: T + 7000 },
	];
	const lines = commandLines(logs, { mine: { c43: "takeoff 30" } });
	it("calls this console's own unnamed commands \"you\", not its address", () => {
		const own = commandLines([{ cmd: "z1", phase: "sent", by: "127.0.0.1:59897", asked: "command arm", mavCmd: 400, t: T }],
			{ mine: { z1: "arm" } });
		expect(own[0].who).toBe("you");
	});

	it("prints each phase as its own line with who, mark and meta", () => {
		expect(lines.map((l) => [l.who, MARK[l.kind]])).toEqual([
			["ops@pi", "›"], ["PX4", "…"], ["PX4", "✓"],
			["you@laptop", "›"], ["gs", "↻"], ["gs", "✗"],
			["script 4", "›"], ["gs", "✗"],
		]);
		expect(lines[0]).toMatchObject({ tone: "other", text: "command set_mode", meta: "#c42" });
		expect(lines[0].detail).toContain("MAV_CMD_DO_SET_MODE (176) p1=1 p2=4 p3=3");
		expect(lines[2].meta).toBe("1.35 s · #c42");
		expect(lines[3]).toMatchObject({ tone: "you", text: "takeoff 30" });
		expect(lines[4].text).toBe("no answer, resent (try 2)");
		expect(lines[5].text).toBe("timeout  takeoff 30");
		expect(lines[6]).toMatchObject({ tone: "script", meta: "line 2 · #p17" });
		expect(lines[6].detail).toContain("PARAM_SET FW_AIRSPD_TRIM = 11.5");
		expect(lines[7]).toMatchObject({ kind: "fail", meta: "not sent · #c44" });
		expect(lines[7].text).toContain("not commander");
	});

	it("keys each line by what it is, so trimming the oldest does not rekey the rest", () => {
		const keys = lines.map((l) => l.key);
		expect(new Set(keys).size).toBe(keys.length);
		expect(commandLines(logs.slice(1), { mine: { c43: "takeoff 30" } }).map((l) => l.key)).toEqual(keys.slice(1));
		expect(keys[0]).toBe(`c:c42:sent:${T}`);
	});

	it("knows which MAV_CMDs are still in flight", () => {
		expect([...inFlight(logs).keys()]).toEqual([]);
		expect(inFlight([...logs, { cmd: "c50", phase: "sent", mavCmd: 400 }]).get(400)).toBe("c50");
	});

	it("reads `cmd`, and `id` from a gs before the rename", () => {
		expect(readCmdLog({ type: "cmd_log", cmd: "a", phase: "sent" })?.cmd).toBe("a");
		expect(readCmdLog({ type: "cmd_log", id: "b", phase: "final" })?.cmd).toBe("b");
		expect(readCmdLog({ type: "cmd_log", phase: "final" })).toBeNull();
	});

	it("formats time as HH:MM:SS.mmm", () => {
		expect(clock(T)).toBe("14:02:19.880");
	});
});

describe("Logs lines", () => {
	it("tells PX4, gs, practice and pack apart, coloured by severity", () => {
		expect(statusLine("a", { severity: 4, text: "[navigator] Takeoff denied", t: T })).toMatchObject({ who: "PX4", tone: "px4", kind: "px4", sev: 4, meta: "warning" });
		expect(statusLine("b", { severity: 6, text: "gs: hub under-voltage", t: T })).toMatchObject({ who: "gs", text: "hub under-voltage" });
		expect(statusLine("c", { severity: 6, text: "practice: fired f1", t: T })).toMatchObject({ who: "practice", kind: "fault" });
		const p = statusLine("d", { severity: 2, text: "x", t: T, source: "pack", pack: 2, what: "Pack 2 raised SC", now: "Locked out", do: "Land" });
		expect(p).toMatchObject({ who: "pack 2", text: "Pack 2 raised SC" });
		expect(p.detail).toContain("Now: Locked out");
	});

	it("shows gs's plain sentence and fix for a PX4 message it explained, PX4's words kept small", () => {
		const l = statusLine("e", { severity: 2, text: "Preflight Fail: vertical velocity unstable", t: T,
			why: "The position estimate has not settled yet.", fix: "Wait 30–60 s with the aircraft still." });
		expect(l).toMatchObject({ who: "PX4", text: "The position estimate has not settled yet.",
			fix: "Wait 30–60 s with the aircraft still.", orig: "Preflight Fail: vertical velocity unstable" });
		expect(l.detail).toContain("PX4 said: Preflight Fail");
	});

	it("passes a message gs did not explain through unchanged", () => {
		const l = statusLine("f", { severity: 4, text: "Takeoff detected", t: T });
		expect(l.text).toBe("Takeoff detected");
		expect(l.fix).toBeUndefined();
	});

	it("turns practice transitions into fired, cleared and graded lines", () => {
		const plan = { ...EMPTY_PLAN, faults: [{ id: "f1", kind: "gps_loss" as const, label: "", trigger: { at: "manual" as const }, params: { durationS: 30 }, expect: { mode: "AUTO.LOITER", withinS: 20 }, note: "" }] };
		const base: PracticeState = { enabled: true, active: true, clockUpMs: 0, events: [], modes: [] };
		const fired: PracticeState = { ...base, events: [{ faultId: "f1", state: "active", how: "by hand", firedAtS: 120, verdict: { state: "watching", mode: "AUTO.LOITER", withinS: 20 } }] };
		const graded: PracticeState = { ...base, events: [{ faultId: "f1", state: "active", how: "by hand", firedAtS: 120, verdict: { state: "pass", mode: "AUTO.LOITER", withinS: 20, responseS: 12.6 } }] };
		const cleared: PracticeState = { ...base, events: [{ ...graded.events[0], state: "cleared", clearedHow: "after its duration" }] };
		const a = practiceLines(base, fired, plan, T);
		expect(a).toHaveLength(1);
		expect(a[0]).toMatchObject({ who: "practice", kind: "fault", meta: "at 120 s" });
		expect(a[0].text).toMatch(/^Fired {2}GPS/);
		const b = practiceLines(fired, graded, plan, T);
		expect(b.map((l) => l.text)).toEqual(["Expectation met: AUTO.LOITER after 12.6 s (limit 20 s)"]);
		expect(b[0].graded).toBe(true);
		expect(practiceLines(graded, cleared, plan, T).map((l) => l.text[0] + l.text.slice(1, 8))).toEqual(["Cleared "]);
		expect(practiceLines(cleared, cleared, plan, T)).toEqual([]);
	});

	it("filters", () => {
		const px4 = statusLine("a", { severity: 6, text: "Ready", t: T });
		const warn = statusLine("b", { severity: 4, text: "Denied", t: T });
		const gs = statusLine("c", { severity: 6, text: "gs: hi", t: T });
		expect(passesFilter(px4, "px4")).toBe(true);
		expect(passesFilter(gs, "px4")).toBe(false);
		expect(passesFilter(warn, "warn")).toBe(true);
		expect(passesFilter(px4, "warn")).toBe(false);
		expect(passesFilter(gs, "gs")).toBe(true);
	});

	it("shows a line matching ANY picked kind; all picked is everything", () => {
		const px4 = statusLine("a", { severity: 6, text: "Ready", t: T });
		const warn = statusLine("b", { severity: 4, text: "Denied", t: T });
		const gs = statusLine("c", { severity: 6, text: "gs: hi", t: T });
		const note = { ...px4, key: "n", who: "you", tone: "you" as const, kind: "ok" as const };
		const pick = new Set(["warn", "gs"] as const);
		expect([px4, warn, gs, note].map((l) => passesKinds(l, pick))).toEqual([false, true, true, false]);
		expect([px4, warn, gs, note].every((l) => passesKinds(l, new Set(ALL_KINDS)))).toBe(true);
		expect(passesKinds(px4, new Set())).toBe(false);
	});

	it("a click toggles one kind, and the last one stays picked", () => {
		const all = new Set(ALL_KINDS);
		const noGs = toggleKind(all, "gs");
		expect([...noGs].sort()).toEqual(["faults", "px4", "warn"]);
		expect(toggleKind(noGs, "gs").has("gs")).toBe(true);
		expect([...toggleKind(new Set(["warn"] as const), "warn")]).toEqual(["warn"]);
	});

	it("reads the stored pick strictly: junk or empty is All", () => {
		expect([...readKinds(JSON.stringify(["warn", "bogus"]))]).toEqual(["warn"]);
		expect(readKinds("not json").size).toBe(ALL_KINDS.length);
		expect(readKinds("[]").size).toBe(ALL_KINDS.length);
		expect(readKinds(null).size).toBe(ALL_KINDS.length);
	});
});

describe("scripts", () => {
	it("splits lines, strips comments outside quotes", () => {
		const l = splitScript("# head\narm  # spins\nfault gust 8 \"gust #1\"\n\nland");
		expect(l.map((x) => [x.n, x.code, x.comment])).toEqual([
			[1, "", true], [2, "arm", false], [3, "fault gust 8 \"gust #1\"", false], [4, "", true], [5, "land", false],
		]);
	});

	it("summarises past runs", () => {
		expect(pastRunsSummary([])).toBe("No past runs yet");
		expect(pastRunsSummary([
			{ name: "a", run: 1, outcome: "done", note: null, at: 0 },
			{ name: "a", run: 2, outcome: "stopped", note: "line 8 (rtl): timeout", at: 0 },
			{ name: "a", run: 3, outcome: "aborted", note: null, at: 0 },
		])).toBe("Past runs: 1 completed · 1 stopped (last at line 8) · 1 aborted");
	});
});

describe("cmd_history merges with what is already heard", () => {
	it("keeps a live cmd_log that reached the socket before cmd_history, ordered by time, no duplicates", () => {
		$cmdLogs.set([]);
		addCmdLog({ cmd: "new", phase: "sent", mavCmd: 176, t: T + 5000 });
		setCmdHistory([
			{ cmd: "old", phase: "sent", mavCmd: 400, t: T },
			{ cmd: "old", phase: "final", ok: true, t: T + 100 },
		]);
		expect($cmdLogs.get().map((c) => `${c.cmd}:${c.phase}`)).toEqual(["old:sent", "old:final", "new:sent"]);
		// The same ring again (a reconnect) adds nothing.
		setCmdHistory([
			{ cmd: "old", phase: "sent", mavCmd: 400, t: T },
			{ cmd: "old", phase: "final", ok: true, t: T + 100 },
			{ cmd: "new", phase: "sent", mavCmd: 176, t: T + 5000 },
		]);
		expect($cmdLogs.get()).toHaveLength(3);
		$cmdLogs.set([]);
	});

	it("is authoritative up to its newest item after a reconnect: a `sent` whose final was never heard is dropped", () => {
		$cmdLogs.set([]);
		cmdSocketOpened();
		addCmdLog({ cmd: "lost", phase: "sent", mavCmd: 400, t: T });         // its final went out while we were away
		cmdSocketOpened();                                                     // gs restarted / the socket reopened
		setCmdHistory([{ cmd: "other", phase: "sent", mavCmd: 176, t: T + 1000 }, { cmd: "other", phase: "final", ok: true, t: T + 1100 }]);
		expect($cmdLogs.get().map((c) => c.cmd)).toEqual(["other", "other"]);
		expect(inFlight($cmdLogs.get(), T + 2000).has(400)).toBe(false);
		// An empty ring (gs restarted) clears what the old socket heard, too.
		addCmdLog({ cmd: "lost2", phase: "sent", mavCmd: 400, t: T + 3000 });
		cmdSocketOpened();
		setCmdHistory([]);
		expect($cmdLogs.get()).toEqual([]);
		// A line newer than the ring's newest is kept even from the old socket.
		$cmdLogs.set([{ cmd: "late", phase: "sent", mavCmd: 400, t: T + 9000 }]);
		setCmdHistory([{ cmd: "x", phase: "final", ok: true, t: T + 8000 }]);
		expect($cmdLogs.get().map((c) => c.cmd)).toEqual(["x", "late"]);
		$cmdLogs.set([]);
	});
});

describe("inFlight", () => {
	it("expires a `sent` with no final after SENT_EXPIRY_MS from its t", () => {
		const logs: CmdLog[] = [{ cmd: "a", phase: "sent", mavCmd: 400, t: T }];
		expect(inFlight(logs, T + SENT_EXPIRY_MS - 1).get(400)).toBe("a");
		expect(inFlight(logs, T + SENT_EXPIRY_MS).has(400)).toBe(false);
		expect(SENT_EXPIRY_MS).toBeGreaterThan(FINAL_TIMEOUT_MS);
	});
});

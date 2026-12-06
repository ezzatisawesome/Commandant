import { describe, it, expect } from "vitest";

import { ackOutcome, applySet, diff, restoreOf, sameValue, summary, tomlLines } from "@/setup/paramSet";

describe("a Setup write is a set: diffed, written, read back, restorable", () => {
	it("writes only what differs, and refuses what the board has not reported", () => {
		const d = diff({ RC1_MIN: 1000, RC1_MAX: 2000 }, { RC1_MIN: 1000, RC1_MAX: 1990, RC_MAP_ROLL: 1 });
		expect(d.changes).toEqual([{ name: "RC1_MAX", before: 2000, after: 1990 }]);
		expect(d.unknown).toEqual(["RC_MAP_ROLL"]);
	});

	it("compares as the board stores it, float32", () => {
		expect(diff({ X: Math.fround(0.1) }, { X: 0.1 }).changes).toEqual([]);
	});

	it("all confirmed is a success", async () => {
		const r = await applySet([{ name: "A", before: 1, after: 2 }, { name: "B", before: 3, after: 4 }], async (_n, v) => ({ ok: true, value: v }));
		expect(summary(r)).toEqual({ ok: true, text: "2 parameters written and read back" });
	});

	it("stops at the first failure, says which, and can put back what it changed", async () => {
		const set = [{ name: "A", before: 1, after: 2 }, { name: "B", before: 3, after: 4 }, { name: "C", before: 5, after: 6 }];
		const r = await applySet(set, async (n, v) => (n === "B" ? { ok: false, text: "timeout" } : { ok: true, value: v }));
		expect(r.confirmed.map((c) => c.name)).toEqual(["A"]);
		expect(r.failed).toEqual([{ name: "B", before: 3, after: 4, why: "timeout" }]);
		expect(r.skipped.map((c) => c.name)).toEqual(["C"]);
		expect(summary(r).ok).toBe(false);
		expect(summary(r).text).toBe("B failed (timeout); 1 written before it, 1 not attempted");
		expect(restoreOf(r)).toEqual([{ name: "A", before: 2, after: 1 }]);
	});

	it("a confirmation of a different value is a failure, never a silent success", async () => {
		const r = await applySet([{ name: "A", before: 1, after: 2 }], async () => ({ ok: true, value: 1 }));
		expect(r.failed[0].why).toBe("the board kept 1, not 2");
	});

	it("a write that throws is a failure with its reason", async () => {
		const r = await applySet([{ name: "A", before: 1, after: 2 }], async () => { throw new Error("no link"); });
		expect(r.failed[0].why).toBe("no link");
	});

	it("px4.toml lines, aligned and sorted", () => {
		expect(tomlLines({ RC_MAP_ROLL: 1, COM_FLTMODE1: 4, COM_RC_IN_MODE: 0.5 })).toBe(
			"COM_FLTMODE1   = 4\nCOM_RC_IN_MODE = 0.5\nRC_MAP_ROLL    = 1");
	});
});

describe("readback is the board's echo", () => {
	it("compares integers exactly, past where float32 runs out", () => {
		expect(sameValue(2490379, 2490378)).toBe(false);
		expect(sameValue(33554433, 33554432)).toBe(false);   // equal as float32
		expect(sameValue(0.1, Math.fround(0.1))).toBe(true);
	});
	it("takes the echoed value, and an ok with no echo is no confirmation", () => {
		expect(ackOutcome({ ok: true, value: 7 })).toEqual({ ok: true, value: 7 });
		expect(ackOutcome({ ok: true, value: null }).ok).toBe(false);
		expect(ackOutcome({ ok: false, value: 3, text: "rejected (vehicle kept 3)" })).toEqual({ ok: false, text: "rejected (vehicle kept 3)" });
	});
});

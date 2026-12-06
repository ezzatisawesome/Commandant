import { describe, expect, it } from "vitest";

import { describeFault, formatScript, matchCommands, parseDuration, parseScript, parseSlash } from "@/ops/faultScript";
import { newFault } from "@/ops/ops";

let n = 0;
const id = () => `t${n++}`;

describe("fault script", () => {
	it("reads durations the way people write them", () => {
		expect(parseDuration("30")).toBe(30);
		expect(parseDuration("30s")).toBe(30);
		expect(parseDuration("2min")).toBe(120);
		expect(parseDuration("2m")).toBe(120);
		expect(parseDuration("1:30")).toBe(90);
		expect(parseDuration("1:02:00")).toBe(3720);
		expect(parseDuration("soon")).toBeNull();
	});

	it("reads a briefing-style line into a fault", () => {
		const { faults, errors } = parseScript(
			`at 2:00  gust 8 m/s from 270 ramp 5s hold 30s  expect RTL within 20s  -- PIC takes it`, [], id);
		expect(errors).toEqual([]);
		expect(faults[0]).toMatchObject({
			kind: "gust", trigger: { at: "time", s: 120 },
			params: { speedMps: 8, fromDeg: 270, rampS: 5, holdS: 30 },
			expect: { mode: "AUTO.RTL", withinS: 20 }, note: "PIC takes it",
		});
	});

	it("takes every kind, every trigger, and comments", () => {
		const { faults, errors } = parseScript([
			"# the morning drill",
			"at wp 3   gps loss 30s   expect LOITER",
			"by hand   link loss 45s",
			"at T+5:00 cloud 150 W/m2 for 2min",
			"at 90     cell sag cell 2 drop 0.4V for 60s \"weak cell\"",
			"manual    rail fault batt2",
			"at wp4    airspeed fail",
			"",
		].join("\n"), [], id);
		expect(errors).toEqual([]);
		expect(faults.map((f) => f.kind)).toEqual(["gps_loss", "link_loss", "cloud", "cell_sag", "rail_fault", "airspeed_fail"]);
		expect(faults[0]).toMatchObject({ trigger: { at: "waypoint", seq: 3 }, params: { durationS: 30 }, expect: { mode: "AUTO.LOITER", withinS: 30 } });
		expect(faults[1].trigger).toEqual({ at: "manual" });
		expect(faults[2]).toMatchObject({ trigger: { at: "time", s: 300 }, params: { irradianceWm2: 150, durationS: 120 } });
		expect(faults[3]).toMatchObject({ label: "weak cell", params: { cell: 2, dropV: 0.4, durationS: 60 } });
		expect(faults[4].params.rail).toBe("BATT2");
		expect(faults[5].trigger).toEqual({ at: "waypoint", seq: 4 });
	});

	it("says what is wrong, by line, and in the same ranges gs enforces", () => {
		const { faults, errors } = parseScript([
			"at 1:00 gust 8 m/s",
			"gust 8 m/s",
			"at 1:00 tornado",
			"at 1:00 gust 99 m/s",
			"by hand link loss 0s",
			"at 1:00 gps loss 30s expect",
		].join("\n"), [], id);
		expect(faults).toHaveLength(1);
		expect(errors.map((e) => e.line)).toEqual([2, 3, 4, 5, 6]);
		expect(errors[0].message).toMatch(/start with when/);
		expect(errors[1].message).toMatch(/"tornado" is not a fault/);
		expect(errors[2].message).toMatch(/speed must be/);
		expect(errors[3].message).toMatch(/lasts must be 1/);
		expect(errors[4].message).toMatch(/expect what/);
	});

	it("keeps each line's fault id as lines are edited", () => {
		const a = parseScript("at 1:00 gust 8\nby hand link loss 20s", ["fa", "fb"], id);
		expect(a.faults.map((f) => f.id)).toEqual(["fa", "fb"]);
		const b = parseScript("at 1:00 gust 9\nby hand link loss 25s\nat wp 2 gps loss", ["fa", "fb"], () => "new");
		expect(b.faults.map((f) => f.id)).toEqual(["fa", "fb", "new"]);
	});

	it("writes a plan back as the script that reads into it", () => {
		const text = [
			"at 02:00   gust 8 m/s from 270 ramp 5s hold 30s   expect RTL within 20s  -- PIC takes it",
			"at wp 3    gps loss for 30s   expect LOITER",
			"by hand    rail fault BATT1",
			"at 05:00   cell sag cell 2 drop 0.4V for 1min \"weak cell\"",
		].join("\n");
		const once = parseScript(text, ["a", "b", "c", "d"]).faults;
		const again = parseScript(formatScript(once), ["a", "b", "c", "d"]).faults;
		expect(again).toEqual(once);
		// A fault made the old way (defaults) formats into a line that reads.
		expect(parseScript(formatScript([newFault("cloud", "x")]), ["x"]).faults[0]).toEqual(newFault("cloud", "x"));
	});

	it("reads each fault back in words", () => {
		const [f] = parseScript("at 2:00 gust 8 m/s from 270 expect RTL", [], id).faults;
		expect(describeFault(f)).toBe("T+02:00 · 8 m/s gust from 270°, ramping over 8s, held 30s · graded: AUTO.RTL within 30s");
	});

	it("finds a slash command from any start of its name or a plain word for it", () => {
		const first = (t: string) => matchCommands(t)[0]?.name;
		expect(matchCommands("/").length).toBeGreaterThan(7);
		expect(first("/gu")).toBe("gust");
		expect(first("/wind")).toBe("gust");
		expect(first("/gps")).toBe("gps-loss");
		expect(first("/radio")).toBe("link-loss");
		expect(first("/c")).toBe("cloud");            // names before aliases
		expect(first("/undo")).toBe("clear");
		expect(matchCommands("/zzz")).toEqual([]);
	});

	it("reads a slash command as a live fault, at defaults or as typed", () => {
		const id = () => "L";
		const a = parseSlash("/gust", id);
		expect(a.do === "inject" && a.fault).toMatchObject({ id: "L", kind: "gust", trigger: { at: "manual" }, params: { speedMps: 6, fromDeg: 270 } });
		const b = parseSlash("/wind 12 from 90", id);
		expect(b.do === "inject" && b.fault.params).toMatchObject({ speedMps: 12, fromDeg: 90 });
		const c = parseSlash("/gu 12m/s", id);          // a start of the name will do
		expect(c.do === "inject" && c.fault.params.speedMps).toBe(12);
		const d = parseSlash("/radio 45s", id);
		expect(d.do === "inject" && d.fault).toMatchObject({ kind: "link_loss", params: { durationS: 45 } });
		expect(parseSlash("/clear").do).toBe("clear");
		expect(parseSlash("/stop").do).toBe("stop");
		const bad = parseSlash("/gust 99 m/s");
		expect(bad.do === "error" && bad.message).toMatch(/speed must be/);
		const none = parseSlash("/tornado");
		expect(none.do === "error" && none.message).toMatch(/no command/);
	});
});

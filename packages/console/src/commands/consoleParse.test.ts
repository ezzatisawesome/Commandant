import { describe, it, expect } from "vitest";

import { dangerOf, describeAction, helpLines, mavCmdOf, parseCommand, toWire, tracksCmdLog, type Action } from "@/commands/parse";
import { complete } from "@/commands/suggest";

const ok = (text: string, ctx = {}) => {
	const p = parseCommand(text, ctx);
	if (!p.ok) throw new Error(`expected "${text}" to parse: ${p.error}`);
	return p;
};
const err = (text: string, ctx = {}) => {
	const p = parseCommand(text, ctx);
	if (p.ok) throw new Error(`expected "${text}" to fail`);
	return p.error;
};
const wire = (text: string, ctx = {}) => toWire(ok(text, ctx).action, "ID", null);

describe("console command line: verbs to messages", () => {
	it("arm and disarm, with and without force", () => {
		expect(wire("arm")).toEqual({ type: "command", id: "ID", name: "arm", args: { force: false } });
		expect(wire("ARM force")).toEqual({ type: "command", id: "ID", name: "arm", args: { force: true } });
		expect(wire("disarm")).toEqual({ type: "command", id: "ID", name: "disarm", args: { force: false } });
		expect(err("arm now")).toMatch(/did not understand "now"/);
	});

	it("maps mode names to PX4 main/sub (the CommandBar's table)", () => {
		expect(wire("mode hold")?.args).toEqual({ main: 4, sub: 3 });
		expect(wire("mode loiter")?.args).toEqual({ main: 4, sub: 3 });
		expect(wire("mode mission")?.args).toEqual({ main: 4, sub: 4 });
		expect(wire("mode rtl")?.args).toEqual({ main: 4, sub: 5 });
		expect(wire("mode land")?.args).toEqual({ main: 4, sub: 6 });
		expect(wire("mode posctl")?.args).toEqual({ main: 3, sub: 0 });
		expect(wire("mode manual")?.args).toEqual({ main: 1, sub: 0 });
		expect(wire("mode AUTO.RTL")?.args).toEqual({ main: 4, sub: 5 });
		expect(err("mode banana")).toMatch(/not a PX4 mode/);
	});

	it("never resolves a mode name from Object.prototype", () => {
		expect(err("mode constructor")).toMatch(/not a PX4 mode/);
		expect(err("mode __proto__")).toMatch(/not a PX4 mode/);
		expect(err("mode toString")).toMatch(/not a PX4 mode/);
		expect(err("wait mode toString", { inScript: true })).toMatch(/not a PX4 mode/);
		expect(err("wait mode constructor", { inScript: true })).toMatch(/not a PX4 mode/);
	});

	it("says takeoff's altitude is AMSL", () => {
		expect(err("takeoff")).toMatch(/m AMSL/);
		expect(err("takeoff 30 40")).toMatch(/takeoff <alt m AMSL>/);
		expect(helpLines("takeoff")[0]).toMatch(/^takeoff 120 .*—\s+takeoff to metres above sea level/);
	});

	it("takeoff, land, rtl, hold, goto", () => {
		expect(wire("takeoff 30")).toEqual({ type: "command", id: "ID", name: "takeoff", args: { alt: 30 } });
		expect(err("takeoff")).toMatch(/number/);
		expect(err("takeoff -5")).toMatch(/above 0/);
		expect(wire("land")?.name).toBe("land");
		expect(wire("rtl")?.name).toBe("rtl");
		expect(wire("hold")?.name).toBe("hold");
		expect(wire("goto 37.399 -122.175 80")?.args).toEqual({ lat: 37.399, lon: -122.175, alt: 80 });
		expect(wire("goto 37.399 -122.175", { alt: 121 })?.args).toEqual({ lat: 37.399, lon: -122.175, alt: 121 });
		expect(err("goto 37.399 -122.175")).toMatch(/no altitude known/);
		expect(err("goto 95 0 10")).toMatch(/latitude/);
	});

	it("params: set (typed from the cache), get, refresh", () => {
		expect(wire("param set fw_airspd_trim 11.5")).toEqual({ type: "param_set", id: "ID", name: "FW_AIRSPD_TRIM", value: 11.5 });
		const params = { NAV_DLL_ACT: { value: 0, ptype: 6 }, FW_AIRSPD_TRIM: { value: 11, ptype: 9 } };
		expect(wire("param set FW_AIRSPD_TRIM 11.5", { params })).toMatchObject({ ptype: 9 });
		expect(err("param set NAV_DLL_ACT 1.5", { params })).toMatch(/integer/);
		expect(ok("param get NAV_DLL_ACT").action).toEqual({ kind: "param_get", name: "NAV_DLL_ACT" });
		expect(wire("param refresh")).toEqual({ type: "param_refresh", id: "ID" });
		expect(err("param set A_VERY_LONG_PARAM_NAME 1")).toMatch(/not a parameter name/);
		expect(ok("param frob").action).toEqual({ kind: "param_get", name: "FROB" });   // the short form reads it
		expect(err("param")).toMatch(/param which/);
	});

	it("stream by name or id", () => {
		expect(wire("stream VFR_HUD 10")).toEqual({ type: "command", id: "ID", name: "set_message_interval", args: { msgId: 74, hz: 10 } });
		expect(wire("stream 30 0")?.args).toEqual({ msgId: 30, hz: 0 });
		expect(err("stream NOPE 5")).toMatch(/give its number/);
	});

	it("pack, mission", () => {
		expect(wire("pack 41 off")).toEqual({ type: "command", id: "ID", name: "pack", args: { node: 41, action: "off" } });
		expect(wire("pack 2 on")?.args).toEqual({ node: 41, action: "on" });   // unit 2 is node 41
		expect(err("pack 13 on")).toMatch(/unit 1\.\.12 or node 40\.\.51/);
		expect(err("pack 41 toggle")).toMatch(/not a pack command: on, off, clear, status/);
		expect(wire("mission pull")).toEqual({ type: "mission_pull", id: "ID" });
		expect(wire("mission set 3")).toEqual({ type: "mission_set_current", id: "ID", seq: 3 });
	});

	it("fault uses the practice script grammar and sends fault_inject", () => {
		const w = toWire(ok("fault gps loss 30s expect LOITER within 20s", { newFaultId: () => "f1" }).action, "ID", null)!;
		expect(w.type).toBe("fault_inject");
		const f = w.fault as { kind: string; params: Record<string, number>; expect: unknown; trigger: unknown; id: string };
		expect(f).toMatchObject({ id: "f1", kind: "gps_loss", trigger: { at: "manual" }, expect: { mode: "AUTO.LOITER", withinS: 20 } });
		expect(f.params.durationS).toBe(30);
		const g = toWire(ok("fault gust 8 m/s from 270 ramp 5s hold 30s", { newFaultId: () => "f2" }).action, "ID", null)!;
		expect((g.fault as { params: Record<string, number> }).params).toMatchObject({ speedMps: 8, fromDeg: 270, rampS: 5, holdS: 30 });
		expect(ok("fault clear").action).toEqual({ kind: "fault_clear" });
		expect(err("fault teleport")).toMatch(/not a fault/);
	});

	it("cmd sends command_raw with exactly 7 params", () => {
		expect(wire("cmd 192 -1 1 0 0 37.399 -122.175 80")).toEqual({ type: "command_raw", id: "ID", command: 192, params: [-1, 1, 0, 0, 37.399, -122.175, 80] });
		expect(wire("cmd 512 33")?.params).toEqual([33, 0, 0, 0, 0, 0, 0]);
		expect(err("cmd 1 2 3 4 5 6 7 8 9")).toMatch(/at most 7/);
		expect(err("cmd 400 x")).toMatch(/p1/);
	});

	it("via rides on command, command_raw and param_set", () => {
		const via = "script a.cmd run 4 line 6";
		expect(toWire(ok("arm").action, "ID", via)?.via).toBe(via);
		expect(toWire(ok("cmd 22").action, "ID", via)?.via).toBe(via);
		expect(toWire(ok("param set X 1").action, "ID", via)?.via).toBe(via);
		expect(toWire(ok("arm").action, "ID", "x".repeat(200))?.via).toHaveLength(80);
	});

	it("run, help, wait (scripts only), dry run, unknown verbs", () => {
		expect(ok("run preflight").action).toEqual({ kind: "run", script: "preflight.cmd" });
		expect(err("run ../etc/passwd")).toMatch(/not a script name/);
		expect(err("run a.cmd", { inScript: true })).toMatch(/cannot run another/);
		expect(ok("help").action).toEqual({ kind: "help" });
		expect(toWire(ok("help").action, "ID", null)).toBeNull();
		expect(err("wait 30s")).toMatch(/scripts only/);
		expect(ok("wait 30s", { inScript: true }).action).toEqual({ kind: "wait", s: 30 });
		expect(ok("wait mode LOITER 300s", { inScript: true }).action).toEqual({ kind: "wait_mode", mode: "AUTO.LOITER", timeoutS: 300 });
		expect(ok("wait mode HOLD", { inScript: true }).action).toMatchObject({ mode: "AUTO.LOITER", timeoutS: 60 });
		expect(ok("wait alt>55", { inScript: true }).action).toMatchObject({ kind: "wait_alt", op: ">", m: 55 });
		expect(ok("wait alt < 20 2min", { inScript: true }).action).toEqual({ kind: "wait_alt", op: "<", m: 20, timeoutS: 120 });
		const d = ok("? takeoff 30");
		expect(d.dry).toBe(true);
		expect(d.text).toBe("takeoff 30");
		expect(err("frobnicate")).toBe('unknown verb "frobnicate" (try help)');
	});
});

describe("dangerous commands need a typed word", () => {
	const danger = (text: string, ctx = {}) => dangerOf(ok(text, ctx).action, ctx)?.word ?? null;
	it("names the word for each dangerous case, and nothing for the rest", () => {
		expect(danger("arm")).toBe("ARM");
		expect(danger("arm force")).toBe("FORCE");
		expect(danger("disarm force")).toBe("FORCE");
		expect(danger("disarm", { armed: true, landedState: "in_air" })).toBe("DISARM");
		expect(danger("disarm", { armed: true })).toBe("DISARM");          // landed state unknown: assume it may fly
		// A fixed-wing can read "on_ground" in the air (false landing): armed always asks.
		expect(danger("disarm", { armed: true, landedState: "on_ground" })).toBe("DISARM");
		expect(danger("disarm", { armed: false, landedState: "on_ground" })).toBeNull();
		expect(danger("disarm", {})).toBe("DISARM");                       // armed unknown: not disarmed
		expect(danger("disarm", { landedState: "on_ground" })).toBe("DISARM");
		expect(danger("disarm force", { armed: true, landedState: "on_ground" })).toBe("FORCE");
		expect(danger("mode manual")).toBe("MANUAL");
		expect(danger("mode altctl")).toBe("ALTCTL");
		expect(danger("mode altitude")).toBe("ALTCTL");
		expect(danger("mode posctl")).toBe("POSCTL");
		expect(danger("mode position")).toBe("POSCTL");
		expect(danger("mode acro")).toBe("ACRO");
		expect(danger("mode stabilized")).toBe("STABILIZED");
		expect(ok("mode posctl").confirm?.why).toBe("The RC sticks fly it: is someone holding them?");
		expect(danger("mode offboard")).toBeNull();
		expect(danger("mode rtl")).toBeNull();
		expect(danger("mode loiter")).toBeNull();
		expect(danger("pack 41 off")).toBe("OFF");
		expect(danger("pack 41 on")).toBeNull();
		expect(danger("cmd 400 1")).toBe("SEND");
		expect(danger("takeoff 30")).toBeNull();
		expect(ok("arm").confirm?.word).toBe("ARM");
	});
});

describe("tracking and descriptions", () => {
	it("knows what cmd_log reports and each MAV_CMD", () => {
		const a = (t: string) => ok(t, { inScript: true }).action as Action;
		expect(tracksCmdLog(a("arm"))).toBe(true);
		expect(tracksCmdLog(a("param set X 1"))).toBe(true);
		expect(tracksCmdLog(a("mission pull"))).toBe(false);
		expect(mavCmdOf(a("arm"))).toBe(400);
		expect(mavCmdOf(a("disarm"))).toBe(400);
		expect(mavCmdOf(a("mode rtl"))).toBe(176);
		expect(mavCmdOf(a("stream ATTITUDE 5"))).toBe(511);
		expect(mavCmdOf(a("cmd 192"))).toBe(192);
		expect(mavCmdOf(a("wait 1s"))).toBeNull();
		expect(describeAction(a("arm force"))).toBe("MAV_CMD_COMPONENT_ARM_DISARM (400) p1=1 p2=21196");
		expect(describeAction(a("stream VFR_HUD 10"))).toBe("MAV_CMD_SET_MESSAGE_INTERVAL (511) p1=74 (VFR_HUD) p2=100000");
		expect(describeAction(a("mode loiter"))).toBe("MAV_CMD_DO_SET_MODE (176) p1=1 p2=4 p3=3");
	});
});

describe("tab completion", () => {
	it("completes verbs, sub-verbs and param names", () => {
		expect(complete("ar").text).toBe("arm ");
		expect(complete("m").options).toEqual(["mppts", "mppt", "mode", "mission"]);
		expect(complete("param s").text).toBe("param set ");
		const names = { params: Object.fromEntries(["FW_AIRSPD_MAX", "FW_AIRSPD_MIN", "FW_AIRSPD_TRIM", "NAV_DLL_ACT"].map((n) => [n, { value: 1, ptype: 9 }])) };
		const c = complete("param set fw_airspd", names);
		expect(c.options).toEqual(["FW_AIRSPD_MAX", "FW_AIRSPD_MIN", "FW_AIRSPD_TRIM"]);
		expect(c.text).toBe("param set FW_AIRSPD_");
		expect(complete("param set FW_AIRSPD_T", names).text).toBe("param set FW_AIRSPD_TRIM ");
		expect(complete("stream vfr").text).toBe("stream VFR_HUD ");
		expect(complete("zz").options).toEqual([]);
		expect(complete("zz").text).toBe("zz");
	});
});

describe("the Setup verbs: calibrate, actuator, mppt", () => {
	const cmd = (t: string) => {
		const p = parseCommand(t);
		if (!p.ok) throw new Error(p.error);
		return p;
	};

	it("calibrate names PX4's calibration, and cancel is its own command", () => {
		expect(cmd("calibrate accel").action).toEqual({ kind: "command", name: "calibrate", args: { what: "accel" } });
		expect(cmd("calibrate cancel").action).toEqual({ kind: "command", name: "calibrate_cancel", args: {} });
		expect(describeAction(cmd("calibrate level").action)).toBe("MAV_CMD_PREFLIGHT_CALIBRATION (241) p5=2");
		expect(parseCommand("calibrate compass").ok).toBe(false);
	});

	it("a motor test asks for PROPOFF; a servo test asks nothing (gs still refuses it armed)", () => {
		const m = cmd("actuator motor 1 0.1 2");
		expect(m.action).toEqual({ kind: "command", name: "actuator_test", args: { kind: "motor", n: 1, value: 0.1, seconds: 2 } });
		expect(m.confirm?.word).toBe("PROPOFF");
		expect(describeAction(m.action)).toBe("MAV_CMD_ACTUATOR_TEST (310) p1=0.1 p2=2 p5=1");
		// gs refuses a motor test without the word, so the wire carries it; a servo's does not.
		expect(toWire(m.action!, "i1")?.args).toEqual({ kind: "motor", n: 1, value: 0.1, seconds: 2, confirm: "PROPOFF" });
		expect((toWire(cmd("actuator servo 6 -0.5").action!, "i2")?.args as Record<string, unknown>).confirm).toBeUndefined();
		const s = cmd("actuator servo 6 -0.5");
		expect(s.confirm ?? null).toBeNull();
		expect(describeAction(s.action)).toBe("MAV_CMD_ACTUATOR_TEST (310) p1=-0.5 p2=3 p5=38");
		expect(parseCommand("actuator motor 1 -0.2").ok).toBe(false);
		expect(parseCommand("actuator servo 1 0 4").ok).toBe(false);
	});

	it("an MPPT output off asks OFF, a setpoint asks SET, output on asks nothing", () => {
		expect(cmd("mppt 124 output off").confirm?.word).toBe("OFF");
		expect(cmd("mppt 124 output on").confirm ?? null).toBeNull();
		const v = cmd("mppt 124 vout_set 25.0");
		expect(v.action).toEqual({ kind: "command", name: "mppt", args: { node: 124, field: "vout_set", value: 25 } });
		expect(v.confirm?.word).toBe("SET");
		expect(describeAction(v.action)).toBe("MAV_CMD_USER_1 (MPPT relay) (31010) p1=124 p2=2 p3=25");
		expect(parseCommand("mppt 124 vmax 26").ok).toBe(false);
		expect(parseCommand("mppt 300 output on").ok).toBe(false);
	});
});


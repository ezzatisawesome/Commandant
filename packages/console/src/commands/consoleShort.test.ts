import { describe, it, expect } from "vitest";

import { HELP_ROWS, dangerOf, parseCommand, toWire, type Action, type ParseContext } from "@/commands/parse";
import { didYouMean, everyPath, helpfulError, suggest, type SuggestContext } from "@/commands/suggest";
import { limitHeld, runBatch, type StepOutcome } from "@/commands/batch";
import { statusLines } from "@/commands/status";
import type { CmdLog } from "@/commands/lines";

// gs was told --mppts 124,125 --packs 43,44; the board's table says UAVCAN_MPPT_VMAX 25.2.
const params = { UAVCAN_MPPT_VMAX: { value: 25.2, ptype: 9 }, FW_AIRSPD_TRIM: { value: 12, ptype: 9 }, FW_AIRSPD_MAX: { value: 20, ptype: 9 } };
const CTX: ParseContext = { mppts: [124, 125], packs: [43, 44], params, armed: false, landedState: "on_ground" };

const act = (text: string, ctx: ParseContext = CTX): Action => {
	const p = parseCommand(text, ctx);
	if (!p.ok) throw new Error(`expected "${text}" to parse: ${p.error}`);
	return p.action;
};
const err = (text: string, ctx: ParseContext = CTX) => {
	const p = parseCommand(text, ctx);
	if (p.ok) throw new Error(`expected "${text}" to fail`);
	return p.error;
};
const args = (text: string, ctx: ParseContext = CTX) => {
	const a = act(text, ctx);
	if (a.kind !== "command") throw new Error(`"${text}" is a ${a.kind}`);
	return a.args;
};

describe("names, not node ids", () => {
	it("mppt a / b are the MPPTs gs was told, in slot order; ids still work", () => {
		expect(args("mppt a off")).toEqual({ node: 124, field: "output", value: 0 });
		expect(args("mppt b off")).toEqual({ node: 125, field: "output", value: 0 });
		expect(args("mppt 125 off")).toEqual({ node: 125, field: "output", value: 0 });
		expect(act("mppt A off")).toMatchObject({ target: "MPPT A (node 124)" });
		expect(act("mppt 125 off")).toMatchObject({ target: "MPPT B (node 125)" });   // a declared id is named too
		expect(err("mppt c on")).toMatch(/gs knows 2 MPPTs \(a, b\); there is no MPPT C/);
		expect(err("mppt a on", {})).toMatch(/--mppts/);
	});

	it("pack 4 / 5 are unit numbers (node - 39); node ids still work; packs is every declared one", () => {
		expect(args("pack 5 on")).toEqual({ node: 44, action: "on" });
		expect(args("pack 44 on")).toEqual({ node: 44, action: "on" });
		expect(act("pack 4 clear")).toMatchObject({ target: "pack 4 (node 43)" });
		const all = act("packs on");
		expect(all.kind).toBe("batch");
		expect(all.kind === "batch" && all.items.map((i) => i.action.args)).toEqual([{ node: 43, action: "on" }, { node: 44, action: "on" }]);
		expect(err("packs on", {})).toMatch(/--packs/);
	});

	it("a stray invisible character is not part of a word", () => {
		expect(args("mppt 125 output on​")).toEqual({ node: 125, field: "output", value: 1 });
		expect(args("mppt b off")).toEqual({ node: 125, field: "output", value: 0 });
	});
});

describe("short verbs, and the long forms still work", () => {
	it.each([
		["mppt a mode track", { node: 124, field: "algorithm", value: 3 }],
		["mppt a mode cv", { node: 124, field: "algorithm", value: 2 }],
		["mppt b mode po", { node: 125, field: "algorithm", value: 0 }],
		["mppt a limit 25.2", { node: 124, field: "vout_set", value: 25.2 }],
		["mppt a charge always", { node: 124, field: "dcdc_en", value: 1 }],
		["mppt a charge armed", { node: 124, field: "dcdc_en", value: 0 }],
		["mppt 124 output on", { node: 124, field: "output", value: 1 }],
		["mppt 124 vout_set 25.2", { node: 124, field: "vout_set", value: 25.2 }],
		["mppt 124 algorithm 3", { node: 124, field: "algorithm", value: 3 }],
		["mppt 124 dcdc_en 0", { node: 124, field: "dcdc_en", value: 0 }],
	])("%s", (text, want) => expect(args(text)).toEqual(want));

	it("a limit above the board's UAVCAN_MPPT_VMAX is refused here, with the number", () => {
		expect(err("mppt a limit 26")).toMatch(/above UAVCAN_MPPT_VMAX \(25\.2 V\)/);
		expect(err("mppt 124 vout_set 30")).toMatch(/UAVCAN_MPPT_VMAX/);
		expect(args("mppt a limit 26", { mppts: [124] })).toMatchObject({ value: 26 });   // table not read: PX4 decides
	});

	it("`on` is the limit-then-output sequence; the long `output on` is only the output", () => {
		const on = act("mppt a on");
		expect(on).toMatchObject({ kind: "batch", items: [{ label: "MPPT A (node 124)", mpptOn: true, action: { args: { node: 124, field: "output", value: 1 } } }] });
		expect(toWire(on, "ID", null)).toBeNull();      // each step goes out as its own command
		const both = act("mppts on");
		expect(both.kind === "batch" && both.items.map((i) => i.action.args.node)).toEqual([124, 125]);
		expect(act("mppts off").kind).toBe("batch");
		expect(act("mppt 124 output on").kind).toBe("command");
	});

	it("flight short forms", () => {
		expect(args("mode assisted")).toEqual({ main: 2, sub: 0 });   // the switch's middle: Altitude (COM_FLTMODE4 = 1)
		expect(args("mode manual")).toEqual({ main: 1, sub: 0 });
		expect(args("mode loiter")).toEqual({ main: 4, sub: 3 });
		expect(act("arm")).toMatchObject({ name: "arm" });
		expect(act("param FW_AIRSPD_TRIM")).toEqual({ kind: "param_get", name: "FW_AIRSPD_TRIM" });
		expect(act("param FW_AIRSPD_TRIM 13")).toMatchObject({ kind: "param_set", name: "FW_AIRSPD_TRIM", value: 13 });
	});

	it("a device alone, or status, is its state", () => {
		expect(act("mppts")).toEqual({ kind: "status", what: "mppts", nodes: [124, 125] });
		expect(act("packs")).toEqual({ kind: "status", what: "packs", nodes: [43, 44] });
		expect(act("mppt b")).toEqual({ kind: "status", what: "mppts", nodes: [125] });
		expect(act("status")).toEqual({ kind: "status", what: "all" });
	});

	it("every help row's example parses", () => {
		for (const r of HELP_ROWS) expect(parseCommand(r.example, CTX).ok, r.example).toBe(true);
	});
});

describe("how each command is confirmed", () => {
	const c = (text: string, ctx: ParseContext = CTX) => {
		const d = dangerOf(act(text, ctx), ctx);
		return d ? `${d.level}:${d.word}` : null;
	};
	it("Enter for the everyday ones, the word for the dangerous ones", () => {
		expect(c("mppt a off")).toBe("enter:OFF");
		expect(c("mppts off")).toBe("enter:OFF");
		expect(c("mppt a limit 25")).toBe("enter:SET");
		expect(c("mppt a on")).toBeNull();
		expect(c("arm")).toBe("word:ARM");
		expect(c("actuator motor 1 0.1")).toBe("word:PROPOFF");
		expect(c("cmd 400 1")).toBe("word:SEND");
	});
	it("a pack off is Enter while another pack stays on the bus, its word when it may cut the bus", () => {
		expect(c("pack 5 off", { ...CTX, packsOn: [43, 44] })).toBe("enter:OFF");
		expect(c("pack 5 off", { ...CTX, packsOn: [44] })).toBe("word:OFF");
		expect(c("pack 5 off", { ...CTX, packsOn: null })).toBe("word:OFF");
		expect(c("packs off", { ...CTX, packsOn: [43, 44] })).toBe("word:OFF");
	});
	it("disarm and stick modes: Enter on the ground, the word when it may be flying", () => {
		expect(c("disarm", { ...CTX, armed: true, landedState: "on_ground" })).toBe("enter:DISARM");
		expect(c("disarm", { ...CTX, armed: true, landedState: "in_air" })).toBe("word:DISARM");
		expect(c("mode manual", { ...CTX, armed: false, landedState: "on_ground" })).toBe("enter:MANUAL");
		expect(c("mode assisted", { ...CTX, armed: true, landedState: "in_air" })).toBe("word:ALTCTL");
	});
});

// --- suggestions ---------------------------------------------------------------

const logs: CmdLog[] = [
	{ cmd: "x1", phase: "sent", mavCmd: 31010, params: [124, 4, 3, 0, 0, 0, 0] },
	{ cmd: "x1", phase: "final", ok: true, result: 0 },
];
const frame = { mpptNodes: [124, 125], mppt1Node: 124, mppt1OutV: 24.9, mppt1OutW: 61.6, ages: { mppt1: 500 } };
const SC: SuggestContext = { ...CTX, logs, frame };
const labels = (input: string, ctx = SC) => suggest(input, ctx).choices.map((c) => c.label);

describe("the dropdown and the ghost text", () => {
	it("after `mppt` (no space yet) it already lists the MPPTs and says what follows", () => {
		const s = suggest("mppt", SC);
		expect(s.choices.map((c) => c.label)).toEqual(["a", "b", "all", "<node id>"]);
		expect(s.ghost).toBe(" a|b|all|<node id>");
		expect(s.footer).toMatch(/then: on · off · mode track\|cv\|po · limit <V> · charge always\|armed · status/);
		expect(s.choices[0].now).toBe("out 24.9 V 62 W");
	});
	it("after `mppt a ` the commands, short forms first, with what gs knows", () => {
		const s = suggest("mppt a ", SC);
		expect(s.choices.slice(0, 6).map((c) => c.label)).toEqual(["on", "off", "mode track|cv|po", "limit <V>", "charge always|armed", "status"]);
		expect(s.choices.find((c) => c.insert === "mode")?.now).toBe("last set: track");
		expect(s.choices.find((c) => c.insert === "limit")?.now).toBe("at most 25.2 V (UAVCAN_MPPT_VMAX)");
		expect(s.ghost).toBe("on|off|mode|limit|charge|status");
	});
	it("narrows as you type, and the ghost completes the word", () => {
		expect(labels("mppt a l")).toEqual(["limit <V>"]);
		expect(suggest("mppt a li", SC).ghost).toBe("mit");
		expect(labels("mppt a mode ")).toEqual(["track", "cv", "po"]);
		expect(suggest("mppt a mode ", SC).choices[0].what).toMatch(/adaptive/);
		expect(labels("mppt a limit ")).toEqual(["<V>", "25.2"]);
		expect(labels("pack")).toEqual(["4", "5", "all", "<unit>"]);
		expect(labels("packs ")).toEqual(["on", "off", "clear", "status"]);
		expect(labels("mode ")).toContain("assisted");
	});
	it("param names come from the board's table, with their values", () => {
		const s = suggest("param FW_A", SC);
		expect(s.choices.map((c) => `${c.label}=${c.now}`)).toEqual(["FW_AIRSPD_MAX=20", "FW_AIRSPD_TRIM=12"]);
		expect(suggest("param FW_AIRSPD_TRIM", SC).choices[0]).toMatchObject({ label: "<value>", now: "now 12" });
	});
	it("every line the dropdown can build parses", () => {
		const fill: Record<string, string> = { "<node id>": "124", "<unit>": "5", "<V>": "24", "<value>": "0.5", "<n>": "1", "<hz>": "10", "<alt m AMSL>": "120", "<lat>": "34", "<lon>": "-117", "[alt m AMSL]": "150" };
		const paths = everyPath(SC, (label) => fill[label] ?? "?", 5)
			.filter((p) => ["mppt", "mppts", "pack", "packs", "mode", "status", "param", "arm", "disarm", "calibrate", "mission", "takeoff", "actuator", "goto", "land", "rtl"].includes(p[0]));
		expect(paths.length).toBeGreaterThan(60);
		for (const p of paths) {
			const r = parseCommand(p.join(" "), SC);
			expect(r.ok ? "ok" : r.error, p.join(" ")).toBe("ok");
		}
	});
});

describe("a wrong command says what was close", () => {
	it.each([
		["mppt b onn", "mppt b on"],
		["mppt 125 ouput on", "mppt 125 output on"],
		["mpt a on", "mppt a on"],
		["mppt a lmit 25", "mppt a limit 25"],
		["mode loiterr", "mode loiter"],
		["pakcs on", "packs on"],
	])("%s -> %s", (typed, want) => {
		expect(didYouMean(typed, SC)).toBe(want);
	});
	it("in the message, never a usage dump", () => {
		const text = "mppt b onn";
		const p = parseCommand(text, SC);
		expect(p.ok).toBe(false);
		const said = helpfulError(text, p.ok ? "" : p.error, SC);
		expect(said).toMatch(/Did you mean `mppt b on`\?/);
		expect(said).not.toMatch(/usage/);
	});
	it("an unfinished command says what comes next", () => {
		const p = parseCommand("mppt a mode", SC);
		expect(p.ok ? "" : helpfulError("mppt a mode", p.error, SC)).toMatch(/track, cv, po/);
	});
});

// --- on, with the limit first ----------------------------------------------------

function fakeSend(answers: Record<string, StepOutcome[]>) {
	const sent: string[] = [];
	return {
		sent,
		send: async (a: { args: Record<string, unknown> }) => {
			const key = `${a.args.field}=${a.args.value}`;
			sent.push(`${a.args.node} ${key}`);
			return answers[key]?.shift() ?? { ok: true, text: "confirmed", result: 0 };
		},
	};
}
const onItems = (text: string) => { const a = act(text); if (a.kind !== "batch") throw new Error("not a batch"); return a.items; };

describe("mppt on: the limit first when PX4 needs it", () => {
	it("no confirmed limit held: vout_set = UAVCAN_MPPT_VMAX, then output on, said in one line", async () => {
		const f = fakeSend({});
		const r = await runBatch(onItems("mppt a on"), { send: f.send, vmax: () => 25.2, limitHeld: () => false });
		expect(f.sent).toEqual(["124 vout_set=25.2", "124 output=1"]);
		expect(r).toEqual({ ok: true, text: "MPPT A (node 124) on: limit 25.2 V ✓ → output on ✓" });
	});
	it("a limit held: output on alone; PX4 denying it anyway sends the limit once and tries again", async () => {
		const quiet = fakeSend({});
		await runBatch(onItems("mppt a on"), { send: quiet.send, vmax: () => 25.2, limitHeld: () => true });
		expect(quiet.sent).toEqual(["124 output=1"]);
		const f = fakeSend({ "output=1": [{ ok: false, text: "PX4 denied it", result: 2 }] });
		const r = await runBatch(onItems("mppt a on"), { send: f.send, vmax: () => 25.2, limitHeld: () => true });
		expect(f.sent).toEqual(["124 output=1", "124 vout_set=25.2", "124 output=1"]);
		expect(r.ok).toBe(true);
	});
	it("the limit is the board's number, never above it; not read: no limit sent, and it says so", async () => {
		const f = fakeSend({});
		const r = await runBatch(onItems("mppt a on"), { send: f.send, vmax: () => null, limitHeld: () => false });
		expect(f.sent).toEqual(["124 output=1"]);
		expect(r.text).toMatch(/UAVCAN_MPPT_VMAX is not in the parameter table \(param refresh\)/);
	});
	it("mppts on does both, each in turn, and says which did what", async () => {
		const f = fakeSend({ "vout_set=25.2": [{ ok: true, text: "" }, { ok: false, text: "refused: the vehicle is armed", result: null }] });
		const r = await runBatch(onItems("mppts on"), { send: f.send, vmax: () => 25.2, limitHeld: () => false });
		expect(f.sent).toEqual(["124 vout_set=25.2", "124 output=1", "125 vout_set=25.2", "125 output=1"]);
		expect(r.text).toBe("MPPT A (node 124) on: limit 25.2 V ✓ → output on ✓; MPPT B (node 125) on: limit 25.2 V ✗ refused: the vehicle is armed → output on ✓");
	});
	it("what the log says is held: a confirmed limit, until a confirmed output off", () => {
		const l = (cmd: string, params: number[], ok = true): CmdLog[] => [
			{ cmd, phase: "sent", mavCmd: 31010, params }, { cmd, phase: "final", ok },
		];
		expect(limitHeld([], 124, 25.2)).toBe(false);
		const vset = l("a", [124, 2, 25.2]);
		expect(limitHeld(vset, 124, 25.2)).toBe(true);
		expect(limitHeld(vset, 125, 25.2)).toBe(false);
		expect(limitHeld([...vset, ...l("b", [124, 1, 0])], 124, 25.2)).toBe(false);
		expect(limitHeld([...vset, ...l("b", [124, 1, 1])], 124, 25.2)).toBe(true);
		expect(limitHeld(l("c", [124, 2, 25.2], false), 124, 25.2)).toBe(false);
	});
});

describe("status", () => {
	it("one line per device from the frame and what was last set", () => {
		const lines = statusLines("all", undefined, { frame: { ...frame, mppt1InV: 31.2, mppt1InW: 65, mppt1OutA: 2.5, mppt1TempC: 41, mppt1Faults: 0, pack4State: "active", pack4DischargeOn: true, pack4ChargeOn: true, pack4CellMinV: 3.95, pack4CellMaxV: 3.98, pack4Faults: [], ages: { mppt1: 500, pack4: 500 } }, mppts: [124, 125], packs: [43, 44], logs });
		expect(lines).toEqual([
			"MPPT A (node 124): in 31.2 V 65 W → out 24.9 V 2.5 A 62 W · 41 °C · no faults · last set: mode track",
			"MPPT B (node 125): not heard",
			"pack 4 (node 43): on (active: discharge on, charge on) · cells 3.950–3.980 V · no faults",
			"pack 5 (node 44): not heard",
		]);
	});
});

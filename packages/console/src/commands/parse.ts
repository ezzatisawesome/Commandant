// The /console command line: typed text -> one action -> the WS message gs already speaks (docs/ws-contract.md).
// Pure: no store, no socket. The page and the script runner both go through `parseCommand` and `toWire`, so a
// dry run (`? arm`) shows exactly the message that would be sent.

import type { CommandName } from "@/types/app";
import type { PlannedFault } from "@/ops/ops";
import { parseDuration, parseScript, parseSlash } from "@/ops/faultScript";
import {
	ACTUATOR_FUNC_MOTOR1, ACTUATOR_FUNC_SERVO1, ACTUATOR_TEST_MAX_S, ACTUATOR_TEST_SLOTS, CALIBRATIONS, COMMANDS, FORCE_ARM_MAGIC, MAV_CMD_NAMES, MESSAGE_IDS,
	MODE_WORDS, MOTOR_TEST_CONFIRM, MPPT_ALGORITHMS, MPPT_FIELDS, MPPT_UNITS, STICK_MODES, type Px4Mode,
} from "@/link/protocol.gen";
import {
	CHARGE_WORDS, MODE_CHOICES, MPPT_MODES, MPPT_VERBS, PACK_VERBS, mpptVmax, packLabel, resolveMppts, resolvePacks, type Device,
} from "@/commands/words";

/** A mode by any of its names: "loiter", "HOLD", "AUTO.LOITER", "auto.rtl". */
export function px4Mode(word: string): Px4Mode | null {
	const w = word.toLowerCase();
	// Own keys only: `constructor` or `__proto__` would otherwise resolve from Object.prototype.
	if (Object.hasOwn(MODE_WORDS, w)) return MODE_WORDS[w];
	return Object.values(MODE_WORDS).find((m) => m.full.toLowerCase() === w) ?? null;
}

export function messageName(id: number): string | null {
	return Object.entries(MESSAGE_IDS).find(([, v]) => v === id)?.[0] ?? null;
}

export function mavCmdLabel(n: number): string {
	return `${MAV_CMD_NAMES[n] ?? "MAV_CMD"} (${n})`;
}

export type Action =
	| { kind: "command"; name: CommandName; args: Record<string, unknown>; target?: string }
	| { kind: "batch"; title: string; items: BatchItem[] }
	| { kind: "status"; what: "all" | "mppts" | "packs"; nodes?: number[] }
	| { kind: "raw"; command: number; params: number[] }
	| { kind: "param_set"; name: string; value: number; ptype?: number }
	| { kind: "param_get"; name: string }
	| { kind: "param_refresh" }
	| { kind: "mission_pull" }
	| { kind: "mission_set"; seq: number }
	| { kind: "fault"; fault: PlannedFault }
	| { kind: "fault_clear" }
	| { kind: "practice_stop" }
	| { kind: "run"; script: string }
	| { kind: "help"; topic?: string }
	| { kind: "wait_mode"; mode: string; timeoutS: number }
	| { kind: "wait_alt"; op: ">" | "<"; m: number; timeoutS: number }
	| { kind: "wait"; s: number };

export type CommandAction = Extract<Action, { kind: "command" }>;

/** One device's part of a command that names several (`mppts on`, `packs off`), or an MPPT's `on`. */
export interface BatchItem {
	/** "MPPT A (node 124)". */
	label: string;
	action: CommandAction;
	/** An MPPT output on: PX4 takes it only after a confirmed vout_set, so the console sends the board's
	 *  UAVCAN_MPPT_VMAX first when PX4 needs it (batch.ts). */
	mpptOn?: true;
}

/** A command that must be confirmed before it is sent. `enter`: Enter on an empty prompt (or the word) sends it;
 *  `word`: only the word typed exactly (arming, a motor test, the bus losing its last pack, a raw command, the
 *  motor stopped or the sticks handed over while it may be flying). */
export interface Confirm {
	word: string;
	level: "enter" | "word";
	/** One line: what is about to happen. */
	title: string;
	/** Why it needs a person. */
	why: string;
}

export interface ParseContext {
	armed?: boolean;
	/** EXTENDED_SYS_STATE's landed state, if known. */
	landedState?: string | null;
	/** Altitude (m AMSL) a `goto` holds when it names none. */
	alt?: number | null;
	/** Cached params (name -> ptype) for `param set` types and `param get`. */
	params?: Record<string, { value: number; ptype: number }>;
	/** Parsing a script line: `wait` is allowed, `run` is not. */
	inScript?: boolean;
	/** Id for a live fault (tests pass a fixed one). */
	newFaultId?: () => string;
	/** The MPPT node per slot gs was told (frame `mpptNodes`): `mppt a` is the first. */
	mppts?: number[] | null;
	/** The pack nodes gs was told the aircraft flies on (frame `packNodes`): `packs`. */
	packs?: number[] | null;
	/** Packs whose BMS last said it is on with its discharge switch closed (powering the bus), by node; null:
	 *  not known. A pack off that leaves none of these on the bus needs its word typed. */
	packsOn?: number[] | null;
}

export type Parsed =
	| { ok: true; text: string; dry: boolean; action: Action; confirm: Confirm | null }
	| { ok: false; text: string; error: string };

/** Every verb, for Tab and `help`. */
export type VerbGroup = "packs" | "MPPTs" | "flight" | "setup";
export const VERBS: { verb: string; usage: string; what: string; group: VerbGroup; scriptOnly?: true }[] = [
	{ verb: "packs", usage: "packs [on|off|clear]", group: "packs", what: "every pack gs was told about (--packs); alone: their state" },
	{ verb: "pack", usage: "pack <4|5|…> on|off|clear|status", group: "packs", what: "one pack by its unit number (or node id 40..51)" },
	{ verb: "mppts", usage: "mppts [on|off|mode|limit|charge]", group: "MPPTs", what: "every MPPT gs was told about (--mppts); alone: their state" },
	{ verb: "mppt", usage: "mppt <a|b|…> on|off|mode|limit|charge|status", group: "MPPTs", what: "one MPPT by its slot letter (or DroneCAN node id)" },
	{ verb: "status", usage: "status", group: "setup", what: "one line per pack and MPPT, from what gs has" },
	{ verb: "arm", usage: "arm [force]", group: "flight", what: "arm the motor (type ARM; force: FORCE)" },
	{ verb: "disarm", usage: "disarm [force]", group: "flight", what: "disarm (Enter on the ground; DISARM typed if it may be flying)" },
	{ verb: "mode", usage: "mode mission|loiter|rtl|land|manual|assisted|…", group: "flight", what: "set the flight mode (a stick mode: Enter on the ground, its name typed if it may be flying)" },
	{ verb: "takeoff", group: "flight", usage: "takeoff <alt m AMSL>", what: "auto takeoff to an altitude, metres above mean sea level (not above home)" },
	{ verb: "land", group: "flight", usage: "land", what: "auto land" },
	{ verb: "rtl", group: "flight", usage: "rtl", what: "return to launch" },
	{ verb: "hold", group: "flight", usage: "hold", what: "loiter where it is" },
	{ verb: "goto", group: "flight", usage: "goto <lat> <lon> [alt m AMSL]", what: "fly to a point and loiter (reposition)" },
	{ verb: "param", group: "setup", usage: "param <NAME> [value] | param refresh", what: "read a parameter, or write it with a value; refresh re-reads the table" },
	{ verb: "stream", group: "setup", usage: "stream <MSG name or id> <hz>", what: "set a message's rate (0 stops it)" },
	{ verb: "calibrate", group: "setup", usage: "calibrate gyro|mag|accel|level|airspeed | calibrate cancel", what: "run one of PX4's sensor calibrations (disarmed only)" },
	{ verb: "actuator", group: "setup", usage: "actuator motor|servo <n> <value> [seconds]", what: "hold one output at a value for up to 3 s (disarmed only; a motor: confirm PROPOFF)" },
	{ verb: "mission", group: "flight", usage: "mission pull | mission set <n>", what: "read the mission, or jump to item n" },
	{ verb: "fault", group: "setup", usage: "fault <fault> | fault clear | fault stop", what: "practice: break something now, e.g. fault gps loss 30s expect LOITER within 20s" },
	{ verb: "cmd", group: "setup", usage: "cmd <MAV_CMD#> [p1..p7]", what: "a raw COMMAND_LONG (confirm: SEND; gs must allow it)" },
	{ verb: "run", group: "setup", usage: "run <script.cmd>", what: "run a script from gs's scripts folder" },
	{ verb: "help", group: "setup", usage: "help [verb]", what: "this list" },
	{ verb: "wait", group: "setup", usage: "wait mode <MODE> [dur] | wait alt>m [dur] | wait <dur>", what: "scripts only: wait for a mode, an altitude or a time", scriptOnly: true },
];

const DEFAULT_WAIT_MODE_S = 60;
const DEFAULT_WAIT_ALT_S = 600;
const SCRIPT_NAME = /^[A-Za-z0-9_.-]+\.cmd$/;
const PARAM_NAME = /^[A-Za-z0-9_]{1,16}$/;

class Bad extends Error {}
const bad = (m: string): never => { throw new Bad(m); };

function num(word: string | undefined, what: string): number {
	const n = word === undefined ? NaN : Number(word);
	if (word === undefined || word.trim() === "" || !Number.isFinite(n)) bad(`${what}: expected a number${word === undefined ? "" : `, got "${word}"`}`);
	return n;
}

function noMore(w: string[], after: string) {
	if (w.length) bad(`did not understand "${w.join(" ")}": nothing goes after ${after}`);
}

function need<T>(r: T | string): T {
	return typeof r === "string" ? bad(r) : r;
}

function isAirborne(ctx: ParseContext): boolean {
	if (ctx.landedState === "on_ground") return false;
	if (ctx.landedState === "in_air" || ctx.landedState === "takeoff" || ctx.landedState === "landing") return true;
	return ctx.armed !== false; // unknown landed state: armed (or armed unknown) counts as possibly flying
}

/** The script name a `run` means: `.cmd` added when left off. */
export function scriptName(word: string): string | null {
	const n = word.endsWith(".cmd") ? word : `${word}.cmd`;
	return SCRIPT_NAME.test(n) ? n : null;
}

function parseAction(w: string[], ctx: ParseContext): Action {
	const verb = (w.shift() ?? "").toLowerCase();
	switch (verb) {
		case "arm":
		case "disarm": {
			let force = false;
			if (w[0]?.toLowerCase() === "force") { force = true; w.shift(); }
			noMore(w, `${verb} [force]`);
			return { kind: "command", name: verb, args: { force } };
		}
		case "mode": {
			const word = w.shift() ?? bad(`mode what? ${MODE_CHOICES.map((c) => c.word).join(", ")}`);
			const m = px4Mode(word) ?? bad(`"${word}" is not a PX4 mode (${MODE_CHOICES.map((c) => c.word).join(", ")})`);
			noMore(w, `mode ${word}`);
			return { kind: "command", name: "set_mode", args: { main: m.main, sub: m.sub } };
		}
		case "takeoff": {
			const alt = num(w.shift(), "takeoff altitude (m AMSL)");
			if (alt <= 0) bad("takeoff altitude must be above 0");
			noMore(w, "takeoff <alt m AMSL>");
			return { kind: "command", name: "takeoff", args: { alt } };
		}
		case "land":
		case "rtl":
		case "hold":
			noMore(w, verb);
			return { kind: "command", name: verb, args: {} };
		case "goto": {
			const lat = num(w.shift(), "latitude");
			const lon = num(w.shift(), "longitude");
			if (Math.abs(lat) > 90 || Math.abs(lon) > 180) bad("latitude must be within ±90 and longitude within ±180");
			let alt: number;
			if (w.length) alt = num(w.shift(), "altitude (m AMSL)");
			else if (typeof ctx.alt === "number" && Number.isFinite(ctx.alt)) alt = ctx.alt;
			else return bad("no altitude known to hold: say it, goto <lat> <lon> <alt m AMSL>");
			noMore(w, "goto <lat> <lon> [alt]");
			return { kind: "command", name: "reposition", args: { lat, lon, alt } };
		}
		case "param": {
			let sub = (w.shift() ?? "").toLowerCase();
			if (sub === "refresh") { noMore(w, "param refresh"); return { kind: "param_refresh" }; }
			if (sub !== "set" && sub !== "get") {
				// The short forms: `param NAME` reads it, `param NAME value` writes it.
				if (!sub) bad("param which? a name like FW_AIRSPD_TRIM, or param refresh");
				w.unshift(sub);
				sub = w.length > 1 ? "set" : "get";
			}
			const raw = w.shift() ?? bad(`param ${sub} which? a name like FW_AIRSPD_TRIM`);
			if (!PARAM_NAME.test(raw)) bad(`"${raw}" is not a parameter name (letters, digits and _, at most 16)`);
			const name = raw.toUpperCase();
			if (sub === "get") { noMore(w, "param get <NAME>"); return { kind: "param_get", name }; }
			const value = num(w.shift(), `value for ${name}`);
			noMore(w, "param set <NAME> <value>");
			const known = ctx.params?.[name];
			if (known && known.ptype >= 1 && known.ptype <= 8 && !Number.isInteger(value)) {
				bad(`${name} is an integer parameter; ${value} is not a whole number`);
			}
			return known ? { kind: "param_set", name, value, ptype: known.ptype } : { kind: "param_set", name, value };
		}
		case "stream": {
			const what = w.shift() ?? bad("stream which message? e.g. stream VFR_HUD 10");
			const msgId = /^\d+$/.test(what) ? Number(what) : MESSAGE_IDS[what.toUpperCase()];
			if (msgId === undefined) bad(`"${what}" is not a message this console knows; give its number instead`);
			const hz = num(w.shift(), "rate (Hz, 0 stops it)");
			if (hz < 0) bad("rate must be 0 or more");
			noMore(w, "stream <MSG> <hz>");
			return { kind: "command", name: "set_message_interval", args: { msgId, hz } };
		}
		case "pack":
		case "packs": {
			const devs = need(verb === "packs" ? resolvePacks("all", ctx.packs)
				: resolvePacks(w.shift() ?? bad(`pack which? ${packHint(ctx)}`), ctx.packs));
			return packAction(devs, w, verb);
		}
		case "mppt":
		case "mppts": {
			const devs = need(verb === "mppts" ? resolveMppts("all", ctx.mppts)
				: resolveMppts(w.shift() ?? bad(`mppt which? ${mpptHint(ctx)}`), ctx.mppts));
			return mpptAction(devs, w, ctx, verb);
		}
		case "status": {
			const what = (w.shift() ?? "all").toLowerCase();
			if (what !== "all" && what !== "mppts" && what !== "packs") bad(`status, status mppts or status packs (not "${what}")`);
			noMore(w, `status ${what}`);
			return { kind: "status", what: what as "all" | "mppts" | "packs" };
		}
		case "calibrate": {
			const what = (w.shift() ?? "").toLowerCase();
			noMore(w, "calibrate <what>");
			if (what === "cancel") return { kind: "command", name: "calibrate_cancel", args: {} };
			if (!Object.hasOwn(CALIBRATIONS, what)) bad(`calibrate ${Object.keys(CALIBRATIONS).join("|")} | calibrate cancel`);
			return { kind: "command", name: "calibrate", args: { what } };
		}
		case "actuator": {
			const kind = (w.shift() ?? "").toLowerCase();
			if (kind !== "motor" && kind !== "servo") bad("actuator motor|servo <n> <value> [seconds]");
			const n = num(w.shift(), `${kind} number`);
			if (!Number.isInteger(n) || n < 1 || n > ACTUATOR_TEST_SLOTS) bad(`${kind} is 1..${ACTUATOR_TEST_SLOTS} (got ${n})`);
			const value = num(w.shift(), `${kind} value`);
			const lo = kind === "motor" ? 0 : -1;
			if (value < lo || value > 1) bad(`a ${kind} value is ${lo}..1 (got ${value})`);
			const seconds = w.length ? num(w.shift(), "seconds") : ACTUATOR_TEST_MAX_S;
			if (!(seconds > 0 && seconds <= ACTUATOR_TEST_MAX_S)) bad(`seconds is above 0 and at most ${ACTUATOR_TEST_MAX_S}`);
			noMore(w, "actuator motor|servo <n> <value> [seconds]");
			return { kind: "command", name: "actuator_test", args: { kind, n, value, seconds } };
		}
		case "mission": {
			const sub = (w.shift() ?? "").toLowerCase();
			if (sub === "pull") { noMore(w, "mission pull"); return { kind: "mission_pull" }; }
			if (sub === "set") {
				const seq = num(w.shift(), "mission item");
				if (!Number.isInteger(seq) || seq < 0 || seq > 65535) bad("mission item is a whole number from 0");
				noMore(w, "mission set <n>");
				return { kind: "mission_set", seq };
			}
			return bad("mission pull or mission set <n>");
		}
		case "fault":
			return parseFault(w, ctx);
		case "cmd": {
			const command = num(w.shift(), "MAV_CMD number");
			if (!Number.isInteger(command) || command < 0 || command > 65535) bad("MAV_CMD is a whole number 0..65535");
			if (w.length > 7) bad("at most 7 params (p1..p7)");
			const params = w.splice(0).map((x, i) => num(x, `p${i + 1}`));
			while (params.length < 7) params.push(0);
			return { kind: "raw", command, params };
		}
		case "run": {
			if (ctx.inScript) bad("a script cannot run another script");
			const word = w.shift() ?? bad("run which script? e.g. run preflight.cmd");
			const script = scriptName(word) ?? bad(`"${word}" is not a script name (letters, digits, _ . -, ending .cmd)`);
			noMore(w, "run <script.cmd>");
			return { kind: "run", script };
		}
		case "help": {
			const topic = w.shift()?.toLowerCase();
			return topic ? { kind: "help", topic } : { kind: "help" };
		}
		case "wait":
			if (!ctx.inScript) bad("wait is for scripts only");
			return parseWait(w);
		default:
			return bad(verb ? `unknown verb "${verb}" (try help)` : "type a command (try help)");
	}
}

function packHint(ctx: ParseContext): string {
	return ctx.packs?.length ? `${ctx.packs.map((n) => n - 39).join(", ")} (its unit number), or packs for all` : "its unit number, e.g. pack 4";
}

function mpptHint(ctx: ParseContext): string {
	return ctx.mppts?.length ? `${ctx.mppts.map((_, i) => "abcd"[i]).join(", ")}, or mppts for all` : "its node id (gs was told no MPPTs: --mppts)";
}

/** One command per device: the command itself for one, a batch for several. */
function perDevice(devs: Device[], title: string, make: (d: Device) => CommandAction): Action {
	if (devs.length === 1) return make(devs[0]);
	return { kind: "batch", title, items: devs.map((d) => ({ label: d.label, action: make(d) })) };
}

const devicesTitle = (devs: Device[]) => devs.map((d) => d.label).join(" and ");

function packAction(devs: Device[], w: string[], verb: string): Action {
	const sub = (w.shift() ?? "status").toLowerCase();
	const said = `${verb}${verb === "pack" ? ` ${devs[0] ? devs[0].node - 39 : ""}` : ""} ${sub}`;
	if (sub === "status") { noMore(w, said); return { kind: "status", what: "packs", nodes: devs.map((d) => d.node) }; }
	if (!PACK_VERBS.some((v) => v.word === sub)) bad(`"${sub}" is not a pack command: ${PACK_VERBS.map((v) => v.word).join(", ")}`);
	noMore(w, said);
	return perDevice(devs, `${devicesTitle(devs)} ${sub}`, (d) => ({ kind: "command", name: "pack", args: { node: d.node, action: sub }, target: packLabel(d.node) }));
}

function mpptAction(devs: Device[], w: string[], ctx: ParseContext, verb: string): Action {
	const sub = (w.shift() ?? "status").toLowerCase();
	const said = (s: string) => `${verb === "mppts" ? "mppts" : "mppt …"} ${s}`;
	const one = (field: string, value: number) => (d: Device): CommandAction => {
		const named = d.label !== `MPPT node ${d.node}`;
		return { kind: "command", name: "mppt", args: { node: d.node, field, value }, ...(named ? { target: d.label } : {}) };
	};
	const volts = (field: string, word: string | undefined) => {
		const v = num(word, `${field === "vout_set" ? "limit" : field} (V)`);
		if (!(v > 0)) bad(`a voltage is above 0 (got ${v})`);
		const vmax = mpptVmax(ctx.params);
		if (vmax !== null && v > vmax) bad(`${v} V is above UAVCAN_MPPT_VMAX (${vmax} V): PX4 refuses it. At most ${vmax}`);
		return v;
	};
	const title = (what: string) => `${devicesTitle(devs)} ${what}`;
	switch (sub) {
		case "status":
			noMore(w, said("status"));
			return { kind: "status", what: "mppts", nodes: devs.map((d) => d.node) };
		case "on":
			noMore(w, said("on"));
			return { kind: "batch", title: title("on"), items: devs.map((d) => ({ label: d.label, action: one("output", 1)(d), mpptOn: true })) };
		case "off":
			noMore(w, said("off"));
			return perDevice(devs, title("output off"), one("output", 0));
		case "mode": {
			const word = (w.shift() ?? bad(`mode what? ${Object.keys(MPPT_MODES).join(", ")}`)).toLowerCase();
			const m = Object.hasOwn(MPPT_MODES, word) ? MPPT_MODES[word].value
				: /^\d+$/.test(word) && Object.hasOwn(MPPT_ALGORITHMS, Number(word)) ? Number(word)
				: bad(`"${word}" is not an MPPT mode: ${Object.entries(MPPT_MODES).map(([k, v]) => `${k} (${v.value})`).join(", ")}`);
			noMore(w, said(`mode ${word}`));
			return perDevice(devs, title(`mode ${word}`), one("algorithm", m));
		}
		case "limit": {
			const v = volts("vout_set", w.shift());
			noMore(w, said(`limit ${v}`));
			return perDevice(devs, title(`limit ${v} V`), one("vout_set", v));
		}
		case "charge": {
			const word = (w.shift() ?? bad(`charge when? ${Object.keys(CHARGE_WORDS).join(" or ")}`)).toLowerCase();
			const c = Object.hasOwn(CHARGE_WORDS, word) ? CHARGE_WORDS[word].value
				: word === "1" || word === "0" ? Number(word)
				: bad(`"${word}" is not when to charge: always (dcdc_en 1) or armed (dcdc_en 0)`);
			noMore(w, said(`charge ${word}`));
			return perDevice(devs, title(`charge ${word}`), one("dcdc_en", c));
		}
	}
	if (!Object.hasOwn(MPPT_FIELDS, sub)) {
		bad(`"${sub}" is not an MPPT command: ${MPPT_VERBS.filter((v) => !v.long).map((v) => v.word).join(", ")}`);
	}
	const raw = (w.shift() ?? "").toLowerCase();
	let value: number;
	if (sub === "vout_set" || sub === "cvt_set") value = volts(sub, raw || undefined);
	else if (sub === "output" && (raw === "on" || raw === "off")) value = raw === "on" ? 1 : 0;
	else value = num(raw || undefined, `mppt ${sub} value`);
	if ((sub === "output" || sub === "dcdc_en") && value !== 0 && value !== 1) bad(`${sub} is 1 or 0 (got ${value})`);
	if (sub === "algorithm" && !Object.hasOwn(MPPT_ALGORITHMS, value)) bad(`algorithm is ${Object.keys(MPPT_ALGORITHMS).join(", ")} (got ${value})`);
	noMore(w, said(`${sub} ${raw}`));
	return perDevice(devs, title(`${sub} ${value}`), one(sub, value));
}

function parseFault(w: string[], ctx: ParseContext): Action {
	const rest = w.join(" ").trim();
	if (!rest) bad("fault what? e.g. fault gust 8 m/s from 270 hold 30s");
	if (/^clear$/i.test(rest)) return { kind: "fault_clear" };
	if (/^stop$/i.test(rest)) return { kind: "practice_stop" };
	const newId = ctx.newFaultId ?? (() => `live${Date.now().toString(36)}`);
	const timed = /^(at|by|manual|hand)\b/i.test(rest);
	const r = parseScript(timed ? rest : `by hand ${rest}`, [], newId);
	if (r.faults.length === 1 && r.errors.length === 0) {
		// A fault from the prompt fires now: gs forces its trigger to manual anyway.
		return { kind: "fault", fault: { ...r.faults[0], trigger: { at: "manual" } } };
	}
	// The palette's shorthands ("wind 12", "gps") as a second reading.
	const s = parseSlash(rest, newId);
	if (s.do === "inject") return { kind: "fault", fault: s.fault };
	return bad(r.errors[0]?.message ?? "not a fault");
}

function parseWait(w: string[]): Action {
	const rest = w.join(" ").trim();
	if (!rest) bad("wait what? wait mode LOITER 60s, wait alt>55 or wait 30s");
	if (/^mode\b/i.test(rest)) {
		const parts = rest.split(/\s+/).slice(1);
		const word = parts.shift() ?? bad("wait mode which? e.g. wait mode LOITER 60s");
		const m = px4Mode(word) ?? bad(`"${word}" is not a PX4 mode`);
		const timeoutS = parts.length ? (parseDuration(parts.shift()!) ?? bad("wait mode <MODE> <duration like 60s>")) : DEFAULT_WAIT_MODE_S;
		if (parts.length) bad(`did not understand "${parts.join(" ")}"`);
		return { kind: "wait_mode", mode: m.full, timeoutS };
	}
	const alt = /^alt\s*([<>])\s*(-?\d+(?:\.\d+)?)\s*m?(?:\s+(\S+))?$/i.exec(rest);
	if (alt) {
		const timeoutS = alt[3] ? (parseDuration(alt[3]) ?? bad(`"${alt[3]}" is not a duration`)) : DEFAULT_WAIT_ALT_S;
		return { kind: "wait_alt", op: alt[1] as ">" | "<", m: Number(alt[2]), timeoutS };
	}
	if (/^alt/i.test(rest)) bad("wait alt>55 or wait alt<20 (m above home)");
	const parts = rest.split(/\s+/);
	if (parts.length > 1) bad(`did not understand "${rest}"`);
	const s = parseDuration(parts[0]) ?? bad(`"${parts[0]}" is not a duration (30s, 2min, 1:30)`);
	return { kind: "wait", s };
}

/** Every word a confirmation can ask for. */
export const CONFIRM_WORDS: ReadonlySet<string> = new Set(["ARM", "FORCE", "DISARM", "SEND", "OFF", "SET", MOTOR_TEST_CONFIRM, ...Object.values(STICK_MODES)]);

/** True for a line that is exactly a confirmation's word: never kept in the prompt's history, so ↑ Enter cannot
 *  answer a later question. */
export function isConfirmWord(text: string): boolean {
	return CONFIRM_WORDS.has(text.trim());
}

const typed = (word: string, title: string, why: string): Confirm => ({ word, level: "word", title, why });
const enter = (word: string, title: string, why: string): Confirm => ({ word, level: "enter", title, why });

/** Would switching these packs off leave the bus with no pack on it? Unknown counts as yes. */
function cutsBus(off: number[], ctx: ParseContext): boolean {
	if (!ctx.packsOn) return true;
	return !ctx.packsOn.some((n) => !off.includes(n));
}

/** What a dangerous action needs before it goes, or null. Decided against the vehicle's state NOW. */
export function dangerOf(action: Action, ctx: ParseContext): Confirm | null {
	if (action.kind === "batch") return batchDanger(action, ctx);
	return commandDanger(action, ctx, null);
}

function commandDanger(action: Action, ctx: ParseContext, packsOff: number[] | null): Confirm | null {
	if (action.kind === "raw") {
		return typed("SEND", `cmd ${action.command}: ${mavCmdLabel(action.command)} ${paramsText(action.params)}`,
			"A raw command skips every check this console makes.");
	}
	if (action.kind !== "command") return null;
	const a = action.args;
	switch (action.name) {
		case "arm":
			return a.force
				? typed("FORCE", "arm force", "Arms with PX4's preflight checks skipped, and spins the prop.")
				: typed("ARM", "arm", "Arming spins the prop.");
		case "disarm": {
			const flying = isAirborne(ctx);
			if (a.force) return typed("FORCE", `disarm force${flying ? " · the aircraft may be airborne" : ""}`, "Stops the motor whatever PX4's checks say, in flight too.");
			// Armed always asks: a fixed-wing can report "on the ground" in the air (a false landing), so the
			// landed state only changes how (the word, when it may be flying), never whether a person confirms.
			// Armed unknown (no telemetry) asks too: only a frame that says disarmed skips it.
			if (ctx.armed === false) return null;
			return flying
				? typed("DISARM", "disarm · the aircraft may be airborne", "Disarming stops the motor, in the air too.")
				: enter("DISARM", "disarm", "Disarming stops the motor.");
		}
		case "set_mode": {
			const main = Number(a.main);
			if (!Object.hasOwn(STICK_MODES, main)) return null;
			const word = STICK_MODES[main];
			const why = "The RC sticks fly it: is someone holding them?";
			return isAirborne(ctx) ? typed(word, `mode ${word.toLowerCase()} · the aircraft may be airborne`, why) : enter(word, `mode ${word.toLowerCase()}`, why);
		}
		case "pack": {
			if (a.action !== "off") return null;
			const who = action.target ?? `pack node ${a.node}`;
			const off = packsOff ?? [Number(a.node)];
			return cutsBus(off, ctx)
				? typed("OFF", `${who} off · no other pack is known to be on the bus`, "Switching it off can leave the bus with no battery.")
				: enter("OFF", `${who} off`, "Switching a pack off removes its power from the bus.");
		}
		case "mppt": {
			const who = action.target ?? `MPPT ${a.node}`;
			if (a.field === "output") {
				return a.value === 0 ? enter("OFF", `${who} output off`, "Its charge leaves the bus.") : null;
			}
			const unit = MPPT_UNITS[String(a.field)];
			return enter("SET", `${who} ${a.field} = ${a.value}${unit ? ` ${unit}` : ""}`,
				"The MPPT does not report its setpoint, so this cannot be shown against the value it holds now; PX4 refuses what is out of range.");
		}
		case "actuator_test":
			return a.kind === "motor"
				? typed(MOTOR_TEST_CONFIRM, `motor ${a.n} at ${a.value} for ${a.seconds} s`, "The motor spins. Is the propeller OFF?")
				: null;
		default:
			return null;
	}
}

function batchDanger(b: Extract<Action, { kind: "batch" }>, ctx: ParseContext): Confirm | null {
	const packsOff = b.items.filter((i) => i.action.name === "pack" && i.action.args.action === "off").map((i) => Number(i.action.args.node));
	const cs = b.items.map((i) => commandDanger(i.action, ctx, packsOff)).filter((c): c is Confirm => c !== null);
	if (cs.length === 0) return null;
	const strict = cs.find((c) => c.level === "word");
	const lead = strict ?? cs[0];
	const cut = strict && strict.word === "OFF" && packsOff.length > 0;
	return { word: lead.word, level: strict ? "word" : "enter",
		title: `${b.title}${cut ? " · no pack is known to stay on the bus" : ""}`,
		why: [...new Set(cs.map((c) => c.why))].join(" ") };
}

/** Parse one typed line. A leading `?` is a dry run: parsed and shown, never sent. */
export function parseCommand(input: string, ctx: ParseContext = {}): Parsed {
	// A stray control or zero-width character (a paste, a dead key) is not part of a word.
	let text = input.replace(/[\u0000-\u001f\u007f\u00a0]/g, " ").replace(/[\u200b-\u200f\u2060\ufeff]/g, "").trim();
	let dry = false;
	if (text.startsWith("?")) { dry = true; text = text.slice(1).trim(); }
	const words = text.split(/\s+/).filter(Boolean);
	try {
		const action = parseAction(words, ctx);
		return { ok: true, text, dry, action, confirm: dangerOf(action, ctx) };
	} catch (e) {
		if (!(e instanceof Bad)) throw e;
		return { ok: false, text, error: e.message };
	}
}

/** The message an action sends, or null for one that stays in the console (help, param get, run, wait). */
export function toWire(action: Action, id: string, via?: string | null): ({ type: string; id: string } & Record<string, unknown>) | null {
	const v = via ? { via: via.slice(0, 80) } : {};
	switch (action.kind) {
		// A motor test goes out only once its word was typed (the runner holds it until then), and gs itself
		// refuses one without the word: it carries it.
		case "command": return { type: "command", id, name: action.name, ...v,
			args: action.name === "actuator_test" && action.args.kind === "motor" ? { ...action.args, confirm: MOTOR_TEST_CONFIRM } : action.args };
		case "raw": return { type: "command_raw", id, command: action.command, params: action.params, ...v };
		case "param_set": return { type: "param_set", id, name: action.name, value: action.value, ...(action.ptype !== undefined ? { ptype: action.ptype } : {}), ...v };
		case "param_refresh": return { type: "param_refresh", id };
		case "mission_pull": return { type: "mission_pull", id };
		case "mission_set": return { type: "mission_set_current", id, seq: action.seq };
		case "fault": return { type: "fault_inject", id, fault: action.fault };
		case "practice_stop": return { type: "practice_stop", id };
		default: return null;   // batch: each item goes out as its own command (batch.ts); status: local
	}
}

/** True for what gs reports in `cmd_log`: the console waits for its `final` there. */
export function tracksCmdLog(action: Action): boolean {
	return action.kind === "command" || action.kind === "raw" || action.kind === "param_set";
}

/** The MAV_CMD an action goes out as (to keep one of each in flight), or null. gs sends `hold` as DO_SET_MODE (bridge.py build_command). */
export function mavCmdOf(action: Action): number | null {
	if (action.kind === "raw") return action.command;
	if (action.kind !== "command") return null;
	return COMMANDS[action.name] ?? null;
}

function paramsText(p: number[]): string {
	return p.map((x, i) => (x !== 0 ? `p${i + 1}=${x}` : "")).filter(Boolean).join(" ") || "all params 0";
}

/** The COMMAND_LONG gs is expected to send for an action, in words (dry run, confirm row, detail). */
export function describeAction(action: Action): string {
	switch (action.kind) {
		case "command": {
			const a = action.args as Record<string, number | string | boolean>;
			const cmd = mavCmdOf(action)!;
			let p: number[] = [0, 0, 0, 0, 0, 0, 0];
			switch (action.name) {
				case "arm": p = [1, a.force ? FORCE_ARM_MAGIC : 0, 0, 0, 0, 0, 0]; break;
				case "disarm": p = [0, a.force ? FORCE_ARM_MAGIC : 0, 0, 0, 0, 0, 0]; break;
				case "set_mode": p = [1, Number(a.main), Number(a.sub), 0, 0, 0, 0]; break;
				case "takeoff": p = [0, 0, 0, 0, 0, 0, Number(a.alt)]; break;
				case "reposition": p = [-1, 1, 0, 0, Number(a.lat), Number(a.lon), Number(a.alt)]; break;
				case "set_message_interval": {
					const hz = Number(a.hz);
					const name = messageName(Number(a.msgId));
					return `${mavCmdLabel(cmd)} p1=${a.msgId}${name ? ` (${name})` : ""} p2=${hz > 0 ? Math.round(1e6 / hz) : -1}`;
				}
				case "pack": p = [Number(a.node), a.action === "off" ? 0 : a.action === "on" ? 1 : 2, 0, 0, 0, 0, 0]; break;
				case "mppt": p = [Number(a.node), MPPT_FIELDS[String(a.field) as keyof typeof MPPT_FIELDS], Number(a.value), 0, 0, 0, 0]; break;
				case "calibrate": p = [...CALIBRATIONS[String(a.what) as keyof typeof CALIBRATIONS]]; break;
				case "actuator_test": p = [Number(a.value), Number(a.seconds), 0, 0,
					(a.kind === "motor" ? ACTUATOR_FUNC_MOTOR1 : ACTUATOR_FUNC_SERVO1) + Number(a.n) - 1, 0, 0]; break;
			}
			return `${mavCmdLabel(cmd)} ${paramsText(p)}`;
		}
		case "raw": return `${mavCmdLabel(action.command)} ${paramsText(action.params)}`;
		case "param_set": return `PARAM_SET ${action.name} = ${action.value}${action.ptype !== undefined ? ` (type ${action.ptype})` : ""}`;
		case "param_get": return `the cached value of ${action.name} (nothing sent)`;
		case "param_refresh": return "PARAM_REQUEST_LIST (the whole table)";
		case "mission_pull": return "MISSION_REQUEST_LIST, then each item";
		case "mission_set": return `MISSION_SET_CURRENT seq ${action.seq}`;
		case "fault": return `practice fault_inject ${action.fault.kind} ${JSON.stringify(action.fault.params)}${action.fault.expect ? ` · expect ${action.fault.expect.mode} within ${action.fault.expect.withinS}s` : ""}`;
		case "fault_clear": return "practice fault_clear for every active fault";
		case "practice_stop": return "practice_stop";
		case "run": return `run ${action.script} line by line`;
		case "help": return "help";
		case "wait_mode": return `wait until the mode is ${action.mode}, at most ${action.timeoutS}s`;
		case "wait_alt": return `wait until the altitude above home is ${action.op} ${action.m} m, at most ${action.timeoutS}s`;
		case "wait": return `wait ${action.s}s`;
		case "batch": return action.items.map((i) => `${i.label}: ${i.mpptOn
			? `${describeAction(i.action)}, after a vout_set of UAVCAN_MPPT_VMAX when PX4 needs one`
			: describeAction(i.action)}`).join("; ");
		case "status": return "one line per device from what gs has (nothing sent)";
	}
}

/** `help`'s table: the short forms, grouped. Every `example` parses (consoleParse.test.ts), so help cannot
 *  name a form the parser does not take. */
export const HELP_ROWS: { group: VerbGroup; form: string; what: string; example: string }[] = [
	{ group: "packs", form: "packs", what: "one line per pack: on/off, cells, faults", example: "packs" },
	{ group: "packs", form: "packs on | packs off", what: "every pack gs was told about (--packs)", example: "packs on" },
	{ group: "packs", form: "pack 5 on | off | clear", what: "one pack, by its unit number (node 44 works too)", example: "pack 5 off" },
	{ group: "MPPTs", form: "mppts", what: "one line per MPPT: power in and out, what was last set", example: "mppts" },
	{ group: "MPPTs", form: "mppts on | mppts off", what: "every MPPT gs was told about (--mppts)", example: "mppts off" },
	{ group: "MPPTs", form: "mppt a on", what: "output on; sends the limit (UAVCAN_MPPT_VMAX) first when PX4 needs it", example: "mppt a on" },
	{ group: "MPPTs", form: "mppt a off", what: "output off", example: "mppt b off" },
	{ group: "MPPTs", form: "mppt a mode track | cv | po", what: "algorithm: adaptive (3), constant voltage (2), perturb and observe (0)", example: "mppt a mode track" },
	{ group: "MPPTs", form: "mppt a limit 25.2", what: "output voltage cap (vout_set), at most UAVCAN_MPPT_VMAX", example: "mppt a limit 25.2" },
	{ group: "MPPTs", form: "mppt a charge always | armed", what: "charge while disarmed too, or only armed (dcdc_en 1/0)", example: "mppt a charge always" },
	{ group: "flight", form: "arm | disarm", what: "arm asks for ARM typed", example: "arm" },
	{ group: "flight", form: "mode mission | loiter | rtl | land", what: "auto modes", example: "mode loiter" },
	{ group: "flight", form: "mode manual | assisted", what: "stick modes: someone must hold the sticks", example: "mode assisted" },
	{ group: "flight", form: "takeoff 120 | land | rtl | hold", what: "takeoff to metres above sea level", example: "takeoff 120" },
	{ group: "flight", form: "goto <lat> <lon> [alt]", what: "fly there and loiter", example: "goto 34.1 -117.2 150" },
	{ group: "flight", form: "mission pull | mission set 3", what: "read the plan, or jump to an item", example: "mission set 3" },
	{ group: "setup", form: "status", what: "one line per pack and MPPT", example: "status" },
	{ group: "setup", form: "param NAME | param NAME 12", what: "read a parameter, or write it", example: "param FW_AIRSPD_TRIM 12" },
	{ group: "setup", form: "param refresh", what: "re-read the whole table", example: "param refresh" },
	{ group: "setup", form: "calibrate gyro | mag | accel | level | airspeed", what: "PX4's calibrations (disarmed)", example: "calibrate gyro" },
	{ group: "setup", form: "actuator servo 1 0.5", what: "hold one output for up to 3 s (a motor asks PROPOFF)", example: "actuator servo 1 0.5" },
	{ group: "setup", form: "stream VFR_HUD 10", what: "a message's rate (0 stops it)", example: "stream VFR_HUD 10" },
	{ group: "setup", form: "run preflight", what: "run a script from gs's scripts folder", example: "run preflight" },
	{ group: "setup", form: "? <command>", what: "dry run: show what would be sent, send nothing", example: "? mppt a on" },
];

const HELP_GROUPS: VerbGroup[] = ["packs", "MPPTs", "flight", "setup"];

/** `help` / `help <verb or group>` as lines: a table, grouped. */
export function helpLines(topic?: string): string[] {
	// The log collapses runs of spaces, so the columns are a dash, not padding.
	const row = (r: { form: string; what: string }) => `${r.form}  —  ${r.what}`;
	if (topic) {
		const t = topic.toLowerCase();
		const group = HELP_GROUPS.find((g) => g.toLowerCase() === t);
		const rows = HELP_ROWS.filter((r) => (group ? r.group === group : r.form.split(/\s+/)[0] === t || r.form.split(/\s+/)[0] === `${t}s`));
		const v = VERBS.find((x) => x.verb === t);
		if (!rows.length && !v) return [`no verb "${topic}": try help, or one of ${HELP_GROUPS.join(", ")}`];
		return [...rows.map(row), ...(v && !rows.length ? [row({ form: v.usage, what: v.what })] : [])];
	}
	const out: string[] = [];
	for (const g of HELP_GROUPS) {
		out.push(`${g.toUpperCase()} ─────`);
		for (const r of HELP_ROWS.filter((x) => x.group === g)) out.push(row(r));
	}
	out.push("Tab completes · ↑↓ pick a suggestion · Esc closes it · fault, cmd, wait: help <verb>");
	return out;
}

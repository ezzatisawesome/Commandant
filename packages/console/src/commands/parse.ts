// The /console command line: typed text -> one action -> the WS message gs already speaks (docs/ws-contract.md).
// Pure: no store, no socket. The page and the script runner both go through `parseCommand` and `toWire`, so a
// dry run (`? arm`) shows exactly the message that would be sent.

import type { CommandName } from "@/types/app";
import type { PlannedFault } from "@/ops/ops";
import { parseDuration, parseScript, parseSlash } from "@/ops/faultScript";
import {
	ACTUATOR_FUNC_MOTOR1, ACTUATOR_FUNC_SERVO1, ACTUATOR_TEST_MAX_S, ACTUATOR_TEST_SLOTS, CALIBRATIONS, COMMANDS, FORCE_ARM_MAGIC, MAV_CMD_NAMES, MESSAGE_IDS,
	MODE_WORDS, MOTOR_TEST_CONFIRM, MPPT_FIELDS, MPPT_UNITS, STICK_MODES, type Px4Mode,
} from "@/link/protocol.gen";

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
	| { kind: "command"; name: CommandName; args: Record<string, unknown> }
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

/** A command that must be confirmed by typing `word` before it is sent. */
export interface Confirm {
	word: string;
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
}

export type Parsed =
	| { ok: true; text: string; dry: boolean; action: Action; confirm: Confirm | null }
	| { ok: false; text: string; error: string };

/** Every verb, for Tab and `help`. */
export const VERBS: { verb: string; usage: string; what: string; scriptOnly?: true }[] = [
	{ verb: "arm", usage: "arm [force]", what: "arm the motor (confirm: ARM; force: FORCE)" },
	{ verb: "disarm", usage: "disarm [force]", what: "disarm (confirm while armed: DISARM; force: FORCE)" },
	{ verb: "mode", usage: "mode <hold|loiter|mission|rtl|land|takeoff|posctl|altctl|manual|stabilized|acro|offboard>", what: "set the flight mode (manual, altctl, posctl, acro, stabilized: confirm with the mode's name)" },
	{ verb: "takeoff", usage: "takeoff <alt m AMSL>", what: "auto takeoff to an altitude, metres above mean sea level (not above home)" },
	{ verb: "land", usage: "land", what: "auto land" },
	{ verb: "rtl", usage: "rtl", what: "return to launch" },
	{ verb: "hold", usage: "hold", what: "loiter where it is" },
	{ verb: "goto", usage: "goto <lat> <lon> [alt m AMSL]", what: "fly to a point and loiter (reposition)" },
	{ verb: "param", usage: "param set <NAME> <value> | param get <NAME> | param refresh", what: "write, read or re-read parameters" },
	{ verb: "stream", usage: "stream <MSG name or id> <hz>", what: "set a message's rate (0 stops it)" },
	{ verb: "pack", usage: "pack <node 40..51> on|off|clear", what: "switch a battery pack (off: confirm OFF)" },
	{ verb: "mppt", usage: "mppt <node> output on|off | mppt <node> vout_set|cvt_set <V> | mppt <node> dcdc_en 0|1 | mppt <node> algorithm 0|2|3", what: "set a solar MPPT through PX4 (output off: confirm OFF; a setpoint: confirm SET)" },
	{ verb: "calibrate", usage: "calibrate gyro|mag|accel|level|airspeed | calibrate cancel", what: "run one of PX4's sensor calibrations (disarmed only)" },
	{ verb: "actuator", usage: "actuator motor|servo <n> <value> [seconds]", what: "hold one output at a value for up to 3 s (disarmed only; a motor: confirm PROPOFF)" },
	{ verb: "mission", usage: "mission pull | mission set <n>", what: "read the mission, or jump to item n" },
	{ verb: "fault", usage: "fault <fault> | fault clear | fault stop", what: "practice: break something now, e.g. fault gps loss 30s expect LOITER within 20s" },
	{ verb: "cmd", usage: "cmd <MAV_CMD#> [p1..p7]", what: "a raw COMMAND_LONG (confirm: SEND; gs must allow it)" },
	{ verb: "run", usage: "run <script.cmd>", what: "run a script from gs's scripts folder" },
	{ verb: "help", usage: "help [verb]", what: "this list" },
	{ verb: "wait", usage: "wait mode <MODE> [dur] | wait alt>m [dur] | wait <dur>", what: "scripts only: wait for a mode, an altitude or a time", scriptOnly: true },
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

function noMore(w: string[], usage: string) {
	if (w.length) bad(`did not understand "${w.join(" ")}" (usage: ${usage})`);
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
			const word = w.shift() ?? bad("mode what? e.g. mode loiter");
			const m = px4Mode(word) ?? bad(`"${word}" is not a PX4 mode (hold, loiter, mission, rtl, land, takeoff, posctl, altctl, manual, stabilized, acro, offboard)`);
			noMore(w, "mode <name>");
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
			const sub = (w.shift() ?? "").toLowerCase();
			if (sub === "refresh") { noMore(w, "param refresh"); return { kind: "param_refresh" }; }
			if (sub !== "set" && sub !== "get") return bad("param set <NAME> <value>, param get <NAME> or param refresh");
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
		case "pack": {
			const node = num(w.shift(), "pack node id (40..51)");
			if (!Number.isInteger(node) || node < 40 || node > 51) bad(`pack node is the CAN node id, 40..51 (got ${node})`);
			const action = (w.shift() ?? "").toLowerCase();
			if (action !== "on" && action !== "off" && action !== "clear") bad("pack <node> on, off or clear");
			noMore(w, "pack <node> on|off|clear");
			return { kind: "command", name: "pack", args: { node, action } };
		}
		case "mppt": {
			const node = num(w.shift(), "mppt node id");
			if (!Number.isInteger(node) || node < 1 || node > 127) bad(`mppt node is the DroneCAN node id, 1..127 (got ${node})`);
			const field = (w.shift() ?? "").toLowerCase();
			if (!Object.hasOwn(MPPT_FIELDS, field)) bad(`mppt <node> ${Object.keys(MPPT_FIELDS).join("|")} <value>`);
			const raw = (w.shift() ?? "").toLowerCase();
			const value = field === "output" && (raw === "on" || raw === "off") ? (raw === "on" ? 1 : 0) : num(raw || undefined, `mppt ${field} value`);
			noMore(w, `mppt <node> ${field} <value>`);
			return { kind: "command", name: "mppt", args: { node, field, value } };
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

/** What a dangerous action needs typed before it goes, or null. Decided against the vehicle's state NOW. */
export function dangerOf(action: Action, ctx: ParseContext): Confirm | null {
	if (action.kind === "raw") {
		return { word: "SEND", title: `cmd ${action.command}: ${mavCmdLabel(action.command)} ${paramsText(action.params)}`,
			why: "A raw command skips every check this console makes." };
	}
	if (action.kind !== "command") return null;
	const a = action.args;
	switch (action.name) {
		case "arm":
			return a.force
				? { word: "FORCE", title: "arm force", why: "Arms with PX4's preflight checks skipped, and spins the prop." }
				: { word: "ARM", title: "arm", why: "Arming spins the prop." };
		case "disarm":
			if (a.force) return { word: "FORCE", title: `disarm force${isAirborne(ctx) ? " · the aircraft may be airborne" : ""}`, why: "Stops the motor whatever PX4's checks say, in flight too." };
			// Armed always asks: a fixed-wing can report "on the ground" in the air (a false landing), so the
			// landed state only changes the title, never whether a person confirms. Armed unknown (no telemetry)
			// asks too: only a frame that says disarmed skips the word.
			if (ctx.armed !== false) return { word: "DISARM", title: `disarm${isAirborne(ctx) ? " · the aircraft may be airborne" : ""}`, why: "Disarming stops the motor, in the air too." };
			return null;
		case "set_mode": {
			const main = Number(a.main);
			if (!Object.hasOwn(STICK_MODES, main)) return null;
			const word = STICK_MODES[main];
			return { word, title: `mode ${word.toLowerCase()}`, why: "The RC sticks fly it: is someone holding them?" };
		}
		case "pack":
			return a.action === "off" ? { word: "OFF", title: `pack ${a.node} off`, why: "Switching a pack off removes its power from the bus." } : null;
		case "mppt":
			if (a.field === "output") {
				return a.value === 0 ? { word: "OFF", title: `MPPT ${a.node} output off`, why: "Switching an MPPT's output off removes its charge from the bus." } : null;
			}
			return { word: "SET", title: `MPPT ${a.node} ${a.field} = ${a.value}${MPPT_UNITS[String(a.field)] ? ` ${MPPT_UNITS[String(a.field)]}` : ""}`,
				why: "The MPPT does not report its setpoint, so this cannot be shown against the value it holds now; PX4 refuses what is out of range." };
		case "actuator_test":
			return a.kind === "motor"
				? { word: MOTOR_TEST_CONFIRM, title: `motor ${a.n} at ${a.value} for ${a.seconds} s`, why: "The motor spins. Is the propeller OFF?" }
				: null;
		default:
			return null;
	}
}

/** Parse one typed line. A leading `?` is a dry run: parsed and shown, never sent. */
export function parseCommand(input: string, ctx: ParseContext = {}): Parsed {
	let text = input.trim();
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
		default: return null;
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
	}
}

/** `help` / `help <verb>` as lines. */
export function helpLines(topic?: string): string[] {
	if (topic) {
		const v = VERBS.find((x) => x.verb === topic);
		return v ? [`${v.usage}  —  ${v.what}`] : [`no verb "${topic}"; help lists them`];
	}
	return [
		...VERBS.map((v) => `${v.usage}  —  ${v.what}`),
		"? <command>  —  dry run: show what would be sent, send nothing",
	];
}

/** Tab completion: the word under the cursor completed against verbs, sub-verbs, modes, messages or param names. */
export function complete(input: string, paramNames: string[] = []): { text: string; options: string[] } {
	const lead = input.match(/^\s*\??\s*/)?.[0] ?? "";
	const body = input.slice(lead.length);
	const words = body.split(/\s+/);
	const last = words[words.length - 1] ?? "";
	const before = words.slice(0, -1);
	let pool: string[] = [];
	let upper = false;   // names that are upper-case on the wire (params, messages)
	const verb = before[0]?.toLowerCase();
	if (before.length === 0) pool = VERBS.filter((v) => !v.scriptOnly).map((v) => v.verb);
	else if (verb === "param" && before.length === 1) pool = ["set", "get", "refresh"];
	else if (verb === "param" && before.length === 2 && /^(set|get)$/i.test(before[1])) { pool = paramNames; upper = true; }
	else if (verb === "mode" && before.length === 1) pool = Object.keys(MODE_WORDS);
	else if (verb === "stream" && before.length === 1) { pool = Object.keys(MESSAGE_IDS); upper = true; }
	else if (verb === "mission" && before.length === 1) pool = ["pull", "set"];
	else if ((verb === "arm" || verb === "disarm") && before.length === 1) pool = ["force"];
	else if (verb === "pack" && before.length === 2) pool = ["on", "off", "clear"];
	else if (verb === "mppt" && before.length === 2) pool = Object.keys(MPPT_FIELDS);
	else if (verb === "calibrate" && before.length === 1) pool = [...Object.keys(CALIBRATIONS), "cancel"];
	else if (verb === "actuator" && before.length === 1) pool = ["motor", "servo"];
	const options = pool.filter((p) => (upper ? p.toUpperCase().startsWith(last.toUpperCase()) : p.startsWith(last.toLowerCase())));
	if (options.length === 0) return { text: input, options };
	let common = options[0];
	for (const o of options) { while (!o.startsWith(common)) common = common.slice(0, -1); }
	const done = options.length === 1;
	const word = done ? options[0] : (common.length >= last.length ? common : last);
	return { text: `${lead}${[...before, word].join(" ")}${done ? " " : ""}`, options };
}

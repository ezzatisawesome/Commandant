// What the prompt offers as you type: the next word's choices (the dropdown), the ghost text, Tab completion, and
// "did you mean" for a line the parser refused. Every choice comes from the tables parse.ts parses with
// (words.ts, VERBS, MODE_WORDS, CALIBRATIONS, MESSAGE_IDS, the parameter table), and the tests parse every path
// the dropdown can build, so what is offered is what is taken.

import { CALIBRATIONS, MESSAGE_IDS, MPPT_VMAX_PARAM } from "@/link/protocol.gen";
import type { CmdLog } from "@/commands/lines";
import { VERBS, parseCommand, type ParseContext } from "@/commands/parse";
import { mpptLastSet, mpptNow, packNow } from "@/commands/status";
import {
	CHARGE_WORDS, MODE_CHOICES, MPPT_LETTERS, MPPT_MODES, MPPT_VERBS, PACK_VERBS, mpptVmax, packUnit, resolveMppts, resolvePacks,
} from "@/commands/words";

export interface SuggestContext extends ParseContext {
	/** The latest telemetry frame, for each device's reading. */
	frame?: Record<string, unknown> | null;
	/** gs's command log, for what an MPPT was last set to. */
	logs?: readonly CmdLog[];
}

export interface Choice {
	/** The word a pick inserts; null for a value to type (a number, a name): shown, never inserted. */
	insert: string | null;
	/** As listed: "mode track|cv|po", "<V>". */
	label: string;
	what: string;
	/** The value it has now, when gs knows it. */
	now?: string | null;
	long?: true;
}

export interface Level {
	choices: Choice[];
	/** The ghost text for this place when nothing is typed yet: "a|b", "<V>". */
	hint: string;
	/** A line under the list: what comes after this word. */
	footer?: string;
}

const lit = (insert: string, what: string, extra: Partial<Choice> = {}): Choice => ({ insert, label: insert, what, ...extra });
const slot = (label: string, what: string, now?: string | null): Choice => ({ insert: null, label, what, now });

function hintOf(choices: Choice[]): string {
	const slots = choices.filter((c) => c.insert === null);
	const words = choices.filter((c) => c.insert !== null && !c.long).map((c) => c.insert!);
	if (words.length === 0) return slots[0]?.label ?? "";
	const shown = words.length <= 6 ? words.join("|") : `${words.slice(0, 4).join("|")}|…`;
	return slots.length ? `${shown}|${slots[0].label}` : shown;
}

function level(choices: Choice[], footer?: string): Level {
	return { choices, hint: hintOf(choices), ...(footer ? { footer } : {}) };
}

const mpptCommandsFooter = `then: ${MPPT_VERBS.filter((v) => !v.long).map((v) => (v.arg ? `${v.word} ${v.arg}` : v.word)).join(" · ")}`;
const packCommandsFooter = `then: ${PACK_VERBS.map((v) => v.word).join(" · ")}`;

function mpptLevel(nodes: number[], rest: string[], ctx: SuggestContext): Level | null {
	const one = nodes.length === 1 ? nodes[0] : null;
	const set = one !== null ? mpptLastSet(ctx.logs ?? []).get(one) : undefined;
	const vmax = mpptVmax(ctx.params);
	const vRange = vmax !== null ? `at most ${vmax} V (${MPPT_VMAX_PARAM})` : `PX4's ${MPPT_VMAX_PARAM} caps it (not read yet: param refresh)`;
	if (rest.length === 0) {
		const modeNow = set?.algorithm !== undefined ? Object.entries(MPPT_MODES).find(([, m]) => m.value === set.algorithm)?.[0] ?? String(set.algorithm) : null;
		const chargeNow = set?.dcdc_en !== undefined ? Object.entries(CHARGE_WORDS).find(([, c]) => c.value === set.dcdc_en)?.[0] ?? null : null;
		const nowOf: Record<string, string | null> = {
			on: set?.output === 1 ? "last set: on" : null, off: set?.output === 0 ? "last set: off" : null,
			mode: modeNow ? `last set: ${modeNow}` : null,
			limit: set?.vout_set !== undefined ? `last set: ${set.vout_set} V · ${vRange}` : vRange,
			charge: chargeNow ? `last set: ${chargeNow}` : null,
			status: one !== null && ctx.mppts?.includes(one) ? mpptNow(ctx.mppts.indexOf(one) + 1, ctx.frame) : null,
		};
		return level(MPPT_VERBS.map((v) => ({ insert: v.word, label: v.arg ? `${v.word} ${v.arg}` : v.word, what: v.what, now: nowOf[v.word] ?? null, ...(v.long ? { long: true as const } : {}) })));
	}
	const verb = rest[0].toLowerCase();
	if (rest.length > 1) return level([]);
	switch (verb) {
		case "mode": return level(Object.entries(MPPT_MODES).map(([k, m]) => lit(k, m.what, set?.algorithm === m.value ? { now: "last set" } : {})));
		case "limit":
		case "vout_set":
			return level([slot("<V>", "output voltage cap", vRange), ...(vmax !== null ? [lit(String(vmax), `the board's ${MPPT_VMAX_PARAM}`)] : [])]);
		case "cvt_set": return level([slot("<V>", "constant-voltage test setpoint", vRange)]);
		case "charge": return level(Object.entries(CHARGE_WORDS).map(([k, c]) => lit(k, c.what, set?.dcdc_en === c.value ? { now: "last set" } : {})));
		case "output": return level([lit("on", "output on (only this: no limit sent)"), lit("off", "output off")]);
		case "dcdc_en": return level([lit("1", CHARGE_WORDS.always.what), lit("0", CHARGE_WORDS.armed.what)]);
		case "algorithm": return level(Object.values(MPPT_MODES).map((m) => lit(String(m.value), m.what)));
		default: return level([]);
	}
}

function packLevel(nodes: number[], rest: string[], frame: SuggestContext["frame"]): Level | null {
	if (rest.length === 0) {
		const now = nodes.length === 1 ? packNow(nodes[0], frame) : null;
		return level(PACK_VERBS.map((v) => lit(v.word, v.what, v.word === "status" && now ? { now } : {})));
	}
	return level([]);
}

/** The choices for the word after `before` (whole words), or null where the console offers none. */
export function nextChoices(before: string[], ctx: SuggestContext): Level | null {
	if (before.length === 0) {
		return level(VERBS.filter((v) => !v.scriptOnly).map((v) => lit(v.verb, v.what)));
	}
	const verb = before[0].toLowerCase();
	const rest = before.slice(1);
	switch (verb) {
		case "mppts": return mpptLevel(ctx.mppts ?? [], rest, ctx);
		case "mppt": {
			if (rest.length === 0) {
				const m = ctx.mppts ?? [];
				return level([
					...m.map((node, i) => lit(MPPT_LETTERS[i], `MPPT ${MPPT_LETTERS[i].toUpperCase()} · node ${node}`, { now: mpptNow(i + 1, ctx.frame) })),
					...(m.length > 1 ? [lit("all", "every MPPT (same as mppts)")] : []),
					slot("<node id>", m.length ? "or its DroneCAN node id" : "its DroneCAN node id (gs was told no MPPTs: --mppts)"),
				], mpptCommandsFooter);
			}
			const devs = resolveMppts(rest[0], ctx.mppts);
			return typeof devs === "string" ? null : mpptLevel(devs.map((d) => d.node), rest.slice(1), ctx);
		}
		case "packs": return packLevel(ctx.packs ?? [], rest, ctx.frame);
		case "pack": {
			if (rest.length === 0) {
				const p = ctx.packs ?? [];
				return level([
					...p.map((node) => lit(String(packUnit(node)), `pack ${packUnit(node)} · node ${node}`, { now: packNow(node, ctx.frame) })),
					...(p.length > 1 ? [lit("all", "every pack (same as packs)")] : []),
					slot("<unit>", p.length ? "or another pack's unit number 1..12" : "its unit number 1..12 (gs was told no packs: --packs)"),
				], packCommandsFooter);
			}
			const devs = resolvePacks(rest[0], ctx.packs);
			return typeof devs === "string" ? null : packLevel(devs.map((d) => d.node), rest.slice(1), ctx.frame);
		}
		case "mode":
			return rest.length ? level([]) : level(MODE_CHOICES.map((m) => lit(m.word, m.sticks ? `${m.what} · asks first` : m.what)));
		case "status":
			return rest.length ? level([]) : level([lit("mppts", "only the MPPTs"), lit("packs", "only the packs")]);
		case "arm":
		case "disarm":
			return rest.length ? level([]) : level([lit("force", "skip PX4's checks (asks for FORCE typed)")]);
		case "calibrate":
			return rest.length ? level([]) : level([...Object.keys(CALIBRATIONS).map((c) => lit(c, `PX4's ${c} calibration (disarmed)`)), lit("cancel", "stop a running calibration")]);
		case "actuator":
			if (rest.length === 0) return level([lit("motor", "spin the motor (asks PROPOFF)"), lit("servo", "move one servo")]);
			if (rest.length === 1) return level([slot("<n>", "which output, from 1")]);
			if (rest.length === 2) return level([slot("<value>", rest[0].toLowerCase() === "motor" ? "0..1" : "-1..1")]);
			return level([]);
		case "takeoff":
			return rest.length ? level([]) : level([slot("<alt m AMSL>", "metres above mean sea level, not above home")]);
		case "goto":
			return rest.length === 0 ? level([slot("<lat>", "degrees")]) : rest.length === 1 ? level([slot("<lon>", "degrees")])
				: rest.length === 2 ? level([slot("[alt m AMSL]", "optional: the altitude held now if left out")]) : level([]);
		case "land":
		case "rtl":
		case "hold":
			return level([]);
		case "mission":
			return rest.length ? (rest[0].toLowerCase() === "set" && rest.length === 1 ? level([slot("<n>", "the item to fly to")]) : level([]))
				: level([lit("pull", "read the vehicle's plan"), lit("set", "jump to an item")]);
		case "stream":
			return rest.length === 0 ? level(Object.keys(MESSAGE_IDS).map((m) => lit(m, `message ${MESSAGE_IDS[m]}`))) : rest.length === 1 ? level([slot("<hz>", "rate, 0 stops it")]) : level([]);
		case "help":
			return rest.length ? level([]) : level([...["packs", "mppts", "flight", "setup"].map((g) => lit(g, `the ${g} commands`)), ...VERBS.map((v) => lit(v.verb, v.what))].filter((c, i, a) => a.findIndex((x) => x.insert === c.insert) === i));
		case "param": return paramLevel(rest, ctx);
		default: return null;
	}
}

function paramLevel(rest: string[], ctx: SuggestContext): Level | null {
	const params = ctx.params ?? {};
	const names = () => Object.keys(params).sort().map((k) => lit(k, "", { now: String(params[k].value) }));
	const valueOf = (name: string) => {
		const p = params[name.toUpperCase()];
		return level([slot("<value>", p ? "a value writes it; Enter alone reads it" : "not in the table (param refresh)", p ? `now ${p.value}` : null)]);
	};
	if (rest.length === 0) return level([lit("refresh", "re-read the whole table"), lit("set", "write one"), lit("get", "read one"), ...names()]);
	const sub = rest[0].toLowerCase();
	if (sub === "refresh") return level([]);
	if (sub === "set" || sub === "get") {
		if (rest.length === 1) return level(names());
		if (rest.length === 2 && sub === "set") return valueOf(rest[1]);
		return level([]);
	}
	return rest.length === 1 ? valueOf(rest[0]) : level([]);
}

export interface Suggestion extends Level {
	/** Where the word a pick replaces starts in the input. */
	from: number;
	/** What a pick puts before its word ("" mid-word, " " when the typed word is already whole). */
	prefix: string;
	/** Ghost text to draw after the input. */
	ghost: string;
}

const NONE: Suggestion = { choices: [], hint: "", from: 0, prefix: "", ghost: "" };

/** The dropdown and ghost text for what is typed so far. */
export function suggest(input: string, ctx: SuggestContext): Suggestion {
	const lead = input.match(/^\s*\??\s*/)?.[0] ?? "";
	const body = input.slice(lead.length);
	if (!body) return { ...NONE, from: input.length };
	const words = body.split(/\s+/);
	const partial = words.pop() ?? "";
	const before = words.filter(Boolean);
	const lv = nextChoices(before, ctx);
	if (!lv) return { ...NONE, from: input.length };
	const p = partial.toLowerCase();
	const exact = partial && lv.choices.some((c) => c.insert !== null && c.insert.toLowerCase() === p);
	if (exact) {
		// The word is whole ("mppt"): show what comes after it, as if the space were typed. A longer word it
		// begins ("mppts") is one more letter away.
		const next = nextChoices([...before, partial], ctx);
		if (next && next.choices.length) {
			return { ...next, from: input.length, prefix: " ", ghost: ` ${next.hint}` };
		}
	}
	const choices = lv.choices.filter((c) => c.insert === null ? true : c.insert.toLowerCase().startsWith(p));
	let ghost = "";
	if (!partial) ghost = lv.hint;
	else {
		const first = choices.find((c) => c.insert !== null && c.insert.length > partial.length);
		if (first) ghost = first.insert!.slice(partial.length);
	}
	if (choices.length === 0) return { ...NONE, from: input.length - partial.length };
	return { ...lv, choices, from: input.length - partial.length, prefix: "", ghost };
}

/** The input with `c` picked: its word in place of the one being typed, and a space to go on. */
export function pick(input: string, s: Suggestion, c: Choice): string {
	if (c.insert === null) return input;
	return `${input.slice(0, s.from)}${s.prefix}${c.insert} `;
}

/** Tab: the word under the cursor completed to the longest prefix its choices share (one choice: the whole word
 *  and a space). `options` lists what matched. */
export function complete(input: string, ctx: SuggestContext = {}): { text: string; options: string[] } {
	const lead = input.match(/^\s*\??\s*/)?.[0] ?? "";
	const words = input.slice(lead.length).split(/\s+/);
	const last = words.pop() ?? "";
	const before = words.filter(Boolean);
	const lv = nextChoices(before, ctx);
	const options = (lv?.choices ?? []).filter((c) => c.insert !== null && c.insert.toLowerCase().startsWith(last.toLowerCase())).map((c) => c.insert!);
	if (options.length === 0) return { text: input, options };
	let common = options[0];
	for (const o of options) { while (!o.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1); }
	const done = options.length === 1;
	const word = done ? options[0] : (common.length >= last.length ? common : last);
	return { text: `${lead}${[...before, word].join(" ")}${done ? " " : ""}`, options };
}

// --- did you mean ---------------------------------------------------------------------

function distance(a: string, b: string): number {
	const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
	for (let j = 1; j <= b.length; j++) d[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
		}
	}
	return d[a.length][b.length];
}

/** The nearest line the parser takes, one or two letters away per word, or null. */
export function didYouMean(text: string, ctx: SuggestContext): string | null {
	const dry = text.trim().startsWith("?");
	const words = text.trim().replace(/^\?\s*/, "").split(/\s+/).filter(Boolean);
	const out: string[] = [];
	let changed = false;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const lv = nextChoices(out, ctx);
		if (!lv || lv.choices.length === 0) { out.push(...words.slice(i)); break; }
		const lits = lv.choices.filter((c) => c.insert !== null).map((c) => c.insert!);
		const lw = w.toLowerCase();
		if (lits.some((x) => x.toLowerCase() === lw)) { out.push(w); continue; }
		const best = lits.map((x) => ({ x, d: distance(lw, x.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
		const near = best && best.d <= (w.length > 4 ? 2 : 1) && best.d < w.length;
		if (near) { out.push(best.x); changed = true; continue; }
		if (lv.choices.some((c) => c.insert === null)) { out.push(w); continue; }  // a value: kept as typed
		return null;
	}
	if (!changed) return null;
	const line = `${dry ? "? " : ""}${out.join(" ")}`;
	return parseCommand(line, ctx).ok ? line : null;
}

/** A refused line's message, made useful: what was close, or what comes next. Never a usage dump. */
export function helpfulError(text: string, error: string, ctx: SuggestContext): string {
	const dym = didYouMean(text, ctx);
	if (dym) return `${error}. Did you mean \`${dym}\`?`;
	const next = suggest(`${text.trim()} `, ctx);
	if (next.choices.length && !/one of|: [a-z]+, /.test(error)) {
		const words = next.choices.filter((c) => !c.long).map((c) => c.label).slice(0, 8);
		return `${error}. Next: ${words.join(", ")}`;
	}
	return error;
}

/** Every line the dropdown can build from `ctx`, a value slot filled with `fill` (the tests parse each). */
export function everyPath(ctx: SuggestContext, fill: (label: string, path: string[]) => string, depth = 4): string[][] {
	const out: string[][] = [];
	const walk = (path: string[]) => {
		const lv = nextChoices(path, ctx);
		if (!lv || lv.choices.length === 0 || path.length >= depth) { if (path.length) out.push(path); return; }
		for (const c of lv.choices) walk([...path, c.insert ?? fill(c.label, path)]);
	};
	walk([]);
	return out;
}


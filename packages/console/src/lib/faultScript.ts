import {
	FAULT_KINDS, EMPTY_PLAN, planProblem, tPlus,
	type FaultKind, type FaultTrigger, type PlannedFault,
} from "@/lib/ops";

// The practice faults as a script: one line per fault, written the way it
// would be said in a briefing.
//
//   at 2:00    gust 8 m/s from 270 ramp 5s hold 30s   expect RTL within 30s
//   at wp 3    gps loss 30s                            expect LOITER  -- PIC calls it
//   by hand    link loss 45s
//
// A line is WHEN, then WHAT, then optionally `expect MODE [within Ns]`, a
// "quoted name", and `-- a note for the crew`. `#` starts a comment. The plan
// (OpsPlan.faults) stays the one source of truth; the script is just how it is
// written down, and formatScript gives the same text back for a parsed plan.

export interface ScriptError { line: number; message: string }
export interface ParsedScript { faults: PlannedFault[]; errors: ScriptError[] }

/** Each kind as it is written, with an example line for the reference. */
export const SCRIPT_KINDS: Record<FaultKind, { word: string; example: string; args: string }> = {
	gust: { word: "gust", example: "at 2:00   gust 8 m/s from 270 ramp 5s hold 30s", args: "SPEED m/s, from DEG, ramp DUR, hold DUR" },
	cloud: { word: "cloud", example: "at 5:00   cloud 150 W/m2 for 2min", args: "IRRADIANCE W/m2, for DUR" },
	cell_sag: { word: "cell sag", example: "at wp 4   cell sag cell 2 drop 0.4V for 60s", args: "cell N, drop VOLTS V, for DUR" },
	rail_fault: { word: "rail fault", example: "by hand   rail fault BATT1", args: "RAIL, for DUR (none = until cleared)" },
	gps_loss: { word: "gps loss", example: "at wp 3   gps loss 30s   expect LOITER within 20s", args: "for DUR" },
	airspeed_fail: { word: "airspeed fail", example: "at 3:30   airspeed fail 60s", args: "for DUR" },
	link_loss: { word: "link loss", example: "by hand   link loss 45s   expect RTL within 30s", args: "for DUR (1..600 s)" },
};

// Mode names as people say them, to the PX4 names gs grades against.
const MODE_ALIASES: Record<string, string> = {
	RTL: "AUTO.RTL", LOITER: "AUTO.LOITER", HOLD: "AUTO.LOITER", LAND: "AUTO.LAND", MISSION: "AUTO.MISSION",
	AUTO: "AUTO.MISSION", POSITION: "POSCTL", ALTITUDE: "ALTCTL",
};
const DEFAULT_WITHIN_S = 30;

/** "30", "30s", "2min", "2m", "1:30", "1h" as seconds, or null. */
export function parseDuration(word: string): number | null {
	const w = word.toLowerCase();
	const clock = /^(?:(\d+):)?(\d+):([0-5]\d)$/.exec(w);
	if (clock) return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
	const m = /^(\d+(?:\.\d+)?)(s|sec|secs|m|min|mins|h|hr)?$/.exec(w);
	if (!m) return null;
	const n = Number(m[1]);
	return m[2]?.startsWith("h") ? n * 3600 : m[2]?.startsWith("m") ? n * 60 : n;
}

/** Seconds as the shortest way to write them back: 30s, 2min, 90s. */
export function formatDuration(s: number): string {
	return s >= 60 && s % 60 === 0 ? `${s / 60}min` : `${s}s`;
}

// Split a line into words, keeping a "quoted name" whole and gluing a unit to
// the number before it ("8 m/s" -> "8m/s").
function words(text: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|(\S+)/g;
	for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] !== undefined ? `"${m[1]}"` : m[2]);
	const glued: string[] = [];
	for (const w of out) {
		const prev = glued[glued.length - 1];
		if (prev !== undefined && /^\d+(\.\d+)?$/.test(prev) && /^(m\/s|mps|w\/m2|w\/m²|v|s|sec|secs|min|mins|h)$/i.test(w)) {
			glued[glued.length - 1] = prev + w;
		} else glued.push(w);
	}
	return glued;
}

const KIND_BY_WORDS = new Map<string, FaultKind>();
for (const [kind, s] of Object.entries(SCRIPT_KINDS) as [FaultKind, (typeof SCRIPT_KINDS)[FaultKind]][]) {
	KIND_BY_WORDS.set(s.word, kind);
	KIND_BY_WORDS.set(kind, kind);                       // gps_loss
	KIND_BY_WORDS.set(s.word.replace(" ", "-"), kind);   // gps-loss
}
KIND_BY_WORDS.set("airspeed failure", "airspeed_fail");
KIND_BY_WORDS.set("gps failure", "gps_loss");
KIND_BY_WORDS.set("link", "link_loss");

class LineError extends Error {}
const fail = (message: string): never => { throw new LineError(message); };

function parseWhen(w: string[]): FaultTrigger {
	const head = w.shift()?.toLowerCase();
	if (head === "manual" || head === "hand") return { at: "manual" };
	if (head === "by" && w[0]?.toLowerCase() === "hand") { w.shift(); return { at: "manual" }; }
	if (head !== "at") fail(`start with when: "at 2:00", "at wp 3" or "by hand"`);
	let what = w.shift() ?? fail(`"at" what? a time like 2:00 or a waypoint like wp 3`);
	if (/^(wp|waypoint)$/i.test(what)) {
		const n = w.shift();
		if (!n || !/^\d+$/.test(n)) fail(`waypoint number after "${what}"`);
		return { at: "waypoint", seq: Number(n) };
	}
	const wp = /^wp(\d+)$/i.exec(what);
	if (wp) return { at: "waypoint", seq: Number(wp[1]) };
	what = what.replace(/^t\+/i, "");
	// One rule everywhere: a bare number is seconds, 2:00 is two minutes.
	const s = parseDuration(what);
	if (s === null) fail(`"${what}" is not a time: write 2:00, 90s or 3min`);
	return { at: "time", s: s! };
}

function parseKind(w: string[]): FaultKind {
	const two = `${w[0] ?? ""} ${w[1] ?? ""}`.toLowerCase();
	const k2 = KIND_BY_WORDS.get(two);
	if (k2) { w.splice(0, 2); return k2; }
	const k1 = KIND_BY_WORDS.get((w[0] ?? "").toLowerCase());
	if (k1) { w.shift(); return k1; }
	return fail(w.length
		? `"${w[0]}" is not a fault. One of: ${Object.values(SCRIPT_KINDS).map((s) => s.word).join(", ")}`
		: "which fault? e.g. gust, gps loss, link loss");
}

function parseArgs(kind: FaultKind, w: string[], params: Record<string, number | string>) {
	const durKey = kind === "gust" ? "holdS" : "durationS";
	const needDur = (word: string | undefined, after: string) => {
		const s = word === undefined ? null : parseDuration(word);
		return s === null ? fail(`a duration after "${after}", like 30s or 2min`) : s!;
	};
	const needNum = (word: string | undefined, after: string) => {
		const n = word === undefined ? NaN : Number(word.replace(/v$/i, ""));
		return Number.isFinite(n) ? n : fail(`a number after "${after}"`);
	};
	while (w.length) {
		const word = w.shift()!;
		const lw = word.toLowerCase();
		let m: RegExpExecArray | null;
		if (lw === "for" || lw === "lasts") params[durKey] = needDur(w.shift(), lw);
		else if (kind === "gust" && lw === "from") {
			const n = needNum(w.shift()?.replace(/°$/, ""), "from");
			params.fromDeg = n;
		} else if (kind === "gust" && lw === "ramp") params.rampS = needDur(w.shift(), "ramp");
		else if (kind === "gust" && lw === "hold") params.holdS = needDur(w.shift(), "hold");
		else if (kind === "gust" && (m = /^(\d+(?:\.\d+)?)(m\/s|mps)$/.exec(lw))) params.speedMps = Number(m[1]);
		else if (kind === "gust" && /^\d+(\.\d+)?$/.test(lw)) params.speedMps = Number(lw);
		else if (kind === "cloud" && /^\d+(\.\d+)?$/.test(lw)) params.irradianceWm2 = Number(lw);
		else if (kind === "cloud" && (m = /^(\d+(?:\.\d+)?)(w\/m2|w\/m²)$/.exec(lw))) params.irradianceWm2 = Number(m[1]);
		else if (kind === "cell_sag" && lw === "cell") params.cell = needNum(w.shift(), "cell");
		else if (kind === "cell_sag" && lw === "drop") params.dropV = needNum(w.shift(), "drop");
		else if (kind === "cell_sag" && (m = /^(\d+(?:\.\d+)?)v$/.exec(lw))) params.dropV = Number(m[1]);
		else if (kind === "rail_fault" && /^[A-Za-z][A-Za-z0-9_]{0,15}$/.test(word) && !/^\d/.test(word)) params.rail = word.toUpperCase();
		else if (parseDuration(lw) !== null && /[a-z:]/.test(lw)) params[durKey] = parseDuration(lw)!;
		else if (/^\d+(\.\d+)?$/.test(lw) && kind !== "gust" && kind !== "cloud" && kind !== "cell_sag") params[durKey] = Number(lw);
		else fail(`did not understand "${word}" for ${SCRIPT_KINDS[kind].word}: ${SCRIPT_KINDS[kind].args}`);
	}
}

function parseLine(text: string, id: string): PlannedFault | null {
	let body = text;
	let note = "";
	const dash = body.indexOf("--");
	if (dash >= 0) { note = body.slice(dash + 2).trim(); body = body.slice(0, dash); }
	const hash = body.indexOf("#");
	if (hash >= 0) body = body.slice(0, hash);
	const w = words(body);
	if (w.length === 0) return null;

	let label = "";
	for (let i = w.length - 1; i >= 0; i--) {
		if (w[i].startsWith("\"")) { label = w[i].slice(1, -1).trim(); w.splice(i, 1); }
	}
	let expect: PlannedFault["expect"] = null;
	const ex = w.findIndex((x) => x.toLowerCase() === "expect");
	if (ex >= 0) {
		const tail = w.splice(ex);
		tail.shift();
		const mode = tail.shift() ?? fail(`expect what? a mode like RTL or LOITER`);
		const up = mode.toUpperCase();
		let withinS = DEFAULT_WITHIN_S;
		if (tail.length) {
			if (tail[0].toLowerCase() !== "within") fail(`after "expect ${mode}" only "within 30s" can follow`);
			tail.shift();
			const s = tail.shift();
			const d = s === undefined ? null : parseDuration(s);
			if (d === null) fail(`a duration after "within", like 30s`);
			if (tail.length) fail(`did not understand "${tail.join(" ")}" after the expect`);
			withinS = d!;
		}
		expect = { mode: MODE_ALIASES[up] ?? up, withinS };
	}

	const trigger = parseWhen(w);
	const kind = parseKind(w);
	const params: Record<string, number | string> = {};
	for (const p of FAULT_KINDS[kind].params) params[p.key] = p.default;
	if (kind === "rail_fault") params.rail = "BATT1";
	parseArgs(kind, w, params);
	const fault: PlannedFault = { id, kind, label, trigger, params, expect, note };
	// The same range checks gs makes, said against this line.
	const problem = planProblem({ ...EMPTY_PLAN, faults: [fault] });
	if (problem) fail(problem.replace(/^[^:]*: /, ""));
	return fault;
}

/** The faults a script describes, and what is wrong with each line that does
 *  not parse. `ids` are reused in order, so editing a line keeps its fault's
 *  id (a running session's events are keyed by it). */
export function parseScript(text: string, ids: string[] = [], newId: () => string = randomId): ParsedScript {
	const faults: PlannedFault[] = [];
	const errors: ScriptError[] = [];
	text.split("\n").forEach((line, i) => {
		try {
			const f = parseLine(line, ids[faults.length] ?? newId());
			if (f) faults.push(f);
		} catch (e) {
			if (!(e instanceof LineError)) throw e;
			errors.push({ line: i + 1, message: e.message });
		}
	});
	return { faults, errors };
}

function randomId(): string {
	return `f${Math.random().toString(36).slice(2, 8)}`;
}

function whenText(t: FaultTrigger): string {
	if (t.at === "manual") return "by hand";
	if (t.at === "waypoint") return `at wp ${t.seq}`;
	return `at ${tPlus(t.s).slice(2)}`;
}

/** One fault as a script line. */
export function formatLine(f: PlannedFault): string {
	const p = f.params;
	const dur = (key: string) => (Number(p[key]) > 0 ? ` for ${formatDuration(Number(p[key]))}` : "");
	let what: string;
	switch (f.kind) {
		case "gust":
			what = `gust ${p.speedMps} m/s from ${p.fromDeg} ramp ${formatDuration(Number(p.rampS))} hold ${formatDuration(Number(p.holdS))}`;
			break;
		case "cloud": what = `cloud ${p.irradianceWm2} W/m2${dur("durationS")}`; break;
		case "cell_sag": what = `cell sag cell ${p.cell} drop ${p.dropV}V${dur("durationS")}`; break;
		case "rail_fault": what = `rail fault ${p.rail}${dur("durationS")}`; break;
		default: what = `${SCRIPT_KINDS[f.kind].word}${dur("durationS")}`;
	}
	let line = `${whenText(f.trigger).padEnd(10)}${what}`;
	if (f.label) line += ` "${f.label}"`;
	if (f.expect) {
		const short = Object.entries(MODE_ALIASES).find(([, v]) => v === f.expect!.mode)?.[0];
		line += `   expect ${short ?? f.expect.mode}`;
		if (f.expect.withinS !== DEFAULT_WITHIN_S) line += ` within ${formatDuration(f.expect.withinS)}`;
	}
	if (f.note) line += `  -- ${f.note}`;
	return line;
}

export function formatScript(faults: PlannedFault[]): string {
	return faults.map(formatLine).join("\n");
}

/** What a line will do, in words, for the panel to read back under the script. */
export function describeFault(f: PlannedFault): string {
	const p = f.params;
	const dur = (key: string) => (Number(p[key]) > 0 ? ` for ${formatDuration(Number(p[key]))}` : " until cleared");
	const when = f.trigger.at === "manual" ? "by hand"
		: f.trigger.at === "waypoint" ? `reaching WP ${f.trigger.seq}` : tPlus(f.trigger.s);
	let what: string;
	switch (f.kind) {
		case "gust": what = `${p.speedMps} m/s gust from ${p.fromDeg}°, ramping over ${formatDuration(Number(p.rampS))}, held ${formatDuration(Number(p.holdS))}`; break;
		case "cloud": what = `cloud: sun down to ${p.irradianceWm2} W/m²${dur("durationS")}`; break;
		case "cell_sag": what = `cell ${p.cell} sags ${p.dropV} V${dur("durationS")}`; break;
		case "rail_fault": what = `${p.rail} rail faults${dur("durationS")}`; break;
		default: what = `${FAULT_KINDS[f.kind].label.toLowerCase()}${dur("durationS")}`;
	}
	const graded = f.expect ? ` · graded: ${f.expect.mode} within ${formatDuration(f.expect.withinS)}` : "";
	return `${when} · ${f.label ? `${f.label}: ` : ""}${what}${graded}`;
}

// --- slash commands -------------------------------------------------------------
//
// Breaking something live: `/` anywhere on the flight page, then a fault and,
// if wanted, how hard. `/gust` alone fires a gust at its defaults; `/gust 12
// from 90` says more. The words after the name are the same as in the script,
// so there is one way to describe a fault, not two.

export interface SlashCommand {
	name: string;
	/** Other words that find it: what someone reaches for under pressure. */
	aliases: string[];
	label: string;
	/** What can follow the name, shown greyed as you type. */
	hint: string;
	kind?: FaultKind;
}

export const SLASH_COMMANDS: SlashCommand[] = [
	{ name: "gust", kind: "gust", aliases: ["wind"], label: "Wind gust", hint: "12 m/s from 270 hold 30s" },
	{ name: "gps-loss", kind: "gps_loss", aliases: ["gps", "nogps"], label: "GPS loss", hint: "30s" },
	{ name: "link-loss", kind: "link_loss", aliases: ["link", "radio", "telemetry"], label: "Telemetry link loss", hint: "20s" },
	{ name: "airspeed-fail", kind: "airspeed_fail", aliases: ["airspeed", "pitot"], label: "Airspeed sensor failure", hint: "60s" },
	{ name: "cloud", kind: "cloud", aliases: ["sun", "shade", "solar"], label: "Cloud: solar drops", hint: "150 W/m2 for 2min" },
	{ name: "cell-sag", kind: "cell_sag", aliases: ["battery", "cell"], label: "Battery cell sag", hint: "cell 2 drop 0.4V for 60s" },
	{ name: "rail-fault", kind: "rail_fault", aliases: ["rail", "power"], label: "Power rail fault", hint: "BATT1 for 30s" },
	{ name: "clear", aliases: ["undo", "fix"], label: "Clear every active fault", hint: "" },
	{ name: "stop", aliases: ["end"], label: "End the practice session", hint: "" },
	{ name: "take", aliases: ["command", "control"], label: "Take command from another console", hint: "" },
];

/** The commands that what has been typed could mean, best first: an exact name
 *  or alias, then names, then aliases, that start with it. */
export function matchCommands(typed: string): SlashCommand[] {
	const w = typed.replace(/^\//, "").trim().split(/\s+/)[0].toLowerCase();
	if (!w) return SLASH_COMMANDS;
	const exact = SLASH_COMMANDS.filter((c) => c.name === w || c.aliases.includes(w));
	const byName = SLASH_COMMANDS.filter((c) => !exact.includes(c) && c.name.startsWith(w));
	const byAlias = SLASH_COMMANDS.filter((c) => !exact.includes(c) && !byName.includes(c)
		&& c.aliases.some((a) => a.startsWith(w)));
	return [...exact, ...byName, ...byAlias];
}

export type SlashAction =
	| { do: "inject"; fault: PlannedFault; command: SlashCommand }
	| { do: "clear"; command: SlashCommand }
	| { do: "stop"; command: SlashCommand }
	| { do: "take"; command: SlashCommand }
	| { do: "error"; message: string };

/**
 * What a typed command does. The first word may be any start of a name or
 * alias that picks one command (`/gu`, `/wind`, `/gps`), and the rest is read
 * as the script reads a fault: `12 from 90`, `45s`, `cell 2 drop 0.5V`.
 */
export function parseSlash(typed: string, newId: () => string = () => `live${Date.now().toString(36)}`): SlashAction {
	const text = typed.replace(/^\//, "").trim();
	if (!text) return { do: "error", message: "type a fault, e.g. /gust" };
	const [first, ...rest] = text.split(/\s+/);
	const command = matchCommands(first)[0];
	if (!command) return { do: "error", message: `no command "/${first}"; press / to see them all` };
	if (!command.kind) {
		return rest.length ? { do: "error", message: `/${command.name} takes nothing after it` } : command.name === "stop" ? { do: "stop", command }
			: command.name === "take" ? { do: "take", command } : { do: "clear", command };
	}
	const r = parseScript(`by hand ${SCRIPT_KINDS[command.kind].word} ${rest.join(" ")}`, [], newId);
	if (r.errors.length) return { do: "error", message: r.errors[0].message };
	return { do: "inject", fault: r.faults[0], command };
}

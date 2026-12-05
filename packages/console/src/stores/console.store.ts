import { atom, computed } from "nanostores";

import { cmdLogKey, commandLines, type CmdLog, type ConsoleLine } from "@/lib/console/lines";
import type { Action, Confirm } from "@/lib/console/parse";
import type { RunSnapshot } from "@/lib/console/runner";

// The /console page's state. Filled by services/consoleSession.ts from gs's messages; nothing here talks to gs.

const MAX_LOGS = 600;
const MAX_LINES = 600;

/** Every cmd_log heard (cmd_history on connect, then live), oldest first. */
export const $cmdLogs = atom<CmdLog[]>([]);
/** Ids this console sent, with what was typed for each (its lines show "you" and the typed text). */
export const $mine = atom<Record<string, string>>({});
/** Lines that are the console's own: parse errors, dry runs, help, param get, mission and practice replies. */
export const $localLines = atom<ConsoleLine[]>([]);
/** The Logs panel: PX4 text, gs notices, practice faults and their grades. */
export const $logLines = atom<ConsoleLine[]>([]);

/** The Commands panel: cmd_log phases and local lines, by time (a stable merge: each list is already in order). */
export const $commandLines = computed([$cmdLogs, $mine, $localLines], (logs, mine, local) => {
	const fromGs = commandLines(logs, { mine });
	const out: ConsoleLine[] = [];
	let i = 0;
	let j = 0;
	while (i < fromGs.length || j < local.length) {
		if (j >= local.length || (i < fromGs.length && fromGs[i].t <= local[j].t)) out.push(fromGs[i++]);
		else out.push(local[j++]);
	}
	return out;
});

function capped<T>(list: T[], max: number): T[] {
	return list.length > max ? list.slice(list.length - max) : list;
}

/** Keys of the cmd_logs heard live on the current socket: cmd_history may not hold them yet. */
let heardLive = new Set<string>();

/** The socket (re)opened: what was heard on the old one is now only as good as gs's cmd_history says. */
export function cmdSocketOpened() {
	heardLive = new Set();
}

export function addCmdLog(m: CmdLog) {
	heardLive.add(cmdLogKey(m));
	$cmdLogs.set(capped([...$cmdLogs.get(), m], MAX_LOGS));
}

/** gs's ring on connect. It is authoritative for everything up to its newest item: a line held here that it
 *  does not carry (gs restarted, or its ring rolled past it) is dropped, so a `sent` whose final this console
 *  never heard cannot hold its MAV_CMD. Kept from here: lines newer than the history's newest `t`, and lines
 *  heard live on this socket (a live cmd_log can reach the socket just before cmd_history). Union by
 *  (cmd, phase, t), sorted by t, capped. */
export function setCmdHistory(items: CmdLog[]) {
	const newest = items.reduce<number | null>((n, m) => (m.t !== undefined && (n === null || m.t > n) ? m.t : n), null);
	const keep = $cmdLogs.get().filter((m) => heardLive.has(cmdLogKey(m)) || (newest !== null && m.t !== undefined && m.t > newest));
	const byKey = new Map<string, CmdLog>();
	for (const m of [...keep, ...items]) if (!byKey.has(cmdLogKey(m))) byKey.set(cmdLogKey(m), m);
	const merged = [...byKey.values()].map((m, i) => ({ m, i }))
		.sort((a, b) => (a.m.t ?? 0) - (b.m.t ?? 0) || a.i - b.i)   // stable: same-time lines keep their order
		.map((x) => x.m);
	$cmdLogs.set(capped(merged, MAX_LOGS));
}

export function markMine(id: string, typed: string) {
	$mine.set({ ...$mine.get(), [id]: typed });
}

let localSeq = 0;
export function addLocal(line: Omit<ConsoleLine, "key" | "t"> & { t?: number }) {
	const l: ConsoleLine = { ...line, key: `l${localSeq++}`, t: line.t ?? Date.now() };
	$localLines.set(capped([...$localLines.get(), l], MAX_LINES));
}

/** The newest warning-or-worse log line not dismissed, shown inline under the Logs title. */
export const $warning = atom<ConsoleLine | null>(null);

export function addLog(line: ConsoleLine) {
	$logLines.set(capped([...$logLines.get(), line], MAX_LINES));
	if ((line.kind === "px4" && (line.sev ?? 7) <= 4) || (line.kind === "fail" && line.graded)) $warning.set(line);
}

export function dismissWarning() {
	$warning.set(null);
}

/** A dangerous command typed at the prompt, waiting for its word. */
export interface PromptConfirm extends Confirm {
	text: string;
	action: Action;
	/** When it was asked (ms); it lapses after consoleSession's CONFIRM_TTL_MS. */
	at: number;
}
export const $promptConfirm = atom<PromptConfirm | null>(null);

// --- scripts ---------------------------------------------------------------

export interface ScriptInfo { name: string; lines?: number; modifiedMs?: number }
export const $scripts = atom<ScriptInfo[]>([]);
/** Why the list is empty when gs refused it ("no scripts folder"), or null. */
export const $scriptsError = atom<string | null>(null);
/** The loaded script and its run. */
export const $run = atom<RunSnapshot | null>(null);

export interface PastRun {
	name: string;
	run: number;
	outcome: "done" | "stopped" | "aborted";
	note: string | null;
	at: number;
}
const PAST_KEY = "cmdt:console:runs";
const PAST_MAX = 30;

function readPast(): PastRun[] {
	try {
		const raw = globalThis.localStorage?.getItem(PAST_KEY);
		const v = raw ? JSON.parse(raw) : [];
		return Array.isArray(v) ? v as PastRun[] : [];
	} catch {
		return [];
	}
}
export const $pastRuns = atom<PastRun[]>([]);

export function loadPastRuns() {
	$pastRuns.set(readPast());
}

export function recordRun(r: PastRun) {
	const next = capped([...$pastRuns.get(), r], PAST_MAX);
	$pastRuns.set(next);
	try { globalThis.localStorage?.setItem(PAST_KEY, JSON.stringify(next)); } catch { /* private window: kept for this session */ }
}

/** The next run number of a script: one past the highest recorded. */
export function nextRunNo(name: string): number {
	return $pastRuns.get().filter((r) => r.name === name).reduce((m, r) => Math.max(m, r.run), 0) + 1;
}

/** "3 completed · 2 stopped at line 8 (timeout) · 1 aborted", for one script or all. */
export function pastRunsSummary(runs: PastRun[]): string {
	if (runs.length === 0) return "No past runs yet";
	const done = runs.filter((r) => r.outcome === "done").length;
	const stopped = runs.filter((r) => r.outcome === "stopped");
	const aborted = runs.filter((r) => r.outcome === "aborted").length;
	const parts: string[] = [];
	if (done) parts.push(`${done} completed`);
	if (stopped.length) {
		const last = stopped[stopped.length - 1].note ?? "";
		const at = /^line (\d+)/.exec(last)?.[1];
		parts.push(`${stopped.length} stopped${at ? ` (last at line ${at})` : ""}`);
	}
	if (aborted) parts.push(`${aborted} aborted`);
	return `Past runs: ${parts.join(" · ")}`;
}

// --- the prompt's history ---------------------------------------------------

const HIST_KEY = "cmdt:console:history";
const HIST_MAX = 200;

export function readHistory(): string[] {
	try {
		const raw = globalThis.localStorage?.getItem(HIST_KEY);
		const v = raw ? JSON.parse(raw) : [];
		return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
	} catch {
		return [];
	}
}

export function pushHistory(text: string) {
	const h = readHistory().filter((x) => x !== text);
	h.push(text);
	try { globalThis.localStorage?.setItem(HIST_KEY, JSON.stringify(h.slice(-HIST_MAX))); } catch { /* not kept */ }
}

/** What this session typed that went (or would go) to the aircraft: "Save session" writes it as a script. */
export const $sessionLines = atom<string[]>([]);
export function addSessionLine(text: string) {
	$sessionLines.set([...$sessionLines.get(), text]);
}

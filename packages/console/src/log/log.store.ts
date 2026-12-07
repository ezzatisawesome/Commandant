import { atom, computed } from "nanostores";

import type { ConsoleLine } from "@/commands/lines";
import { present, type Level } from "@/log/level";

// The one log: PX4's STATUSTEXT, gs's notices, practice faults and their grades, and the notes this console
// makes about what it did. The Console page's Logs panel reads every line; the flight page's log feed and the
// alerts read the lines that carry a MAV_SEVERITY ($statusTexts). Filled by link/telemetry.ts (always
// connected, through the shell) and commands/consoleSession.ts; nothing here talks to gs.

const MAX_LINES = 600;

export const $logLines = atom<ConsoleLine[]>([]);

/** The newest warning-or-worse line not dismissed, shown inline under the Logs title. */
export const $warning = atom<ConsoleLine | null>(null);

/** A repeat (gs counted it: `repeat` > 1 with the same `same` key) replaces its earlier line, which moves to the
 *  bottom with the count: one line "×n", not n lines. gs's event log keeps every one. */
export function addLog(line: ConsoleLine) {
	let cur = $logLines.get();
	if (line.same && (line.repeat ?? 1) > 1) {
		let i = cur.length - 1;
		while (i >= 0 && cur[i].same !== line.same) i--;
		if (i >= 0) cur = [...cur.slice(0, i), ...cur.slice(i + 1)];
	}
	$logLines.set(cur.length >= MAX_LINES ? [...cur.slice(cur.length - MAX_LINES + 1), line] : [...cur, line]);
	if ((line.kind === "px4" && present(line).toast) || (line.kind === "fail" && line.graded)) $warning.set(line);
}

export function dismissWarning() {
	$warning.set(null);
}

export function clearLog() {
	$logLines.set([]);
	$warning.set(null);
}

let seq = 0;
/** A unique key for a line made here. */
export function logKey(prefix = "n"): string {
	return `${prefix}${seq++}`;
}

/** A note this console makes about something it did ("stream ATTITUDE → 5 Hz: accepted"), at a MAV_SEVERITY
 *  (6 info, 4 warning), so it reaches the feed and, at 4 or worse, the alerts. */
export function pushStatus(severity: number, text: string, t: number = Date.now()) {
	addLog({ key: logKey("u"), t, who: "you", tone: "you", kind: severity <= 4 ? "fail" : "ok", sev: severity,
		text, meta: "note", detail: "this console's own note" });
}

/** One severity-carrying line, as the feed and the alerts read it. */
export interface StatusEntry {
	id: string;        // the line's key: stable for React and for dismissing
	severity: number;  // MAV_SEVERITY: 0 emergency … 7 debug
	text: string;      // the plain sentence where gs explained PX4's words, else the words as said
	t: number;         // ms epoch
	fix?: string;      // what to do, where gs explained it
	orig?: string;     // PX4's own words, where `text` is gs's plain sentence
	level?: Level;     // how loud (log/level.ts): gs's, where it sent one
	repeat?: number;   // the n-th of the same message (shown "×n"; a repeat does not interrupt unless red)
}

export const $statusTexts = computed($logLines, (lines): StatusEntry[] =>
	lines.filter((l) => l.sev !== undefined)
		.map((l) => {
			const loud = { ...(l.level ? { level: l.level } : {}), ...(l.repeat !== undefined ? { repeat: l.repeat } : {}) };
			return l.fix
				? { id: l.key, severity: l.sev as number, text: l.text, t: l.t, fix: l.fix, orig: l.orig, ...loud }
				: { id: l.key, severity: l.sev as number, text: l.said ?? l.text, t: l.t, ...loud };
		}));

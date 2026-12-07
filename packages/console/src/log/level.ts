// How loud a line is on screen: the ONE function every log view, the feed, the banner and the alerts ask.
// gs decides the level (gs/loudness.py: error | warning | info | quiet, with `repeat` counting the same message);
// a line without one (an older gs, a practice note, this console's own) falls back to its MAV_SEVERITY. Pure.

export type Level = "error" | "warning" | "info" | "quiet";

const RANK: Record<Level, number> = { error: 0, warning: 1, info: 2, quiet: 3 };

/** What MAV_SEVERITY alone says: 0-3 error, 4 warning, 5-6 info, 7 quiet (gs loudness.by_severity). */
export function levelOfSeverity(sev: number): Level {
	return sev <= 3 ? "error" : sev === 4 ? "warning" : sev <= 6 ? "info" : "quiet";
}

function isLevel(v: unknown): v is Level {
	return v === "error" || v === "warning" || v === "info" || v === "quiet";
}

/** The parts of a line or an entry the level is read from. */
export interface Loud {
	level?: Level | string;
	severity?: number;
	sev?: number;
	repeat?: number;
	/** A command line's kind: an unexplained `fail` is a refusal. */
	kind?: string;
}

/** The line's level: gs's where it sent one, else its severity, else (a command line) its kind. */
export function levelOf(l: Loud): Level {
	if (isLevel(l.level)) return l.level;
	const sev = l.severity ?? l.sev;
	if (sev !== undefined) return levelOfSeverity(sev);
	return l.kind === "fail" ? "error" : "info";
}

export interface Presentation {
	level: Level;
	/** Interrupts as a toast (and the Logs banner). A repeat does not, unless it is red: a red one is
	 *  raised again, so a dismissed failsafe that fires again is seen again. */
	toast: boolean;
	/** Stays until clicked away. */
	sticky: boolean;
}

export function present(l: Loud): Presentation {
	const level = levelOf(l);
	const first = (l.repeat ?? 1) <= 1;
	return { level, toast: level === "error" || (level === "warning" && first), sticky: level === "error" };
}

/** Worst first. */
export function levelRank(l: Level): number {
	return RANK[l];
}

/** Text colour for a level. */
export const LEVEL_TONE: Record<Level, string> = {
	error: "text-red-400", warning: "text-amber-400", info: "text-white/70", quiet: "text-white/40",
};

import { FAULT_KINDS, type FaultEvent, type PlannedFault } from "@/lib/ops";

// The Run tab's timeline: what is due when, and what has happened, on one
// strip that scrolls with the session clock. Time is T+ seconds from the arm,
// the clock time triggers count from (gs practice.py).

/** How long a fault lasts once fired, s, or null for "until cleared". */
export function faultDurationS(f: PlannedFault): number | null {
	const p = f.params;
	if (f.kind === "gust") return Number(p.rampS) + Number(p.holdS);
	const d = Number(p.durationS);
	return d > 0 ? d : null;
}

export type BarState = "planned" | "firing" | "active" | "cleared" | "failed" | "skipped";

export interface TimelineBar {
	id: string;
	label: string;
	startS: number;
	/** null: still going, or lasts until cleared -- drawn to the window's edge. */
	endS: number | null;
	state: BarState;
	/** Stacked so bars that overlap in time do not cover each other. */
	lane: number;
}

export interface Timeline {
	bars: TimelineBar[];
	/** Waypoint triggers have no time until the aircraft gets there. */
	atWaypoint: { id: string; label: string; seq: number }[];
	/** The next scheduled fault still to fire, if any. */
	next: { label: string; inS: number } | null;
	lanes: number;
}

export function faultLabel(f: PlannedFault): string {
	return f.label || FAULT_KINDS[f.kind].label.replace(/ \(.*\)$/, "");
}

/**
 * Lay the plan and the session out in time. A fault that has fired is drawn
 * where it really happened (fired by hand, early or late, it moves); one
 * still to come where its trigger puts it. By-hand faults that have not fired
 * have no place in time and are left to the buttons.
 */
export function layoutTimeline(faults: PlannedFault[], events: FaultEvent[], nowS: number): Timeline {
	const byId = new Map(events.map((e) => [e.faultId, e]));
	const bars: Omit<TimelineBar, "lane">[] = [];
	const atWaypoint: Timeline["atWaypoint"] = [];
	let next: Timeline["next"] = null;

	for (const f of faults) {
		const e = byId.get(f.id);
		const label = faultLabel(f);
		const fired = e && e.state !== "pending" && e.state !== "skipped" && e.firedAtS !== undefined && e.firedAtS !== null;
		if (fired) {
			const end = e.clearedAtS ?? e.clearsAtS ?? null;
			bars.push({ id: f.id, label, startS: e.firedAtS!, endS: end, state: e.state as BarState });
			continue;
		}
		if (e?.state === "skipped") continue;
		if (f.trigger.at === "time") {
			const d = faultDurationS(f);
			bars.push({ id: f.id, label, startS: f.trigger.s, endS: d === null ? null : f.trigger.s + d, state: "planned" });
			const inS = f.trigger.s - nowS;
			if (inS >= 0 && (next === null || inS < next.inS)) next = { label, inS };
		} else if (f.trigger.at === "waypoint") {
			atWaypoint.push({ id: f.id, label, seq: f.trigger.seq });
		}
	}

	// Greedy lanes: each bar takes the first lane whose last bar has ended.
	bars.sort((a, b) => a.startS - b.startS);
	const laneEnds: number[] = [];
	const laid = bars.map((b) => {
		let lane = laneEnds.findIndex((end) => end <= b.startS);
		if (lane < 0) { lane = laneEnds.length; laneEnds.push(0); }
		laneEnds[lane] = b.endS ?? Number.POSITIVE_INFINITY;
		return { ...b, lane };
	});
	return { bars: laid, atWaypoint, next, lanes: Math.max(1, laneEnds.length) };
}

/** Tick marks for a window: every 30 s, labelled each minute. */
export function timelineTicks(fromS: number, toS: number): { s: number; label: string | null }[] {
	const out: { s: number; label: string | null }[] = [];
	for (let s = Math.ceil(fromS / 30) * 30; s <= toS; s += 30) {
		out.push({ s, label: s % 60 === 0 ? `${s < 0 ? "-" : ""}${Math.floor(Math.abs(s) / 60)}:00` : null });
	}
	return out;
}

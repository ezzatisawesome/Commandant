// A sensor calibration as PX4 reports it. PX4 runs the calibration itself (MAV_CMD_PREFLIGHT_CALIBRATION) and
// says what it is doing in STATUSTEXT lines that start "[cal] " (src/modules/commander/calibration_messages.h):
// started, progress <n>, the side to turn to, done, failed, cancelled. This follows those lines; it never decides
// a calibration succeeded on its own. Silence for CAL_SILENCE_MS is a failure as far as the operator can tell.
// Pure: the page feeds it the log's lines and the clock.

import { CAL_PREFIX, CAL_SILENCE_MS, CALIBRATIONS } from "@/link/protocol.gen";

export type CalWhat = keyof typeof CALIBRATIONS;
export type CalPhase = "idle" | "asked" | "running" | "done" | "failed" | "cancelled";

export interface CalState {
	what: CalWhat | null;
	phase: CalPhase;
	/** 0..100, as PX4 last said. */
	progress: number;
	/** PX4's own words, newest last. */
	said: string[];
	/** The sides an accelerometer or magnetometer calibration still wants ("back front left"). */
	pending: string | null;
	/** Why it failed, in PX4's words where it said any. */
	why: string | null;
	/** When PX4 (or the operator) last moved it on, ms. */
	at: number;
}

export const CAL_IDLE: CalState = { what: null, phase: "idle", progress: 0, said: [], pending: null, why: null, at: 0 };

export type CalEvent =
	| { type: "asked"; what: CalWhat; at: number }
	| { type: "refused"; text: string; at: number }
	| { type: "line"; text: string; at: number }
	| { type: "tick"; at: number }
	| { type: "reset" };

/** What the operator does for each calibration, before and while PX4 runs it. */
export const CAL_STEPS: Record<CalWhat, string[]> = {
	gyro: ["Put the vehicle down and do not touch it until PX4 says done."],
	accel: ["PX4 asks for six orientations, one at a time: turn the vehicle so the named side faces DOWN and hold it still.",
		"Each side is done when PX4 says so; the list below shows the sides still wanted."],
	mag: ["Away from metal and motors: rotate the vehicle slowly about every axis, each side down in turn, until PX4 says done."],
	level: ["Set the vehicle on a level surface in its flying attitude and do not touch it until PX4 says done."],
	airspeed: ["Cover the pitot so no air moves while PX4 takes the zero offset.",
		"When PX4 asks, blow into the pitot tube until it says done."],
};

const MAX_SAID = 40;

export function calReduce(s: CalState, e: CalEvent): CalState {
	switch (e.type) {
		case "reset": return CAL_IDLE;
		case "asked": return { ...CAL_IDLE, what: e.what, phase: "asked", at: e.at };
		case "refused":
			return s.phase === "asked" ? { ...s, phase: "failed", why: e.text, at: e.at } : s;
		case "tick":
			if ((s.phase === "asked" || s.phase === "running") && e.at - s.at > CAL_SILENCE_MS) {
				return { ...s, phase: "failed", why: `PX4 said nothing about the calibration for ${CAL_SILENCE_MS / 1000} s` };
			}
			return s;
		case "line": {
			if (!e.text.startsWith(CAL_PREFIX) || s.phase === "idle") return s;
			const body = e.text.slice(CAL_PREFIX.length).trim();
			const said = [...s.said, body].slice(-MAX_SAID);
			const next: CalState = { ...s, said, at: e.at };
			const m = /^progress <(\d+)>/.exec(body);
			if (m) return { ...next, phase: "running", progress: Math.min(100, Number(m[1])) };
			if (/^calibration started/.test(body)) return { ...next, phase: "running" };
			if (/^calibration done/.test(body)) return { ...next, phase: "done", progress: 100, pending: null };
			if (/^calibration failed/.test(body)) return { ...next, phase: "failed", why: body.replace(/^calibration failed:?\s*/, "") || "PX4 says it failed" };
			if (/^calibration cancel/.test(body)) return { ...next, phase: "cancelled" };
			const p = /^pending:\s*(.*)$/.exec(body);
			if (p) return { ...next, phase: "running", pending: p[1].trim() || null };
			return { ...next, phase: s.phase === "asked" ? "running" : s.phase };
		}
	}
}

export function calRunning(s: CalState): boolean {
	return s.phase === "asked" || s.phase === "running";
}

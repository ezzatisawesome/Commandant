// A sensor calibration as PX4 reports it. PX4 runs the calibration itself (MAV_CMD_PREFLIGHT_CALIBRATION) and
// says what it is doing in STATUSTEXT lines that start "[cal] " (src/modules/commander/calibration_messages.h):
// started, progress <n>, the side to turn to, done, failed, cancelled. This follows those lines; it never decides
// a calibration succeeded on its own. Silence for CAL_SILENCE_MS is a failure as far as the operator can tell.
// Pure: the page feeds it the log's lines and the clock.

import { CAL_PREFIX, CAL_SILENCE_MS, CALIBRATIONS } from "@/link/protocol.gen";
import { diff, type ParamChange } from "./paramSet";

export type CalWhat = keyof typeof CALIBRATIONS;
export type CalPhase = "idle" | "asked" | "running" | "done" | "failed" | "cancelled";

/** PX4's names for the six sides (calibration_routines.cpp detect_orientation_str): the side facing DOWN. */
export const SIDES = ["down", "front", "back", "left", "right", "up"] as const;
export type Side = (typeof SIDES)[number];
const isSide = (w: string): w is Side => (SIDES as readonly string[]).includes(w);

/** What the operator does right now, from PX4's latest words. */
export type CalStep =
	| { kind: "side"; side: Side }        // put it on this side
	| { kind: "hold"; side: Side | null } // it is on a side: hold it still
	| { kind: "rotate"; side: Side | null }
	| { kind: "still" }                   // do not touch it
	| { kind: "cover" }                   // cover the pitot
	| { kind: "blow" };                   // blow into the pitot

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
	/** The sides PX4 has said are done. */
	done: Side[];
	/** What to do now, or null before PX4 has said. */
	step: CalStep | null;
}

export const CAL_IDLE: CalState = { what: null, phase: "idle", progress: 0, said: [], pending: null, why: null, at: 0, done: [], step: null };

export type CalEvent =
	| { type: "asked"; what: CalWhat; at: number }
	| { type: "refused"; text: string; at: number }
	| { type: "line"; text: string; at: number }
	| { type: "tick"; at: number }
	| { type: "reset" };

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
			const m = /^(?:(\w+) side calibration: )?progress <(\d+)>/.exec(body);
			if (m) return { ...next, phase: "running", progress: Math.min(100, Number(m[2])) };
			if (/^calibration started/.test(body)) return { ...next, phase: "running", step: s.what === "gyro" || s.what === "level" ? { kind: "still" } : next.step };
			if (/^calibration done/.test(body)) return { ...next, phase: "done", progress: 100, pending: null, step: null };
			if (/^calibration failed/.test(body)) return { ...next, phase: "failed", why: body.replace(/^calibration failed:?\s*/, "") || "PX4 says it failed" };
			if (/^calibration cancel/.test(body)) return { ...next, phase: "cancelled" };
			const p = /^pending:\s*(.*)$/.exec(body);
			if (p) {
				const pending = p[1].trim() || null;
				const first = pending?.split(/\s+/).find(isSide);
				return { ...next, phase: "running", pending, step: first ? { kind: "side", side: first } : next.step };
			}
			const running = { ...next, phase: s.phase === "asked" ? "running" as const : s.phase };
			const side = (w: string | undefined) => (w && isSide(w) ? w : null);
			let w: RegExpExecArray | null;
			if ((w = /^(\w+) side done/.exec(body)) && side(w[1])) {
				const done = [...new Set([...s.done, side(w[1])!])];
				const nextSide = (s.pending?.split(/\s+/) ?? []).find((x): x is Side => isSide(x) && !done.includes(x));
				return { ...running, done, step: nextSide ? { kind: "side", side: nextSide } : running.step };
			}
			if ((w = /^(\w+) orientation detected/.exec(body)) || (w = /^Hold still, measuring (\w+) side/.exec(body)))
				return { ...running, step: { kind: "hold", side: side(w[1]) } };
			if (/^Rotate vehicle/.test(body)) {
				const on = s.step && "side" in s.step ? s.step.side : null;
				return { ...running, step: { kind: "rotate", side: on } };
			}
			if (/hold still/i.test(body) && /motion/.test(body)) return { ...running, step: { kind: "still" } };
			if (/not measuring wind/.test(body)) return { ...running, step: { kind: "cover" } };
			if (/Blow into|Create air pressure/.test(body)) return { ...running, step: { kind: "blow" } };
			return running;
		}
	}
}

export function calRunning(s: CalState): boolean {
	return s.phase === "asked" || s.phase === "running";
}

/** The operator's words for a side PX4 names (the side facing down). */
export const SIDE_WORDS: Record<Side, string> = {
	down: "Level, right way up", front: "Nose down", back: "Tail down",
	left: "Left wing down", right: "Right wing down", up: "Upside down",
};

/** The one prompt shown while a calibration runs: a big line and a small one. */
export function calPrompt(step: CalStep | null): { big: string; small: string | null } | null {
	if (!step) return null;
	switch (step.kind) {
		case "side": return { big: SIDE_WORDS[step.side], small: "Set it down like this and hold still" };
		case "hold": return { big: "Hold still", small: step.side ? SIDE_WORDS[step.side] : null };
		case "rotate": return { big: "Rotate slowly", small: step.side ? `${SIDE_WORDS[step.side]}, turn it all the way round` : "Turn it all the way round" };
		case "still": return { big: "Don't touch it", small: null };
		case "cover": return { big: "Cover the pitot", small: "No air moving over it" };
		case "blow": return { big: "Blow into the pitot", small: null };
	}
}

// --- calibrated, from the board's own params ------------------------------------------------

export type SensorStatus = "calibrated" | "not" | "absent" | "unknown";

const ids = (board: Record<string, number>, type: string) =>
	Object.keys(board).filter((k) => new RegExp(`^CAL_${type}\\d_ID$`).test(k)).map((k) => ({ k, v: board[k] }));

/** Is this sensor calibrated, by the params PX4 sets? PX4's own check (HealthAndArmingChecks: a CAL_<T>n_ID
 *  holding the live sensor's device id) needs the device id, which MAVLink does not carry; a slot holding any
 *  device id is the param side of it. A compass also needs its slot enabled (PRIO > 0), and none fitted
 *  (SYS_HAS_MAG 0) is absent. Level is SENS_BOARD_X/Y_OFF away from 0, airspeed SENS_DPRES_OFF. */
export function sensorStatus(what: CalWhat, board: Record<string, number>): SensorStatus {
	if (Object.keys(board).length === 0) return "unknown";
	switch (what) {
		case "gyro": case "accel": {
			const slots = ids(board, what === "gyro" ? "GYRO" : "ACC");
			if (slots.length === 0) return "unknown";
			return slots.some((s) => s.v !== 0) ? "calibrated" : "not";
		}
		case "mag": {
			if (board.SYS_HAS_MAG === 0) return "absent";
			const slots = ids(board, "MAG");
			if (slots.length === 0) return "unknown";
			return slots.some((s) => s.v !== 0 && (board[s.k.replace(/_ID$/, "_PRIO")] ?? 1) > 0) ? "calibrated" : "not";
		}
		case "level":
			if (board.SENS_BOARD_X_OFF === undefined) return "unknown";
			return board.SENS_BOARD_X_OFF !== 0 || (board.SENS_BOARD_Y_OFF ?? 0) !== 0 ? "calibrated" : "not";
		case "airspeed":
			if (board.SENS_DPRES_OFF === undefined) return "absent";
			return board.SENS_DPRES_OFF !== 0 ? "calibrated" : "not";
	}
}

/** The board against the calibration gs kept for it: the writes that put it back, or null when there is nothing
 *  to say (no copy, the board's table not read in full yet, or it already matches). `wiped`: the board holds no
 *  sensor calibration at all, which is a reset, not a recalibration elsewhere. */
export function calLost(saved: Record<string, number> | null | undefined, board: Record<string, number>):
	{ changes: ParamChange[]; wiped: boolean } | null {
	if (!saved || Object.keys(saved).length === 0) return null;
	const { changes, unknown } = diff(board, saved);
	if (unknown.length > 0 || changes.length === 0) return null;
	const wiped = !Object.entries(board).some(([k, v]) => /^CAL_(ACC|GYRO|MAG)\d_ID$/.test(k) && v !== 0);
	return { changes, wiped };
}

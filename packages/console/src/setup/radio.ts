// The radio, as PX4 reads it: a channel's microseconds through its calibration (RC<n>_MIN/TRIM/MAX/REV/DZ) to -1..1,
// the stick-to-function map, the flight-mode switch's slot, and the calibration wizard that writes RC<n>_* from what
// the sticks actually did. Pure: no store, no socket. The formulas are PX4's own (src/modules/rc_update), so the
// live preview is what PX4 will read, not an approximation of it.

import { RC_CHANNELS_MAX, RC_MAP, FLTMODE_SLOTS } from "@/link/protocol.gen";
import { GROUP_STALE_MS, groupAgeMs } from "@/scene/flightGeometry";
import type { TelemetryFrame } from "@/types/app";

export type Params = Record<string, number | undefined>;

export interface ChannelCal { min: number; trim: number; max: number; rev: boolean; dz: number }

/** A channel's calibration as the board holds it, or null while any of it is unread. */
export function channelCal(params: Params, ch: number): ChannelCal | null {
	const g = (k: string) => params[`RC${ch}_${k}`];
	const [min, trim, max, rev] = [g("MIN"), g("TRIM"), g("MAX"), g("REV")];
	if (min === undefined || trim === undefined || max === undefined || rev === undefined) return null;
	return { min, trim, max, rev: rev < 0, dz: g("DZ") ?? 0 };
}

/** PX4's normalisation (rc_update RCUpdate::Run): -1..1 about the trim, dead zone removed, reversed if REV < 0. */
export function normalise(us: number, c: ChannelCal): number {
	let v = 0;
	if (us > c.trim + c.dz) v = (us - c.trim - c.dz) / (c.max - c.trim - c.dz);
	else if (us < c.trim - c.dz) v = (us - c.trim + c.dz) / (c.trim - c.min - c.dz);
	if (!Number.isFinite(v)) v = 0;
	v = Math.max(-1, Math.min(1, v));
	return c.rev ? -v : v;
}

/** The mode slot (1..6) PX4 selects for a normalised switch value (rc_update UpdateManualSwitches). */
export function modeSlot(value: number): number {
	const n = FLTMODE_SLOTS;
	const half = 1 / n;
	const lo = -1 - 0.05;
	const hi = 1 + 0.05;
	const slot = Math.floor((((value - lo) * n + half) / (hi - lo)) + half) + 1;
	return Math.max(1, Math.min(n, slot));
}

/** Which channel each function reads (0 = unassigned), from RC_MAP_*. */
export function functionMap(params: Params): Record<keyof typeof RC_MAP, number> {
	const out = {} as Record<keyof typeof RC_MAP, number>;
	for (const [fn, name] of Object.entries(RC_MAP) as [keyof typeof RC_MAP, string][]) out[fn] = params[name] ?? 0;
	return out;
}

// --- the calibration wizard ----------------------------------------------------------------------------------
// centre the sticks (trims captured) -> move every stick and switch through its full travel (min and max
// tracked) -> review the result as a diff -> written as a set by setup/paramSet.ts.

export type CalStep = "idle" | "centre" | "travel" | "review";

export interface CalState {
	step: CalStep;
	/** Channels seen this calibration (RC_CHANNELS.chancount). */
	count: number;
	trim: number[];
	min: number[];
	max: number[];
	/** Why the wizard will not offer the result yet, or null. */
	problem: string | null;
}

export const CAL_IDLE: CalState = { step: "idle", count: 0, trim: [], min: [], max: [], problem: null };

/** A channel moved less than this (µs) did not move: its old calibration is kept. */
export const MIN_TRAVEL_US = 200;
/** PX4's bounds on RC<n>_MIN and RC<n>_MAX. */
export const RC_MIN_RANGE: [number, number] = [800, 1500];
export const RC_MAX_RANGE: [number, number] = [1500, 2200];

export type CalEvent =
	| { type: "start" }
	| { type: "capture_centre"; channels: number[] }
	| { type: "sample"; channels: number[] }
	| { type: "finish" }
	| { type: "cancel" };

export function calReduce(s: CalState, e: CalEvent): CalState {
	switch (e.type) {
		case "start": return { ...CAL_IDLE, step: "centre" };
		case "cancel": return CAL_IDLE;
		case "capture_centre": {
			if (s.step !== "centre") return s;
			const ch = e.channels.slice(0, RC_CHANNELS_MAX);
			if (ch.length === 0) return { ...s, problem: "no RC channels from PX4: is the receiver bound and its output plugged into RC IN?" };
			return { step: "travel", count: ch.length, trim: ch.slice(), min: ch.slice(), max: ch.slice(), problem: null };
		}
		case "sample": {
			if (s.step !== "travel") return s;
			const min = s.min.slice();
			const max = s.max.slice();
			for (let i = 0; i < s.count && i < e.channels.length; i++) {
				const v = e.channels[i];
				if (!(v > 0)) continue;            // 0 / UINT16_MAX: no value on this channel
				if (v < min[i]) min[i] = v;
				if (v > max[i]) max[i] = v;
			}
			return { ...s, min, max };
		}
		case "finish": {
			if (s.step !== "travel") return s;
			const moved = s.min.map((m, i) => s.max[i] - m >= MIN_TRAVEL_US);
			if (!moved.some(Boolean)) return { ...s, problem: `no channel moved ${MIN_TRAVEL_US} µs: move every stick and switch to both ends` };
			return { ...s, step: "review", problem: null };
		}
	}
}

/** The RC<n>_MIN/MAX/TRIM the wizard measured, for the channels that moved. A channel whose stick sits at one
 *  end at rest (the throttle) has its trim at that end, as PX4 expects. Out-of-range values are refused, not clamped. */
export function calResult(s: CalState): { values: Record<string, number>; refused: string[] } {
	const values: Record<string, number> = {};
	const refused: string[] = [];
	for (let i = 0; i < s.count; i++) {
		const ch = i + 1;
		const [min, max, trim] = [Math.round(s.min[i]), Math.round(s.max[i]), Math.round(s.trim[i])];
		if (max - min < MIN_TRAVEL_US) continue;
		if (min < RC_MIN_RANGE[0] || min > RC_MIN_RANGE[1]) { refused.push(`channel ${ch}: min ${min} µs is outside PX4's ${RC_MIN_RANGE.join("..")}`); continue; }
		if (max < RC_MAX_RANGE[0] || max > RC_MAX_RANGE[1]) { refused.push(`channel ${ch}: max ${max} µs is outside PX4's ${RC_MAX_RANGE.join("..")}`); continue; }
		values[`RC${ch}_MIN`] = min;
		values[`RC${ch}_MAX`] = max;
		values[`RC${ch}_TRIM`] = Math.max(min, Math.min(max, trim));
	}
	// The receiver's channel count (RC_CHANNELS.chancount) goes with the calibration: without it PX4 reads none of it.
	if (Object.keys(values).length) values[RC_CHAN_CNT] = s.count;
	return { values, refused };
}

/** How many channels PX4 reads. PX4 ignores the radio entirely while it is 0 (rc_update: `_rc_calibrated =
 *  RC_CHAN_CNT > 0`, and manual_control_input.valid follows it): the sticks and the mode switch do nothing. */
export const RC_CHAN_CNT = "RC_CHAN_CNT";

/** The board says its radio was never calibrated, so PX4 ignores the sticks and switches. Unread is not "no". */
export function radioUncalibrated(params: Params): boolean {
	return params[RC_CHAN_CNT] === 0;
}

/** RC<n>_REV for a channel the operator marked reversed (the stick moves the wrong way in the preview). */
export function reverseValue(reversed: boolean): number {
	return reversed ? -1 : 1;
}

/** RC_CHANNELS are arriving now, with at least one channel. */
export function rcArriving(f: TelemetryFrame | null | undefined): boolean {
	const age = groupAgeMs(f?.ages, "rc");
	return !!f && (f.rcCount ?? 0) > 0 && age !== null && age <= GROUP_STALE_MS;
}

export interface ReceiverState { kind: "ok" | "fail" | "heard" | "none"; text: string }

/** The receiver in words. PX4 sets its RC receiver sensor (SYS_STATUS, gs rcReceiver) present only once RC is
 *  valid, i.e. after calibration (RC_CHAN_CNT > 0): channels arriving with no such sensor is a receiver PX4 hears
 *  and does not use, never "no receiver". */
export function receiverState(f: TelemetryFrame | null | undefined): ReceiverState {
	if (f?.rcReceiver === "ok") return { kind: "ok", text: "Receiver OK" };
	if (f?.rcReceiver === "fail") return { kind: "fail", text: "Receiver failing" };
	if (rcArriving(f)) return { kind: "heard", text: "Receiver heard — PX4 isn't using it until the radio is calibrated" };
	return { kind: "none", text: "No receiver" };
}

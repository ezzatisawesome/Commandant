// The radio, as PX4 reads it: a channel's microseconds through its calibration (RC<n>_MIN/TRIM/MAX/REV/DZ) to -1..1,
// the stick-to-function map, the flight-mode switch's slot, and the calibration wizard that writes RC<n>_* from what
// the sticks actually did. Pure: no store, no socket. The formulas are PX4's own (src/modules/rc_update), so the
// live preview is what PX4 will read, not an approximation of it.

import { RC_STATES, FLIGHT_MODE_GROUPS, FLTMODE_PARAM, FLTMODE_REPORTS, RC_CHAN_CNT_PARAM, RC_CHANNELS_MAX, RC_MAP, RC_MAX_RANGE, RC_MIN_RANGE, FLTMODE_SLOTS } from "@/link/protocol.gen";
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
// centre the sticks (trims captured) -> move every stick and flip the switch (min, max and the switch's positions
// tracked, each mapped function ticked once covered) -> Finish writes the result as a set (setup/paramSet.ts).
// The state is plain data so the page can keep it across a reload (calSave / calLoad).

export type CalStep = "idle" | "centre" | "travel" | "write";

export interface CalState {
	step: CalStep;
	/** Channels seen this calibration (RC_CHANNELS.chancount). */
	count: number;
	trim: number[];
	min: number[];
	max: number[];
	/** Distinct steady values seen on each channel (a switch's positions), at most LEVELS_KEPT each. */
	levels: number[][];
	/** Why the wizard will not offer the result yet, or null. */
	problem: string | null;
}

export const CAL_IDLE: CalState = { step: "idle", count: 0, trim: [], min: [], max: [], levels: [], problem: null };

/** A channel moved less than this (µs) did not move: its old calibration is kept. */
export const MIN_TRAVEL_US = 200;
/** A stick has covered its travel once it has spanned this much (µs): most of a 1000..2000 µs radio's 1000. */
export const STICK_COVER_US = 700;
/** Two switch values closer than this (µs) are the same position. */
export const LEVEL_SEP_US = 100;
const LEVELS_KEPT = 8;
/** PX4's bounds on RC<n>_MIN and RC<n>_MAX. */
export { RC_MIN_RANGE, RC_MAX_RANGE };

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
			return { step: "travel", count: ch.length, trim: ch.slice(), min: ch.slice(), max: ch.slice(), levels: ch.map((v) => (v > 0 ? [v] : [])), problem: null };
		}
		case "sample": {
			if (s.step !== "travel") return s;
			const min = s.min.slice();
			const max = s.max.slice();
			const levels = s.levels.slice();
			for (let i = 0; i < s.count && i < e.channels.length; i++) {
				const v = e.channels[i];
				if (!(v > 0)) continue;            // 0 / UINT16_MAX: no value on this channel
				if (v < min[i]) min[i] = v;
				if (v > max[i]) max[i] = v;
				const seen = levels[i] ?? [];
				if (seen.length < LEVELS_KEPT && seen.every((l) => Math.abs(l - v) >= LEVEL_SEP_US)) levels[i] = [...seen, v];
			}
			return { ...s, min, max, levels };
		}
		case "finish": {
			if (s.step !== "travel") return s;
			const moved = s.min.map((m, i) => s.max[i] - m >= MIN_TRAVEL_US);
			if (!moved.some(Boolean)) return { ...s, problem: `no channel moved ${MIN_TRAVEL_US} µs: move every stick and switch to both ends` };
			return { ...s, step: "write", problem: null };
		}
	}
}

/** The functions the travel step checks off, in the order the card lists them. */
export const CAL_FUNCTIONS = [["throttle", "Throttle"], ["roll", "Roll"], ["pitch", "Pitch"], ["yaw", "Yaw"], ["mode", "Mode switch"]] as const;

export interface CalCheck { fn: (typeof CAL_FUNCTIONS)[number][0]; label: string; ch: number; done: boolean }

/** The mode switch's positions to see: as many as COM_FLTMODE assigns, 2..3 (a three-position switch by default). */
export function switchPositions(params: Params): number {
	let n = 0;
	for (let i = 1; i <= FLTMODE_SLOTS; i++) { const v = params[`${FLTMODE_PARAM}${i}`]; if (v !== undefined && v !== -1) n++; }
	return n === 0 ? 3 : Math.max(2, Math.min(3, n));
}

/** Each mapped function (RC_MAP_*, the board's) and whether the travel so far has covered it: a stick its whole
 *  travel (STICK_COVER_US), the mode switch its positions. A function mapped to no channel is not listed. */
export function calChecklist(s: CalState, params: Params): CalCheck[] {
	const out: CalCheck[] = [];
	for (const [fn, label] of CAL_FUNCTIONS) {
		const ch = params[RC_MAP[fn]] ?? 0;
		if (!ch || ch > s.count) continue;
		const i = ch - 1;
		const done = fn === "mode"
			? (s.levels[i]?.length ?? 0) >= switchPositions(params)
			: (s.max[i] ?? 0) - (s.min[i] ?? 0) >= STICK_COVER_US;
		out.push({ fn, label, ch, done });
	}
	return out;
}

/** The wizard as it may be kept across a reload: only the steps that are the operator's work in progress. */
export function calSave(s: CalState): string | null {
	return s.step === "centre" || s.step === "travel" ? JSON.stringify(s) : null;
}

/** A kept wizard, or idle when there is none or it is not one this page wrote. */
export function calLoad(text: string | null): CalState {
	if (!text) return CAL_IDLE;
	try {
		const s = JSON.parse(text) as CalState;
		const nums = (a: unknown) => Array.isArray(a) && a.every((v) => typeof v === "number");
		if ((s.step !== "centre" && s.step !== "travel") || typeof s.count !== "number" || !nums(s.trim) || !nums(s.min) || !nums(s.max)
			|| !Array.isArray(s.levels) || !s.levels.every(nums)) return CAL_IDLE;
		return { step: s.step, count: s.count, trim: s.trim, min: s.min, max: s.max, levels: s.levels, problem: null };
	} catch {
		return CAL_IDLE;
	}
}

/** The RC<n>_MIN/MAX/TRIM the wizard measured, for the channels that moved. A channel whose stick sits at one
 *  end at rest (the throttle) has its trim at that end, as PX4 expects. Out-of-range values are refused, not clamped. */
/** The channels whose trim is the stick's rest position, captured at "sticks centred": the four sticks. Every other
 *  channel (the mode switch, aux switches and knobs) has no rest position, so its trim is the middle of its travel,
 *  as QGroundControl sets it: a switch trimmed at one end shifts PX4's mode slots by half a step (bench, 2026-12-06:
 *  up gave Altitude, middle gave nothing). */
export function stickChannels(params: Params): Set<number> {
	return new Set((["roll", "pitch", "yaw", "throttle"] as const).map((fn) => params[RC_MAP[fn]] ?? 0).filter((ch) => ch > 0));
}

export function calResult(s: CalState, sticks: Set<number>): { values: Record<string, number>; refused: string[] } {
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
		values[`RC${ch}_TRIM`] = sticks.has(ch) ? Math.max(min, Math.min(max, trim)) : Math.round((min + max) / 2);
	}
	// The receiver's channel count (RC_CHANNELS.chancount) goes with the calibration: without it PX4 reads none of it.
	if (Object.keys(values).length) values[RC_CHAN_CNT] = s.count;
	return { values, refused };
}

/** How many channels PX4 reads. PX4 ignores the radio entirely while it is 0 (rc_update: `_rc_calibrated =
 *  RC_CHAN_CNT > 0`, and manual_control_input.valid follows it): the sticks and the mode switch do nothing. */
export const RC_CHAN_CNT = RC_CHAN_CNT_PARAM;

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

export interface ReceiverState { kind: (typeof RC_STATES)[number]; text: string }

const RECEIVER_WORDS: Record<ReceiverState["kind"], string> = {
	ok: "Receiver OK", fail: "Receiver failing",
	heard: "Receiver heard", none: "No receiver",
};

/** The receiver in words. The rule is gs's (protocol.py rc_state, the frame's `rcState`): PX4 sets its RC receiver
 *  sensor present only once RC is valid (after calibration), so channels arriving with no such sensor is a
 *  receiver PX4 hears and does not use, never "no receiver". */
export function receiverState(f: TelemetryFrame | null | undefined): ReceiverState {
	const kind = f?.rcState ?? "none";
	return { kind, text: RECEIVER_WORDS[kind] };
}

/** A COM_FLTMODE value's name, from the fixed list; -1 is unassigned. */
export function modeName(v: number | undefined): string {
	if (v === undefined) return "not read";
	if (v === -1) return "unassigned";
	for (const group of Object.values(FLIGHT_MODE_GROUPS)) if (group[v]) return group[v];
	return `mode ${v} (not in this page's list)`;
}

// --- the pilot's commands, live ------------------------------------------------------------------------------
// What the pilot is commanding, drawn from gs's raw RC_CHANNELS (the frame's rc<n>) and the BOARD's own map and
// calibration (RC_MAP_*, RC<n>_*, COM_FLTMODE<n>). Nothing here is assumed about the radio: an unmapped function
// or a channel whose calibration is unread has no position, and none is drawn.

/** Where a stick sits, -1..1 (up/right positive), as PX4 reads it. A throttle trimmed at its bottom reads 0..1 in
 *  PX4; on a gimbal its travel is the whole square. */
export function stickPos(us: number, c: ChannelCal): number {
	const n = normalise(us, c);
	if (c.trim - c.min > c.dz) return n;
	return c.rev ? 1 + 2 * n : 2 * n - 1;
}

export interface RcAxis {
	ch: number;
	us: number;
	/** -1..1, or null while the board's calibration of the channel is unread. */
	pos: number | null;
}

export interface RcAux { name: string; ch: number; us: number; pos: number | null }

export interface RcModeSwitch {
	ch: number;
	/** The assigned slots, in order: what each position of the switch selects. */
	positions: { slot: number; mode: string }[];
	/** The slot the switch is in now, or null while its calibration is unread. */
	slot: number | null;
	/** The mode PX4 reports (HEARTBEAT), by name; null if PX4 has not said. */
	px4: string | null;
	/** What PX4 reports for the switch's mode; differs from `px4` when PX4 flies something else. */
	expected: string | null;
}

export type RcLive =
	| { state: "none"; text: string; tone: "off" | "lost" }
	| {
		state: "live";
		receiver: ReceiverState;
		rssi: number | null;
		count: number;
		uncalibrated: boolean;
		sticks: Record<"roll" | "pitch" | "yaw" | "throttle", RcAxis | null>;
		mode: RcModeSwitch | null;
		aux: RcAux[];
	};

const STICK_FNS = ["roll", "pitch", "yaw", "throttle"] as const;

/** The name a reported mode string reads as: the COM_FLTMODE name that PX4 reports it for, else PX4's own word. */
export function reportedName(mode: string): string {
	const v = Object.entries(FLTMODE_REPORTS).find(([, m]) => m === mode)?.[0];
	return v === undefined ? mode : modeName(Number(v));
}

function axis(f: TelemetryFrame, params: Params, ch: number): RcAxis | null {
	if (!ch) return null;
	const us = f[`rc${ch as 1}`];
	if (typeof us !== "number") return null;
	const c = channelCal(params, ch);
	return { ch, us, pos: c ? stickPos(us, c) : null };
}

/** The pilot's commands in one frame: one plain line when there is no RC, else every mapped function. */
export function rcLive(f: TelemetryFrame | null | undefined, params: Params): RcLive {
	const receiver = receiverState(f);
	if (!f || !rcArriving(f)) {
		const age = groupAgeMs(f?.ages, "rc");
		if (receiver.kind === "fail") return { state: "none", tone: "lost", text: "RC lost · PX4 reports the receiver failing" };
		if (age === null || f?.rcCount === undefined) return { state: "none", tone: "off", text: "No RC" };
		if (age > GROUP_STALE_MS) return { state: "none", tone: "lost", text: `RC lost · nothing from PX4 for ${Math.round(age / 1000)} s` };
		return { state: "none", tone: "lost", text: "RC lost · the receiver gives no signal" };
	}
	if (receiver.kind === "fail") return { state: "none", tone: "lost", text: "RC lost · PX4 reports the receiver failing" };

	const sticks = Object.fromEntries(STICK_FNS.map((fn) => [fn, axis(f, params, params[RC_MAP[fn]] ?? 0)])) as Record<(typeof STICK_FNS)[number], RcAxis | null>;

	let mode: RcModeSwitch | null = null;
	const modeCh = params[RC_MAP.mode] ?? 0;
	if (modeCh) {
		const positions: RcModeSwitch["positions"] = [];
		for (let i = 1; i <= FLTMODE_SLOTS; i++) {
			const v = params[`${FLTMODE_PARAM}${i}`];
			if (v !== undefined && v !== -1) positions.push({ slot: i, mode: modeName(v) });
		}
		const a = axis(f, params, modeCh);
		const c = channelCal(params, modeCh);
		const slot = a && c ? modeSlot(normalise(a.us, c)) : null;
		const v = slot === null ? undefined : params[`${FLTMODE_PARAM}${slot}`];
		mode = {
			ch: modeCh, positions, slot,
			px4: f.mode ? reportedName(f.mode) : null,
			expected: v === undefined || v === -1 ? null : FLTMODE_REPORTS[v] ? reportedName(FLTMODE_REPORTS[v]) : null,
		};
	}

	const shown = new Set([...STICK_FNS.map((fn) => RC_MAP[fn]), RC_MAP.mode]);
	const aux: RcAux[] = [];
	for (const [name, ch] of Object.entries(params)) {
		const m = /^RC_MAP_(\w+)$/.exec(name);
		if (!m || shown.has(name as never) || !ch || ch < 1 || ch > RC_CHANNELS_MAX) continue;
		const a = axis(f, params, ch);
		if (a) aux.push({ name: m[1].replace(/_SW$/, "").replace(/_/g, " ").toLowerCase(), ...a });
	}
	aux.sort((x, y) => x.ch - y.ch || x.name.localeCompare(y.name));

	return { state: "live", receiver, rssi: f.rcRssi ?? null, count: f.rcCount ?? 0, uncalibrated: radioUncalibrated(params), sticks, mode, aux };
}

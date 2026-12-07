// The aircraft's control surfaces as AircraftSim states them (airframe.toml [[controls.surface]], joined to px4.toml's
// output by AircraftSim's px4/surfaces.py, sent by gs in `aircraft_params.controls`): per surface a map from the pulse
// on its output to its deflection, measured points joined by straight lines. The console parses no aircraft file and
// holds no surface number of its own: every angle drawn comes through this map. Pure.
//
// Signs: AircraftSim's deflections are the aerodynamic standard (pitch + trailing edge down, i.e. an all-moving stab's
// leading edge up; roll + right aileron trailing edge down; yaw + trailing edge left). The model's animation extras
// (scene/modelAnimation.ts SurfaceSpec) use PX4's sign, the opposite on all three axes (nose-up, roll-right,
// nose-right), so `modelDeg` negates.

import type { OutputRow } from "./outputs";

export type SurfaceAxis = "pitch" | "roll" | "yaw";

export interface SurfaceOutput {
	output: string;
	role: string | null;
	minUs: number;
	maxUs: number;
	disarmedUs: number;
	/** PX4 reverses this output (PWM_*_REV): its +1 is minUs. The map is in wire pulses, so it applies as is. */
	reversed: boolean;
}

export interface Surface {
	name: string;
	axis: SurfaceAxis;
	kind: "hinged" | "all_moving";
	pwmUs: number[];
	deflectionDeg: number[];
	neutralDeg: number;
	pivotChordFraction: number | null;
	source: string;
	measured: boolean;
	convention: string | null;
	/** The real output driving it, or null where px4.toml states no real wiring. */
	output: SurfaceOutput | null;
}

export interface Controls {
	file: string | null;
	surfaces: Surface[];
}

/** The model channel each axis drives (scene/modelAnimation.ts SurfaceSpec.channel). */
export const CHANNEL: Record<SurfaceAxis, "elevator" | "aileron" | "rudder"> = { pitch: "elevator", roll: "aileron", yaw: "rudder" };

/** The deflection at a pulse, deg (aero standard): straight lines between the measured points, held at the end
 *  points beyond them (a pulse the output never sends was not measured). */
export function deflectionAt(s: Surface, us: number): number {
	const xs = s.pwmUs, ys = s.deflectionDeg;
	if (!(xs.length >= 2) || !Number.isFinite(us)) return 0;
	if (us <= xs[0]) return ys[0];
	for (let i = 1; i < xs.length; i++) {
		if (us <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (us - xs[i - 1]) / (xs[i] - xs[i - 1]);
	}
	return ys[ys.length - 1];
}

/** What a deflection does, in words: "nose-down" for a + pitch surface, and so on (aero standard). */
export function effect(axis: SurfaceAxis, deg: number): string {
	if (deg === 0) return "neutral";
	const [plus, minus] = { pitch: ["nose-down", "nose-up"], roll: ["roll left", "roll right"], yaw: ["yaw left", "yaw right"] }[axis];
	return deg > 0 ? plus : minus;
}

/** An aero-standard deflection as the model's extras count it (PX4's sign). */
export function modelDeg(deg: number): number {
	return deg === 0 ? 0 : -deg;
}

/** The pulse PX4 puts on an output for a function value (-1..1 a servo, 0..1 a motor), reversal included. */
export function functionPulse(o: { minUs: number; maxUs: number; reversed: boolean }, value: number, motor = false): number {
	let f = motor ? value : (value + 1) / 2;
	if (o.reversed) f = 1 - f;
	return Math.round(o.minUs + f * (o.maxUs - o.minUs));
}

/** Where the live pulse of `output` comes from: SERVO_OUTPUT_RAW port 0 (gs `servo<n>`) reports the firmware's FIRST
 *  output instance, channel n. That is the bank's channel only when the board drives one bank; with two (MAIN and
 *  AUX, or HITL's HIL_ACT beside AUX) which instance came first is the firmware's start order, stated nowhere, so
 *  there is no live pulse, never a guessed one. */
export function liveKey(output: string, rows: OutputRow[]): { key: string } | { reason: string } {
	const bank = output.replace(/\d+$/, "");
	const banks = [...new Set(rows.map((r) => r.output.replace(/\d+$/, "")))];
	if (!banks.includes(bank)) return { reason: `the board drives nothing on ${output}` };
	if (banks.length > 1) return { reason: `the board drives ${banks.join(" and ")}: which one SERVO_OUTPUT_RAW reports is not stated` };
	return { key: `servo${Number(output.slice(bank.length))}` };
}

export interface SurfaceNow {
	surface: Surface;
	/** The pulse the angle is drawn from, and where it came from; null: drawn neutral, with `why`. */
	us: number | null;
	from: "live" | "test" | null;
	deg: number | null;
	why: string | null;
}

/** Each surface's angle now: from an actuator test in progress on its output (the pulse PX4 was told to drive), else
 *  from the output's live pulse, else neutral with the reason. */
export function surfacesNow(controls: Controls, rows: OutputRow[], frame: Record<string, unknown> | null,
	testing: { output: string; pwm: number | null } | null): SurfaceNow[] {
	return controls.surfaces.map((s) => {
		const o = s.output;
		if (!o) return { surface: s, us: null, from: null, deg: null, why: "no real output in px4.toml" };
		if (testing && testing.output === o.output && testing.pwm !== null) {
			return { surface: s, us: testing.pwm, from: "test", deg: deflectionAt(s, testing.pwm), why: null };
		}
		const k = liveKey(o.output, rows);
		if ("reason" in k) return { surface: s, us: null, from: null, deg: null, why: k.reason };
		const v = frame?.[k.key];
		if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
			return { surface: s, us: null, from: null, deg: null, why: `no live pulse on ${o.output}` };
		}
		return { surface: s, us: v, from: "live", deg: deflectionAt(s, v), why: null };
	});
}

/** The viewer's angle per model channel (PX4 sign), or null (neutral). */
export function channelDeg(now: SurfaceNow[]): Record<string, number | null> {
	const out: Record<string, number | null> = { aileron: null, elevator: null, rudder: null };
	for (const n of now) out[CHANNEL[n.surface.axis]] = n.deg === null ? null : modelDeg(n.deg);
	return out;
}

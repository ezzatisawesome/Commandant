// The board's outputs as its own params say: which function each output channel drives (PWM_MAIN_FUNCn,
// PWM_AUX_FUNCn, HIL_ACT_FUNCn), its PWM limits, and for a servo which control surface it is (CA_SV_CS<k>_TYPE).
// Read-only: the mapping is AircraftSim's px4.toml's ([[actuators]], "@wiring"), not this page's.
// And the surfaces' kinematics, which are the AIRFRAME's: [[controls.surface]] in AircraftSim's airframe.toml,
// PWM -> deflection as measured. Without that table no angle is drawn: never a guessed one.
// Pure.

import { ACTUATOR_TEST_SLOTS, OUTPUT_FUNC_MOTOR1, OUTPUT_FUNC_SERVO1, SURFACE_TYPES } from "@/link/protocol.gen";

export type Params = Record<string, number | undefined>;

/** The output banks a board may have, by the prefix of their params, and the label PX4's docs use. */
const BANKS: ReadonlyArray<{ prefix: string; label: string }> = [
	{ prefix: "PWM_MAIN", label: "MAIN" }, { prefix: "PWM_AUX", label: "AUX" }, { prefix: "HIL_ACT", label: "HIL" },
];

export interface OutputRow {
	/** "AUX6": the bank and channel, as the board's labels and px4.toml's [[actuators]] write it. */
	output: string;
	func: number;
	kind: "motor" | "servo" | "other";
	/** Motor n or Servo n (1-based), for the actuator test. */
	n: number | null;
	/** The surface a servo is (CA_SV_CS<n-1>_TYPE), or null. */
	surface: string | null;
	min: number | null;
	max: number | null;
	disarmed: number | null;
}

export function outputRows(params: Params): OutputRow[] {
	const rows: OutputRow[] = [];
	for (const { prefix, label } of BANKS) {
		for (let ch = 1; ch <= 16; ch++) {
			const func = params[`${prefix}_FUNC${ch}`];
			if (func === undefined || func === 0) continue;
			const motor = func >= OUTPUT_FUNC_MOTOR1 && func < OUTPUT_FUNC_MOTOR1 + ACTUATOR_TEST_SLOTS;
			const servo = func >= OUTPUT_FUNC_SERVO1 && func < OUTPUT_FUNC_SERVO1 + ACTUATOR_TEST_SLOTS;
			const n = motor ? func - OUTPUT_FUNC_MOTOR1 + 1 : servo ? func - OUTPUT_FUNC_SERVO1 + 1 : null;
			const type = servo && n !== null ? params[`CA_SV_CS${n - 1}_TYPE`] : undefined;
			rows.push({
				output: `${label}${ch}`, func, kind: motor ? "motor" : servo ? "servo" : "other", n,
				surface: type === undefined ? null : SURFACE_TYPES[type] ?? `surface type ${type}`,
				min: params[`${prefix}_MIN${ch}`] ?? null, max: params[`${prefix}_MAX${ch}`] ?? null,
				disarmed: params[`${prefix}_DIS${ch}`] ?? null,
			});
		}
	}
	return rows;
}

export function funcName(row: OutputRow): string {
	return row.kind === "motor" ? `Motor ${row.n}` : row.kind === "servo" ? `Servo ${row.n}` : `function ${row.func}`;
}

/** The PWM PX4 drives for a test value: a servo -1..1 spans MIN..MAX; a motor 0..1 spans MIN..MAX. */
export function testPwm(row: OutputRow, value: number): number | null {
	if (row.min === null || row.max === null) return null;
	const f = row.kind === "motor" ? value : (value + 1) / 2;
	return Math.round(row.min + f * (row.max - row.min));
}

// --- the airframe's surface kinematics --------------------------------------------------------------------

export interface SurfaceModel {
	name: string;
	output: string;
	pwmUs: number[];
	deflectionDeg: number[];
	rateDegS: number | null;
	lagS: number | null;
}

/** [[controls.surface]] tables out of airframe.toml (only the keys this page reads; a table missing its
 *  PWM or deflection list, or with lists of different lengths, is reported, not used). */
export function surfaceModels(toml: string): { surfaces: SurfaceModel[]; problems: string[] } {
	const surfaces: SurfaceModel[] = [];
	const problems: string[] = [];
	let cur: Record<string, string> | null = null;
	const tables: Record<string, string>[] = [];
	for (const raw of toml.split("\n")) {
		const line = raw.replace(/#.*$/, "").trim();
		if (!line) continue;
		if (line.startsWith("[")) {
			cur = line === "[[controls.surface]]" ? {} : null;
			if (cur) tables.push(cur);
			continue;
		}
		const m = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(line);
		if (cur && m) cur[m[1]] = m[2].trim();
	}
	const str = (v?: string) => (v ? v.replace(/^"(.*)"$/, "$1") : "");
	const arr = (v?: string) => (v && /^\[.*\]$/.test(v) ? v.slice(1, -1).split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x)) : []);
	const num = (v?: string) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
	tables.forEach((t, i) => {
		const s: SurfaceModel = { name: str(t.name), output: str(t.output), pwmUs: arr(t.pwm_us), deflectionDeg: arr(t.deflection_deg),
			rateDegS: num(t.rate_deg_s), lagS: num(t.lag_s) };
		if (!s.name || !s.output || s.pwmUs.length < 2 || s.pwmUs.length !== s.deflectionDeg.length) {
			problems.push(`[[controls.surface]] #${i + 1}${s.name ? ` (${s.name})` : ""}: needs name, output, and pwm_us and deflection_deg of the same length`);
			return;
		}
		surfaces.push(s);
	});
	return { surfaces, problems };
}

/** A surface's deflection at a PWM, deg: linear between the measured points, held at the ends. */
export function deflectionAt(s: SurfaceModel, pwm: number): number {
	const xs = s.pwmUs;
	const ys = s.deflectionDeg;
	const order = xs.map((x, i) => [x, ys[i]] as const).sort((a, b) => a[0] - b[0]);
	if (pwm <= order[0][0]) return order[0][1];
	for (let i = 1; i < order.length; i++) {
		const [x1, y1] = order[i];
		if (pwm <= x1) {
			const [x0, y0] = order[i - 1];
			return y0 + ((pwm - x0) / (x1 - x0)) * (y1 - y0);
		}
	}
	return order[order.length - 1][1];
}

/** The PWM gs's frame implies for a surface channel in flight: gs reports it as a percentage about 1500 µs,
 *  +-500 full scale (bridge.py pwm_pct), so this is that conversion undone. */
export function framePwm(pct: number | undefined | null): number | null {
	return typeof pct === "number" && Number.isFinite(pct) ? 1500 + pct * 5 : null;
}

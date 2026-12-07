// The board's outputs as its own params say: which function each output channel drives (PWM_MAIN_FUNCn,
// PWM_AUX_FUNCn, HIL_ACT_FUNCn), its PWM limits, and for a servo which control surface it is (CA_SV_CS<k>_TYPE).
// Read-only: the mapping is AircraftSim's px4.toml's ([[actuators]], "@wiring"), not this page's.
// The surfaces' kinematics are the AIRFRAME's ([[controls.surface]] in AircraftSim's airframe.toml, PWM -> deflection
// as measured), reaching the console through gs (setup/surfaces.ts). Without them no angle is drawn: never a guessed one.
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
	/** PX4 reverses this output (bit ch-1 of <bank>_REV): a servo's +1 drives MIN, not MAX. */
	reversed: boolean;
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
				reversed: ((params[`${prefix}_REV`] ?? 0) & (1 << (ch - 1))) !== 0,
			});
		}
	}
	return rows;
}

export function funcName(row: OutputRow): string {
	return row.kind === "motor" ? `Motor ${row.n}` : row.kind === "servo" ? `Servo ${row.n}` : `function ${row.func}`;
}

/** The PWM PX4 drives for a test value: a servo -1..1 spans MIN..MAX; a motor 0..1 spans MIN..MAX; a reversed output
 *  the other way (MAX..MIN). */
export function testPwm(row: OutputRow, value: number): number | null {
	if (row.min === null || row.max === null) return null;
	let f = row.kind === "motor" ? value : (value + 1) / 2;
	if (row.reversed) f = 1 - f;
	return Math.round(row.min + f * (row.max - row.min));
}

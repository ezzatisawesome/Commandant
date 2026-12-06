// What the console can say about an MPPT setting before PX4 does. PX4 is the authority (it DENIES what breaks
// its rules, mppt-px4-integration.md section 3); this only makes the reason visible before the click.

import { MPPT_VMAX_PARAM } from "@/link/protocol.gen";

/** Why this setpoint will be refused, or null. `vmax` is the board's UAVCAN_MPPT_VMAX, if read. */
export function mpptPrecheck(field: "vout_set" | "cvt_set", volts: number, vmax: number | undefined): string | null {
	if (!Number.isFinite(volts) || volts <= 0) return "a voltage above 0";
	if (vmax !== undefined && volts > vmax) return `above ${MPPT_VMAX_PARAM} ${vmax} V: PX4 will deny it`;
	return null;
}

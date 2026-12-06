import { atom } from "nanostores";

// The board's calibration as gs keeps it (gs calstore.py, the `calibration` message): the board's uid and the
// copy of its CAL_* values kept for it. Compared with the board by setup/calibration.ts calLost.

export interface CalibrationMessage {
	type: "calibration";
	uid: string | null;
	/** false: gs keeps no files (--no-log), so nothing can be kept. */
	stored: boolean;
	saved: { uid: string; at: number | null; how: string | null; params: Record<string, number> } | null;
}

export const $calibrationCopy = atom<CalibrationMessage | null>(null);

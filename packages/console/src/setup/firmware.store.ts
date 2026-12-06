import { atom } from "nanostores";

// The Firmware tab's state, as gs keeps it (gs/flash.py): the declared folder of .px4 images and flash script,
// the images in it, the run in progress (its lines as they arrive) or the last one's verdict. Every console sees
// the same run: the link goes down for all of them while the board is flashed.

export interface FirmwareImage { name: string; bytes: number; modifiedMs: number; commit: string | null; boardId: number | null; valid: boolean }
export interface FlashResult { ok: boolean; text: string; code: number | null; commit: string | null; name?: string }

export interface FirmwareState {
	/** Why nothing can be flashed from the page (a flag not set, a path that is not there), or null. */
	reason: string | null;
	dir: string | null;
	script: string | null;
	images: FirmwareImage[];
	running: { name: string; since: number } | null;
	lines: string[];
	result: FlashResult | null;
}

export const $firmware = atom<FirmwareState | null>(null);

const LINES_KEPT = 400;

/** gs's whole `firmware` state (a listing, or what a console that connects mid-flash is sent). */
export function setFirmware(m: Partial<FirmwareState>) {
	$firmware.set({
		reason: m.reason ?? null, dir: m.dir ?? null, script: m.script ?? null, images: m.images ?? [],
		running: m.running ?? null, lines: m.lines ?? [], result: m.result ?? null,
	});
}

/** A flash started (`flash_start`): its lines begin again. */
export function flashStarted(name: string, since: number) {
	const cur = $firmware.get();
	if (cur) $firmware.set({ ...cur, running: { name, since }, lines: [], result: null });
}

/** One line the flash script printed (`flash_log`). */
export function flashLine(line: string) {
	const cur = $firmware.get();
	if (!cur) return;
	const lines = cur.lines.length >= LINES_KEPT ? [...cur.lines.slice(1 - LINES_KEPT), line] : [...cur.lines, line];
	$firmware.set({ ...cur, lines });
}

/** The verdict (`flash_done`): success only when the script exited 0 and said "flashed <commit> OK". */
export function flashDone(result: FlashResult) {
	const cur = $firmware.get();
	if (cur) $firmware.set({ ...cur, running: null, result });
}

/** What the tab says while and after a flash, from the run and the link: the board drops off the link while it is
 *  flashed, and the flash is only over for the operator once the board is back. */
export function flashPhase(fw: FirmwareState | null, linkAlive: boolean): "idle" | "flashing" | "returning" | "done" | "failed" {
	if (!fw) return "idle";
	if (fw.running) return "flashing";
	if (!fw.result) return "idle";
	if (!fw.result.ok) return "failed";
	return linkAlive ? "done" : "returning";
}

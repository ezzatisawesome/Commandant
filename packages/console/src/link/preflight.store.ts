import { atom } from "nanostores";

import { PREFLIGHT_NOT_OVERRIDABLE } from "@/link/protocol.gen";

// Preflight go / no-go as gs works it out (gs/preflight.py): one list per console (whether IT holds command is
// its own line), sent when it changes. gs holds the Preflight panel's Arm to this same list, so the console only
// draws it and never decides a check itself.

/** ✓ go, ✗ nogo, … wait (not known yet: blocks like a no-go), – off (does not apply here). */
export type CheckState = "go" | "nogo" | "wait" | "off";

export interface CheckAction { label: string; command: "pack"; args: { node: number; action: "on" } }

export interface PreflightCheck {
	key: string;
	label: string;
	state: CheckState;
	text: string;
	fix?: string;
	/** One click the page offers for this check (a pack that is off: its "on"). */
	do?: CheckAction[];
	/** Blocks Arm unless go. */
	required: boolean;
}

export type SensorStatus = "calibrated" | "not" | "absent" | "unknown";

export interface PreflightMessage {
	type: "preflight";
	checks: PreflightCheck[];
	/** The required checks that are not go: what stands between the page and Arm. */
	blocking: string[];
	armed: boolean | null;
	/** Each sensor's calibration from the board's params (gs preflight.py sensor_status); null before they are read. */
	calibration: Record<"gyro" | "accel" | "mag" | "level" | "airspeed", SensorStatus> | null;
}

export const $preflight = atom<PreflightMessage | null>(null);

export const MARK: Record<CheckState, string> = { go: "✓", nogo: "✗", wait: "…", off: "–" };

/** What can never be armed past: gs refuses an override that names these (protocol.py PREFLIGHT_NOT_OVERRIDABLE). */
const HARD = new Set<string>(PREFLIGHT_NOT_OVERRIDABLE);

/** The page's one button: Arm when nothing blocks; Arm anyway (confirmed, naming each check) when only checks an
 *  operator may knowingly fly past block; nothing while the link or command is the problem. */
export function armChoice(p: PreflightMessage | null): { kind: "arm" | "anyway" | "none"; past: PreflightCheck[] } {
	if (!p || p.armed !== false) return { kind: "none", past: [] };
	const past = p.checks.filter((c) => p.blocking.includes(c.key));
	if (past.length === 0) return { kind: "arm", past };
	if (past.some((c) => HARD.has(c.key))) return { kind: "none", past };
	return { kind: "anyway", past };
}

/** One word for the strip: GO, or how many checks block. */
export function verdict(p: PreflightMessage | null): { state: "go" | "nogo" | "wait"; text: string } {
	if (!p) return { state: "wait", text: "…" };
	if (p.blocking.length === 0) return { state: "go", text: "GO" };
	const nogo = p.checks.filter((c) => p.blocking.includes(c.key) && c.state === "nogo").length;
	return nogo ? { state: "nogo", text: `${p.blocking.length} NO-GO` } : { state: "wait", text: `${p.blocking.length} …` };
}

/** The Flight page's dock key for the Preflight panel. */
export const PREFLIGHT_PANEL = "preflight";

/** Which dock panel is open after the vehicle's armed state moved from `was` to `now`: the Preflight panel opens
 *  as the vehicle is (or becomes) known disarmed, if nothing else is open, and folds away once it arms. Nothing
 *  changes otherwise, so a panel the operator closed stays closed. */
export function preflightDock(was: boolean | null, now: boolean | null, open: string | null): string | null {
	if (now === was) return open;
	if (now === true) return open === PREFLIGHT_PANEL ? null : open;
	if (now === false) return open ?? PREFLIGHT_PANEL;
	return open;
}

// Which autopilot messages interrupt the operator, and for how long. Pure, so the policy is testable.

import type { StatusEntry } from "@/log/log.store";
import { levelRank, present } from "@/log/level";

/** MAV_SEVERITY: 0 emergency, 1 alert, 2 critical, 3 error, 4 warning, 5 notice, 6 info, 7 debug. */
export const SEV_ERROR = 3;
export const SEV_WARNING = 4;

/** Warnings and worse interrupt; PX4 is too chatty at notice and info for those to. */
export function isAlerting(sev: number): boolean {
	return sev <= SEV_WARNING;
}

/** How long a toast stays up, ms, or `null` for "until dismissed" (errors and worse). */
export function dwellMs(sev: number): number | null {
	return sev <= SEV_ERROR ? null : 12_000;
}

export interface Alert extends StatusEntry {
	/** True when it must be clicked away rather than timing out. */
	sticky: boolean;
}

export interface AlertSelection {
	/** On screen: the `limit` worst undismissed alerting entries, worst severity first, newest first within one. */
	visible: Alert[];
	/** Undismissed alerting entries behind the visible window: retired on sight and counted, not queued. Promoted
	 *  later, 10 warnings with a 12 s dwell replayed for 48 s and ended with the oldest alone on screen. */
	overflow: Alert[];
}

/** What to show: worst severity first, then newest, so three later warnings cannot push a pack LOCKOUT off screen. */
export function selectAlerts(
	entries: StatusEntry[], dismissed: ReadonlySet<string>, limit = 3,
): AlertSelection {
	const alerts: Alert[] = [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		// gs's level decides (log/level.ts): amber or red, and an amber repeat does not interrupt again.
		const p = present(e);
		if (!p.toast || dismissed.has(e.id)) continue;
		alerts.push({ ...e, sticky: p.sticky });
	}
	// Worst level first, then worst severity: stable, so recency survives.
	alerts.sort((a, b) => levelRank(present(a).level) - levelRank(present(b).level) || a.severity - b.severity);
	return { visible: alerts.slice(0, limit), overflow: alerts.slice(limit) };
}

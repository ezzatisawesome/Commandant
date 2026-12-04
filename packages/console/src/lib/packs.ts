// Each battery pack's standing state, as one strip tile per pack.
//
// gs says every CHANGE to a pack as a status message, and those are not resent
// to a console that connects later: an operator who opened the page after a
// pack locked out saw nothing about it anywhere. The frame carries each pack's
// current state (`pack<unit>State`, `…Faults`, the switches), so the tile is
// drawn from that and is right on the first frame.
//
// Kept pure and out of the component, like lib/alerts.ts: what turns a tile
// red is policy, and policy inside JSX drifts.

import type { TelemetryFrame } from "@/types/app";
import { isNum } from "@/lib/flightGeometry";

export const PACK_UNITS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
/** No status for this long is a silent pack (gs packs.py SILENT_MS). */
export const PACK_SILENT_MS = 5000;

const ALARM = "rounded-sm bg-red-500 px-1 font-semibold text-white";

export interface PackTile {
	pack: number; label: string; value: string; tone: string; title: string;
	/** Red: locked out, off while armed, or silent. */
	alarm: boolean;
}

/** A tile per pack present in the frame, in unit order. */
export function packTiles(f: TelemetryFrame | null | undefined): PackTile[] {
	if (!f) return [];
	const out: PackTile[] = [];
	for (const u of PACK_UNITS) {
		const state = f[`pack${u}State`];
		if (state === undefined) continue;
		const faults = f[`pack${u}Faults`] ?? [];
		const age = f.ages?.[`pack${u}`];
		const silent = isNum(age) && age > PACK_SILENT_MS;
		const lockout = state === "lockout";
		const offArmed = state === "disabled" && f.armed === true;
		const alarm = silent || lockout || offArmed;
		const word = lockout ? "LOCKOUT" : state === "disabled" ? "OFF"
			: state === "active" ? (f[`pack${u}ChargeOn`] === false ? "ON no chg" : "ON") : "?";
		const lo = f[`pack${u}CellMinV`], hi = f[`pack${u}CellMaxV`];
		const title = [
			`Pack ${u} (node ${f[`pack${u}Node`] ?? "?"})`,
			silent ? `SILENT: no status for ${Math.round((age as number) / 1000)} s; what follows is the last it sent` : "",
			lockout ? "locked out: it never comes back by itself"
				: state === "disabled" ? (offArmed ? "OFF while armed" : "off")
				: state === "active" ? "on" : "state unknown to gs",
			`charge switch ${f[`pack${u}ChargeOn`] ? "closed" : "open"}, `
				+ `discharge switch ${f[`pack${u}DischargeOn`] ? "closed" : "open"}`,
			faults.length ? `faults: ${faults.join(", ")}` : "no faults",
			isNum(lo) && isNum(hi) ? `cells ${lo.toFixed(3)} to ${hi.toFixed(3)} V` : "",
		].filter(Boolean).join("; ");
		out.push({
			pack: u, label: `Pack ${u}`, title, alarm,
			value: [silent ? "SILENT" : word, ...faults].join(" "),
			tone: alarm ? ALARM : faults.length ? "text-amber-400"
				: state === "active" ? "text-emerald-400" : "text-white/60",
		});
	}
	return out;
}

/** How the battery cell is labelled for each source gs can show. */
export function batterySourceView(
	source: TelemetryFrame["batterySource"],
): { label?: string; title: string } {
	switch (source) {
		case "packs": return { title: "the real packs" };
		case "px4_instance0": return {
			label: "Battery (not a pack)",
			title: "PX4's battery instance 0: a simulator's model or a power module, not a pack on the CAN bus",
		};
		case "feed": return { label: "Battery (feed)", title: "the simulator's feed: this session has no autopilot" };
		default: return { title: "" };
	}
}

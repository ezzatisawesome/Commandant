// One strip tile per battery pack, drawn from the frame's standing state: gs's change messages are
// not resent to a console that connects later.

import type { LinkState, TelemetryFrame } from "@/types/app";
import { isNum } from "@/scene/flightGeometry";
import { PACK_ACTIONS as PACK_ACTION_CODES, PACK_SILENT_MS } from "@/link/protocol.gen";

export const PACK_UNITS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
export { PACK_SILENT_MS };

const ALARM = "rounded-sm bg-red-500 px-1 font-semibold text-white";

export interface PackTile {
	pack: number; label: string; value: string; tone: string; title: string;
	/** CAN node id, what a pack command is addressed to; null when gs has not said it. */
	node: number | null;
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
		const lo = f[`pack${u}CellMinV`], hi = f[`pack${u}CellMaxV`], node = f[`pack${u}Node`];
		const title = [
			`Pack ${u} (node ${node ?? "?"})`,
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
			node: isNum(node) ? node : null,
			value: [silent ? "SILENT" : word, ...faults].join(" "),
			tone: alarm ? ALARM : faults.length ? "text-amber-400"
				: state === "active" ? "text-emerald-400" : "text-white/60",
		});
	}
	return out;
}

// Commanding a pack: gs relays it through PX4 (MAV_CMD_USER_2) and answers in words (gs packs.py ack_text).
export type PackAction = keyof typeof PACK_ACTION_CODES;

export const PACK_ACTIONS: ReadonlyArray<{ action: PackAction; label: string; title: string }> = [
	{ action: "on", label: "On", title: "Close the pack's switches. Allowed while armed: the way back from a lockout once it ends" },
	{ action: "off", label: "Off", title: "Open the pack's switches: it stops powering the bus. PX4 refuses this armed, flying or under load" },
	{ action: "clear", label: "Clear", title: "Clear the pack's latched faults. Refused while it is locked out" },
];

/** What turning a pack off does, said before it is sent. */
export const PACK_OFF_CONFIRM = "Off removes this pack's power from the bus. Send it?";

/** Why this console cannot command a pack now, or null. `null` authority (an older gs that never said) is optimistic. */
export function packCommandBlocked(
	linkState: LinkState, commander: boolean | null, node: number | null,
): string | null {
	return linkState !== "alive" ? "no link to the vehicle"
		: commander === false ? "another console holds command"
		: node === null ? "gs has not said this pack's node id"
		: null;
}

/** A pack command's outcome as one line. gs's own answer already names the pack; a refusal before it
 *  reached the pack ("not commander", "timeout") does not, so it is named here. */
export function packResultText(pack: number, action: PackAction, text: string): string {
	if (text.startsWith(`Pack ${pack} `)) return text;
	const word = action === "clear" ? "clear faults" : action;
	return `Pack ${pack} ${word}: ${text}`;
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

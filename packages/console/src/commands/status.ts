// What the console can say about each pack and MPPT from what gs already has: the frame (their own status, as PX4
// relays it) and the command log (what was last set and confirmed: an MPPT does not report its setpoints). Pure.

import { MAV_CMD_MPPT, MPPT_FIELDS, PACK_SILENT_MS } from "@/link/protocol.gen";
import type { CmdLog } from "@/commands/lines";
import { CHARGE_WORDS, MPPT_MODES, mpptLabel, packLabel, packUnit } from "@/commands/words";

type Frame = Record<string, unknown>;

const FIELD_OF: Record<number, string> = Object.fromEntries(Object.entries(MPPT_FIELDS).map(([k, v]) => [v, k]));

/** node -> field -> the last value an MPPT confirmed (any console's command, from gs's cmd_log). */
export function mpptLastSet(logs: readonly CmdLog[]): Map<number, Record<string, number>> {
	const sent = new Map<string, number[]>();
	const out = new Map<number, Record<string, number>>();
	for (const l of logs) {
		if (l.phase === "sent" && l.mavCmd === MAV_CMD_MPPT && Array.isArray(l.params)) sent.set(l.cmd, l.params);
		else if (l.phase === "final" && l.ok === true) {
			const p = sent.get(l.cmd);
			const field = p ? FIELD_OF[p[1]] : undefined;
			if (!p || !field) continue;
			out.set(p[0], { ...(out.get(p[0]) ?? {}), [field]: p[2] });
		}
	}
	return out;
}

/** "mode track · limit 25.2 V · charge always · output on" from what was last confirmed, or "". */
export function lastSetText(set: Record<string, number> | undefined): string {
	if (!set) return "";
	const parts: string[] = [];
	const mode = Object.entries(MPPT_MODES).find(([, m]) => m.value === set.algorithm)?.[0];
	if (set.algorithm !== undefined) parts.push(`mode ${mode ?? set.algorithm}`);
	if (set.vout_set !== undefined) parts.push(`limit ${set.vout_set} V`);
	if (set.cvt_set !== undefined) parts.push(`cvt ${set.cvt_set} V`);
	const charge = Object.entries(CHARGE_WORDS).find(([, c]) => c.value === set.dcdc_en)?.[0];
	if (charge) parts.push(`charge ${charge}`);
	if (set.output !== undefined) parts.push(`output ${set.output ? "on" : "off"}`);
	return parts.join(" · ");
}

const n = (v: unknown, digits = 1): string | null => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : null);

function fresh(frame: Frame, group: string): boolean {
	const ages = frame.ages as Record<string, number> | undefined;
	const a = ages?.[group];
	return typeof a === "number" && a < PACK_SILENT_MS;
}

/** One MPPT's live reading, short: "out 24.9 V 62 W" / "not heard". */
export function mpptNow(slot: number, frame: Frame | null | undefined): string {
	if (!frame || frame[`mppt${slot}Node`] === undefined) return "not heard";
	const v = n(frame[`mppt${slot}OutV`]);
	const w = n(frame[`mppt${slot}OutW`], 0);
	const stale = fresh(frame, `mppt${slot}`) ? "" : " (old)";
	return `out ${v ?? "?"} V ${w ?? "?"} W${stale}`;
}

/** One pack's live state, short: "on" / "off" / "lockout" / "not heard". */
export function packNow(node: number, frame: Frame | null | undefined): string {
	const u = packUnit(node);
	const state = frame?.[`pack${u}State`];
	if (!frame || state === undefined) return "not heard";
	const on = state === "active" && frame[`pack${u}DischargeOn`] === true;
	const word = state === "lockout" ? "lockout" : on ? "on" : "off";
	return `${word}${fresh(frame, `pack${u}`) ? "" : " (old)"}`;
}

/** Packs on the bus now (active, discharge closed), by node; null when no pack has been heard. */
export function packsOn(frame: Frame | null | undefined): number[] | null {
	if (!frame) return null;
	const out: number[] = [];
	let heard = false;
	for (let u = 1; u <= 12; u++) {
		if (frame[`pack${u}State`] === undefined) continue;
		heard = true;
		if (frame[`pack${u}State`] === "active" && frame[`pack${u}DischargeOn`] === true && fresh(frame, `pack${u}`)) out.push(u + 39);
	}
	return heard ? out : null;
}

function mpptLine(node: number, mppts: readonly number[], frame: Frame | null | undefined, set: Record<string, number> | undefined): string {
	const slot = mppts.indexOf(node) + 1;
	const label = mpptLabel(node, mppts);
	const last = lastSetText(set);
	const lastPart = last ? ` · last set: ${last}` : "";
	if (slot === 0 || !frame || frame[`mppt${slot}Node`] === undefined) return `${label}: not heard${lastPart}`;
	const f = (k: string, d = 1) => n(frame[`mppt${slot}${k}`], d) ?? "?";
	const faults = Number(frame[`mppt${slot}Faults`] ?? 0);
	return `${label}: in ${f("InV")} V ${f("InW", 0)} W → out ${f("OutV")} V ${f("OutA")} A ${f("OutW", 0)} W · ${f("TempC", 0)} °C`
		+ ` · ${faults ? `faults 0x${faults.toString(16)}` : "no faults"}${fresh(frame, `mppt${slot}`) ? "" : " · OLD"}${lastPart}`;
}

function packLine(node: number, frame: Frame | null | undefined): string {
	const u = packUnit(node);
	const label = packLabel(node);
	if (!frame || frame[`pack${u}State`] === undefined) return `${label}: not heard`;
	const state = String(frame[`pack${u}State`] ?? "?");
	const sw = `${frame[`pack${u}DischargeOn`] ? "discharge on" : "discharge off"}, ${frame[`pack${u}ChargeOn`] ? "charge on" : "charge off"}`;
	const faults = frame[`pack${u}Faults`] as string[] | undefined;
	const cells = `cells ${n(frame[`pack${u}CellMinV`], 3) ?? "?"}–${n(frame[`pack${u}CellMaxV`], 3) ?? "?"} V`;
	return `${label}: ${packNow(node, frame)} (${state}: ${sw}) · ${cells} · ${faults?.length ? `faults ${faults.join(", ")}` : "no faults"}`;
}

/** `status`, `packs`, `mppts`: one line per device. */
export function statusLines(
	what: "all" | "mppts" | "packs", nodes: number[] | undefined,
	view: { frame: Frame | null | undefined; mppts: readonly number[] | null | undefined; packs: readonly number[] | null | undefined; logs: readonly CmdLog[] },
): string[] {
	const out: string[] = [];
	const mppts = view.mppts ?? [];
	if (what !== "packs") {
		const list = what === "mppts" && nodes ? nodes : mppts;
		const set = mpptLastSet(view.logs);
		if (list.length === 0) out.push("MPPTs: gs was told none (--mppts)");
		for (const node of list) out.push(mpptLine(node, mppts, view.frame, set.get(node)));
	}
	if (what !== "mppts") {
		let list: readonly number[] | null = what === "packs" && nodes ? nodes : view.packs ?? null;
		if (!list) {
			// Not declared: the packs heard, so `status` still says something.
			const heard: number[] = [];
			for (let u = 1; u <= 12; u++) if (view.frame?.[`pack${u}State`] !== undefined) heard.push(u + 39);
			if (heard.length === 0) out.push("packs: gs was told none (--packs) and none has been heard");
			list = heard;
		}
		for (const node of list) out.push(packLine(node, view.frame));
	}
	return out;
}

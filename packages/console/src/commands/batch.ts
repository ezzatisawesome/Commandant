// A command that names several devices (`mppts on`, `packs off`), or an MPPT's `on`: its items go out one at a time,
// each waiting for its final answer, and the whole is said in one line. Pure: the sending comes in as `send`.
//
// An MPPT's output on: PX4 (mojave-px4 uavcan/mppt_control) takes it only after a vout_set at or below
// UAVCAN_MPPT_VMAX has been confirmed for that MPPT, and forgets that confirmation when the output goes off. The
// console owns this sequence (gs keeps every gate: a vout_set while armed is still refused there):
//   1. no confirmed limit held for it since its last output off (gs's cmd_log, any console): send vout_set =
//      UAVCAN_MPPT_VMAX, read from the board's parameter table (never above it, never a number of the console's);
//   2. send output on;
//   3. PX4 DENIED it although the console thought a limit was held (PX4 rebooted, another GCS): send the limit
//      once and the output on again.

import { MAV_CMD_MPPT, MPPT_FIELDS, MPPT_VMAX_PARAM } from "@/link/protocol.gen";
import type { CmdLog } from "@/commands/lines";
import type { BatchItem, CommandAction } from "@/commands/parse";

/** MAV_RESULT_DENIED: what PX4 answers an output on with no confirmed limit. */
export const MAV_RESULT_DENIED = 2;

export interface StepOutcome {
	ok: boolean;
	text: string;
	/** The MAV_RESULT of the final answer, when PX4 gave one. */
	result?: number | null;
}

export interface BatchEnv {
	/** Send one command and wait for its final answer (or refusal). */
	send(action: CommandAction, label: string): Promise<StepOutcome>;
	/** UAVCAN_MPPT_VMAX from the board's table, now; null when not read. */
	vmax(): number | null;
	/** Does PX4 hold a confirmed limit for this MPPT (the command log says so)? */
	limitHeld(node: number): boolean;
}

/** True when the log shows a confirmed vout_set at or below `vmax` for `node` after its last confirmed output off. */
export function limitHeld(logs: readonly CmdLog[], node: number, vmax: number | null): boolean {
	const sent = new Map<string, number[]>();
	let held = false;
	for (const l of logs) {
		if (l.phase === "sent" && l.mavCmd === MAV_CMD_MPPT && Array.isArray(l.params)) { sent.set(l.cmd, l.params); continue; }
		if (l.phase !== "final" || l.ok !== true) continue;
		const p = sent.get(l.cmd);
		if (!p || p[0] !== node) continue;
		if (p[1] === MPPT_FIELDS.vout_set) held = vmax === null || p[2] <= vmax;
		else if (p[1] === MPPT_FIELDS.output && p[2] === 0) held = false;
	}
	return held;
}

const mark = (r: StepOutcome) => (r.ok ? "✓" : `✗ ${r.text}`);

function limitAction(on: CommandAction, v: number): CommandAction {
	return { ...on, args: { ...on.args, field: "vout_set", value: v } };
}

async function mpptOn(item: BatchItem, env: BatchEnv): Promise<{ ok: boolean; text: string }> {
	const node = Number(item.action.args.node);
	const parts: string[] = [];
	let limitSent = false;
	const sendLimit = async (why: string): Promise<boolean> => {
		const v = env.vmax();
		if (v === null) {
			parts.push(`${why}, and ${MPPT_VMAX_PARAM} is not in the parameter table (param refresh), so no limit was sent`);
			return false;
		}
		limitSent = true;
		const r = await env.send(limitAction(item.action, v), `${item.label} limit ${v} V`);
		parts.push(`limit ${v} V ${mark(r)}`);
		return r.ok;
	};
	if (!env.limitHeld(node)) {
		// A failed limit (refused while armed, no table) is said; output on still goes: PX4 may hold one anyway.
		await sendLimit("no confirmed limit is held for it");
	}
	let r = await env.send(item.action, `${item.label} output on`);
	parts.push(`output on ${mark(r)}`);
	if (!r.ok && r.result === MAV_RESULT_DENIED && !limitSent) {
		if (await sendLimit("PX4 wants a limit first")) {
			r = await env.send(item.action, `${item.label} output on`);
			parts.push(`output on ${mark(r)}`);
		}
	}
	return { ok: r.ok, text: `${item.label} on: ${parts.join(" → ")}` };
}

/** Run a batch's items in order; one line for the whole. Every item is tried: one MPPT failing does not leave the
 *  other untried, and the line says which did what. */
export async function runBatch(items: BatchItem[], env: BatchEnv): Promise<{ ok: boolean; text: string }> {
	const lines: string[] = [];
	let ok = true;
	for (const item of items) {
		if (item.mpptOn) {
			const r = await mpptOn(item, env);
			ok &&= r.ok;
			lines.push(r.text);
		} else {
			const r = await env.send(item.action, item.label);
			ok &&= r.ok;
			lines.push(`${item.label}: ${r.ok ? "✓" : `✗ ${r.text}`}`);
		}
	}
	return { ok, text: lines.join("; ") };
}

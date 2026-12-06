"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { FLIGHT_MODE_GROUPS, FLTMODE_PARAM, FLTMODE_SLOTS, RC_CHANNELS_MAX, RC_IN_MODE_PARAM, RC_IN_MODES, RC_MAP } from "@/link/protocol.gen";
import { CAPTION } from "@/shell/ui";
import { channelCal, modeSlot, normalise } from "./radio";
import { frameChannels } from "./RadioTab";
import { ChangeSet, Owner, useBoard, type AircraftFiles } from "./common";

const SWITCHES = [["mode", "Flight mode switch"], ["return", "Return switch"], ["kill", "Kill switch"], ["arm", "Arm switch"]] as const;
const slotParam = (i: number) => `${FLTMODE_PARAM}${i}`;

/** A COM_FLTMODE value's name, from the fixed list; -1 is unassigned. */
export function modeName(v: number | undefined): string {
	if (v === undefined) return "not read";
	if (v === -1) return "unassigned";
	for (const group of Object.values(FLIGHT_MODE_GROUPS)) if (group[v]) return group[v];
	return `mode ${v} (not in this page's list)`;
}

// What each position of the mode switch flies (COM_FLTMODE1..6 on RC_MAP_FLTMODE), the other switches' channels,
// and where PX4 takes stick input from. Staged here, written as one set by ChangeSet, compared with px4.toml.
export function FlightModesTab({ files }: { files: AircraftFiles }) {
	const f = useStore($hudFrame);
	const board = useBoard();
	const channels = frameChannels(f);
	const [edit, setEdit] = useState<Record<string, number>>({});
	const value = (p: string) => edit[p] ?? board[p];

	const modeCh = value(RC_MAP.mode) ?? 0;
	const cal = modeCh ? channelCal(board, modeCh) : null;
	const us = modeCh ? channels[modeCh - 1] : 0;
	const slot = cal && us ? modeSlot(normalise(us, cal)) : null;

	// The set: every param here the board has reported or the operator chose (one this PX4 lacks stays out).
	const wanted: Record<string, number> = {};
	const names = [...SWITCHES.map(([k]) => RC_MAP[k]), ...Array.from({ length: FLTMODE_SLOTS }, (_, i) => slotParam(i + 1)), RC_IN_MODE_PARAM];
	for (const p of names) if (value(p) !== undefined) wanted[p] = value(p) as number;
	const set = (p: string, v: number) => setEdit((e) => ({ ...e, [p]: v }));

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<section>
				<div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-white/50">Switch channels</div>
				{SWITCHES.map(([k, label]) => (
					<div key={k} className="grid grid-cols-[9rem_8rem_minmax(0,1fr)] items-center gap-2 py-0.5">
						<span>{label}</span>
						<select value={value(RC_MAP[k]) ?? ""} onChange={(e) => set(RC_MAP[k], Number(e.target.value))}
							className="h-6 rounded border border-white/15 bg-black px-1 text-[11px]">
							<option value="" disabled>not read</option>
							{Array.from({ length: RC_CHANNELS_MAX + 1 }, (_, i) => <option key={i} value={i}>{i ? `channel ${i}` : "unassigned"}</option>)}
						</select>
						<span className="text-[10px]"><Owner name={RC_MAP[k]} board={board[RC_MAP[k]]} files={files} /></span>
					</div>
				))}
			</section>

			<section>
				<div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-white/50">
					Mode switch positions {modeCh ? `· channel ${modeCh} now ${us || "—"} µs` : ""}
				</div>
				{!modeCh ? <div className={CAPTION}>No mode switch channel: the positions below do nothing until one is set.</div> : null}
				{Array.from({ length: FLTMODE_SLOTS }, (_, i) => i + 1).map((i) => {
					const p = slotParam(i);
					const here = slot === i;
					return (
						<div key={i} className={`grid grid-cols-[6rem_12rem_minmax(0,1fr)] items-center gap-2 rounded px-1 py-0.5 ${here ? "bg-emerald-400/15" : ""}`}>
							<span>{here ? "▶ " : ""}position {i}</span>
							<select value={value(p) ?? ""} onChange={(e) => set(p, Number(e.target.value))}
								className="h-6 rounded border border-white/15 bg-black px-1 text-[11px]">
								<option value="" disabled>not read</option>
								<option value={-1}>unassigned</option>
								{Object.entries(FLIGHT_MODE_GROUPS).map(([group, modes]) => (
									<optgroup key={group} label={group}>
										{Object.entries(modes).map(([v, name]) => <option key={v} value={Number(v)}>{name}</option>)}
									</optgroup>
								))}
							</select>
							<span className="text-[10px]"><Owner name={p} board={board[p]} files={files} /></span>
						</div>
					);
				})}
				{slot ? <div className="mt-1">The switch is in position {slot}: PX4 flies <b>{modeName(value(slotParam(slot)))}</b> there.</div> : null}
			</section>

			<section>
				<div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-white/50">Where stick input comes from ({RC_IN_MODE_PARAM})</div>
				<div className="flex items-center gap-2">
					<select value={value(RC_IN_MODE_PARAM) ?? ""} onChange={(e) => set(RC_IN_MODE_PARAM, Number(e.target.value))}
						className="h-6 rounded border border-white/15 bg-black px-1 text-[11px]">
						<option value="" disabled>not read</option>
						{Object.entries(RC_IN_MODES).map(([v, what]) => <option key={v} value={Number(v)}>{v}: {what}</option>)}
					</select>
					<span className="text-[10px]"><Owner name={RC_IN_MODE_PARAM} board={board[RC_IN_MODE_PARAM]} files={files} /></span>
				</div>
				<div className={`${CAPTION} mt-1`}>{RC_IN_MODES[value(RC_IN_MODE_PARAM) ?? -9] ?? "not read"}{value(RC_IN_MODE_PARAM) === 4 ? ": PX4 ignores the sticks entirely" : ""}.</div>
			</section>

			<ChangeSet title="Switches and flight modes" wanted={wanted} files={files} onWritten={(r) => { if (!r.failed.length) setEdit({}); }} />
		</div>
	);
}

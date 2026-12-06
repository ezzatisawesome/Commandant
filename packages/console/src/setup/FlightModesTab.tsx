"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { FLIGHT_MODE_GROUPS, FLTMODE_PARAM, FLTMODE_SLOTS, RC_IN_MODE_PARAM, RC_IN_MODES, RC_MAP } from "@/link/protocol.gen";
import { channelCal, modeSlot, normalise } from "./radio";
import { ChannelSelect, frameChannels } from "./RadioTab";
import { ChangeSet, Heading, Owner, useBoard, type AircraftFiles } from "./common";

const SWITCHES = [["mode", "Mode switch"], ["return", "Return"], ["kill", "Kill"], ["arm", "Arm"]] as const;
const SELECT = "h-6 rounded border border-white/15 bg-black px-1 text-[11px]";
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
		<div className="text-[12px]">
			<Heading>Switches</Heading>
			{SWITCHES.map(([k, label]) => (
				<div key={k} className="grid grid-cols-[8rem_6rem_auto] items-center gap-3 py-1">
					<span className="text-white">{label}</span>
					<ChannelSelect value={value(RC_MAP[k])} onChange={(v) => set(RC_MAP[k], v)} />
					<Owner name={RC_MAP[k]} board={board[RC_MAP[k]]} files={files} />
				</div>
			))}

			<Heading right={slot ? <span className="text-[11px] text-emerald-400">now: {modeName(value(slotParam(slot)))}</span> : null}>Modes</Heading>
			{!modeCh ? <div className="text-white/40">Set a mode switch channel first.</div> : null}
			{Array.from({ length: FLTMODE_SLOTS }, (_, i) => i + 1).map((i) => {
				const p = slotParam(i);
				const here = slot === i;
				return (
					<div key={i} className={`grid grid-cols-[8rem_10rem_auto] items-center gap-3 rounded px-1 py-1 ${here ? "bg-emerald-400/10" : ""}`}>
						<span className={here ? "text-emerald-300" : "text-white/70"}>Position {i}</span>
						<select value={value(p) ?? ""} onChange={(e) => set(p, Number(e.target.value))} className={SELECT}>
							<option value="" disabled>not read</option>
							<option value={-1}>unassigned</option>
							{Object.entries(FLIGHT_MODE_GROUPS).map(([group, modes]) => (
								<optgroup key={group} label={group}>
									{Object.entries(modes).map(([v, name]) => <option key={v} value={Number(v)}>{name}</option>)}
								</optgroup>
							))}
						</select>
						<Owner name={p} board={board[p]} files={files} />
					</div>
				);
			})}

			<Heading>Stick input</Heading>
			<div className="flex items-center gap-3">
				<select value={value(RC_IN_MODE_PARAM) ?? ""} onChange={(e) => set(RC_IN_MODE_PARAM, Number(e.target.value))} className={SELECT}
					title={RC_IN_MODE_PARAM}>
					<option value="" disabled>not read</option>
					{Object.entries(RC_IN_MODES).map(([v, what]) => <option key={v} value={Number(v)}>{what}</option>)}
				</select>
				<Owner name={RC_IN_MODE_PARAM} board={board[RC_IN_MODE_PARAM]} files={files} />
			</div>

			<ChangeSet title="Switches and modes" wanted={wanted} files={files} onWritten={(r) => { if (!r.failed.length) setEdit({}); }} />
		</div>
	);
}

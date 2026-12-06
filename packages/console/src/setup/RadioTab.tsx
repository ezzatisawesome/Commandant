"use client";

import { useEffect, useMemo, useReducer, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { useTypedCommand } from "@/commands/outcome";
import { RC_CHANNELS_MAX, RC_MAP } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import { SMALL_BTN } from "@/shell/ui";
import type { TelemetryFrame } from "@/types/app";
import { CAL_IDLE, calReduce, calResult, channelCal, normalise, radioUncalibrated, receiverState, reverseValue } from "./radio";
import { ChangeSet, Heading, Owner, useBoard, type AircraftFiles } from "./common";

const STICKS = ["roll", "pitch", "yaw", "throttle"] as const;
const SELECT = "h-6 rounded border border-white/15 bg-black px-1 text-[11px]";

/** The channels in a frame, microseconds, 0 where there is no value. */
export function frameChannels(f: TelemetryFrame | null): number[] {
	const n = Math.min(f?.rcCount ?? 0, RC_CHANNELS_MAX);
	return Array.from({ length: n }, (_, i) => (f?.[`rc${(i + 1) as 1}`] as number | null | undefined) ?? 0);
}

function Bar({ value, lo, hi, tone = "bg-sky-400" }: { value: number; lo: number; hi: number; tone?: string }) {
	const pct = Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
	return <div className="relative h-1.5 w-full rounded bg-white/10"><div className={`absolute -top-0.5 h-2.5 w-1 rounded ${tone}`} style={{ left: `calc(${pct}% - 2px)` }} /></div>;
}

export function ChannelSelect({ value, onChange }: { value: number | undefined; onChange: (v: number) => void }) {
	return (
		<select value={value ?? ""} onChange={(e) => onChange(Number(e.target.value))} className={SELECT}>
			<option value="" disabled>not read</option>
			{Array.from({ length: RC_CHANNELS_MAX + 1 }, (_, i) => <option key={i} value={i}>{i ? `ch ${i}` : "none"}</option>)}
		</select>
	);
}

export function RadioTab({ files }: { files: AircraftFiles }) {
	const f = useStore($hudFrame);
	const board = useBoard();
	const channels = frameChannels(f);
	const { send, status } = useTypedCommand();
	const [map, setMap] = useState<Record<string, number>>({});
	const [cal, dispatch] = useReducer(calReduce, CAL_IDLE);
	const [rev, setRev] = useState<Record<number, boolean>>({});
	const [calWritten, setCalWritten] = useState(false);

	useEffect(() => { if (cal.step === "travel") dispatch({ type: "sample", channels }); }, [f, cal.step]);   // eslint-disable-line react-hooks/exhaustive-deps

	const result = useMemo(() => (cal.step === "review" ? calResult(cal) : null), [cal]);
	const calWanted = useMemo(() => {
		if (!result) return null;
		const out = { ...result.values };
		for (const k of Object.keys(result.values)) {
			const ch = Number(/^RC(\d+)_MIN$/.exec(k)?.[1]);
			if (ch) out[`RC${ch}_REV`] = reverseValue(rev[ch] ?? (board[`RC${ch}_REV`] ?? 1) < 0);
		}
		return out;
	}, [result, rev, board]);

	const mapWanted: Record<string, number> = {};
	for (const s of STICKS) {
		const v = map[s] ?? board[RC_MAP[s]];
		if (v !== undefined) mapWanted[RC_MAP[s]] = v;
	}
	const fnOf = (ch: number) => (Object.entries(RC_MAP) as [string, string][]).filter(([, p]) => board[p] === ch).map(([fn]) => fn);
	const rx = receiverState(f);
	const receiver = [{ ok: "text-emerald-400", fail: "text-red-400", heard: "text-amber-300", none: "text-white/45" }[rx.kind], rx.text];

	return (
		<div className="text-[12px]">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
				<span className={receiver[0]}>● {receiver[1]}</span>
				<span className="text-white/55">{channels.length ? `${channels.length} channels` : "no channels"}</span>
				{f?.rcRssi !== undefined && f?.rcRssi !== null ? <span className="text-white/55">RSSI {f.rcRssi}</span> : null}
				{f?.failsafe ? <span className="text-red-400">PX4 in failsafe</span> : null}
				{f?.rcCount === undefined ? (
					<Button size="sm" variant="outline" className={SMALL_BTN} title="PX4 is not sending RC_CHANNELS on this link" onClick={() => send("stream RC_CHANNELS 5")}>Show channels</Button>
				) : null}
				{status ? <span className="text-white/45">{status.text}</span> : null}
			</div>

			{cal.step === "idle" && radioUncalibrated(board) ? (
				<div data-radio-uncalibrated className="mt-2 flex items-center gap-3 text-amber-300">
					<span>Radio not calibrated — PX4 ignores the sticks and mode switch until you calibrate</span>
					<Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => { setCalWritten(false); dispatch({ type: "start" }); }}>Calibrate</Button>
				</div>
			) : null}

			<Heading right={cal.step === "idle"
				? <Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => { setCalWritten(false); dispatch({ type: "start" }); }}>Calibrate</Button>
				: <Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => dispatch({ type: "cancel" })}>{calWritten ? "Close" : "Cancel"}</Button>}>Sticks</Heading>
			{cal.step === "centre" ? (
				<BigStep big="Centre the sticks" small="Throttle at rest, switches at normal"
					action={<Button size="sm" onClick={() => dispatch({ type: "capture_centre", channels })}>Next</Button>} />
			) : cal.step === "travel" ? (
				<BigStep big="Move every stick and switch to both ends" small="A few times each"
					action={<Button size="sm" onClick={() => dispatch({ type: "finish" })}>Next</Button>} />
			) : null}
			{cal.problem ? <div className="mb-2 text-amber-300">{cal.problem}</div> : null}
			{cal.step === "review" && result && calWanted ? (
				<div className="mt-2">
					{result.refused.length ? <div className="text-red-400">{result.refused.join("; ")}</div> : null}
					<div className="flex flex-wrap items-center gap-3 text-white/70">
						<span title="Tick a channel whose stick moves the wrong way">Reversed:</span>
						{Object.keys(result.values).filter((k) => k.endsWith("_MIN")).map((k) => {
							const ch = Number(/^RC(\d+)_/.exec(k)![1]);
							const on = rev[ch] ?? (board[`RC${ch}_REV`] ?? 1) < 0;
							return <label key={ch} className="flex items-center gap-1"><input type="checkbox" checked={on} onChange={(e) => setRev((r) => ({ ...r, [ch]: e.target.checked }))} /> ch {ch}</label>;
						})}
					</div>
					<ChangeSet title="Radio calibration" wanted={calWanted} files={files} prominent
						onWritten={(r) => setCalWritten(r.failed.length === 0)} />
				</div>
			) : null}
			{STICKS.map((s) => {
				const param = RC_MAP[s];
				const chosen = map[s] ?? board[param];
				const ch = chosen ?? 0;
				const c = ch ? channelCal(board, ch) : null;
				const us = ch ? channels[ch - 1] : 0;
				const n = c && us ? normalise(us, c) : null;
				return (
					<div key={s} className="grid grid-cols-[5rem_5rem_minmax(0,1fr)_3rem_auto] items-center gap-3 py-1">
						<span className="capitalize text-white">{s}</span>
						<ChannelSelect value={chosen} onChange={(v) => setMap((m) => ({ ...m, [s]: v }))} />
						{n === null ? <span className="text-white/30">—</span> : <Bar value={n} lo={-1} hi={1} tone="bg-emerald-400" />}
						<span className="text-right font-mono text-[11px] text-white/60">{n === null ? "" : n.toFixed(2)}</span>
						<Owner name={param} board={board[param]} files={files} />
					</div>
				);
			})}
			{cal.step === "review" ? null : (
				<ChangeSet title="Stick channels" wanted={mapWanted} files={files} onWritten={(r) => { if (!r.failed.length) setMap({}); }} />
			)}

			<Heading>Channels</Heading>
			<div className="grid grid-cols-[3rem_3.5rem_minmax(0,1fr)_6rem] items-center gap-x-3 gap-y-1 font-mono text-[11px]">
				{channels.map((us, i) => {
					const ch = i + 1;
					return [
						<span key={`a${ch}`} className="text-white/45">ch {ch}</span>,
						<span key={`b${ch}`} className="text-white/70">{us || "—"}</span>,
						<Bar key={`c${ch}`} value={us} lo={800} hi={2200} />,
						<span key={`e${ch}`} className="truncate font-sans text-white/45">{fnOf(ch).join(", ")}</span>,
					];
				})}
			</div>
			{channels.length === 0 ? <div className="text-white/35">No channels from PX4.</div> : null}
		</div>
	);
}

/** One instruction, big, with the one button that moves it on. */
export function BigStep({ big, small, action }: { big: string; small?: string; action: React.ReactNode }) {
	return (
		<div className="mb-2 flex items-center gap-4 rounded-md bg-white/[0.04] px-4 py-3">
			<div className="min-w-0 flex-1">
				<div className="text-[18px] font-semibold text-white">{big}</div>
				{small ? <div className="text-[12px] text-white/50">{small}</div> : null}
			</div>
			{action}
		</div>
	);
}

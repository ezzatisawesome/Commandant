"use client";

import { useEffect, useMemo, useReducer, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { useTypedCommand } from "@/commands/outcome";
import { RC_CHANNELS_MAX, RC_MAP } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import type { TelemetryFrame } from "@/types/app";
import { CAL_IDLE, calReduce, calResult, channelCal, normalise, reverseValue } from "./radio";
import { ChangeSet, Owner, useBoard, type AircraftFiles } from "./common";

const STICKS = ["roll", "pitch", "yaw", "throttle"] as const;

/** The channels in a frame, microseconds, 0 where there is no value. */
export function frameChannels(f: TelemetryFrame | null): number[] {
	const n = Math.min(f?.rcCount ?? 0, RC_CHANNELS_MAX);
	return Array.from({ length: n }, (_, i) => (f?.[`rc${(i + 1) as 1}`] as number | null | undefined) ?? 0);
}

function Bar({ value, lo, hi, tone = "bg-sky-400" }: { value: number; lo: number; hi: number; tone?: string }) {
	const pct = Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
	return <div className="relative h-2 w-full rounded bg-white/10"><div className={`absolute top-0 h-2 w-1 rounded ${tone}`} style={{ left: `calc(${pct}% - 2px)` }} /></div>;
}

export function RadioTab({ files }: { files: AircraftFiles }) {
	const f = useStore($hudFrame);
	const board = useBoard();
	const channels = frameChannels(f);
	const { send, status } = useTypedCommand();
	const [map, setMap] = useState<Record<string, number>>({});
	const [cal, dispatch] = useReducer(calReduce, CAL_IDLE);
	const [rev, setRev] = useState<Record<number, boolean>>({});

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

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<section>
				<div className="flex flex-wrap items-center gap-3">
					<span>Receiver: <b className={f?.rcReceiver === "ok" ? "text-emerald-400" : f?.rcReceiver === "fail" ? "text-red-400" : "text-white/50"}>
						{f?.rcReceiver === "ok" ? "healthy" : f?.rcReceiver === "fail" ? "failing" : "PX4 reports none"}</b></span>
					<span>Signal: <b className={channels.length ? "text-emerald-400" : "text-red-400"}>{channels.length ? `${channels.length} channels` : "none"}</b></span>
					<span>RSSI: <b>{f?.rcRssi ?? "not reported"}</b></span>
					<span>Failsafe: <b className={f?.failsafe ? "text-red-400" : "text-white/70"}>{f?.failsafe ? "PX4 in failsafe" : "no"}</b></span>
				</div>
				{f?.rcCount === undefined ? (
					<div className={`${CAPTION} mt-1`}>PX4 is not sending RC_CHANNELS on this link.{" "}
						<Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => send("stream RC_CHANNELS 5")}>Ask for it at 5 Hz</Button>
						{status ? <span className="ml-2">{status.text}</span> : null}
					</div>
				) : null}
			</section>

			<section>
				<div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-white/50">Channels (raw µs · as PX4 reads them after calibration)</div>
				<div className="grid grid-cols-[3rem_4rem_minmax(0,1fr)_3.5rem_6rem] items-center gap-x-2 gap-y-1 font-mono text-[11px]">
					{channels.map((us, i) => {
						const ch = i + 1;
						const c = channelCal(board, ch);
						const n = c && us ? normalise(us, c) : null;
						return [
							<span key={`a${ch}`} className="text-white/50">ch {ch}</span>,
							<span key={`b${ch}`}>{us || "—"}</span>,
							<Bar key={`c${ch}`} value={us} lo={800} hi={2200} />,
							<span key={`d${ch}`} className="text-right text-sky-300">{n === null ? "—" : n.toFixed(2)}</span>,
							<span key={`e${ch}`} className="truncate text-white/50">{fnOf(ch).join(", ")}</span>,
						];
					})}
				</div>
			</section>

			<section>
				<div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-white/50">Sticks: which channel each function reads, and what PX4 reads there now</div>
				{STICKS.map((s) => {
					const param = RC_MAP[s];
					const chosen = map[s] ?? board[param];
					const ch = chosen ?? 0;
					const c = ch ? channelCal(board, ch) : null;
					const us = ch ? channels[ch - 1] : 0;
					const n = c && us ? normalise(us, c) : null;
					return (
						<div key={s} className="grid grid-cols-[5rem_7rem_minmax(0,1fr)_3rem_8rem] items-center gap-2 py-0.5">
							<span className="capitalize">{s}</span>
							<select value={chosen ?? ""} onChange={(e) => setMap((m) => ({ ...m, [s]: Number(e.target.value) }))}
								className="h-6 rounded border border-white/15 bg-black px-1 text-[11px]">
								<option value="" disabled>not read</option>
							{Array.from({ length: RC_CHANNELS_MAX + 1 }, (_, i) => <option key={i} value={i}>{i ? `channel ${i}` : "unassigned"}</option>)}
							</select>
							{n === null ? <span className={CAPTION}>{ch ? "no value" : "—"}</span> : <Bar value={n} lo={-1} hi={1} tone="bg-emerald-400" />}
							<span className="text-right font-mono text-[11px]">{n === null ? "" : n.toFixed(2)}</span>
							<span className="text-right text-[10px]"><Owner name={param} board={board[param]} files={files} /></span>
						</div>
					);
				})}
				<ChangeSet title="Stick map" wanted={mapWanted} files={files} onWritten={(r) => { if (!r.failed.length) setMap({}); }} />
			</section>

			<section>
				<div className="mb-1 flex items-center gap-2">
					<span className="text-[10px] font-semibold uppercase tracking-wide text-white/50">Calibrate the radio</span>
					<span className="flex-1" />
					{cal.step === "idle" ? <Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => dispatch({ type: "start" })}>Start</Button>
						: <Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => dispatch({ type: "cancel" })}>Cancel</Button>}
				</div>
				{cal.step === "centre" ? (
					<div>Centre every stick, throttle at its rest, switches at their normal position. Then{" "}
						<Button size="sm" className={SMALL_BTN} onClick={() => dispatch({ type: "capture_centre", channels })}>Capture centre</Button></div>
				) : cal.step === "travel" ? (
					<div>
						<div>Move every stick and switch to both ends, a few times. The ranges grow as you do. Then{" "}
							<Button size="sm" className={SMALL_BTN} onClick={() => dispatch({ type: "finish" })}>Done</Button></div>
						<div className="mt-1 grid grid-cols-[3rem_repeat(3,4rem)] gap-x-2 font-mono text-[11px]">
							{cal.min.map((mn, i) => [
								<span key={`a${i}`} className="text-white/50">ch {i + 1}</span>, <span key={`b${i}`}>{mn}</span>,
								<span key={`c${i}`}>{cal.trim[i]}</span>, <span key={`d${i}`}>{cal.max[i]}</span>,
							])}
						</div>
					</div>
				) : cal.step === "review" && result && calWanted ? (
					<div>
						{result.refused.length ? <div className="text-red-400">{result.refused.join("; ")}</div> : null}
						<div className={CAPTION}>Tick a channel whose stick moves the wrong way in the preview above (writes RC&lt;n&gt;_REV).</div>
						<div className="flex flex-wrap gap-3">
							{Object.keys(result.values).filter((k) => k.endsWith("_MIN")).map((k) => {
								const ch = Number(/^RC(\d+)_/.exec(k)![1]);
								const on = rev[ch] ?? (board[`RC${ch}_REV`] ?? 1) < 0;
								return <label key={ch} className="flex items-center gap-1"><input type="checkbox" checked={on} onChange={(e) => setRev((r) => ({ ...r, [ch]: e.target.checked }))} /> ch {ch} reversed</label>;
							})}
						</div>
						<ChangeSet title="Radio calibration" wanted={calWanted} files={files} />
					</div>
				) : null}
				{cal.problem ? <div className="text-amber-300">{cal.problem}</div> : null}
			</section>
		</div>
	);
}

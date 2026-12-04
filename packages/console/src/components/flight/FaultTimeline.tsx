"use client";

import { useState } from "react";

import { layoutTimeline, timelineTicks, type BarState } from "@/lib/faultTimeline";
import { tPlus, type FaultEvent, type PlannedFault } from "@/lib/ops";

// Five minutes of the session on one strip: a minute behind, four ahead. It
// scrolls with the clock, so what is about to happen slides in from the
// right toward the "now" line. The wheel looks further ahead or back; "now"
// snaps it back to following the clock.
const SPAN_S = 300;
const BEHIND_S = 60;
const LANE_PX = 18;

const BAR_CLASS: Record<BarState, string> = {
	planned: "border border-fuchsia-300/70 bg-fuchsia-400/10 text-fuchsia-100",
	firing: "border border-fuchsia-300 bg-fuchsia-400/50 text-white animate-pulse",
	active: "border border-fuchsia-300 bg-fuchsia-500/60 text-white",
	cleared: "border border-white/15 bg-white/10 text-white/50",
	failed: "border border-red-400/70 bg-red-500/20 text-red-200",
	skipped: "border border-white/10 text-white/30",
};

export default function FaultTimeline({ faults, events, nowS, running }: {
	faults: PlannedFault[]; events: FaultEvent[]; nowS: number; running: boolean;
}) {
	const [offsetS, setOffsetS] = useState(0);
	const from = nowS - BEHIND_S + offsetS;
	const to = from + SPAN_S;
	const pct = (s: number) => ((s - from) / SPAN_S) * 100;
	const t = layoutTimeline(faults, events, nowS);
	const height = t.lanes * LANE_PX;

	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-baseline gap-2 text-[10px]">
				<span className="text-white/60">
					{t.next ? <>next: <span className="text-fuchsia-200">{t.next.label}</span> in <span className="font-mono">{tPlus(t.next.inS).slice(2)}</span></>
						: running ? "nothing more scheduled" : "the clock starts at the arm"}
				</span>
				<span className="flex-1" />
				{offsetS !== 0 ? (
					<button onClick={() => setOffsetS(0)} className="text-fuchsia-300 hover:text-fuchsia-100">now ⟲</button>
				) : null}
			</div>
			<div className="relative overflow-hidden rounded border border-white/10 bg-black/40"
				style={{ height: height + 18 }}
				onWheel={(e) => setOffsetS((o) => Math.round(o + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * 0.3))}
				title="Scroll to look ahead or back">
				{/* Before the arm: nothing can be due there. */}
				{from < 0 ? <div className="absolute inset-y-0 left-0 bg-white/[0.04]" style={{ width: `${Math.min(100, pct(0))}%` }} /> : null}
				{timelineTicks(from, to).map((k) => (
					<div key={k.s} className="absolute inset-y-0" style={{ left: `${pct(k.s)}%` }}>
						<div className={`h-full border-l ${k.label ? "border-white/15" : "border-white/5"}`} />
						{k.label ? <span className="absolute bottom-0.5 left-1 font-mono text-[9px] text-white/35">{k.label}</span> : null}
					</div>
				))}
				{t.bars.map((b) => {
					const end = b.endS ?? (b.state === "planned" ? to : Math.max(nowS, b.startS + 1));
					if (end < from || b.startS > to) return null;
					const left = Math.max(0, pct(b.startS));
					const right = Math.min(100, pct(end));
					return (
						<div key={b.id} title={`${b.label} · ${tPlus(b.startS)}${b.endS !== null ? `–${tPlus(b.endS)}` : ""} · ${b.state}`}
							className={`absolute flex items-center overflow-hidden whitespace-nowrap rounded-sm px-1 text-[9px] ${BAR_CLASS[b.state]}
								${b.endS === null ? "rounded-r-none" : ""}`}
							style={{ left: `${left}%`, width: `max(${right - left}%, 6px)`, top: 2 + b.lane * LANE_PX, height: LANE_PX - 4 }}>
							{b.label}
						</div>
					);
				})}
				{/* Now. */}
				<div className="absolute inset-y-0 w-px bg-fuchsia-300" style={{ left: `${pct(nowS)}%` }}>
					<span className="absolute -top-0 left-1 font-mono text-[9px] text-fuchsia-200">{running ? tPlus(nowS) : "T+0"}</span>
				</div>
			</div>
			{t.atWaypoint.length ? (
				<div className="flex flex-wrap gap-1 text-[9px] text-white/50">
					{t.atWaypoint.map((w) => (
						<span key={w.id} className="rounded-sm border border-fuchsia-300/40 px-1">{w.label} at WP {w.seq}</span>
					))}
				</div>
			) : null}
		</div>
	);
}

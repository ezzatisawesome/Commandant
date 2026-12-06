"use client";

import { useState } from "react";

import { readinessState, type Blocker } from "@/mission/missionCheck";

// Can PX4 fly this plan? One chip here; the detail lives in the tooltip, the row flag and the globe overlay.

export function MissionReadiness({ blockers, count, ruleKnown = true }:
	{ blockers: Blocker[]; count: number; ruleKnown?: boolean }) {
	const [open, setOpen] = useState(false);

	if (count === 0) return null;

	const state = readinessState(blockers, ruleKnown);
	const ok = state === "ready";
	// "Unchecked" is neither green nor amber: nothing is known wrong or right (see readinessState).
	const summary = state === "unchecked"
		? "not checked — read parameters first"
		: ok
		? "ready to fly"
		: blockers.length === 1
			? blockers[0].short
			: `${blockers.length} problems`;
	const tip = state === "unchecked"
		? "PX4's takeoff/landing requirement (MIS_TKO_LAND_REQ) has not been read from this vehicle, so this plan could not be checked against it. Refresh parameters, then look here again."
		: ok
		? "Nothing predictable stops PX4 flying this plan."
		: blockers.map((b) => `• ${b.detail}`).join("\n\n");

	return (
		<div className="pt-2">
			<button
				onClick={() => setOpen((o) => !o)}
				disabled={ok || state === "unchecked"}
				title={tip}
				className={`flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-[10px] ${
					ok ? "text-emerald-400/90"
						: state === "unchecked" ? "text-white/50"
						: "text-amber-300 hover:bg-amber-400/10"
				}`}
			>
				<span aria-hidden>{ok ? "●" : state === "unchecked" ? "○" : "▲"}</span>
				<span className="truncate">{summary}</span>
				{!ok ? (
					<span className="ml-auto shrink-0 text-white/35">{open ? "hide" : "why"}</span>
				) : null}
			</button>

			{open && !ok ? (
				<ul className="mt-1 space-y-1 pl-4 text-[10px] leading-relaxed text-white/60">
					{blockers.map((b) => (
						<li key={b.code} className="list-disc">
							{b.detail}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/** The row flag: a small mark on the item a blocker points at. */
export function RowFlag({ blockers }: { blockers: Blocker[] }) {
	if (blockers.length === 0) return <span className="w-3" />;
	return (
		<span
			className="w-3 shrink-0 cursor-help text-center text-amber-300"
			title={blockers.map((b) => b.detail).join("\n\n")}
			aria-label={blockers.map((b) => b.short).join("; ")}
		>
			▲
		</span>
	);
}

export default MissionReadiness;

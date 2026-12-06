"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";

import { $gsReachable } from "@/link/link.store";
import { $preflight, MARK, armChoice, type PreflightCheck } from "@/link/preflight.store";
import { telemetryClient } from "@/link/telemetry";
import { $params } from "@/params/params.store";

// The Flight page's Preflight panel: gs's list (gs/preflight.py), one line per check and the fix only under one that
// is not go. A checklist only: no buttons. Commands (arm, packs) are given where they live: the pack tiles, the
// console; gs still holds an arm to PX4's own checks.

const TONE = { go: "text-emerald-400", nogo: "text-red-400", wait: "text-amber-300", off: "text-white/30" } as const;

export default function PreflightPanel() {
	const p = useStore($preflight);
	const reachable = useStore($gsReachable);
	// The calibration and px4.toml checks need the board's params: asked for once gs is there, if none are held.
	useEffect(() => {
		if (reachable && Object.keys($params.get()).length === 0) telemetryClient.refreshParams();
	}, [reachable]);
	const choice = armChoice(p);
	const headline = !p ? { text: "Waiting for gs…", tone: "text-white/50" }
		: p.armed ? { text: "Armed", tone: "text-amber-300" }
		: choice.kind === "arm" ? { text: "Ready to arm", tone: "text-emerald-400" }
		: { text: `Not ready · ${p.blocking.length}`, tone: "text-red-400" };

	return (
		<div data-preflight-panel className="w-[24rem] max-w-full text-[12px] text-white">
			<div className={`pb-1.5 text-[13px] font-semibold ${headline.tone}`}>{headline.text}</div>
			<ul className="divide-y divide-white/5">
				{(p?.checks ?? []).map((c) => <Row key={c.key} c={c} />)}
			</ul>
			{p && p.checks.length <= 2 && p.checks[0]?.state !== "go" ? (
				<div className="mt-1.5 text-white/45">The rest is checked once the link is back.</div>
			) : null}
		</div>
	);
}

function Row({ c }: { c: PreflightCheck }) {
	const open = c.state === "nogo" || c.state === "wait";
	return (
		<li className="grid grid-cols-[1rem_5.5rem_minmax(0,1fr)] items-baseline gap-x-2 py-1">
			<span aria-label={c.state} className={`text-center font-semibold ${TONE[c.state]}`}>{MARK[c.state]}</span>
			<span className={c.state === "off" ? "text-white/40" : "text-white/80"}>{c.label}</span>
			<span className={`truncate ${c.state === "off" ? "text-white/35" : open ? TONE[c.state] : "text-white/60"}`} title={c.text}>
				{c.text}
				{c.required ? null : <span className="ml-1.5 text-[10px] text-white/30">not required</span>}
			</span>
			{open && c.fix ? (
				<div className="col-start-3 text-[11px] text-white/70 [overflow-wrap:anywhere]">{c.fix}</div>
			) : null}
		</li>
	);
}

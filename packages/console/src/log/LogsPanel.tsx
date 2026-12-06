"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $logLines, $warning, dismissWarning } from "@/log/log.store";
import { $gsReachable } from "@/link/link.store";
import { LOG_FILTERS, clock, passesFilter, type LogFilter } from "@/commands/lines";
import envs from "@/shell/envs";
import { Button } from "@/shell/button";
import { Line } from "@/log/Line";
import { BAR, CAPTION, PANE, SMALL_BTN, TITLE } from "@/shell/ui";
import { useStickToBottom } from "@/log/stick";

// The upper pane: PX4 text, practice faults and their grades, gs's notices, this console's notes. A warning shows
// as a row under the title, never over the lines. The link, the claim and the hub token are the shell's.
export function LogsPanel({ endpoint }: { endpoint: string | null }) {
	const lines = useStore($logLines);
	const warning = useStore($warning);
	const reachable = useStore($gsReachable);
	const [filter, setFilter] = useState<LogFilter>("all");
	const [open, setOpen] = useState<string | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const shown = useMemo(() => lines.filter((l) => passesFilter(l, filter)), [lines, filter]);
	// Keyed on the newest line, not the count: once the list is capped the count stops changing.
	useStickToBottom(list, shown[shown.length - 1]?.key ?? null);
	const toggle = useCallback((k: string) => setOpen((o) => (o === k ? null : k)), []);
	const failure = warning && ((warning.sev ?? 4) <= 3 || warning.kind === "fail");

	return (
		<section aria-label="Logs" className={`${PANE} flex-1`}>
			<div className={BAR}>
				<span className={TITLE}>Logs</span>
				<div className="flex rounded-md border border-white/15 text-[11px]" role="group" aria-label="Filter">
					{LOG_FILTERS.map(([k, label]) => (
						<button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}
							className={`px-2 py-0.5 ${filter === k ? "bg-white/15 text-white" : "text-white/55 hover:text-white"}`}>{label}</button>
					))}
				</div>
				<span className="flex-1" />
				{endpoint ? <span className={`${CAPTION} font-mono`} title="The vehicle link gs was told to open">{endpoint}</span> : null}
			</div>
			{warning ? (
				<div role="alert" className={`mx-3 mt-2 flex flex-wrap items-center gap-2.5 rounded px-2.5 py-1.5 text-[12px] ${failure ? "bg-red-500/15 text-red-200" : "bg-amber-500/15 text-amber-100"}`}>
					<span className={`font-semibold ${failure ? "text-red-400" : "text-amber-400"}`}>{failure ? "Failure" : "Warning"}</span>
					<span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{clock(warning.t).slice(0, 8)} {warning.who !== "PX4" ? `${warning.who}: ` : ""}{warning.text}</span>
					<Button size="sm" variant="outline" className={SMALL_BTN} onClick={dismissWarning}>Dismiss</Button>
				</div>
			) : null}
			<div ref={list} className="min-h-[200px] flex-1 overflow-y-auto py-2 font-mono text-[12px] leading-[18px]">
				{!reachable && lines.length === 0 ? (
					<div className="mx-auto mt-10 max-w-md px-4 text-center" role="status">
						<div className="text-[13px] font-semibold text-white">gs isn&apos;t connected</div>
						<div className={`${CAPTION} mt-1`}>Nothing is answering at <span className="font-mono">{envs.MAVLINK_WS_ENDPOINT}</span>. Start gs; this page keeps retrying.</div>
					</div>
				) : shown.length === 0 ? (
					<div className={`${CAPTION} mt-10 text-center`}>{lines.length ? "Nothing matches this filter." : "No autopilot text yet."}</div>
				) : shown.map((l) => <Line key={l.key} line={l} open={open === l.key} onToggle={toggle} />)}
			</div>
		</section>
	);
}

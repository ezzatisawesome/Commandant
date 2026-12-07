"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $logLines, $warning, dismissWarning } from "@/log/log.store";
import { $gsReachable } from "@/link/link.store";
import { ALL_KINDS, LOG_KINDS, clock, passesKinds, readKinds, toggleKind, type LogKind } from "@/commands/lines";
import envs from "@/shell/envs";
import { Button } from "@/shell/button";
import { Line } from "@/log/Line";
import { BAR, CAPTION, PANE, SMALL_BTN, TITLE } from "@/shell/ui";
import { useStickToBottom } from "@/log/stick";
import { levelOf } from "@/log/level";

// Which kinds this viewer picked, kept in this browser only.
const KINDS_KEY = "cmdt:logs:kinds";

// The upper pane: PX4 text, practice faults and their grades, gs's notices, this console's notes. A warning shows
// as a row under the title, never over the lines. The link, the claim and the hub token are the shell's.
export function LogsPanel({ endpoint }: { endpoint: string | null }) {
	const lines = useStore($logLines);
	const warning = useStore($warning);
	const reachable = useStore($gsReachable);
	const [picked, setPicked] = useState<Set<LogKind>>(() => {
		try { return readKinds(globalThis.localStorage?.getItem(KINDS_KEY) ?? null); } catch { return new Set(ALL_KINDS); }
	});
	useEffect(() => {
		try { globalThis.localStorage?.setItem(KINDS_KEY, JSON.stringify([...picked])); } catch { /* this session only */ }
	}, [picked]);
	const all = picked.size === ALL_KINDS.length;
	const [open, setOpen] = useState<string | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const shown = useMemo(() => lines.filter((l) => passesKinds(l, picked)), [lines, picked]);
	// Keyed on the newest line, not the count: once the list is capped the count stops changing.
	useStickToBottom(list, shown[shown.length - 1]?.key ?? null);
	const toggle = useCallback((k: string) => setOpen((o) => (o === k ? null : k)), []);
	const failure = warning && levelOf(warning) === "error";

	return (
		<section aria-label="Logs" className={`${PANE} flex-1`}>
			<div className={BAR}>
				<span className={TITLE}>Logs</span>
				{/* Each name picks or unpicks its kind; a line shows if it is any picked kind. All picks every one. */}
				<div className="flex gap-0.5 text-[11px]" role="group" aria-label="Show">
					{[["all", "All"] as const, ...LOG_KINDS].map(([k, label]) => {
						const on = k === "all" ? all : picked.has(k);
						return (
							<button key={k} type="button" aria-pressed={on}
								onClick={() => setPicked(k === "all" ? new Set(ALL_KINDS) : toggleKind(picked, k))}
								className={`rounded px-2 py-0.5 ${on ? "bg-white/15 text-white" : "text-white/45 hover:text-white/80"}`}>{label}</button>
						);
					})}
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
					<div className={`${CAPTION} mt-10 text-center`}>{lines.length ? "Nothing of the kinds picked." : "No autopilot text yet."}</div>
				) : shown.map((l) => <Line key={l.key} line={l} open={open === l.key} onToggle={toggle} />)}
			</div>
		</section>
	);
}

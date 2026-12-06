"use client";

import { useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $pastRuns, $run, $scripts, $scriptsError, $sessionLines, pastRunsSummary } from "@/stores/console.store";
import { $commander, $gsReachable } from "@/stores/link.store";
import { refreshScripts, runner, saveSession, startScript } from "@/services/consoleSession";
import type { LineState } from "@/lib/console/runner";
import { Button } from "@/components/ui/button";
import { CAPTION, SMALL_BTN } from "./Line";

const MARK: Record<LineState, string> = { done: "✓", confirm: "!", failed: "✗", running: "…", pending: " " };
const MARK_TONE: Record<LineState, string> = { done: "text-emerald-400", confirm: "text-yellow-400", failed: "text-red-400", running: "text-sky-400", pending: "text-white/30" };

// Inside the terminal pane, opened from its bar: gs's scripts, the loaded one line by line with its marks, Run / Step /
// Abort, and Save session. Not a sidebar: the terminal stays full width.
export function ScriptsPanel() {
	const scripts = useStore($scripts);
	const error = useStore($scriptsError);
	const run = useStore($run);
	const past = useStore($pastRuns);
	const session = useStore($sessionLines);
	const reachable = useStore($gsReachable);
	const commander = useStore($commander);
	const [saving, setSaving] = useState(false);
	const [saveName, setSaveName] = useState("");
	const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: string } | null>(null);
	const nameInput = useRef<HTMLInputElement>(null);

	const live = run && (run.state === "running" || run.state === "confirm");
	const steps = run ? run.lines.filter((l) => !l.comment) : [];
	const doneCount = run ? steps.filter((l) => run.lineStates[l.n] === "done").length : 0;
	const at = run?.current ?? null;
	const status = !run ? null
		: run.state === "idle" ? `Loaded · ${steps.length} line${steps.length === 1 ? "" : "s"} · run ${run.run} next`
		: run.state === "running" ? `Run ${run.run} · line ${at ?? "?"} of ${run.lines.length}${run.note ? ` · ${run.note}` : ""}`
		: run.state === "confirm" ? `Run ${run.run} · line ${run.confirm?.line} waits for you`
		: run.state === "paused" ? `Run ${run.run} · paused after ${doneCount} of ${steps.length}`
		: run.state === "done" ? `Run ${run.run} · finished`
		: `Run ${run.run} · ${run.state}: ${run.note ?? ""}`;
	const statusTone = !run ? "text-white/45" : run.state === "stopped" || run.state === "aborted" ? "text-red-400" : run.state === "done" ? "text-emerald-400" : run.state === "confirm" ? "text-yellow-400" : "text-sky-400";
	const canStart = run && (run.state === "idle" || run.state === "paused") && commander !== false && reachable;
	const runsOf = (name: string) => past.filter((r) => r.name === name).length;
	const shownPast = run ? past.filter((r) => r.name === run.name) : past;

	async function doSave() {
		if (!saveName.trim()) return;
		const r = await saveSession(saveName.trim(), session);
		setSaveMsg(r);
		if (r.ok) { setSaving(false); setSaveName(""); }
	}

	const btn = (label: string, onClick: () => void, disabled = false, danger = false, title?: string) => (
		<Button size="sm" variant={danger ? "destructive" : "outline"} className={SMALL_BTN} disabled={disabled} onClick={onClick} title={title}>{label}</Button>
	);

	return (
		<div aria-label="Scripts" role="group" className="flex max-h-[45vh] min-h-0 flex-col border-b border-white/10 text-[12px] sm:flex-row">
			<div className="flex min-h-0 flex-col sm:w-64 sm:border-r sm:border-white/10">
				<div className="flex items-center gap-2 px-3 py-1.5">
					<span className={`${CAPTION} flex-1`}>{pastRunsSummary(shownPast)}</span>
					{btn("Save session", () => { setSaving((s) => !s); setSaveMsg(null); setTimeout(() => nameInput.current?.focus(), 0); },
						session.length === 0 || commander === false || !reachable,
						false, session.length === 0 ? "Nothing typed this session yet" : `Save the ${session.length} commands typed this session as a script`)}
				</div>
				{saving ? (
					<div className="flex flex-wrap items-center gap-1.5 px-3 pb-2">
						<input ref={nameInput} placeholder="name.cmd" value={saveName} aria-label="Script name"
							className="h-6 min-w-0 flex-1 rounded border border-white/15 bg-transparent px-2 font-mono text-[11px] text-white"
							onChange={(e) => setSaveName(e.target.value)}
							onKeyDown={(e) => { if (e.key === "Enter") void doSave(); if (e.key === "Escape") setSaving(false); }} />
						{btn("Save", () => void doSave())}
						{btn("Cancel", () => setSaving(false))}
						<span className={`${CAPTION} w-full`}>{session.length} command{session.length === 1 ? "" : "s"} from this session</span>
					</div>
				) : null}
				{saveMsg ? <div className={`px-3 pb-1 text-[11px] ${saveMsg.ok ? "text-emerald-400" : "text-red-400"}`}>{saveMsg.text}</div> : null}
				<div className="flex min-h-0 flex-col gap-0.5 overflow-y-auto px-1.5 pb-1.5" role="group" aria-label="Scripts on gs">
					{!reachable ? <div className={`${CAPTION} px-2 py-1`}>gs isn&apos;t connected</div>
						: error ? (
							<div className={`${CAPTION} px-2 py-1`}>
								{error === "no scripts folder" ? "gs has no scripts folder: start it with --scripts DIR." : `Scripts unavailable: ${error}`}{" "}
								{btn("Retry", () => void refreshScripts())}
							</div>
						) : scripts.length === 0 ? <div className={`${CAPTION} px-2 py-1`}>No scripts yet. Save a session to make one.</div>
						: scripts.map((s) => {
							const on = run?.name === s.name;
							const n = runsOf(s.name);
							const sub = on && live ? `Running · ${n} run${n === 1 ? "" : "s"}` : `${s.lines ?? "?"} lines${n ? ` · ${n} run${n === 1 ? "" : "s"}` : ""}`;
							return (
								<button key={s.name} type="button" disabled={!!live} onClick={() => void startScript(s.name)} title={live ? "A run is going" : `Load ${s.name}`}
									className={`flex flex-col rounded px-2 py-1 text-left hover:bg-white/10 ${on ? "bg-white/15" : ""}`}>
									<span className="font-mono text-[12px] text-white">{s.name}</span>
									<span className={CAPTION}>{sub}</span>
								</button>
							);
						})}
				</div>
			</div>
			{run ? (
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
						<span className="font-mono text-[12px] text-white">{run.name}</span>
						<span className={`flex-1 text-[11px] [overflow-wrap:anywhere] ${statusTone}`}>{status}</span>
						{run.state === "done" || run.state === "stopped" || run.state === "aborted"
							? btn("Reload", () => void startScript(run.name))
							: (
								<>
									{btn("Run", () => runner().run(), !canStart)}
									{btn("Step", () => runner().step(), !canStart)}
									{btn("Abort", () => runner().abort(), !(live || run.state === "paused"), true)}
								</>
							)}
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto pb-2 font-mono text-[12px] leading-[22px]">
						{run.lines.map((l) => {
							const st = run.lineStates[l.n] ?? "pending";
							const now = st === "confirm" ? "bg-yellow-400/10" : at === l.n && st === "running" ? "bg-sky-400/10" : "";
							const tone = l.comment ? "text-white/30" : st === "pending" ? "text-white/50" : st === "failed" ? "text-red-400" : "text-white";
							return (
								<div key={l.n} className={`mx-1.5 grid grid-cols-[1.4rem_0.75rem_minmax(0,1fr)] gap-2 rounded px-3 ${now}`}>
									<span className="text-right text-white/30">{l.n}</span>
									<span className={MARK_TONE[st]}>{l.comment ? " " : MARK[st]}</span>
									<span className={`truncate ${tone} ${st === "confirm" ? "font-semibold" : ""}`} title={l.raw}>{l.raw || " "}</span>
								</div>
							);
						})}
					</div>
				</div>
			) : null}
		</div>
	);
}

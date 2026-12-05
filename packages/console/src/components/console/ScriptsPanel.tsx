"use client";

import { useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $pastRuns, $run, $scripts, $scriptsError, $sessionLines, pastRunsSummary } from "@/stores/console.store";
import { $commander, $gsReachable } from "@/stores/link.store";
import { refreshScripts, runner, saveSession, startScript } from "@/services/consoleSession";
import type { LineState } from "@/lib/console/runner";
import styles from "./console.module.css";

const MARK: Record<LineState, string> = { done: "✓", confirm: "!", failed: "✗", running: "…", pending: " " };
const MARK_COLOR: Record<LineState, string> = { done: "#22b573", confirm: "#e6b400", failed: "#ff6b6f", running: "#0091ff", pending: "#5c5c5c" };

// The left panel: gs's scripts, the loaded one line by line with its marks, Run / Step / Abort, and Save session.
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
	const statusColor = !run ? "#8a8a8a" : run.state === "stopped" || run.state === "aborted" ? "#ff6b6f" : run.state === "done" ? "#22b573" : run.state === "confirm" ? "#e6b400" : "#0091ff";
	const canStart = run && (run.state === "idle" || run.state === "paused") && commander !== false && reachable;
	const runsOf = (name: string) => past.filter((r) => r.name === name).length;
	const shownPast = run ? past.filter((r) => r.name === run.name) : past;

	async function doSave() {
		if (!saveName.trim()) return;
		const r = await saveSession(saveName.trim(), session);
		setSaveMsg(r);
		if (r.ok) { setSaving(false); setSaveName(""); }
	}

	return (
		<aside aria-label="Scripts" className={`${styles.pane} ${styles.scriptsPane}`}>
			<div className={styles.bar}>
				<span className={styles.title} style={{ flex: 1 }}>Scripts</span>
				<button type="button" className={`${styles.btn} ${styles.btnSmall}`} disabled={session.length === 0 || commander === false || !reachable}
					title={session.length === 0 ? "Nothing typed this session yet" : `Save the ${session.length} commands typed this session as a script`}
					onClick={() => { setSaving((s) => !s); setSaveMsg(null); setTimeout(() => nameInput.current?.focus(), 0); }}>Save session</button>
			</div>
			{saving ? (
				<div style={{ padding: "8px 12px", display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", borderBottom: "1px solid #1c1c1c" }}>
					<input ref={nameInput} className={styles.smallInput} placeholder="name.cmd" value={saveName} aria-label="Script name"
						onChange={(e) => setSaveName(e.target.value)}
						onKeyDown={(e) => { if (e.key === "Enter") void doSave(); if (e.key === "Escape") setSaving(false); }} />
					<button type="button" className={styles.btn} onClick={() => void doSave()}>Save</button>
					<button type="button" className={styles.btn} onClick={() => setSaving(false)}>Cancel</button>
					<span className={styles.caption} style={{ flex: "1 1 100%" }}>{session.length} command{session.length === 1 ? "" : "s"} from this session</span>
				</div>
			) : null}
			{saveMsg ? <div className={styles.caption} style={{ padding: "6px 12px", color: saveMsg.ok ? "#22b573" : "#ff6b6f" }}>{saveMsg.text}</div> : null}
			{/* A fixed cap, not a share of a content-sized panel (which cut items off on a phone): it scrolls past it. */}
			<div className={styles.scriptList} role="group" aria-label="Scripts on gs">
				{!reachable ? <div className={styles.caption} style={{ padding: "6px 8px" }}>gs isn&apos;t connected</div>
					: error ? (
						<div className={styles.caption} style={{ padding: "6px 8px" }}>
							{error === "no scripts folder" ? "gs has no scripts folder: start it with --scripts DIR." : `Scripts unavailable: ${error}`}{" "}
							<button type="button" className={`${styles.btn} ${styles.btnSmall}`} onClick={() => void refreshScripts()}>Retry</button>
						</div>
					) : scripts.length === 0 ? <div className={styles.caption} style={{ padding: "6px 8px" }}>No scripts yet. Save a session to make one.</div>
					: scripts.map((s) => {
						const on = run?.name === s.name;
						const n = runsOf(s.name);
						const sub = on && live ? `Running · ${n} run${n === 1 ? "" : "s"}` : `${s.lines ?? "?"} lines${n ? ` · ${n} run${n === 1 ? "" : "s"}` : ""}`;
						return (
							<button key={s.name} type="button" className={`${styles.scriptItem} ${on ? styles.scriptOn : ""}`}
								disabled={!!live} onClick={() => void startScript(s.name)} title={live ? "A run is going" : `Load ${s.name}`}>
								<span className={styles.mono} style={{ fontSize: 12 }}>{s.name}</span>
								<span className={styles.caption}>{sub}</span>
							</button>
						);
					})}
			</div>
			{run ? (
				<>
					<div style={{ margin: "6px 12px 0", paddingTop: 12, borderTop: "1px solid #1c1c1c", display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
						<span className={styles.mono} style={{ font: "500 12px/16px var(--f-mono)", flex: "1 1 100%" }}>{run.name}</span>
						<span className={styles.caption} style={{ flex: "1 1 auto", color: statusColor, overflowWrap: "anywhere" }}>{status}</span>
						{run.state === "done" || run.state === "stopped" || run.state === "aborted" ? (
							<button type="button" className={styles.btn} onClick={() => void startScript(run.name)}>Reload</button>
						) : (
							<>
								<button type="button" className={styles.btn} disabled={!canStart} onClick={() => runner().run()}>Run</button>
								<button type="button" className={styles.btn} disabled={!canStart} onClick={() => runner().step()}>Step</button>
								<button type="button" className={`${styles.btn} ${styles.btnDanger}`} disabled={!(live || run.state === "paused")} onClick={() => runner().abort()}>Abort</button>
							</>
						)}
					</div>
					<div className={styles.steps}>
						{run.lines.map((l) => {
							const st = run.lineStates[l.n] ?? "pending";
							const cls = `${styles.step} ${st === "confirm" ? styles.stepConfirm : at === l.n && st === "running" ? styles.stepNow : ""}`;
							const color = l.comment ? "#5c5c5c" : st === "pending" ? "#8a8a8a" : st === "failed" ? "#ff6b6f" : "#f2f2f2";
							return (
								<div key={l.n} className={cls}>
									<span style={{ color: "#5c5c5c", textAlign: "right" }}>{l.n}</span>
									<span style={{ color: MARK_COLOR[st] }}>{l.comment ? " " : MARK[st]}</span>
									<span className={styles.stepCode} style={{ color, fontWeight: st === "confirm" ? 600 : undefined }} title={l.raw}>{l.raw || " "}</span>
								</div>
							);
						})}
					</div>
				</>
			) : <div style={{ flex: "1 1 auto" }} />}
			<div className={styles.caption} style={{ marginTop: "auto", padding: 12, borderTop: "1px solid #1c1c1c", lineHeight: 1.5 }}>
				{pastRunsSummary(shownPast)}
			</div>
		</aside>
	);
}

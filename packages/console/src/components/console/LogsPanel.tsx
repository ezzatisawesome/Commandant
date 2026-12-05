"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $logLines, $warning, dismissWarning } from "@/stores/console.store";
import { $commander, $gsReachable, $linkState } from "@/stores/link.store";
import { $tokenRequired } from "@/stores/token.store";
import { takeCommand } from "@/services/consoleSession";
import { LOG_FILTERS, clock, passesFilter, type LogFilter } from "@/lib/console/lines";
import envs from "@/lib/envs";
import { AttitudeGlass } from "./AttitudeGlass";
import { Line } from "./Line";
import { useStickToBottom } from "./stick";
import styles from "./console.module.css";

const LINK_DOT: Record<string, string> = { alive: "#22b573", stale: "#f5a524", connecting: "#8a8a8a", lost: "#ff6b6f" };

// The middle panel: PX4 text, practice faults and their grades, gs's notices. A warning shows as a row under
// the title, never over the controls.
export function LogsPanel({ endpoint }: { endpoint: string | null }) {
	const lines = useStore($logLines);
	const warning = useStore($warning);
	const reachable = useStore($gsReachable);
	const link = useStore($linkState);
	const commander = useStore($commander);
	const tokenRequired = useStore($tokenRequired);
	const [filter, setFilter] = useState<LogFilter>("all");
	const [open, setOpen] = useState<string | null>(null);
	const [taking, setTaking] = useState(false);
	const pane = useRef<HTMLElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const shown = useMemo(() => lines.filter((l) => passesFilter(l, filter)), [lines, filter]);
	// Keyed on the newest line, not the count: once the list is capped the count stops changing.
	useStickToBottom(list, shown[shown.length - 1]?.key ?? null);
	const toggle = useCallback((k: string) => setOpen((o) => (o === k ? null : k)), []);

	const linkText = !reachable ? "gs not connected" : link === "alive" ? "Link alive" : link === "stale" ? "Link stale" : link === "connecting" ? "No vehicle yet" : "Link lost";

	return (
		<section ref={pane} aria-label="Logs" className={`${styles.pane} ${styles.logsPane}`}>
			<div className={`${styles.bar} ${styles.barWrap}`}>
				<span className={styles.title}>Logs</span>
				<div className={styles.seg} role="group" aria-label="Filter">
					{LOG_FILTERS.map(([k, label]) => (
						<button key={k} type="button" aria-pressed={filter === k}
							className={`${styles.segBtn} ${filter === k ? styles.segOn : ""}`} onClick={() => setFilter(k)}>{label}</button>
					))}
				</div>
				<div style={{ flex: "1 1 auto" }} />
				<div className={styles.caption} style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap", padding: "4px 0" }}>
					<span><span style={{ color: reachable ? (LINK_DOT[link] ?? "#8a8a8a") : "#ff6b6f" }}>●</span> {linkText}{endpoint ? <> · <span className={styles.mono}>{endpoint}</span></> : null}</span>
					<span>Command: <span style={{ color: "#f2f2f2" }}>{commander === true ? "this console" : commander === false ? (tokenRequired ? "needs the hub token" : "another console") : "unknown"}</span></span>
					{reachable && commander === false ? (
						<button type="button" className={`${styles.btn} ${styles.btnSmall}`} disabled={taking}
							onClick={() => { setTaking(true); void takeCommand().finally(() => setTaking(false)); }}>
							{taking ? "Taking…" : "Take command"}
						</button>
					) : null}
				</div>
			</div>
			{warning ? (
				<div role="alert" className={`${styles.warn} ${(warning.sev ?? 4) <= 3 || warning.kind === "fail" ? styles.warnFail : ""}`}>
					<span className={styles.dot} style={(warning.sev ?? 4) <= 3 || warning.kind === "fail" ? { background: "#ff6b6f" } : undefined} />
					<span style={{ fontWeight: 600, color: (warning.sev ?? 4) <= 3 || warning.kind === "fail" ? "#ff6b6f" : "#f5a524" }}>
						{(warning.sev ?? 4) <= 3 || warning.kind === "fail" ? "Failure" : "Warning"}
					</span>
					<span className={styles.mono} style={{ flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }}>{clock(warning.t).slice(0, 8)} {warning.who !== "PX4" ? `${warning.who}: ` : ""}{warning.text}</span>
					<button type="button" className={`${styles.btn} ${styles.btnSmall}`} onClick={dismissWarning}>Dismiss</button>
				</div>
			) : null}
			<AttitudeGlass container={pane} />
			<div ref={list} className={styles.list} style={{ minHeight: 200 }}>
				{!reachable && lines.length === 0 ? (
					<div className={styles.empty} role="status">
						<div className={styles.emptyTitle}>gs isn&apos;t connected</div>
						<div className={styles.emptyText}>Nothing is answering at <span className={styles.mono}>{envs.MAVLINK_WS_ENDPOINT}</span>. Start gs; this page keeps retrying.</div>
					</div>
				) : shown.length === 0 ? (
					<div className={styles.empty}><div className={styles.emptyText}>{lines.length ? "Nothing matches this filter." : "No autopilot text yet."}</div></div>
				) : shown.map((l) => <Line key={l.key} line={l} open={open === l.key} onToggle={toggle} />)}
			</div>
		</section>
	);
}

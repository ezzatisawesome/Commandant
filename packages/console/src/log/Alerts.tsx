"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { AlertTriangle, X } from "lucide-react";

import { $statusTexts } from "@/log/log.store";
import { selectAlerts, dwellMs } from "@/log/alertPolicy";
import { present } from "@/log/level";

// Transient alerts, top centre: PX4's warnings and errors (STATUSTEXT) must interrupt, not sit in a log.
// The policy is log/alertPolicy.ts; this draws it.

export default function Alerts() {
	const entries = useStore($statusTexts);
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	// Older alerting entries retired without being shown: reported as a count, never replayed.
	const [suppressed, setSuppressed] = useState(0);
	const { visible: alerts, overflow } = selectAlerts(entries, dismissed);

	// Overflow is retired on sight and counted; promoted later, it replayed older alerts as if new.
	const overflowKey = overflow.map((a) => a.id).join(",");
	useEffect(() => {
		if (overflow.length === 0) return;
		const ids = overflow.map((a) => a.id);
		setDismissed((d) => {
			const next = new Set(d);
			for (const id of ids) next.add(id);
			return next;
		});
		setSuppressed((n) => n + ids.length);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [overflowKey]);

	// One timer per non-sticky alert, in a ref keyed by id and never re-armed: cleared in the effect's
	// cleanup, every new arrival gave each alert on screen a fresh dwell.
	const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const visibleKey = alerts.map((a) => a.id).join(",");
	useEffect(() => {
		for (const a of alerts) {
			if (a.sticky || timers.current.has(a.id)) continue;
			timers.current.set(a.id, setTimeout(() => {
				timers.current.delete(a.id);
				setDismissed((d) => new Set(d).add(a.id));
			}, dwellMs(Math.max(a.severity, 4)) ?? 12_000));   // amber: a warning's dwell, whatever PX4's severity
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [visibleKey]);

	// Only on unmount: anything earlier would restart the clocks above.
	useEffect(() => () => {
		for (const t of timers.current.values()) clearTimeout(t);
		timers.current.clear();
	}, []);

	// The count resets once no alert is on screen: it is not a session total.
	useEffect(() => {
		if (alerts.length === 0 && suppressed !== 0) setSuppressed(0);
	}, [alerts.length, suppressed]);

	if (alerts.length === 0) return null;

	return (
		<div className="pointer-events-none fixed left-1/2 top-4 z-[60] flex
			w-[min(32rem,calc(100vw-6rem))] -translate-x-1/2 flex-col gap-1">
			{alerts.map((a) => {
				const bad = present(a).level === "error";
				return (
					<div
						key={a.id}
						role="alert"
						className={`pointer-events-auto flex items-start gap-2 rounded border px-2.5 py-1.5
							text-[11px] backdrop-blur ${bad
								? "border-red-500/50 bg-red-950/70 text-red-100"
								: "border-amber-400/40 bg-amber-950/60 text-amber-100"}`}
					>
						<AlertTriangle className={`mt-px h-3.5 w-3.5 shrink-0 ${bad ? "text-red-400" : "text-amber-400"}`} />
						{a.fix ? (
							// gs explained PX4's words: the plain sentence, the fix, and PX4's own words small.
							<span className="flex-1 leading-snug">
								<span className="block font-semibold">{a.text}</span>
								<span className="block">{a.fix}</span>
								<span className="block font-mono text-[10px] opacity-55">{a.orig}</span>
							</span>
						) : <span className="flex-1 leading-snug">{a.text}</span>}
						<button
							onClick={() => setDismissed((d) => new Set(d).add(a.id))}
							className="shrink-0 text-white/40 hover:text-white"
							aria-label="Dismiss"
						>
							<X className="h-3.5 w-3.5" />
						</button>
					</div>
				);
			})}
			{suppressed > 0 ? (
				<div className="pointer-events-none self-center rounded bg-black/60 px-2 py-0.5
					text-[10px] text-white/60 backdrop-blur">
					+{suppressed} earlier {suppressed === 1 ? "alert" : "alerts"} — see the status log
				</div>
			) : null}
		</div>
	);
}

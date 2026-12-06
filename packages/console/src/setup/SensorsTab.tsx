"use client";

import { useEffect, useReducer, useRef } from "react";
import { useStore } from "@nanostores/react";

import { $logLines } from "@/log/log.store";
import { useTypedCommand } from "@/commands/outcome";
import { CALIBRATIONS } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import { CAL_IDLE, CAL_STEPS, calReduce, calRunning, type CalWhat } from "./calibration";
import { useWriteBlocked } from "./common";

const NAMES: Record<CalWhat, string> = { gyro: "Gyroscope", accel: "Accelerometer", mag: "Magnetometer", level: "Level horizon", airspeed: "Airspeed" };

// PX4 runs each calibration itself; this starts it (MAV_CMD_PREFLIGHT_CALIBRATION through the one command path),
// shows PX4's own "[cal]" words as they come, and calls it done or failed only when PX4 does (or goes silent).
export function SensorsTab() {
	const blocked = useWriteBlocked();
	const lines = useStore($logLines);
	const [cal, dispatch] = useReducer(calReduce, CAL_IDLE);
	const { status, send } = useTypedCommand();
	const fed = useRef(new Set<string>());

	// Feed PX4's lines that arrived since the calibration was asked for, each once.
	useEffect(() => {
		if (cal.phase === "idle") return;
		for (const l of lines) {
			if (fed.current.has(l.key) || l.who !== "PX4" || l.t < cal.at - 1000) continue;
			fed.current.add(l.key);
			dispatch({ type: "line", text: l.said ?? l.text, at: Date.now() });
		}
	}, [lines, cal.phase, cal.at]);
	useEffect(() => {
		if (!calRunning(cal)) return;
		const t = setInterval(() => dispatch({ type: "tick", at: Date.now() }), 1000);
		return () => clearInterval(t);
	}, [cal]);
	// The command refused (armed, not commander, PX4 said no): the calibration never started.
	useEffect(() => {
		if (status && status.ok === false && cal.phase === "asked") dispatch({ type: "refused", text: status.text, at: Date.now() });
	}, [status, cal.phase]);

	function start(what: CalWhat) {
		fed.current = new Set($logLines.get().map((l) => l.key));   // only what PX4 says from now on
		dispatch({ type: "asked", what, at: Date.now() });
		send(`calibrate ${what}`);
	}

	return (
		<div className="flex flex-col gap-2 text-[12px]">
			{(Object.keys(CALIBRATIONS) as CalWhat[]).map((what) => {
				const mine = cal.what === what;
				const running = mine && calRunning(cal);
				return (
					<div key={what} className="rounded border border-white/10 p-2">
						<div className="flex items-center gap-2">
							<span className="font-semibold text-white">{NAMES[what]}</span>
							{mine ? <span className={`text-[11px] ${cal.phase === "done" ? "text-emerald-400" : cal.phase === "failed" || cal.phase === "cancelled" ? "text-red-400" : "text-sky-300"}`}>
								{cal.phase === "asked" ? "asked PX4…" : cal.phase === "running" ? `running ${cal.progress}%` : cal.phase}
							</span> : null}
							<span className="flex-1" />
							{running ? (
								<Button size="sm" variant="destructive" className={SMALL_BTN} onClick={() => send("calibrate cancel")}>Cancel</Button>
							) : (
								<Button size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked || calRunning(cal)}
									title={blocked ?? (calRunning(cal) ? "one calibration at a time" : `start PX4's ${what} calibration`)}
									onClick={() => start(what)}>Start</Button>
							)}
						</div>
						<ul className={`${CAPTION} mt-1 list-disc pl-4`}>{CAL_STEPS[what].map((s) => <li key={s}>{s}</li>)}</ul>
						{mine && cal.phase !== "asked" ? (
							<>
								{running ? <div className="mt-1 h-1 w-full overflow-hidden rounded bg-white/10"><div className="h-full bg-sky-400" style={{ width: `${cal.progress}%` }} /></div> : null}
								{cal.pending ? <div className="mt-1 text-amber-200">Sides still wanted: {cal.pending}</div> : null}
								{cal.why ? <div className="mt-1 text-red-400">Failed: {cal.why}</div> : null}
								<div className="mt-1 max-h-32 overflow-y-auto font-mono text-[11px] text-white/60">
									{cal.said.map((t, i) => <div key={i}>{t}</div>)}
								</div>
							</>
						) : null}
					</div>
				);
			})}
			{blocked ? <div className={CAPTION}>Calibrations start only when: {blocked}.</div> : null}
		</div>
	);
}

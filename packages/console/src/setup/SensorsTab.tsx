"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { Check, Hand, RotateCw, Wind } from "lucide-react";

import { $logLines } from "@/log/log.store";
import { useTypedCommand } from "@/commands/outcome";
import { CALIBRATIONS } from "@/link/protocol.gen";
import { telemetryClient } from "@/link/telemetry";
import { $params } from "@/params/params.store";
import { $preflight, type SensorStatus } from "@/link/preflight.store";
import { Button } from "@/shell/button";
import { SMALL_BTN } from "@/shell/ui";
import { $calibrationCopy } from "./calibrationCopy.store";
import { CAL_IDLE, SIDES, calLost, restoreUid, calPrompt, calReduce, calRunning, type CalStep, type CalWhat, type Side } from "./calibration";
import { applySet, summary, type SetResult } from "./paramSet";
import { useBoard, useWriteBlocked } from "./common";

const NAMES: Record<CalWhat, string> = { gyro: "Gyroscope", accel: "Accelerometer", mag: "Compass", level: "Level horizon", airspeed: "Airspeed" };
const ORDER: CalWhat[] = ["gyro", "accel", "mag", "level", "airspeed"];
/** Only where the operator would not guess it. */
const WHY: Partial<Record<CalWhat, string>> = {
	mag: "Away from metal and motors.",
	level: "On a level surface, in its flying attitude.",
	airspeed: "Cover the pitot first; PX4 then asks you to blow into it.",
};

// One row per sensor: its state from the board's own params, and one button. PX4 runs the calibration
// (MAV_CMD_PREFLIGHT_CALIBRATION through the one command path) and its "[cal]" words drive a single prompt.
export function SensorsTab() {
	const blocked = useWriteBlocked();
	const board = useBoard();
	const lines = useStore($logLines);
	const [cal, dispatch] = useReducer(calReduce, CAL_IDLE);
	const { status, send } = useTypedCommand();
	const fed = useRef(new Set<string>());
	// Calibrated or not, as gs reads the board's params (the same answer Preflight checks).
	const calibrated = useStore($preflight)?.calibration ?? null;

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
		<div className="text-[12px]">
			<CalibrationKept board={board} blocked={blocked} busy={calRunning(cal)} />
			<div className="divide-y divide-white/5">
				{ORDER.filter((w) => Object.hasOwn(CALIBRATIONS, w)).map((what) => {
					const mine = cal.what === what;
					const running = mine && calRunning(cal);
					const st: SensorStatus = mine && cal.phase === "done" ? "calibrated" : calibrated?.[what] ?? "unknown";
					return (
						<div key={what} className="py-2.5">
							<div className="flex items-center gap-3">
								<span className="w-32 font-medium text-white" title={WHY[what]}>{NAMES[what]}</span>
								<span className="flex-1">
									{running ? <span className="text-sky-300">Calibrating… {cal.progress ? `${cal.progress}%` : ""}</span>
										: mine && cal.phase === "failed" ? <span className="text-red-400" title={cal.said.slice(-4).join("\n")}>Failed: {cal.why}</span>
										: mine && cal.phase === "cancelled" ? <span className="text-white/50">Cancelled</span>
										: <Status st={st} />}
								</span>
								{running ? (
									<Button size="sm" variant="outline" className={SMALL_BTN} onClick={() => send("calibrate cancel")}>Cancel</Button>
								) : st === "absent" ? null : (
									<Button size="sm" variant={st === "not" ? "default" : "outline"} className={SMALL_BTN} disabled={!!blocked || calRunning(cal)}
										title={blocked ?? (calRunning(cal) ? "one calibration at a time" : WHY[what] ?? "")} onClick={() => start(what)}>Calibrate</Button>
								)}
							</div>
							{running ? <Prompt step={cal.step} what={what} done={cal.done} progress={cal.progress} /> : null}
						</div>
					);
				})}
			</div>
		</div>
	);
}

function Status({ st }: { st: SensorStatus }) {
	if (st === "calibrated") return <span className="inline-flex items-center gap-1 text-emerald-400"><Check className="h-3.5 w-3.5" />Calibrated</span>;
	if (st === "not") return <span className="text-amber-300">Not calibrated</span>;
	if (st === "absent") return <span className="text-white/35">None fitted</span>;
	return <span className="text-white/35">Not read yet</span>;
}

/** The one thing to do now, big, with the sides an accelerometer or compass still wants. */
function Prompt({ step, what, done, progress }: { step: CalStep | null; what: CalWhat; done: Side[]; progress: number }) {
	const p = calPrompt(step) ?? { big: "Starting…", small: null };
	const sided = what === "accel" || what === "mag";
	return (
		<div className="mt-2 flex items-center gap-5 rounded-md bg-white/[0.04] px-4 py-4">
			<StepIcon step={step} />
			<div className="min-w-0 flex-1">
				<div className="text-[22px] font-semibold leading-tight text-white">{p.big}</div>
				{p.small ? <div className="mt-0.5 text-[12px] text-white/55">{p.small}</div> : null}
				<div className="mt-2 h-1 w-full max-w-sm overflow-hidden rounded bg-white/10"><div className="h-full bg-sky-400 transition-all" style={{ width: `${progress}%` }} /></div>
				{sided ? (
					<div className="mt-2 flex gap-1.5">
						{SIDES.map((s) => (
							<span key={s} title={s} className={`flex h-6 w-6 items-center justify-center rounded ${done.includes(s) ? "bg-emerald-400/20" : step && "side" in step && step.side === s ? "bg-sky-400/25" : "bg-white/5"}`}>
								<SideGlyph side={s} size={16} />
							</span>
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}

function StepIcon({ step }: { step: CalStep | null }) {
	const cls = "h-14 w-14 text-sky-300";
	if (!step) return <RotateCw className={`${cls} animate-spin [animation-duration:3s]`} />;
	switch (step.kind) {
		case "side": return <SideGlyph side={step.side} size={64} />;
		case "hold": return step.side ? <SideGlyph side={step.side} size={64} /> : <Hand className={cls} />;
		case "rotate": return <RotateCw className={`${cls} animate-spin [animation-duration:4s]`} />;
		case "still": case "cover": return <Hand className={cls} />;
		case "blow": return <Wind className={cls} />;
	}
}

/** The aircraft on the side PX4 names, with the ground under it: side view for nose/tail, rear view for wings. */
function SideGlyph({ side, size }: { side: Side; size: number }) {
	const rear = side === "left" || side === "right";
	const turn = { down: 0, up: 180, front: 90, back: -90, left: -90, right: 90 }[side];
	return (
		<svg width={size} height={size} viewBox="0 0 64 64" className="shrink-0 text-sky-300" aria-hidden>
			<g transform={`rotate(${turn} 32 30)`} fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
				{rear ? (
					<>
						<line x1="8" y1="30" x2="56" y2="30" />
						<circle cx="32" cy="30" r="5" />
						<line x1="32" y1="25" x2="32" y2="15" />
					</>
				) : (
					<>
						<path d="M10 30 H48 Q56 30 56 30" />
						<circle cx="54" cy="30" r="3.5" fill="currentColor" />
						<path d="M10 30 L8 17 H15 L20 30" />
						<line x1="30" y1="30" x2="36" y2="30" strokeWidth={6} />
					</>
				)}
			</g>
			<line x1="6" y1="58" x2="58" y2="58" stroke="currentColor" strokeOpacity={0.35} strokeWidth={2} />
		</svg>
	);
}

/** The calibration gs kept for this board, against the board: one prompt when they differ, and one click. */
function CalibrationKept({ board, blocked, busy }: { board: Record<string, number>; blocked: string | null; busy: boolean }) {
	const copy = useStore($calibrationCopy);
	const [writing, setWriting] = useState(false);
	const [result, setResult] = useState<SetResult | null>(null);
	const [kept, setKept] = useState<string | null>(null);
	const uid = restoreUid(copy);
	const lost = busy || uid === null ? null : calLost(copy?.saved?.params, board);

	async function restore() {
		if (!lost || uid === null) return;
		setWriting(true);
		setResult(await applySet(lost.changes, async (name, value) => {
			const ack = await telemetryClient.setParam(name, value, $params.get()[name]?.ptype, { setup: true, calUid: uid });
			return ack.ok ? { ok: true, value: ack.value } : { ok: false, text: ack.text || "refused" };
		}));
		setWriting(false);
	}
	async function keep() {
		setWriting(true);
		try { const r = await telemetryClient.keepCalibration(); setKept(r.ok ? "kept" : r.text); } catch (e) { setKept(e instanceof Error ? e.message : "failed"); }
		setWriting(false);
	}

	const s = result ? summary(result) : null;
	if (!lost) return s && !s.ok ? <div className="mb-3 text-[11px] text-red-400">Restore stopped: {s.text}</div> : null;
	const when = copy?.saved?.at ? new Date(copy.saved.at).toLocaleDateString([], { day: "numeric", month: "short" }) : null;
	const detail = lost.changes.map((c) => `${c.name}: ${c.before} → ${c.after}`).join("\n");
	return (
		<div role="alert" className={`mb-3 flex flex-wrap items-center gap-3 rounded-md px-3 py-2.5 ${lost.wiped ? "bg-red-500/15" : "bg-amber-400/10"}`}>
			<span className={`text-[13px] font-semibold ${lost.wiped ? "text-red-200" : "text-amber-200"}`}>
				{lost.wiped ? "Calibration was lost" : "Calibration differs from the saved one"}
			</span>
			<span className="text-[11px] text-white/45" title={detail}>saved {when ?? ""} · {lost.changes.length} values</span>
			<span className="flex-1" />
			{!lost.wiped ? (
				<Button size="sm" variant="outline" className={SMALL_BTN} disabled={writing || !!blocked} title={blocked ?? "keep the board's calibration as the saved one"} onClick={() => void keep()}>
					Keep the board&apos;s
				</Button>
			) : null}
			<Button size="sm" className="h-7 px-3 text-[11px]" disabled={writing || !!blocked} title={blocked ?? `writes the saved values back and reads each one back\n${detail}`} onClick={() => void restore()}>
				{writing ? "Restoring…" : "Restore"}
			</Button>
			{s && !s.ok ? <div className="w-full text-[11px] text-red-400">{s.text}</div> : null}
			{kept && kept !== "kept" ? <div className="w-full text-[11px] text-red-400">{kept}</div> : null}
		</div>
	);
}

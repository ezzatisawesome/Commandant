"use client";

import { useEffect, useReducer, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { RC_CHANNELS_MAX, RC_MAP } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import type { TelemetryFrame } from "@/types/app";
import { calChecklist, calLoad, calReduce, calResult, calSave, channelCal, stickChannels, normalise, radioUncalibrated, reverseValue, type CalState } from "./radio";
import { diff, summary } from "./paramSet";
import { RcLive } from "./RcLive";
import { Heading, Owner, useBoard, useWriteBlock, writeSet, type AircraftFiles } from "./common";

// Setup -> Radio: the live sticks, ONE way to calibrate (centre -> move everything -> Finish writes it), the stick
// mapping as the board has it beside px4.toml (read-only here), a Reverse toggle per stick, and the raw channels
// under Details. The wizard is kept in sessionStorage so a reload (a dev hot reload, a dropped tab) resumes it.

const STICKS = [["throttle", "Throttle"], ["roll", "Roll"], ["pitch", "Pitch"], ["yaw", "Yaw"]] as const;
const SELECT = "h-6 rounded border border-white/15 bg-black px-1 text-[11px]";
const KEEP = "commandant.setup.radioCal";
const LINK = "text-[12px] text-white/45 underline-offset-2 hover:text-white/80 hover:underline";

/** The channels in a frame, microseconds, 0 where there is no value. */
export function frameChannels(f: TelemetryFrame | null): number[] {
	const n = Math.min(f?.rcCount ?? 0, RC_CHANNELS_MAX);
	return Array.from({ length: n }, (_, i) => (f?.[`rc${(i + 1) as 1}`] as number | null | undefined) ?? 0);
}

function Bar({ value, lo, hi, tone = "bg-sky-400" }: { value: number; lo: number; hi: number; tone?: string }) {
	const pct = Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
	return <div className="relative h-1.5 w-full rounded bg-white/10"><div className={`absolute -top-0.5 h-2.5 w-1 rounded ${tone}`} style={{ left: `calc(${pct}% - 2px)` }} /></div>;
}

export function ChannelSelect({ value, onChange }: { value: number | undefined; onChange: (v: number) => void }) {
	return (
		<select value={value ?? ""} onChange={(e) => onChange(Number(e.target.value))} className={SELECT}>
			<option value="" disabled>not read</option>
			{Array.from({ length: RC_CHANNELS_MAX + 1 }, (_, i) => <option key={i} value={i}>{i ? `ch ${i}` : "none"}</option>)}
		</select>
	);
}

/** The wizard this tab kept before a reload, or idle. */
function kept(): CalState {
	try { return calLoad(sessionStorage.getItem(KEEP)); } catch { return calLoad(null); }
}

type Outcome = { busy: true } | { busy: false; ok: boolean; text: string };

export function RadioTab({ files }: { files: AircraftFiles }) {
	const f = useStore($hudFrame);
	const board = useBoard();
	const block = useWriteBlock();
	const channels = frameChannels(f);
	const [cal, dispatch] = useReducer(calReduce, undefined, kept);
	const [outcome, setOutcome] = useState<Outcome | null>(null);

	useEffect(() => { if (cal.step === "travel") dispatch({ type: "sample", channels }); }, [f, cal.step]);   // eslint-disable-line react-hooks/exhaustive-deps
	useEffect(() => {
		try {
			const t = calSave(cal);
			if (t) sessionStorage.setItem(KEEP, t); else sessionStorage.removeItem(KEEP);
		} catch { /* no storage: no resume after a reload */ }
	}, [cal]);

	const start = () => { setOutcome(null); dispatch({ type: "start" }); };

	/** Finish IS the write: the measured set, diffed against the board, written and read back. */
	async function finish() {
		const next = calReduce(cal, { type: "finish" });
		dispatch({ type: "finish" });
		if (next.step !== "write") return;
		setOutcome({ busy: true });
		const r = calResult(next, stickChannels(board));
		const fail = (text: string) => setOutcome({ busy: false, ok: false, text: `✗ Not written: ${text}` });
		if (r.refused.length) return fail(r.refused.join("; "));
		if (block) return fail(block.why);
		const { changes, unknown } = diff(board, r.values);
		if (unknown.length) return fail(`${unknown.join(", ")} not read from the board yet`);
		if (!changes.length) return setOutcome({ busy: false, ok: true, text: "✓ Radio calibrated — the board already held these values" });
		const s = summary(await writeSet(changes));
		setOutcome({ busy: false, ok: s.ok, text: s.ok ? "✓ Radio calibrated — written and read back" : `✗ ${s.text}` });
	}

	const checks = cal.step === "travel" ? calChecklist(cal, board) : [];
	const missing = checks.filter((c) => !c.done).map((c) => c.label);

	return (
		<div className="text-[12px]">
			<div className="flex flex-wrap items-start gap-x-6 gap-y-2">
				<RcLive />
				{f?.failsafe ? <span className="text-red-400">PX4 in failsafe</span> : null}
			</div>

			<div data-radio-cal={cal.step} className="mt-4 max-w-[40rem]">
				{cal.step === "idle" ? (
					<div className="flex flex-wrap items-center gap-3">
						<Button disabled={!!block} title={block?.why} onClick={start}>Calibrate radio</Button>
						{block ? <span className="text-white/45">{block.word}</span>
							: radioUncalibrated(board) ? <span data-radio-uncalibrated className="text-amber-300">Not calibrated: PX4 ignores the sticks and switch</span> : null}
					</div>
				) : (
					<div className="rounded-md bg-white/[0.04] px-5 py-4">
						{cal.step === "centre" ? (
							<Card n={1} big="Sticks centred, throttle down, switch up"
								action={<Button onClick={() => dispatch({ type: "capture_centre", channels })}>Next</Button>} />
						) : cal.step === "travel" ? (
							<Card n={2} big="Move both sticks to every corner, flip the mode switch through all positions"
								action={<Button disabled={missing.length > 0} title={missing.length ? `Still to cover: ${missing.join(", ")}` : undefined}
									onClick={() => void finish()}>Finish</Button>}>
								<ul data-cal-checklist className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[14px]">
									{checks.map((c) => (
										<li key={c.fn} data-done={c.done} className={c.done ? "text-emerald-400" : "text-white/40"}>
											{c.done ? "✓" : "○"} {c.label}
										</li>
									))}
								</ul>
								{missing.length ? <div className="mt-1 text-[11px] text-white/40">Still to cover: {missing.join(", ")}</div> : null}
							</Card>
						) : (
							<div className="flex items-center gap-4">
								<div data-cal-outcome className={`min-w-0 flex-1 text-[18px] font-semibold ${!outcome || outcome.busy ? "text-white" : outcome.ok ? "text-emerald-400" : "text-red-400"}`}>
									{!outcome || outcome.busy ? "Writing…" : outcome.text}
								</div>
								{outcome && !outcome.busy && !outcome.ok ? <Button onClick={start}>Try again</Button> : null}
							</div>
						)}
						{cal.problem ? <div className="mt-2 text-amber-300">{cal.problem}</div> : null}
						{outcome?.busy ? null : (
							<button type="button" className={`mt-3 ${LINK}`} onClick={() => { setOutcome(null); dispatch({ type: "cancel" }); }}>
								{cal.step === "write" ? "Done" : "Cancel"}
							</button>
						)}
					</div>
				)}
			</div>

			<Heading>Sticks</Heading>
			<div className="max-w-[40rem]">
				{STICKS.map(([fn, label]) => <StickRow key={fn} fn={fn} label={label} board={board} channels={channels} files={files} blockWord={block?.word ?? null} />)}
				<div className="grid grid-cols-[5.5rem_3.5rem_auto] items-center gap-3 py-1">
					<span className="text-white">Mode switch</span>
					<span className="text-[11px] text-white/50">{board[RC_MAP.mode] === undefined ? "—" : board[RC_MAP.mode] ? `ch ${board[RC_MAP.mode]}` : "none"}</span>
					<Owner name={RC_MAP.mode} board={board[RC_MAP.mode]} files={files} />
				</div>
			</div>

			<details className="mt-5">
				<summary className="cursor-pointer select-none text-[10px] font-semibold uppercase tracking-wide text-white/45">Details</summary>
				<AllChannels channels={channels} board={board} />
			</details>
		</div>
	);
}

/** One step of the wizard: the instruction, big, with the one button that moves it on. */
function Card({ n, big, action, children }: { n: number; big: string; action: React.ReactNode; children?: React.ReactNode }) {
	return (
		<div>
			<div className="flex items-center gap-4">
				<div className="min-w-0 flex-1">
					<div className="text-[11px] text-white/40">Step {n} of 2</div>
					<div className="text-[20px] font-semibold leading-snug text-white">{big}</div>
				</div>
				{action}
			</div>
			{children}
		</div>
	);
}

/** A stick: its channel (the board's RC_MAP_*, beside px4.toml), where PX4 reads it now, and Reverse, written
 *  at once through the read-back path. The bar flipping is the confirmation. */
function StickRow({ fn, label, board, channels, files, blockWord }: {
	fn: (typeof STICKS)[number][0]; label: string; board: Record<string, number>; channels: number[]; files: AircraftFiles; blockWord: string | null;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const param = RC_MAP[fn];
	const ch = board[param] ?? 0;
	const c = ch ? channelCal(board, ch) : null;
	const us = ch ? channels[ch - 1] : 0;
	const n = c && us ? normalise(us, c) : null;
	const revName = `RC${ch}_REV`;
	const rev = ch ? board[revName] : undefined;
	const on = rev !== undefined && rev < 0;
	const why = blockWord ?? (!ch ? "not mapped" : rev === undefined ? "not read" : null);

	async function toggle() {
		setBusy(true);
		setError(null);
		const s = summary(await writeSet(diff(board, { [revName]: reverseValue(!on) }).changes));
		if (!s.ok) setError(s.text);
		setBusy(false);
	}

	return (
		<div data-stick={fn} className="grid grid-cols-[5.5rem_3.5rem_4.5rem_minmax(0,1fr)_3rem_auto] items-center gap-3 py-1">
			<span className="text-white">{label}</span>
			<span className="text-[11px] text-white/50">{board[param] === undefined ? "—" : ch ? `ch ${ch}` : "none"}</span>
			<Owner name={param} board={board[param]} files={files} />
			{n === null ? <span className="text-white/30">—</span> : <Bar value={n} lo={-1} hi={1} tone="bg-emerald-400" />}
			<span className="text-right font-mono text-[11px] text-white/60">{n === null ? "" : n.toFixed(2)}</span>
			<span className="flex items-center gap-2">
				<button type="button" data-reverse={fn} aria-pressed={on} disabled={busy || why !== null}
					title={why ?? (on ? "Reversed: click for normal" : "Click if the stick moves the wrong way")}
					onClick={() => void toggle()}
					className={`min-w-[4.75rem] rounded px-2 py-0.5 text-[11px] disabled:cursor-not-allowed disabled:opacity-50 ${on ? "bg-white/15 text-white" : "text-white/45 hover:text-white/80"}`}>
					{busy ? "…" : on ? "Reversed" : "Reverse"}
				</button>
				{why && why !== "not mapped" ? <span className="text-[10px] text-white/35">{why}</span> : null}
				{error ? <span className="text-[11px] text-red-400">✗ {error}</span> : null}
			</span>
		</div>
	);
}

/** Every channel PX4 reports, raw, with the functions the board maps to it. */
function AllChannels({ channels, board }: { channels: number[]; board: Record<string, number> }) {
	const fnOf = (ch: number) => (Object.entries(RC_MAP) as [string, string][]).filter(([, p]) => board[p] === ch).map(([fn]) => fn);
	if (channels.length === 0) return <div className="mt-2 text-white/35">No channels from PX4.</div>;
	return (
		<div className="mt-2 grid max-w-[40rem] grid-cols-[3rem_3.5rem_minmax(0,1fr)_6rem] items-center gap-x-3 gap-y-1 font-mono text-[11px]">
			{channels.map((us, i) => {
				const ch = i + 1;
				return [
					<span key={`a${ch}`} className="text-white/45">ch {ch}</span>,
					<span key={`b${ch}`} className="text-white/70">{us || "—"}</span>,
					<Bar key={`c${ch}`} value={us} lo={800} hi={2200} />,
					<span key={`e${ch}`} className="truncate font-sans text-white/45">{fnOf(ch).join(", ")}</span>,
				];
			})}
		</div>
	);
}

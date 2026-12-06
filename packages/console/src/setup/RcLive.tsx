"use client";

import type { ReactNode } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { RC_MAP } from "@/link/protocol.gen";
import { IS_VIEW } from "@/shell/envs";
import { useBoard } from "./common";
import { rcLive, type RcAux, type RcAxis, type RcModeSwitch } from "./radio";

// The pilot's commands, live: two gimbals (mode 2), the mode switch beside the mode PX4 flies, the link, and any
// other mapped channel as a small bar. gs carries RC_CHANNELS raw; the board's own RC_MAP_*, RC<n>_* and
// COM_FLTMODE<n> say what each channel is (setup/radio.ts rcLive). An axis with no channel or no calibration
// read has no position, and none is drawn. The Flight dock's Radio panel and the top of Setup -> Radio.

const SIZE = 84;

function axisText(fn: string, a: RcAxis | null, board: Record<string, number>): string {
	const param = RC_MAP[fn as keyof typeof RC_MAP];
	if (!a) return `${fn}: ${board[param] === undefined ? "map not read" : board[param] ? "no value" : `not mapped (${param} 0)`}`;
	return `${fn}: ch ${a.ch} · ${a.us} µs${a.pos === null ? " · calibration not read" : ` · ${a.pos >= 0 ? "+" : ""}${a.pos.toFixed(2)}`}`;
}

/** One gimbal: x right, y up, each -1..1. An axis with no position draws as a line across, never a guessed dot. */
function Gimbal({ x, y, xFn, yFn, board, size = SIZE, caption = true }: { x: RcAxis | null; y: RcAxis | null; xFn: string; yFn: string; board: Record<string, number>; size?: number; caption?: boolean }) {
	const SIZE = size;
	const px = x?.pos ?? null;
	const py = y?.pos ?? null;
	const r = size < 60 ? 3.5 : 5;
	const cx = px === null ? null : r + ((px + 1) / 2) * (SIZE - 2 * r);
	const cy = py === null ? null : r + (1 - (py + 1) / 2) * (SIZE - 2 * r);
	return (
		<div className="flex flex-col items-center gap-1" title={`${axisText(xFn, x, board)}\n${axisText(yFn, y, board)}`}>
			<svg data-gimbal={`${xFn}-${yFn}`} width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}
				className="rounded border border-white/15 bg-white/[0.03]">
				<line x1={SIZE / 2} y1={0} x2={SIZE / 2} y2={SIZE} stroke="rgba(255,255,255,0.08)" />
				<line x1={0} y1={SIZE / 2} x2={SIZE} y2={SIZE / 2} stroke="rgba(255,255,255,0.08)" />
				{cx !== null && cy !== null ? <circle cx={cx} cy={cy} r={r} className="fill-emerald-400" />
					: cx !== null ? <line x1={cx} y1={4} x2={cx} y2={SIZE - 4} strokeWidth={2} className="stroke-emerald-400/70" />
					: cy !== null ? <line x1={4} y1={cy} x2={SIZE - 4} y2={cy} strokeWidth={2} className="stroke-emerald-400/70" />
					: null}
			</svg>
			{caption ? <span className="text-[10px] text-white/35">{xFn} · {yFn}</span> : null}
		</div>
	);
}

/** The pilot's word for a PX4 mode on the switch: Altitude is this aircraft's "Assisted" position (px4.toml COM_FLTMODE). */
function modeLabel(mode: string): string {
	return mode === "Altitude" ? "Assisted" : mode;
}

function ModeSwitch({ m, compact = false, quiet = false, height }: { m: RcModeSwitch; compact?: boolean; quiet?: boolean; height?: number }) {
	const here = m.positions.find((p) => p.slot === m.slot);
	const differs = m.px4 !== null && m.expected !== null && m.px4 !== m.expected;
	return (
		<div data-mode-switch style={compact && height ? { height } : undefined}
			className={`flex flex-col ${compact ? "min-w-[4.25rem] justify-between text-[9px] leading-tight" : "min-w-[7rem] gap-0.5"}`} title={`mode switch: ch ${m.ch}${m.slot ? ` · slot ${m.slot}` : ""}`}>
			{m.positions.map((p) => (
				<div key={p.slot} title={p.mode === modeLabel(p.mode) ? undefined : `PX4 ${p.mode} mode`}
					className={`flex items-center gap-1 rounded-sm ${compact ? "px-1 py-px" : "px-1.5 py-0.5"} ${p.slot === m.slot ? "bg-emerald-400/20 text-emerald-200" : "text-white/40"}`}>
					{compact ? null : <span className="text-[9px]">{p.slot === m.slot ? "●" : "○"}</span>}{modeLabel(p.mode)}
				</div>
			))}
			{m.slot !== null && !here ? <div className="px-1.5 text-amber-300">{compact ? `pos ${m.slot}: none` : `position ${m.slot}: unassigned`}</div> : null}
			{m.slot === null && !compact ? <div className="px-1.5 text-white/35">switch calibration not read</div> : null}
			{m.px4 !== null ? (
				compact ? (differs && !quiet ? <div className="px-1 text-amber-300">PX4: {m.px4}</div> : null) : (
				<div className={`mt-1 px-1.5 text-[11px] ${differs ? "text-amber-300" : "text-white/50"}`}>
					{differs ? <>PX4 flies <b>{m.px4}</b>, not {m.expected}</> : <>PX4 {m.px4}</>}
				</div>)
			) : null}
		</div>
	);
}

function AuxBar({ a }: { a: RcAux }) {
	// Calibrated: -1..1 as PX4 reads it. Not yet: the raw pulse across PX4's widest range (RC<n>_MIN/MAX bounds).
	const frac = a.pos !== null ? (a.pos + 1) / 2 : (a.us - 800) / 1400;
	const pct = Math.max(0, Math.min(100, frac * 100));
	return (
		<>
			<span className="truncate text-white/45">{a.name}</span>
			<div className="relative h-1.5 w-full rounded bg-white/10" title={`${a.name}: ch ${a.ch} · ${a.us} µs${a.pos === null ? "" : ` · ${a.pos.toFixed(2)}`}`}>
				<div className="absolute -top-0.5 h-2.5 w-1 rounded bg-sky-400" style={{ left: `calc(${pct}% - 2px)` }} />
			</div>
		</>
	);
}

export function RcLive({ calibrate }: { calibrate?: ReactNode }) {
	const f = useStore($hudFrame);
	const board = useBoard();
	const v = rcLive(f, board);
	if (v.state === "none") {
		return <div data-rc-live="none" className={`text-[12px] ${v.tone === "lost" ? "text-red-400" : "text-white/45"}`}>{v.text}</div>;
	}
	return (
		<div data-rc-live="live" className="text-[12px] text-white">
			{calibrate !== undefined && v.uncalibrated ? (
				<div data-radio-uncalibrated className="mb-2 flex max-w-[22rem] items-center gap-3 text-amber-300">
					<span>Radio not calibrated — PX4 ignores the sticks and mode switch until you calibrate</span>
					{calibrate}
				</div>
			) : null}
			<div className="mb-1.5 flex items-center gap-3 text-[11px]">
				{v.receiver.kind === "ok" ? <span className="text-emerald-400">● RC</span>
					: v.uncalibrated && calibrate !== undefined ? <span className="text-amber-300">● RC</span>
					: <span className="text-amber-300">● {v.receiver.text}</span>}
				{v.rssi !== null ? <span className="text-white/50" title="RC_CHANNELS.rssi, as the receiver reports it">RSSI {v.rssi}</span> : null}
				<span className="text-white/30">{v.count} ch</span>
			</div>
			<div className="flex items-start gap-3">
				<Gimbal x={v.sticks.yaw} y={v.sticks.throttle} xFn="yaw" yFn="throttle" board={board} />
				<Gimbal x={v.sticks.roll} y={v.sticks.pitch} xFn="roll" yFn="pitch" board={board} />
				{v.mode ? <ModeSwitch m={v.mode} /> : null}
			</div>
			{v.aux.length ? (
				<div className="mt-2 grid max-w-[22rem] grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1 text-[10px]">
					{v.aux.map((a) => <AuxBar key={`${a.name}${a.ch}`} a={a} />)}
				</div>
			) : null}
		</div>
	);
}

/** The pilot's controls beside the attitude ball (the Flight HUD and the floating ball): the same sticks and switch,
 *  small, with no words while RC is fine and one short word when it is not (gs's rcState, the board's RC_CHAN_CNT). */
export const RC_MINI_W = 156;
/** The compact sticks' size, px, border included; the mode switch beside them is drawn the same height. */
const MINI_STICK = 38;
export function RcMini() {
	const f = useStore($hudFrame);
	const board = useBoard();
	const v = rcLive(f, board);
	if (v.state === "none") {
		const word = v.tone === "lost" ? "RC lost" : "No RC";
		return <div data-rc-mini="none" className={`text-right text-[10px] ${v.tone === "lost" ? "text-red-400" : "text-white/40"}`} style={{ width: RC_MINI_W }}>{word}</div>;
	}
	const word = v.uncalibrated ? "Radio not calibrated" : v.receiver.kind === "heard" ? "RC not used" : null;
	return (
		<div data-rc-mini="live" className="flex flex-col items-stretch gap-1 rounded-md bg-black/45 p-1.5 text-white backdrop-blur-sm"
			style={{ width: RC_MINI_W }}>
			<div className="flex items-center justify-between gap-1.5">
				<Gimbal x={v.sticks.yaw} y={v.sticks.throttle} xFn="yaw" yFn="throttle" board={board} size={MINI_STICK} caption={false} />
				<Gimbal x={v.sticks.roll} y={v.sticks.pitch} xFn="roll" yFn="pitch" board={board} size={MINI_STICK} caption={false} />
				{v.mode ? <ModeSwitch m={v.mode} compact quiet={word !== null} height={MINI_STICK} /> : null}
			</div>
			{word ? <div className="text-center text-[9px] font-medium uppercase tracking-wide text-amber-300">{word}</div> : null}
		</div>
	);
}

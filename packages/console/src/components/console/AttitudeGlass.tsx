"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/stores/aircraft.store";
import { $linkState } from "@/stores/link.store";
import { isNum, groupAgeMs } from "@/lib/flightGeometry";
import { ballPitchMarks, hudGating, quantize, HUD_STEP } from "@/lib/hud";
import styles from "./console.module.css";

// The attitude ball on a frosted glass panel, floating over the Logs and dragged anywhere inside them.
// Geometry is lib/hud.ts's (the flight HUD's ball): the horizon rotates by minus the bank and drops as the nose rises.

const R = 44;
const C = 46;
const PX_PER_DEG = 1.2;          // the flight HUD's ball scale
const POS_KEY = "cmdt:console:ball";
const DEFAULT_POS = { right: 16, top: 92 };
const NUDGE_PX = 8;              // an arrow key moves it this far; with Shift, five times
const AVOID_GAP_PX = 8;          // clear space under the Logs bar and its rows
/** Below this panel width there is no room beside the rows: the glass starts right under them. */
const NARROW_PX = 640;


type Pos = { right: number; top: number };

function readPos(): Pos | null {
	try {
		const v = JSON.parse(globalThis.localStorage?.getItem(POS_KEY) ?? "null");
		if (v && isNum(v.right) && isNum(v.top)) return { right: v.right, top: v.top };
	} catch { /* default */ }
	return null;
}

/** The lowest bottom edge, relative to the panel, of everything marked data-glass-avoid (the Logs title bar,
 *  its filters, the warning and token rows): the glass never sits above it. */
export function avoidTop(box: HTMLElement): number {
	const top = box.getBoundingClientRect().top;
	let bottom = 0;
	box.querySelectorAll<HTMLElement>("[data-glass-avoid]").forEach((el) => {
		bottom = Math.max(bottom, el.getBoundingClientRect().bottom - top);
	});
	return bottom > 0 ? Math.ceil(bottom + AVOID_GAP_PX) : 0;
}

function savePos(p: Pos) {
	try { globalThis.localStorage?.setItem(POS_KEY, JSON.stringify(p)); } catch { /* not kept */ }
}

const minus = (s: string) => s.replace("-", "−");

/** `avoidKey` changes whenever a row it must stay below comes or goes (a warning, the token field). */
export function AttitudeGlass({ container, avoidKey = "" }: { container: RefObject<HTMLElement | null>; avoidKey?: string }) {
	const f = useStore($hudFrame);
	const linkState = useStore($linkState);
	const [pos, setPos] = useState<Pos>(DEFAULT_POS);
	const [drag, setDrag] = useState<{ x: number; y: number; from: Pos } | null>(null);
	const self = useRef<HTMLElement>(null);


	const { attitudeDead } = hudGating(linkState, f?.connected, groupAgeMs(f?.ages, "attitude"));
	const roll = quantize(isNum(f?.roll) ? (f!.roll * 180) / Math.PI : null, HUD_STEP.attitudeDeg);
	const pitch = quantize(isNum(f?.pitch) ? (f!.pitch * 180) / Math.PI : null, HUD_STEP.attitudeDeg);
	const known = roll !== null && pitch !== null && !attitudeDead;

	// Kept inside the Logs panel whatever its size, and below its title bar, filters and rows.
	const clamp = useCallback((p: Pos): Pos => {
		const el = container.current;
		const box = el?.getBoundingClientRect();
		const me = self.current?.getBoundingClientRect();
		if (!el || !box || !me) return { right: Math.max(0, p.right), top: Math.max(0, p.top) };
		const minTop = avoidTop(el);
		return {
			right: Math.min(Math.max(0, p.right), Math.max(0, box.width - me.width)),
			top: Math.max(minTop, Math.min(p.top, box.height - me.height)),
		};
	}, [container]);

	/** Where it starts with nothing saved: on a narrow panel right under the rows, else the usual corner. */
	const initial = useCallback((): Pos => {
		const el = container.current;
		if (el && el.getBoundingClientRect().width < NARROW_PX) return { right: DEFAULT_POS.right, top: avoidTop(el) };
		return DEFAULT_POS;
	}, [container]);

	// The saved position was for another window size: clamp it once the panel is
	// there, and again whenever it resizes. The panel's ref is attached after this
	// child's layout effect runs, so wait a frame for it rather than clamp to nothing.
	useLayoutEffect(() => {
		let raf = 0;
		let ro: ResizeObserver | undefined;
		const attach = () => {
			const el = container.current;
			if (!el) { raf = requestAnimationFrame(attach); return; }
			setPos(clamp(readPos() ?? initial()));
			if (typeof ResizeObserver === "undefined") return;
			ro = new ResizeObserver(() => setPos((p) => {
				const c = clamp(p);
				return c.right === p.right && c.top === p.top ? p : c;
			}));
			ro.observe(el);
			// The title bar wraps (and so grows) with the width: watch it and the rows as well.
			el.querySelectorAll("[data-glass-avoid]").forEach((a) => ro?.observe(a));
		};
		attach();
		return () => { cancelAnimationFrame(raf); ro?.disconnect(); };
	}, [clamp, container, initial]);

	// A warning or the token row came or went: move below it (the panel's own size did not change).
	useEffect(() => {
		setPos((p) => {
			const c = clamp(p);
			return c.right === p.right && c.top === p.top ? p : c;
		});
	}, [avoidKey, clamp]);

	const r = known ? Math.round(roll!) : 0;
	const label = known
		? `Attitude: ${r === 0 ? "wings level" : `rolled ${Math.abs(r)} degrees ${r > 0 ? "right" : "left"}`}, pitch ${Math.round(pitch!)} degrees. Drag, or use the arrow keys, to move it.`
		: "Attitude: no attitude data. Drag, or use the arrow keys, to move it.";

	return (
		<figure
			ref={self}
			className={`${styles.glass} ${drag ? styles.glassDrag : ""}`}
			style={{ right: pos.right, top: pos.top }}
			aria-label={label}
			title="Drag to move (or focus it and use the arrow keys)"
			tabIndex={0}
			onKeyDown={(e) => {
				const step = e.shiftKey ? NUDGE_PX * 5 : NUDGE_PX;
				const d = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
				if (!d) return;
				e.preventDefault();
				const next = clamp({ right: pos.right + d[0], top: pos.top + d[1] });
				setPos(next);
				savePos(next);
			}}
			onPointerDown={(e) => {
				if (e.button !== 0) return; // a right or middle click is not a drag
				e.currentTarget.setPointerCapture(e.pointerId);
				setDrag({ x: e.clientX, y: e.clientY, from: pos });
			}}
			onPointerMove={(e) => {
				if (!drag) return;
				setPos(clamp({ right: drag.from.right - (e.clientX - drag.x), top: drag.from.top + (e.clientY - drag.y) }));
			}}
			onPointerUp={() => { if (drag) { setDrag(null); savePos(pos); } }}
			onPointerCancel={() => { if (drag) { setDrag(null); savePos(pos); } }}
		>
			<div className={styles.glassHead}>
				<span className={styles.eyebrow}>Attitude</span>
				<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
					{[[3, 2], [7, 2], [3, 5], [7, 5], [3, 8], [7, 8]].map(([x, y]) => <circle key={`${x}${y}`} cx={x} cy={y} r={1} fill="#8a8a8a" />)}
				</svg>
			</div>
			<Ball roll={known ? roll : null} pitch={known ? pitch : null} />
			<figcaption className={styles.glassCap}>
				{known ? (
					<>
						<span>Roll <span className={styles.glassNum}>{r === 0 ? "0°" : `${Math.abs(r)}°`}</span>{r === 0 ? " level" : r > 0 ? " R" : " L"}</span>
						<span>Pitch <span className={styles.glassNum}>{minus(`${Math.round(pitch!)}°`)}</span></span>
					</>
				) : <span>No attitude</span>}
			</figcaption>
		</figure>
	);
}

const Ball = memo(function Ball({ roll, pitch }: { roll: number | null; pitch: number | null }) {
	const known = roll !== null && pitch !== null;
	const y = known ? C + pitch! * PX_PER_DEG : C;
	const marks = known ? ballPitchMarks(pitch!, R, PX_PER_DEG) : [];
	return (
		<svg width="92" height="92" viewBox="0 0 92 92" aria-hidden="true">
			<defs><clipPath id="cc-ball"><circle cx={C} cy={C} r={R} /></clipPath></defs>
			{known ? (
				<g clipPath="url(#cc-ball)">
					<g transform={`rotate(${-roll!} ${C} ${C})`}>
						<rect x={-90} y={y - 180} width={272} height={180} fill="#0d2b45" />
						<rect x={-90} y={y} width={272} height={180} fill="#2b1d10" />
						<line x1={-90} y1={y} x2={182} y2={y} stroke="#f2f2f2" strokeWidth={1.5} />
						{marks.map((m) => (
							<line key={m.deg} x1={C - m.armPx} x2={C + m.armPx} y1={C + m.offsetPx} y2={C + m.offsetPx}
								stroke={m.major ? "rgba(242,242,242,.55)" : "rgba(242,242,242,.45)"} strokeWidth={1}
								strokeDasharray={m.deg < 0 ? "3 3" : undefined} />
						))}
					</g>
				</g>
			) : <circle cx={C} cy={C} r={R} fill="#141414" />}
			<circle cx={C} cy={C} r={R} fill="none" stroke="#262626" strokeWidth={1.5} />
			<path d="M 22 46 L 38 46 L 42 50 M 70 46 L 54 46 L 50 50" fill="none" stroke="#e6b400" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
			<circle cx={C} cy={C} r={2} fill="#e6b400" />
			<path d="M 46 4 L 43 10 L 49 10 Z" fill="#f2f2f2" />
		</svg>
	);
});

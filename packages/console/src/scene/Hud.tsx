"use client";

import { memo, useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { $derived } from "@/shell/derived.store";
import { $linkState } from "@/link/link.store";
import { RcMini, RC_MINI_W } from "@/setup/RcLive";
import { isNum, GROUP_STALE_MS, groupAgeMs } from "@/scene/flightGeometry";
import {
	headingTicks, tapeTicks, wrap360, ballPitchMarks, BALL_BANK_TICKS,
	bankMajor, rollLabel, pitchLabel, quantize, HUD_STEP,
	ballCentre, BALL_LABEL_DROP, hudGating, altSub, ballAttitude,
	TAPE_READOUT_HALF_PX, tapeLabelClear, tapeSpineBottomPx,
	SPEED_TAPE, ALT_TAPE, type TapeSpec,
} from "@/scene/hudGeometry";

// Edge instruments over the globe (speed, altitude and heading tapes, a 92 px attitude ball): one
// pointer-events-none SVG. All geometry is scene/hudGeometry.ts; nothing here computes an angle.
// Inputs are quantised and each instrument memoised on them: unquantised floats defeated every memo,
// measured at 8.4 ms per frame with the CPU throttled 4x.

const STROKE = "rgba(126,255,166,0.92)";      // HUD green, the aviation default
const STROKE_DIM = "rgba(126,255,166,0.45)";  // minor ticks and spines only
// Unit captions are near-opaque: 12 px text at 45 % alpha is unreadable over bright terrain.
const STROKE_UNIT = "rgba(150,255,180,0.95)";
const FONT = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
const FONT_READOUT = "700 14px ui-monospace, SFMono-Regular, Menlo, monospace";
// A dark outline under every glyph: the HUD has no background, and an outline costs nothing per frame.
const HALO = {
	paintOrder: "stroke", stroke: "rgba(0,0,0,0.75)", strokeWidth: 3, strokeLinejoin: "round",
} as const;

// The ball's palette is sky over ground, not HUD green: "which way is up" is read from area, not a 1.6 px line.
const SKY_HI = "#0c4a73";        // deep sky, top of the disc
const SKY_LO = "#3f9ed6";        // lighter at the horizon, as the real one is
const GND_HI = "#8a5a28";        // warm earth just below the horizon
const GND_LO = "#3b2611";        // darker underfoot
const HORIZON = "rgba(255,255,255,0.95)";
const LADDER = "rgba(255,255,255,0.85)";
const LADDER_DIM = "rgba(255,255,255,0.5)";
const REF = "#ffc24a";           // the fixed aircraft reference, and the roll pointer

/** Attitude ball: radius, and pixels per degree of pitch inside it. */
export const BALL_R = 46;
const BALL_PX_PER_DEG = 1.2;

export default function Hud() {
	const f = useStore($hudFrame);
	const d = useStore($derived);
	const linkState = useStore($linkState);
	const host = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ w: 0, h: 0 });

	// A ResizeObserver, not a window listener: the globe container is what changes size.
	useEffect(() => {
		const el = host.current;
		if (!el) return;
		const ro = new ResizeObserver(([entry]) => {
			const r = entry.contentRect;
			setSize({ w: r.width, h: r.height });
		});
		ro.observe(el);
		setSize({ w: el.clientWidth, h: el.clientHeight });
		return () => ro.disconnect();
	}, []);

	const { w, h } = size;
	// Nothing to draw before the first measurement.
	if (w === 0 || h === 0) {
		return <div ref={host} className="pointer-events-none fixed inset-0 z-30" />;
	}

	const cx = w / 2;
	const cy = h / 2;

	// The frame keeps arriving with the last roll and pitch when only ATTITUDE stops, so its own age is checked.
	const attitudeAge = groupAgeMs(f?.ages, "attitude");
	const attitudeCold = isNum(attitudeAge) && attitudeAge > GROUP_STALE_MS;
	// `noTelemetry` blanks everything; a cold ATTITUDE stream blanks only attitude (altitude and airspeed stay valid).
	const { noTelemetry } = hudGating(linkState, f?.connected, attitudeAge);
	const ball = ballAttitude(f, linkState, attitudeAge);
	// Yaw is as old as ATTITUDE, so a cold stream falls back to the GPS course and blanks only if that is missing too.
	const headingDeg = quantize(
		(!attitudeCold && isNum(f?.yaw)) ? wrap360((f!.yaw * 180) / Math.PI)
			: (isNum(f?.heading) ? wrap360(f!.heading) : null),
		HUD_STEP.headingDeg);

	// Airspeed where the vehicle reports it, groundspeed otherwise, and captioned as which.
	const speedIsAir = isNum(f?.airspeed) && f!.airspeed > 0;
	const speed = quantize(speedIsAir ? f!.airspeed
		: (isNum(f?.groundspeed) ? f!.groundspeed : null), HUD_STEP.speedMps);
	const alt = quantize(isNum(f?.alt) ? f!.alt : null, HUD_STEP.altM);
	const aglM = quantize(d.aglM, HUD_STEP.aglM);

	return (
		<div ref={host} className="pointer-events-none fixed inset-0 z-30">
			<svg width={w} height={h} className="block">
				<HeadingTape cx={cx} deg={noTelemetry ? null : headingDeg} />

				{/* ---- airspeed tape, left ---- */}
				<Tape
					x={64} cy={cy} value={noTelemetry ? null : speed} spec={SPEED_TAPE}
					side="left" digits={1}
					caption={speedIsAir ? "m/s IAS" : "m/s GS"}
				/>

				{/* ---- altitude tape, right: inboard, because the dock holds the right edge at this height ---- */}
				<Tape
					x={w - 112} cy={cy} value={noTelemetry ? null : alt} spec={ALT_TAPE}
					side="right" digits={0}
					caption="m MSL"
					// AGL, gated like the tape's value: ungated, a link loss left a stale red clearance figure under dashes.
					sub={altSub(noTelemetry, aglM)}
					subTone={altSub(noTelemetry, aglM) === undefined ? undefined
						: d.clearance === "critical" ? "rgba(255,110,110,0.95)"
						: d.clearance === "low" ? "rgba(255,190,110,0.95)" : STROKE_UNIT}
				/>
				{/* ---- attitude ball, top right ---- */}
				<AttitudeBall
					{...ballCentre(w, h, BALL_R)}
					rollDeg={ball.rollDeg}
					pitchDeg={ball.pitchDeg}
				/>
			</svg>
			{/* ---- the pilot's controls, beside the ball ---- */}
			<div className="absolute" style={{ left: ballCentre(w, h, BALL_R).cx - BALL_R - RC_MINI_W - 10, top: ballCentre(w, h, BALL_R).cy - BALL_R }}>
				<RcMini />
			</div>
		</div>
	);
}

/** The attitude ball: the horizon rotates by minus the bank and moves down as the nose comes up; the reference is fixed. */
export const AttitudeBall = memo(function AttitudeBall({
	cx, cy, rollDeg, pitchDeg,
}: { cx: number; cy: number; rollDeg: number | null; pitchDeg: number | null }) {
	const known = rollDeg !== null && pitchDeg !== null;
	const marks = known ? ballPitchMarks(pitchDeg!, BALL_R, BALL_PX_PER_DEG) : [];
	const clipId = "hud-ball-clip";
	// 3R each side covers the disc at any bank angle; the clip does the shaping.
	const span = BALL_R * 3;
	// Horizon offset from the centre, px, positive down the screen (nose-up).
	const horizonY = known ? pitchDeg! * BALL_PX_PER_DEG : 0;
	return (
		<g transform={`translate(${cx} ${cy})`}>
			<defs>
				<clipPath id={clipId}>
					<circle cx={0} cy={0} r={BALL_R} />
				</clipPath>
				{/* Gradients: lightening toward the horizon says which band is sky without relying on hue. */}
				<linearGradient id="hud-ball-sky" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor={SKY_HI} />
					<stop offset="100%" stopColor={SKY_LO} />
				</linearGradient>
				<linearGradient id="hud-ball-gnd" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stopColor={GND_HI} />
					<stop offset="100%" stopColor={GND_LO} />
				</linearGradient>
			</defs>

			{known ? (
				// Pitch is already folded into the positions, so this group only rotates.
				<g clipPath={`url(#${clipId})`} transform={`rotate(${-rollDeg!})`}>
					<rect x={-span} y={horizonY - span * 2} width={span * 2} height={span * 2}
						fill="url(#hud-ball-sky)" />
					<rect x={-span} y={horizonY} width={span * 2} height={span * 2}
						fill="url(#hud-ball-gnd)" />
					<line
						x1={-BALL_R} x2={BALL_R}
						y1={horizonY} y2={horizonY}
						stroke={HORIZON} strokeWidth={1.6} />
					{marks.map((m) => (
						<line key={m.deg}
							x1={-m.armPx} x2={m.armPx}
							y1={m.offsetPx} y2={m.offsetPx}
							stroke={m.major ? LADDER : LADDER_DIM}
							strokeWidth={m.major ? 1.2 : 1}
							strokeDasharray={m.deg < 0 ? "3 3" : undefined} />
					))}
				</g>
			) : (
				// No attitude: an empty disc, because a level one would claim data it does not have.
				<circle cx={0} cy={0} r={BALL_R} fill="rgba(0,0,0,0.42)" />
			)}

			{/* The rim, drawn over the hemispheres. */}
			<circle cx={0} cy={0} r={BALL_R} fill="none"
				stroke={known ? "rgba(255,255,255,0.35)" : STROKE_DIM} strokeWidth={1} />

			{/* Bank ticks: a fixed scale the disc rotates against. */}
			{BALL_BANK_TICKS.map((deg) => {
				const rad = ((deg - 90) * Math.PI) / 180;
				const r1 = BALL_R;
				const r0 = r1 - (bankMajor(deg) ? 7 : 4);
				return (
					<line key={deg}
						x1={Math.cos(rad) * r0} y1={Math.sin(rad) * r0}
						x2={Math.cos(rad) * r1} y2={Math.sin(rad) * r1}
						stroke={bankMajor(deg) ? LADDER : LADDER_DIM}
						strokeWidth={bankMajor(deg) ? 1.5 : 1} />
				);
			})}
			{known ? (
				<g transform={`rotate(${-rollDeg!})`}>
					<polygon points={`0,${-BALL_R + 2} -4,${-BALL_R + 10} 4,${-BALL_R + 10}`}
						fill={REF} />
				</g>
			) : null}

			{/* Aircraft reference, drawn twice: a dark stroke underneath keeps it legible over both sky and ground. */}
			<g strokeLinecap="round" fill="none">
				<g stroke="rgba(0,0,0,0.55)" strokeWidth={4}>
					<line x1={-17} y1={0} x2={-6} y2={0} />
					<line x1={17} y1={0} x2={6} y2={0} />
				</g>
				<g stroke={REF} strokeWidth={2}>
					<line x1={-17} y1={0} x2={-6} y2={0} />
					<line x1={17} y1={0} x2={6} y2={0} />
				</g>
			</g>
			<circle cx={0} cy={0} r={1.6} fill={REF} />

			{/* The numbers, because reading a 92 px disc to the degree is guesswork. */}
			<text x={0} y={BALL_R + BALL_LABEL_DROP} textAnchor="middle" style={{ font: FONT, ...HALO }}
				fill={known ? REF : "rgba(255,120,120,0.9)"}>
				{known ? `${rollLabel(rollDeg)}  ${pitchLabel(pitchDeg)}` : "NO ATTITUDE"}
			</text>
		</g>
	);
});

/** One vertical tape: ticks scrolling against a fixed boxed readout. */
const Tape = memo(function Tape({
	x, cy, value, spec, side, digits, caption, sub, subTone,
}: {
	x: number; cy: number; value: number | null; spec: TapeSpec;
	side: "left" | "right"; digits: number; caption: string;
	sub?: string; subTone?: string;
}) {
	const ticks = value === null ? [] : tapeTicks(
		value, spec.step, spec.labelEvery, spec.pxPerUnit, spec.halfPx, spec.min,
	);
	const dir = side === "left" ? -1 : 1;     // which way the ticks point
	return (
		<g transform={`translate(${x} ${cy})`}>
			{/* The spine is drawn even with no value, so the HUD keeps its shape. */}
			<line x1={0} y1={-spec.halfPx} x2={0}
				y2={tapeSpineBottomPx(value, spec.pxPerUnit, spec.halfPx, spec.min)}
				stroke={STROKE_DIM} strokeWidth={1} />
			{ticks.map((t) => (
				<g key={t.value} transform={`translate(0 ${t.offsetPx})`}>
					<line x1={0} y1={0} x2={dir * (t.major ? 10 : 5)} y2={0}
						stroke={t.major ? STROKE : STROKE_DIM}
						strokeWidth={t.major ? 1.4 : 1} />
					{/* No label under the translucent readout box: "15.0" over a ghosted "15" read as a smear. */}
					{t.label && tapeLabelClear(t.offsetPx) ? (
						<text x={dir * 14} y={4}
							textAnchor={side === "left" ? "end" : "start"}
							style={{ font: FONT, ...HALO }} fill={STROKE}>
							{t.label}
						</text>
					) : null}
				</g>
			))}
			{/* Boxed current value at the pointer. */}
			<g>
				<polygon
					points={`${dir * 2},0 ${dir * 11},-${TAPE_READOUT_HALF_PX} ${dir * 58},-${TAPE_READOUT_HALF_PX} ${dir * 58},${TAPE_READOUT_HALF_PX} ${dir * 11},${TAPE_READOUT_HALF_PX}`}
					fill="rgba(0,0,0,0.8)" stroke={STROKE} strokeWidth={1.3} />
				<text x={dir * 34.5} y={5} textAnchor="middle" style={{ font: FONT_READOUT }} fill={STROKE}>
					{value === null ? "---" : value.toFixed(digits)}
				</text>
			</g>
			<text x={0} y={spec.halfPx + 16} textAnchor="middle"
				style={{ font: FONT, ...HALO }} fill={STROKE_UNIT}>
				{caption}
			</text>
			{sub ? (
				<text x={0} y={spec.halfPx + 31} textAnchor="middle"
					style={{ font: FONT, ...HALO }} fill={subTone ?? STROKE_UNIT}>
					{sub}
				</text>
			) : null}
		</g>
	);
});

/** The heading tape across the top, memoised on a quantised bearing. */
const HeadingTape = memo(function HeadingTape(
	{ cx, deg }: { cx: number; deg: number | null },
) {
	if (deg === null) return null;
	const halfPx = cx * 0.42;
	return (
		<g transform={`translate(${cx} 34)`}>
			<line x1={-halfPx} y1={14} x2={halfPx} y2={14}
				stroke={STROKE_DIM} strokeWidth={1} />
			{headingTicks(deg).map((t) => (
				<g key={`${t.deg}:${t.offsetDeg}`}
					transform={`translate(${t.offsetDeg * (halfPx / 40)} 0)`}>
					<line x1={0} y1={t.major ? 4 : 9} x2={0} y2={14}
						stroke={t.major ? STROKE : STROKE_DIM}
						strokeWidth={t.major ? 1.5 : 1} />
					{t.label ? (
						<text x={0} y={-2} textAnchor="middle"
							style={{ font: FONT, ...HALO }} fill={STROKE}>
							{t.label}
						</text>
					) : null}
				</g>
			))}
			{/* Pointer and the exact heading in digits. */}
			<polygon points="0,16 -6,26 6,26" fill={STROKE} />
			<text x={0} y={39} textAnchor="middle" style={{ font: FONT, ...HALO }} fill={STROKE}>
				{String(Math.round(deg) % 360).padStart(3, "0")}
			</text>
		</g>
	);
});

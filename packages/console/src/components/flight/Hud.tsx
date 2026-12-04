"use client";

import { memo, useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/stores/aircraft.store";
import { $derived } from "@/stores/derived.store";
import { $linkState } from "@/stores/link.store";
import { isNum, GROUP_STALE_MS, groupAgeMs } from "@/lib/flightGeometry";
import {
	headingTicks, tapeTicks, wrap360, ballPitchMarks, BALL_BANK_TICKS,
	bankMajor, rollLabel, pitchLabel, quantize, HUD_STEP,
	ballCentre, BALL_LABEL_DROP, hudGating, altSub,
	TAPE_READOUT_HALF_PX, tapeLabelClear, tapeSpineBottomPx,
	SPEED_TAPE, ALT_TAPE, type TapeSpec,
} from "@/lib/hud";

// Flight instruments drawn over the globe: airspeed and altitude tapes down the
// sides, a heading tape across the top, and a compact attitude ball in the
// top-right corner.
//
// There WAS a full cockpit HUD here — a screen-height pitch ladder, horizon and
// flight path marker through the centre. It went because the metaphor was wrong
// for this application. A cockpit HUD exists because the pilot cannot see their
// own aircraft; here the operator is looking at the aircraft from outside, on a
// globe, and the 3D model already banks and pitches in front of them. So the
// ladder was spending the most valuable part of the screen to restate what the
// scene showed, which is exactly the trade this layout is supposed to refuse.
//
// What survived is what the globe genuinely cannot say: how fast, how high, how
// much air is underneath, which way round, and precise attitude in degrees. The
// tapes live at the edges and the ball is 92 px in a corner the globe was not
// using.
//
// The ball sits TOP-RIGHT. It was bottom-left, which put it in the corner a
// camera tilted toward the horizon fills with sky and foreground terrain, and
// directly above the telemetry strip it had to be nudged clear of. Top-right is
// the quietest corner on the page: the wordmark owns top-left, the alerts stack
// top-centre, the heading tape stops at 0.71 w, and the dock is pinned to the
// vertical centre of the right edge rather than its top. lib/hud.ts holds the
// boxes and a test asserts they do not collide.
//
// All geometry comes from lib/hud.ts, which is pure and tested. Nothing here
// computes an angle, because a sign error in an instrument is read as truth.
//
// Every input is quantised to the precision its instrument can show, and each
// instrument is memoised on those quantised values. Without that, a float whose
// last bits change every tick defeats every memo and the whole SVG is diffed ten
// times a second: measured at 8.4 ms per frame with the CPU throttled 4x, which
// is this console's real situation beside a SITL simulator. See lib/hud.ts.
//
// One SVG, pointer-events-none, so the whole thing is transparent to the mouse
// and the globe still drags and zooms underneath.

const STROKE = "rgba(126,255,166,0.92)";      // HUD green, the aviation default
const STROKE_DIM = "rgba(126,255,166,0.45)";  // minor ticks and spines only
// Unit captions under each tape. These were STROKE_DIM, which is right for a
// tick mark and wrong for text: a 12 px glyph at 45 % alpha over bright terrain
// is genuinely unreadable, and the caption is what says whether the tape is
// airspeed or groundspeed — the one distinction on a solar aircraft in wind that
// must never be guessed at.
const STROKE_UNIT = "rgba(150,255,180,0.95)";
const FONT = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
// The boxed value under each pointer is the number the tape exists to show, so
// it is the largest text on the instrument; the scale around it is context.
const FONT_READOUT = "700 14px ui-monospace, SFMono-Regular, Menlo, monospace";
// Every HUD glyph carries a dark outline painted UNDER its fill. The HUD has no
// background of its own and the scene behind it is anything from night to sunlit
// dry grass, where green-on-yellow text had almost no contrast. An outline costs
// nothing per frame (unlike a filter over a full-screen SVG) and reads over both.
const HALO = {
	paintOrder: "stroke", stroke: "rgba(0,0,0,0.75)", strokeWidth: 3, strokeLinejoin: "round",
} as const;

// The attitude ball's own palette, which is deliberately NOT the HUD green.
//
// Monochrome green is right for the tapes: they are numbers, and a tape is read
// by looking at one. The ball is read differently -- you do not read it, you
// glance at it and the answer is "which way is up", which is a question about
// AREA, not about lines. Drawn in one colour it answered that with a single
// 1.6 px line, and at 92 px over bright terrain that line was the only thing
// distinguishing 10 degrees of bank from 170.
//
// So the two hemispheres carry it, in the colours every attitude indicator ever
// built has used: sky above, ground below. That is not decoration -- it is the
// instrument's actual mechanism, and it is instantly legible at a glance and
// upside down. The symbology that overlays it goes amber, the aviation
// convention for the fixed aircraft reference, which also stops it merging into
// the green of the tapes it sits beside.
const SKY_HI = "#0c4a73";        // deep sky, top of the disc
const SKY_LO = "#3f9ed6";        // lighter at the horizon, as the real one is
const GND_HI = "#8a5a28";        // warm earth just below the horizon
const GND_LO = "#3b2611";        // darker underfoot
const HORIZON = "rgba(255,255,255,0.95)";
const LADDER = "rgba(255,255,255,0.85)";
const LADDER_DIM = "rgba(255,255,255,0.5)";
const REF = "#ffc24a";           // the fixed aircraft reference, and the roll pointer

/** Attitude ball: radius, and degrees of pitch per pixel inside it. 1.7 px/deg
 *  fits +-30 degrees of pitch either side of the horizon inside the disc. */
const BALL_R = 46;
const BALL_PX_PER_DEG = 1.2;
// Where the ball goes is in lib/hud.ts (ballCentre / ballBox), with the rest of
// the HUD's geometry — a corner that is clear at 1440 px need not be at 900, and
// two instruments over the same pixels fail silently.

// The tapes' scales (SPEED_TAPE, ALT_TAPE) are in lib/hud.ts too.

export default function Hud() {
	const f = useStore($hudFrame);
	const d = useStore($derived);
	const linkState = useStore($linkState);
	const host = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ w: 0, h: 0 });

	// The HUD is sized to the viewport, so it has to follow a resize. A
	// ResizeObserver rather than a window listener, because the globe container
	// is what actually changes.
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
	// Nothing to draw before the first measurement, and nothing to draw for a
	// link that is down: a HUD frozen at the last attitude is a lie, and the
	// aircraft symbol sitting level over a stale scene is exactly the failure
	// mode the stale badge exists to prevent.
	if (w === 0 || h === 0) {
		return <div ref={host} className="pointer-events-none fixed inset-0 z-30" />;
	}

	const cx = w / 2;
	const cy = h / 2;

	// "A HUD frozen at the last attitude is a lie" (above) is also true when the
	// LINK is fine and only the ATTITUDE stream has stopped — the frame keeps
	// arriving at 25 Hz carrying the last roll and pitch, so linkState stays
	// `alive` and the ball shows a confident attitude that is minutes old. The
	// comment above anticipated this; the per-group ages are what make it
	// detectable.
	const attitudeAge = groupAgeMs(f?.ages, "attitude");
	const attitudeCold = isNum(attitudeAge) && attitudeAge > GROUP_STALE_MS;
	// Two different kinds of dead, and conflating them cost the operator the two
	// readouts they need most.
	//
	// `noTelemetry` is "nothing is arriving": link down, or a frame that says the
	// vehicle leg is down. Nothing on the HUD is current, so everything blanks.
	//
	// `attitudeDead` is that PLUS "the gyro went quiet while everything else kept
	// flowing" — exactly the post-reboot window HealthStrip.tsx describes, where
	// gs has to re-request the extra streams and ATTITUDE is the one that has not
	// come back yet. GLOBAL_POSITION_INT and VFR_HUD are arriving; altitude,
	// airspeed and the GPS course are CURRENT AND VALID. Blanking them because
	// the attitude stream stopped removed the numbers that matter most in that
	// window, and left only the above-ground figure, which was ungated and
	// frozen — the exact inverse of correct. So attitude coldness blanks
	// attitude, and nothing else. Both live in lib/hud.ts, pure and tested, like
	// every other decision this file draws rather than makes; `attitudeCold`
	// stays local because the heading fallback below needs it on its own.
	const { noTelemetry, attitudeDead } = hudGating(linkState, f?.connected, attitudeAge);
	const rollDeg = quantize(isNum(f?.roll) ? (f!.roll * 180) / Math.PI : null,
		HUD_STEP.attitudeDeg);
	const pitchDeg = quantize(isNum(f?.pitch) ? (f!.pitch * 180) / Math.PI : null,
		HUD_STEP.attitudeDeg);
	// Yaw is part of the attitude solution, so a cold ATTITUDE stream makes it as
	// old as the ball. The heading tape falls back to the GPS-derived `heading`
	// (course over ground, which is not the same thing, but is live and is the
	// direction the aircraft is actually going) and blanks only if that is
	// missing too — rather than blanking while a usable bearing is on the wire.
	const headingDeg = quantize(
		(!attitudeCold && isNum(f?.yaw)) ? wrap360((f!.yaw * 180) / Math.PI)
			: (isNum(f?.heading) ? wrap360(f!.heading) : null),
		HUD_STEP.headingDeg);

	const attitudeKnown = rollDeg !== null && pitchDeg !== null && !attitudeDead;

	// Airspeed where the vehicle reports it, groundspeed otherwise. Labelled so
	// the two are never confused: on a solar aircraft in wind they differ a lot.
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

				{/* ---- altitude tape, right ----
				    Inboard of 64 px, unlike the speed tape: the dock occupies the
				    right edge at the vertical centre, which is exactly this tape's
				    height band. */}
				<Tape
					x={w - 112} cy={cy} value={noTelemetry ? null : alt} spec={ALT_TAPE}
					side="right" digits={0}
					caption="m MSL"
					// AGL under the altitude tape: the number that decides whether the
					// aircraft clears the hill, which MSL alone does not answer.
					//
					// Gated on the SAME condition as the tape's own value, because
					// `Tape` draws `sub` unconditionally — it does not care that
					// `value` is null. Ungated, a link loss showed MSL as dashes with
					// a confident red clearance figure directly underneath it, which
					// is the one combination worse than either alone: the operator
					// reads the colour, and the number it is colouring is from before
					// the outage and will never change again.
					sub={altSub(noTelemetry, aglM)}
					// One gate for both: a tone without the number it colours is
					// meaningless, and the number without its tone is misleading.
					subTone={altSub(noTelemetry, aglM) === undefined ? undefined
						: d.clearance === "critical" ? "rgba(255,110,110,0.95)"
						: d.clearance === "low" ? "rgba(255,190,110,0.95)" : STROKE_UNIT}
				/>
				{/* ---- attitude ball, top right ---- */}
				<AttitudeBall
					{...ballCentre(w, h, BALL_R)}
					rollDeg={attitudeKnown ? rollDeg : null}
					pitchDeg={attitudeKnown ? pitchDeg : null}
				/>
			</svg>
		</div>
	);
}

/**
 * A 92 px attitude indicator: horizon, pitch scale, bank ticks and a fixed
 * aircraft reference, clipped to a disc.
 *
 * Same conventions as the tapes, so nothing has to be relearned between them:
 * the horizon rotates by minus the bank angle and moves DOWN as the nose comes
 * up, and the aircraft reference never moves.
 */
const AttitudeBall = memo(function AttitudeBall({
	cx, cy, rollDeg, pitchDeg,
}: { cx: number; cy: number; rollDeg: number | null; pitchDeg: number | null }) {
	const known = rollDeg !== null && pitchDeg !== null;
	const marks = known ? ballPitchMarks(pitchDeg!, BALL_R, BALL_PX_PER_DEG) : [];
	const clipId = "hud-ball-clip";
	// The hemispheres have to cover the disc at any bank angle, so they extend
	// well past the radius and the clip disc does the shaping. 3R on each side
	// covers a 45-degree rotation of a square with room to spare.
	const span = BALL_R * 3;
	// Where the horizon sits inside the ball, in pixels from its centre. Positive
	// is DOWN the screen, which is nose-up: the sky grows as the nose comes up,
	// same sign convention as the tapes and as lib/hud.ts.
	const horizonY = known ? pitchDeg! * BALL_PX_PER_DEG : 0;
	return (
		<g transform={`translate(${cx} ${cy})`}>
			<defs>
				<clipPath id={clipId}>
					<circle cx={0} cy={0} r={BALL_R} />
				</clipPath>
				{/* Gradients, not flat fills: a flat pair reads as a logo, and the
				    lightening toward the horizon is the cue that tells you which
				    band is sky at a glance rather than by hue alone -- which
				    matters for the eight percent of men who would otherwise be
				    separating these two by brightness only. */}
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
				// Sky, ground, horizon and pitch scale all bank together. Everything
				// is positioned from the ball centre with pitch already folded in,
				// so this group only rotates.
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
				// No attitude: an EMPTY disc, not a level one. A ball showing sky
				// over ground with no data behind it is the lie this gating exists
				// to prevent, so the hemispheres are not drawn at all.
				<circle cx={0} cy={0} r={BALL_R} fill="rgba(0,0,0,0.42)" />
			)}

			{/* The rim, over the hemispheres so they are bounded by a drawn edge
			    rather than ending on the clip. */}
			<circle cx={0} cy={0} r={BALL_R} fill="none"
				stroke={known ? "rgba(255,255,255,0.35)" : STROKE_DIM} strokeWidth={1} />

			{/* Bank ticks on the rim: fixed scale, and the disc's contents rotate
			    against them. */}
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

			{/* Aircraft reference. Amber, and drawn twice: a dark stroke underneath
			    so it survives both a bright sky band and a dark ground one. A
			    single-colour symbol over a two-colour background is legible
			    against one of them and not the other. */}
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
			{/* The spine. Drawn even with no value, so the HUD keeps its shape
			    rather than collapsing when a field goes missing. */}
			<line x1={0} y1={-spec.halfPx} x2={0}
				y2={tapeSpineBottomPx(value, spec.pxPerUnit, spec.halfPx, spec.min)}
				stroke={STROKE_DIM} strokeWidth={1} />
			{ticks.map((t) => (
				<g key={t.value} transform={`translate(0 ${t.offsetPx})`}>
					<line x1={0} y1={0} x2={dir * (t.major ? 10 : 5)} y2={0}
						stroke={t.major ? STROKE : STROKE_DIM}
						strokeWidth={t.major ? 1.4 : 1} />
					{/* A label that would sit under the readout box is not drawn: the
					    box is translucent, and "15.0" over a ghosted "15" read as a
					    smeared number exactly where the eye lands. */}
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

/** The heading tape across the top: cardinals as letters, exact bearing under
 *  the pointer. Memoised on a quantised bearing, so a steady orbit redraws it
 *  about twice a second rather than ten times. */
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
			{/* Pointer and the exact heading: reading a tape to the degree is
			    slower than reading three digits. */}
			<polygon points="0,16 -6,26 6,26" fill={STROKE} />
			<text x={0} y={39} textAnchor="middle" style={{ font: FONT, ...HALO }} fill={STROKE}>
				{String(Math.round(deg) % 360).padStart(3, "0")}
			</text>
		</g>
	);
});

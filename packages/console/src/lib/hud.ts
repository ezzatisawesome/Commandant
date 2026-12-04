// Flight instrument geometry: the heading tape, the two vertical tapes, and the
// compact attitude ball.
//
// Everything here is a pure function of the flight state, so the symbology is
// testable without a browser: an attitude ball that banks the wrong way, or a
// heading tape that wraps wrongly through north, is a numeric bug and should be
// caught as one. The components do nothing but turn these into SVG.
//
// Conventions, which are the aviation ones rather than invented:
//
//  * The aircraft reference never moves; the horizon moves against it. So the
//    horizon ROTATES by minus the bank angle and TRANSLATES by the pitch —
//    climbing pushes the horizon down.
//  * Tapes scroll against a fixed pointer. The number under the pointer is the
//    current value; it is also boxed, because reading a tape to the nearest
//    unit is slower than reading a digit.
//
// A screen-height pitch ladder, a full-width horizon and a flight path marker
// used to live here too, for a cockpit HUD through the centre of the globe. They
// were removed with it: see Hud.tsx for why that metaphor was wrong here. Git
// has them if a cockpit view ever earns its place.

/**
 * Round to a step, or null if the input is not a finite number.
 *
 * This is a performance primitive, not cosmetic rounding. The instruments are
 * React components fed from a 10 Hz telemetry frame, and a float that differs in
 * its last bits every tick makes every memo comparison fail, so the entire SVG
 * is diffed ten times a second whether or not anything moved a pixel.
 *
 * MEASURED: with the CPU throttled 4x — roughly this console's situation next to
 * a SITL simulator holding three of eight cores — that cost 8.4 ms per frame,
 * nearly half the frame budget, for drawing that was already correct. Quantising
 * each input to the precision the instrument can actually show lets the memo
 * hold, so a steady orbit redraws its tapes a couple of times a second instead
 * of ten.
 *
 * It also removes sub-pixel jitter from the tick marks, which is a visible
 * improvement rather than a trade.
 */
export function quantize(v: unknown, step: number): number | null {
	if (typeof v !== "number" || !Number.isFinite(v)) return null;
	const q = Math.round(v / step) * step;
	// Snap to the step's own precision so 0.30000000000000004 cannot reappear and
	// defeat the comparison this function exists to make succeed.
	const dp = Math.max(0, Math.ceil(-Math.log10(step)) + 1);
	return Number(q.toFixed(dp));
}

/** Display precision for each instrument input, in its own units.
 *
 *  Chosen as the smallest change the instrument can actually render: finer than
 *  this is redraw for nothing, coarser starts to look steppy. */
export const HUD_STEP = {
	/** Degrees. The heading tape moves ~1 deg/s in a 800 m orbit. */
	headingDeg: 0.5,
	/** Degrees. Roll and pitch sit nearly constant in a steady orbit. */
	attitudeDeg: 0.5,
	/** m/s. Finer than this is airspeed sensor noise. */
	speedMps: 0.2,
	/** Metres. The altitude tape is labelled every 10 m. */
	altM: 0.5,
	/** Metres. AGL is displayed as a whole number. */
	aglM: 1,
} as const;

/** Wrap to (-180, 180]. Used wherever a difference of bearings is taken, so a
 *  heading tape crossing north scrolls instead of jumping 360 degrees. */
export function wrap180(deg: number): number {
	let d = ((deg % 360) + 540) % 360 - 180;
	if (d === -180) d = 180;
	return d;
}

/** Normalise negative zero to zero.
 *
 *  `-0` renders identically but compares unequal to `0` under Object.is, which
 *  makes exact assertions on "centred" offsets fail for no real reason. Pinned
 *  here rather than worked around in each test. */
function z(n: number): number {
	return n === 0 ? 0 : n;
}

/** Wrap to [0, 360). */
export function wrap360(deg: number): number {
	return ((deg % 360) + 360) % 360;
}

// --- heading tape -------------------------------------------------------------

export interface HeadingTick {
	/** Signed offset from the pointer, degrees: negative is left of centre. */
	offsetDeg: number;
	/** The compass bearing this tick marks, 0..359. */
	deg: number;
	/** Cardinal letter, a 3-digit label, or null for a minor tick. */
	label: string | null;
	major: boolean;
}

const CARDINALS: Record<number, string> = { 0: "N", 90: "E", 180: "S", 270: "W" };

/**
 * Ticks for the heading tape: every `step` degrees within `spanDeg` either side
 * of the current heading, labelled every `labelEvery`.
 *
 * Cardinals are letters rather than numbers because "N" is recognised without
 * being read, and north is the one bearing an operator orients from.
 */
export function headingTicks(
	headingDeg: number, spanDeg = 40, step = 10, labelEvery = 30,
): HeadingTick[] {
	if (!Number.isFinite(headingDeg)) return [];
	const hdg = wrap360(headingDeg);
	const out: HeadingTick[] = [];
	// Walk the ticks that fall inside the window, in absolute bearings, so the
	// labels stay attached to their bearing as the tape scrolls through north.
	const first = Math.ceil((hdg - spanDeg) / step) * step;
	for (let d = first; d <= hdg + spanDeg; d += step) {
		const deg = wrap360(d);
		const major = deg % labelEvery === 0;
		out.push({
			offsetDeg: wrap180(d - hdg),
			deg,
			label: major ? (CARDINALS[deg] ?? String(deg).padStart(3, "0")) : null,
			major,
		});
	}
	return out;
}

// --- vertical tapes -----------------------------------------------------------

export interface TapeTick {
	value: number;
	/** Offset from the pointer in px: negative is UP (higher values above). */
	offsetPx: number;
	label: string | null;
	major: boolean;
}

/**
 * Ticks for a vertical tape centred on `value`.
 *
 * `pxPerUnit` sets the scale; `halfPx` is how far the tape extends above and
 * below the pointer. Higher values are drawn upward, which is the convention for
 * both speed and altitude and matches the direction the aircraft moves.
 */
export function tapeTicks(
	value: number, step: number, labelEvery: number,
	pxPerUnit: number, halfPx: number, min = -Infinity,
): TapeTick[] {
	if (!Number.isFinite(value) || step <= 0 || pxPerUnit <= 0) return [];
	const halfUnits = halfPx / pxPerUnit;
	// `min` is where the scale itself ends. Airspeed has no negative values, and
	// a parked aircraft showed "-5" on its speed tape because the window simply
	// extended ten units below the pointer; the scale now stops at its floor.
	const first = Math.ceil(Math.max(value - halfUnits, min) / step) * step;
	const out: TapeTick[] = [];
	for (let v = first; v <= value + halfUnits; v += step) {
		// Guard against float drift making an exact multiple read as 9.999…
		const snapped = Math.round(v / step) * step;
		const major = Math.abs(snapped % labelEvery) < step / 2;
		out.push({
			value: snapped,
			offsetPx: z(-(snapped - value) * pxPerUnit),
			label: major ? String(snapped) : null,
			major,
		});
	}
	return out;
}

/**
 * How far below the pointer a tape's spine runs, px: the full half-height, or
 * to the scale's floor when that is nearer. A spine carrying on past the last
 * tick would still say there is scale down there.
 */
export function tapeSpineBottomPx(
	value: number | null, pxPerUnit: number, halfPx: number, min = -Infinity,
): number {
	if (value === null || !Number.isFinite(value) || !Number.isFinite(min)) return halfPx;
	return Math.max(0, Math.min(halfPx, (value - min) * pxPerUnit));
}

/** One tape's scale: step between ticks, labelled every, pixels per unit, how
 *  far it extends either side of the pointer, and the scale's floor if any. */
export interface TapeSpec {
	step: number; labelEvery: number; pxPerUnit: number; halfPx: number; min?: number;
}
/** `min: 0`: a speed is never negative, so the scale ends at zero. */
export const SPEED_TAPE: TapeSpec = { step: 1, labelEvery: 5, pxPerUnit: 9, halfPx: 92, min: 0 };
/** No floor: altitude is MSL, and MSL goes below zero. */
export const ALT_TAPE: TapeSpec = { step: 2, labelEvery: 10, pxPerUnit: 4.5, halfPx: 92 };

/** Half the height of the boxed readout at a tape's pointer, px. */
export const TAPE_READOUT_HALF_PX = 10;

/** Whether a tick label at `offsetPx` from the pointer is clear of the readout
 *  box. The box is translucent, so a label behind it shows through the current
 *  value; half a line of text (12 px glyphs) is added so a label is either
 *  wholly outside the box or not drawn. */
export function tapeLabelClear(offsetPx: number): boolean {
	return Math.abs(offsetPx) >= TAPE_READOUT_HALF_PX + 6;
}

// --- compact attitude ball ----------------------------------------------------

export interface BallMark {
	deg: number;
	/** Offset from the ball centre, px, positive DOWN the screen. */
	offsetPx: number;
	/** Half-length of the mark, px. */
	armPx: number;
	/** Every second mark is longer, so the scale can be counted at a glance.
	 *  The exact angles are in the readout under the ball; a 92 px disc is too
	 *  small to carry legible numbers of its own. */
	major: boolean;
}

/**
 * Pitch marks for the small attitude ball.
 *
 * Separate from `ladderRungs` because the constraints are different: the ball is
 * a ~92 px disc, so it carries a 10 degree scale clipped to the disc rather than
 * a full screen-height ladder, and marks are culled against the radius instead
 * of the viewport.
 *
 * As with the big ladder, climbing moves the horizon DOWN, so a mark at `deg`
 * sits (pitch - deg) * pxPerDeg below centre.
 */
export function ballPitchMarks(
	pitchDeg: number, radiusPx: number, pxPerDeg: number, step = 10,
): BallMark[] {
	if (!Number.isFinite(pitchDeg)) return [];
	const out: BallMark[] = [];
	const limit = 90;
	for (let deg = -limit; deg <= limit; deg += step) {
		if (deg === 0) continue;                      // the horizon line itself
		const offsetPx = (pitchDeg - deg) * pxPerDeg;
		// Keep marks inside the disc, with margin so a mark never kisses the rim.
		// The margin and `pxPerDeg` have to be chosen together: too fine a scale
		// and this culls the long marks, leaving a disc with a horizon and two
		// anonymous ticks. At 1.2 px/deg and this margin, +-10, +-20 and +-30 all
		// fit at level flight.
		if (Math.abs(offsetPx) > radiusPx * 0.8) continue;
		out.push({
			deg,
			offsetPx,
			armPx: Math.abs(deg) % 20 === 0 ? radiusPx * 0.3 : radiusPx * 0.17,
			major: Math.abs(deg) % 20 === 0,
		});
	}
	return out;
}

// --- where the instruments sit ------------------------------------------------
//
// Placement is geometry too, and it is the kind that breaks silently: a corner
// that is clear at 1440 px is not clear at 900, and two instruments drawn over
// the same pixels do not throw, they just become unreadable. So the boxes live
// here as functions of the viewport and are checked against each other by test.

export interface Box {
	/** Left, top, right, bottom in SVG pixels; y grows DOWN. */
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/** Gap from the screen edge to the attitude ball's rim. */
export const BALL_EDGE_GAP = 22;

/** Baseline of the roll/pitch readout, below the ball's rim. */
export const BALL_LABEL_DROP = 15;

/**
 * Half-width of the heading tape, as a fraction of the viewport width.
 *
 * The tape is centred and spans `cx * 0.42` either side of centre, where
 * `cx = w / 2` — so it covers the middle 42 % of the screen and its right edge
 * is at 0.71 w.
 */
export const HEADING_TAPE_HALF_FRAC = 0.21;

/** Box the heading tape occupies: top centre, including its labels. */
export function headingTapeBox(w: number): Box {
	const half = w * HEADING_TAPE_HALF_FRAC;
	// The group sits at y = 34; text rises ~12 px above it and the readout
	// baseline falls 39 px below, so this is the band it really owns.
	return { x0: w / 2 - half, y0: 20, x1: w / 2 + half, y1: 78 };
}

/**
 * Centre of the attitude ball: the TOP-RIGHT corner.
 *
 * It was bottom-left, above the telemetry strip. Top-right is the corner with
 * the least competition: the wordmark holds top-left, the heading tape stops at
 * 0.71 w, the alerts stack is top-centre, and the dock is pinned to the vertical
 * centre of the right edge, not its top. The altitude tape runs down the right
 * side but is centred vertically, so it starts well below this.
 */
export function ballCentre(w: number, h: number, radiusPx: number, gap = BALL_EDGE_GAP): { cx: number; cy: number } {
	void h;   // placement is anchored to the top edge, so height does not enter
	return { cx: w - radiusPx - gap, cy: radiusPx + gap };
}

/** Box the ball occupies, readout included — what must not overlap anything. */
export function ballBox(w: number, h: number, radiusPx: number, gap = BALL_EDGE_GAP): Box {
	const { cx, cy } = ballCentre(w, h, radiusPx, gap);
	return {
		x0: cx - radiusPx,
		y0: cy - radiusPx,
		x1: cx + radiusPx,
		// The readout hangs below the rim and is part of the instrument.
		y1: cy + radiusPx + BALL_LABEL_DROP,
	};
}

// The two side tapes. Both are vertically centred with 92 px of ticks either
// side of the middle, plus their label gutter and the captions underneath.
// These were duplicated in hudLayout.test.ts, which is how a box and the
// component it describes drift apart; they live here now and the test imports
// them.
export const SPEED_TAPE_X = 64;
export const TAPE_HALF_PX = 92;
/** Label gutter either side of a tape's spine, and the caption lines below. */
export const TAPE_GUTTER_PX = 60;
export const TAPE_CAPTION_PX = 31;

/** The airspeed tape, left edge: ticks and labels run LEFT of the spine. */
export function speedTapeBox(h: number): Box {
	const cy = h / 2;
	return {
		x0: SPEED_TAPE_X - TAPE_GUTTER_PX,
		y0: cy - TAPE_HALF_PX,
		x1: SPEED_TAPE_X + TAPE_GUTTER_PX,
		y1: cy + TAPE_HALF_PX + TAPE_CAPTION_PX,
	};
}

/** The altitude tape, right edge: inboard of the speed tape's margin, because
 *  the dock owns the right edge at the vertical centre. */
export function altTapeBox(w: number, h: number): Box {
	const x = w - 112;
	const cy = h / 2;
	return {
		x0: x - TAPE_GUTTER_PX,
		y0: cy - TAPE_HALF_PX,
		x1: x + TAPE_GUTTER_PX,
		y1: cy + TAPE_HALF_PX + TAPE_CAPTION_PX,
	};
}

/** Where the autopilot log starts, and how far it must stay from the tape. */
export const LOG_FEED_LEFT = 16;
export const LOG_FEED_TOP = 48;
export const LOG_FEED_GAP = 16;
/** One log row at 12 px mono, leading-relaxed. */
export const LOG_LINE_PX = 20;
/** Advance width of 12 px ui-monospace, and the columns the timestamp takes. */
export const LOG_CHAR_PX = 7.23;
export const LOG_TIME_COLS = 9;

/**
 * Box the log feed may occupy: top-left, and NEVER past the airspeed tape.
 *
 * The feed grows downward from under the wordmark as lines arrive, and it was
 * unbounded — so on a short window a busy autopilot walked the log straight
 * down over the airspeed tape, which is the one instrument that cannot be
 * recovered by scrolling or waiting. Log lines are replaceable; the speed the
 * aircraft is flying at is not, so the log yields.
 *
 * The bottom is the higher of two limits: the tape's top edge less a gap, and
 * the middle of the screen. The tape is the binding one at every size (it
 * starts 92 px above centre), and the half-screen rule is kept explicit anyway
 * so the feed stays a top-half instrument if the tape ever moves.
 */
export function logFeedBox(w: number, h: number): Box {
	// max-w-[min(34rem,48vw)]: 34rem at 16 px/rem is 544.
	const wide = LOG_FEED_LEFT + Math.min(544, w * 0.48);
	// The heading tape is centred, so on a narrow window the feed's right edge
	// runs under it. Give way horizontally where there is still a usable column
	// to the left of it, and drop below it where there is not -- a 48 vw feed on
	// a 768 px window reaches the screen's centre, which is exactly where the
	// tape's own labels are. (This overlap predates the vertical bound; it is
	// the same class of fault in the other axis.)
	const tape = headingTapeBox(w);
	const beside = Math.min(wide, tape.x0 - 8);
	const roomBeside = beside - LOG_FEED_LEFT >= 220;
	const y0 = roomBeside ? LOG_FEED_TOP : tape.y1 + 8;
	const bottom = Math.min(speedTapeBox(h).y0 - LOG_FEED_GAP, h / 2);
	return {
		x0: LOG_FEED_LEFT,
		y0,
		x1: roomBeside ? beside : wide,
		y1: Math.max(y0, bottom),
	};
}

/**
 * How many of the newest lines fit in that box.
 *
 * Counts WRAPPED rows, not entries: one long failsafe reason can take three
 * rows and push two other lines out of the box. The font is monospace, so the
 * character count is an honest measure of width rather than a guess — which is
 * the whole reason this can be decided here instead of by measuring the DOM.
 *
 * Returns a count of trailing entries, so the caller slices from the END: the
 * newest line must always be the one that survives.
 */
export function logFeedFit(texts: string[], box: Box): number {
	const cols = Math.max(8, Math.floor((box.x1 - box.x0) / LOG_CHAR_PX) - LOG_TIME_COLS);
	const rowsFor = (t: string) => Math.max(1, Math.ceil(t.length / cols));
	const budget = Math.floor((box.y1 - box.y0) / LOG_LINE_PX);
	let rows = 0;
	let kept = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const r = rowsFor(texts[i]);
		if (rows + r > budget) break;
		rows += r;
		kept++;
	}
	return kept;
}

/** Do two instrument boxes share any pixels? */
export function overlaps(a: Box, b: Box): boolean {
	return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/** Is this bank tick a major (longer) one? Dense near level, where small
 *  corrections matter; sparse past 30, where the exact number does not. */
export function bankMajor(deg: number): boolean {
	return deg === 0 || Math.abs(deg) === 30 || Math.abs(deg) === 60;
}

/** Bank ticks around the rim of the ball, in degrees from vertical. */
export const BALL_BANK_TICKS = [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60] as const;

/** Roll as an operator reads it aloud: "4 R", "12 L", "level". */
export function rollLabel(rollDeg: number | null): string {
	if (rollDeg === null || !Number.isFinite(rollDeg)) return "--";
	const r = Math.round(rollDeg);
	if (r === 0) return "level";
	return `${Math.abs(r)}\u00b0 ${r > 0 ? "R" : "L"}`;
}

/** Pitch as a signed number of degrees with an explicit sign. */
export function pitchLabel(pitchDeg: number | null): string {
	if (pitchDeg === null || !Number.isFinite(pitchDeg)) return "--";
	const p = Math.round(pitchDeg);
	return `${p > 0 ? "+" : ""}${p}\u00b0`;
}

// --- what the instruments are allowed to show --------------------------------
//
// This was one boolean in Hud.tsx, `dead`, and the whole bug was in the word:
// it meant "the link is down OR the vehicle leg is down OR the attitude stream
// has gone cold", and then blanked every instrument on it. The first two are
// "nothing on screen is current". The third is not: it is the post-reboot window
// HealthStrip.tsx describes, where gs must re-request the extra streams and
// ATTITUDE is the one that has not come back — while GLOBAL_POSITION_INT and
// VFR_HUD keep arriving at full rate. Altitude and airspeed are valid in that
// window and were being hidden, which removes the two numbers an operator most
// needs when the aircraft has just rebooted mid-flight.
//
// Pure and here rather than inline in the component, because it is a decision
// about what the operator is shown and what they are not, which is exactly the
// kind of thing that must be assertable.

/** Degrees of staleness: how old a message group may be before its readouts
 *  stop counting as live. Mirrors GROUP_STALE_MS in lib/flightGeometry. */
export const HUD_GROUP_STALE_MS = 5000;

export interface HudGating {
	/** Nothing is arriving: every instrument blanks. */
	noTelemetry: boolean;
	/** ATTITUDE specifically has stopped, whatever the link is doing. */
	attitudeCold: boolean;
	/** The attitude ball (and yaw-derived heading) cannot be trusted. */
	attitudeDead: boolean;
}

export function hudGating(
	linkState: string, connected: boolean | undefined,
	attitudeAgeMs: number | null | undefined,
): HudGating {
	const noTelemetry = linkState !== "alive" || connected !== true;
	const attitudeCold = typeof attitudeAgeMs === "number"
		&& Number.isFinite(attitudeAgeMs) && attitudeAgeMs > HUD_GROUP_STALE_MS;
	return { noTelemetry, attitudeCold, attitudeDead: noTelemetry || attitudeCold };
}

/** The AGL caption under the altitude tape, or `undefined` to draw nothing.
 *
 *  Gated on the same condition as the tape's own value, because `Tape` renders
 *  `sub` unconditionally — it does not consult `value`. Ungated, a link loss
 *  showed the MSL readout as "---" with a confident red clearance figure
 *  directly beneath it, from before the outage, which would never change and
 *  never go away. Dashes next to a colour-coded number read as "altitude
 *  unknown, terrain clearance critical", which is a sentence the console had no
 *  basis to say. */
export function altSub(noTelemetry: boolean, aglM: number | null): string | undefined {
	if (noTelemetry || aglM === null) return undefined;
	return `${aglM.toFixed(0)} AGL`;
}

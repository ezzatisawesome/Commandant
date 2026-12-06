// Flight instrument geometry as pure functions, so a wrong sign or a bad wrap through north is caught by test.
// Convention: the aircraft reference is fixed, the horizon rotates by minus the bank and climbing pushes it down.

/**
 * Round to a step (null if not finite) so the instruments' memos hold between 10 Hz frames.
 * MEASURED: unquantised, with the CPU throttled 4x, the SVG diff cost 8.4 ms per frame.
 */
export function quantize(v: unknown, step: number): number | null {
	if (typeof v !== "number" || !Number.isFinite(v)) return null;
	const q = Math.round(v / step) * step;
	// Snap to the step's precision so 0.30000000000000004 cannot defeat the comparison.
	const dp = Math.max(0, Math.ceil(-Math.log10(step)) + 1);
	return Number(q.toFixed(dp));
}

/** Display precision per instrument input: the smallest change the instrument can render. */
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

/** Wrap to (-180, 180], for differences of bearings. */
export function wrap180(deg: number): number {
	let d = ((deg % 360) + 540) % 360 - 180;
	if (d === -180) d = 180;
	return d;
}

/** Normalise `-0` to `0`, which Object.is tells apart in exact assertions. */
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

/** Heading tape ticks: every `step` degrees within `spanDeg` of the heading, labelled every `labelEvery`. */
export function headingTicks(
	headingDeg: number, spanDeg = 40, step = 10, labelEvery = 30,
): HeadingTick[] {
	if (!Number.isFinite(headingDeg)) return [];
	const hdg = wrap360(headingDeg);
	const out: HeadingTick[] = [];
	// Absolute bearings, so labels stay on their bearing as the tape scrolls through north.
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

/** Ticks for a vertical tape centred on `value`, higher values upward. */
export function tapeTicks(
	value: number, step: number, labelEvery: number,
	pxPerUnit: number, halfPx: number, min = -Infinity,
): TapeTick[] {
	if (!Number.isFinite(value) || step <= 0 || pxPerUnit <= 0) return [];
	const halfUnits = halfPx / pxPerUnit;
	// `min` is the scale's floor: without it a parked aircraft showed "-5" on its speed tape.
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

/** How far below the pointer a tape's spine runs, px: the half-height, or to the scale's floor when nearer. */
export function tapeSpineBottomPx(
	value: number | null, pxPerUnit: number, halfPx: number, min = -Infinity,
): number {
	if (value === null || !Number.isFinite(value) || !Number.isFinite(min)) return halfPx;
	return Math.max(0, Math.min(halfPx, (value - min) * pxPerUnit));
}

/** One tape's scale. */
export interface TapeSpec {
	step: number; labelEvery: number; pxPerUnit: number; halfPx: number; min?: number;
}
/** `min: 0`: a speed is never negative, so the scale ends at zero. */
export const SPEED_TAPE: TapeSpec = { step: 1, labelEvery: 5, pxPerUnit: 9, halfPx: 92, min: 0 };
/** No floor: altitude is MSL, and MSL goes below zero. */
export const ALT_TAPE: TapeSpec = { step: 2, labelEvery: 10, pxPerUnit: 4.5, halfPx: 92 };

/** Half the height of the boxed readout at a tape's pointer, px. */
export const TAPE_READOUT_HALF_PX = 10;

/** Whether a tick label is wholly clear of the translucent readout box (half a 12 px line of margin). */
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
	/** Every second mark is longer, so the scale can be counted at a glance. */
	major: boolean;
}

/** Pitch marks for the attitude ball: a mark at `deg` sits (pitch - deg) * pxPerDeg below centre. */
export function ballPitchMarks(
	pitchDeg: number, radiusPx: number, pxPerDeg: number, step = 10,
): BallMark[] {
	if (!Number.isFinite(pitchDeg)) return [];
	const out: BallMark[] = [];
	const limit = 90;
	for (let deg = -limit; deg <= limit; deg += step) {
		if (deg === 0) continue;                      // the horizon line itself
		const offsetPx = (pitchDeg - deg) * pxPerDeg;
		// Keep marks off the rim. At 1.2 px/deg and this margin, +-10, +-20 and +-30 all fit at level flight.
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

// --- where the instruments sit: boxes as functions of the viewport, checked against each other by test ---

export interface Box {
	/** Left, top, right, bottom in SVG pixels; y grows DOWN. */
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/** Gap from the screen edge to the attitude ball's rim. */
export const BALL_EDGE_GAP = 22;

/** The top bar's page names sit in the top-right corner: the ball starts below them. */
export const TOP_BAR_CLEAR = 34;

/** Baseline of the roll/pitch readout, below the ball's rim. */
export const BALL_LABEL_DROP = 15;

/** Half-width of the heading tape as a fraction of the viewport width (its right edge is at 0.71 w). */
export const HEADING_TAPE_HALF_FRAC = 0.21;

/** Box the heading tape occupies: top centre, including its labels. */
export function headingTapeBox(w: number): Box {
	const half = w * HEADING_TAPE_HALF_FRAC;
	// The group sits at y = 34; text rises ~12 px above it and the readout baseline falls 39 px below.
	return { x0: w / 2 - half, y0: 20, x1: w / 2 + half, y1: 78 };
}

/** Centre of the attitude ball: the top-right corner, below the top bar's page names. */
export function ballCentre(w: number, h: number, radiusPx: number, gap = BALL_EDGE_GAP): { cx: number; cy: number } {
	void h;   // placement is anchored to the top edge, so height does not enter
	return { cx: w - radiusPx - gap, cy: radiusPx + gap + TOP_BAR_CLEAR };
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

// The two side tapes; the layout test imports these so box and component cannot drift apart.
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

/** The altitude tape, right edge: inboard, because the dock owns the right edge at the vertical centre. */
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

/** Box the log feed may occupy: top-left, never past the airspeed tape (unbounded, a busy log walked over it). */
export function logFeedBox(w: number, h: number): Box {
	// max-w-[min(34rem,48vw)]: 34rem at 16 px/rem is 544.
	const wide = LOG_FEED_LEFT + Math.min(544, w * 0.48);
	// On a narrow window the feed stays left of the heading tape if a usable column is left, else drops below it.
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

/** How many trailing (newest) entries fit in that box, counting wrapped rows; the font is monospace, so chars measure width. */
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

/** Is this bank tick a major (longer) one? */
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
// A cold ATTITUDE stream (the post-reboot window) blanks only attitude: altitude and airspeed are still valid.

/** How old a message group may be before its readouts stop counting as live. Mirrors GROUP_STALE_MS. */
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

/** The attitude ball's input, degrees, or nulls when it cannot be trusted (no telemetry, or the ATTITUDE stream cold).
 * One rule for every ball: the Flight HUD's and the floating one on the other pages. */
export function ballAttitude(
	f: { roll?: number; pitch?: number; connected?: boolean } | null | undefined,
	linkState: string, attitudeAgeMs: number | null | undefined,
): { rollDeg: number | null; pitchDeg: number | null } {
	const { attitudeDead } = hudGating(linkState, f?.connected, attitudeAgeMs);
	const deg = (rad: number | undefined) =>
		quantize(typeof rad === "number" && Number.isFinite(rad) ? (rad * 180) / Math.PI : null, HUD_STEP.attitudeDeg);
	const rollDeg = deg(f?.roll), pitchDeg = deg(f?.pitch);
	const known = rollDeg !== null && pitchDeg !== null && !attitudeDead;
	return { rollDeg: known ? rollDeg : null, pitchDeg: known ? pitchDeg : null };
}

/** The AGL caption under the altitude tape, or `undefined`; gated like the tape's value because `Tape` draws `sub` regardless. */
export function altSub(noTelemetry: boolean, aglM: number | null): string | undefined {
	if (noTelemetry || aglM === null) return undefined;
	return `${aglM.toFixed(0)} AGL`;
}

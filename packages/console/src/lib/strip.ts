// Pure helpers for the telemetry strip's cells.
//
// The strip divides the row evenly between however many channels the operator
// put in it, so a cell's width has nothing to do with the length of its
// contents: "GLOBAL_POSITION_INT" or a six-digit reading gets the same slice as
// "ALT". Truncation is the right behaviour for the resting state — a ragged row
// of different widths is harder to scan than a tidy one — but a value you
// cannot read is not telemetry, so the full text has to be recoverable. These
// two decide what to show and when, away from the DOM, so both are testable.

/** Cell contents, as much of it as the hover text needs. */
export interface HoverableCell {
	label: string;
	value: string;
	unit?: string;
	title?: string;
}

/**
 * The full, untruncated text for a cell — the native tooltip, and the body of
 * the hover bubble.
 *
 * The label is included even though it is right there on screen, because it is
 * truncated by the same slice the value is: "GLOBAL_POSITION…" is exactly the
 * case where you need the tooltip, and a tooltip that repeats the clipped half
 * and omits the rest helps nobody.
 */
export function cellHoverText(view: HoverableCell): string {
	const head = `${view.label}: ${view.value}${view.unit ? ` ${view.unit}` : ""}`;
	return view.title ? `${head} — ${view.title}` : head;
}

/**
 * Is this element's text actually cut off?
 *
 * Takes the two measurements rather than the element, so it can be tested
 * without a layout engine. The 1 px tolerance is deliberate: sub-pixel text
 * metrics make `scrollWidth` exceed `clientWidth` by a fraction on text that is
 * fully visible, and a bubble that appears over an uncut cell is noise.
 */
export function isClipped(
	el: { scrollWidth: number; clientWidth: number } | null | undefined,
): boolean {
	return !!el && el.scrollWidth > el.clientWidth + 1;
}

/** The narrowest a cell may be squeezed, rem, by field key.
 *
 *  Every cell gets an equal share of the row, and a share that is too small
 *  truncates. For a number that is tolerable: "12.3" survives where "12.34"
 *  does not, and the hover has the rest. For the two state words it is not —
 *  at a 1366 px laptop the default sixteen-channel row gave each cell 77 px,
 *  which showed DISARMED as "DISARM…" and AUTO.MISSION as "AUTO.MIS…", the
 *  two readings on the strip that must be legible at a glance. So those two
 *  reserve room for their own longest value and the numeric cells give it up.
 *
 *  Fixed per field, not measured from the current value: a cell that changed
 *  width with the mode would shift every column to its right on each mode
 *  change, which is exactly when the operator is reading them. */
export const CELL_MIN_REM: Record<string, number> = { mode: 7.5, armed: 5.25 };
// 4.125 rem (66 px), not 4.5: at 4.5 the default sixteen-cell row needed 1337 px,
// so a 1280 px laptop scrolled it sideways and cut "Irradiance" off the end. At
// 66 px the row is 1253 px, and the longest numeric reading ("1234.5", 63 px)
// still fits. Fewer than that and a cell is no instrument (see TelemetryStrip).
export const CELL_MIN_REM_DEFAULT = 4.125;
/** The link column (TelemetryStrip LINK_GUTTER, 7.5 rem) and its divider, px. */
export const STRIP_GUTTER_PX = 120 + 5;
/** The narrowest window a row of these cells fits without scrolling, px. */
export function stripRowMinPx(keys: string[], remPx = 16): number {
	return STRIP_GUTTER_PX + keys.reduce((w, k) => w + cellMinRem(k) * remPx, 0);
}
export function cellMinRem(key: string): number {
	return CELL_MIN_REM[key] ?? CELL_MIN_REM_DEFAULT;
}

/** Width of a value in the strip's 13 px monospace, px (0.6 em per glyph), plus
 *  the cell's horizontal padding. What `CELL_MIN_REM` has to cover. */
export const CELL_PAD_PX = 16;
export function cellTextPx(text: string): number {
	return text.length * 13 * 0.6 + CELL_PAD_PX;
}

/** What a cell shows when it has nothing to show. */
export const NO_VALUE = "—";

/** A reading at fixed precision, or NO_VALUE for anything that is not a finite
 *  number. Never "-0": a control surface resting a hair below centre rounds to
 *  minus zero, and "-0 %" flickering against "0 %" reads as movement. */
export function fmtNum(v: unknown, digits = 1): string {
	if (typeof v !== "number" || !Number.isFinite(v)) return NO_VALUE;
	const s = v.toFixed(digits);
	return Number(s) === 0 ? s.replace("-", "") : s;
}

/** The pack's net current, written so its sign cannot be misread.
 *
 *  `current` is charge-positive (docs/ws-contract.md): the sim's feed and the
 *  BMS report it that way, and gs turns PX4's discharge-positive value round.
 *  A bare "2.1" does not say which way the charge is going, so a surplus
 *  carries its "+" and the hover text says it in words. */
export function netAmpsView(v: unknown, digits = 1): { value: string; title: string } {
	const value = fmtNum(v, digits);
	if (value === NO_VALUE) return { value, title: "net pack current: + charging, − discharging" };
	const n = Number(value);
	if (n > 0) return { value: `+${value}`, title: "charging: the array is producing more than the load draws" };
	if (n < 0) return { value, title: "discharging: the load is drawing more than the array produces" };
	return { value, title: "balanced: the array is covering the load" };
}

/** The battery cell's colour: the autopilot's own warning, on the number it is
 *  about. The BATT chip said "low" while the cell beside "14 %" stayed white. */
export function batteryTone(warning: string | null | undefined): string {
	const w = (warning ?? "").toLowerCase();
	if (w === "critical" || w === "emergency") return "font-semibold text-red-400";
	if (w) return "font-semibold text-amber-300";
	return "text-white";
}

/** Whether two cell views draw the same thing. The strip re-renders at the HUD
 *  rate and builds a fresh view object per cell each time; most readings have
 *  not changed since the last tick, and a cell whose view is equal is skipped. */
export function sameCellView<T extends object>(a: T, b: T): boolean {
	if (a === b) return true;
	const ka = Object.keys(a) as Array<keyof T>;
	if (ka.length !== Object.keys(b).length) return false;
	return ka.every((k) => Object.is(a[k], b[k]));
}

/** No vehicle data for this long and the frame is frozen, ms. */
export const STALE_DATA_MS = 3000;

/**
 * How stale the HEARTBEAT-borne readings are (mode, armed, failsafe), ms, or
 * undefined while they are current.
 *
 * These three have no stream of their own to go cold: they ride the heartbeat,
 * so their freshness is the link's. The link column said "stale 61s" in red
 * while, two cells along, a filled amber ARMED and a green "FS clear" were
 * drawn exactly as they are on a healthy link. A reading is either shown as
 * current or shown as old; the indicator next to it cannot do that job for it.
 */
export function heartbeatStaleMs(linkState: string, dataAgeMs: unknown): number | undefined {
	const age = typeof dataAgeMs === "number" && Number.isFinite(dataAgeMs) ? dataAgeMs : undefined;
	if (age !== undefined && age > STALE_DATA_MS) return age;
	if (linkState === "stale" || linkState === "lost") return age ?? STALE_DATA_MS;
	return undefined;
}

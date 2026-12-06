// Pure helpers for the telemetry strip's cells: cells are equal slices that truncate, so the full
// text must be recoverable on hover.

/** Cell contents, as much of it as the hover text needs. */
export interface HoverableCell {
	label: string;
	value: string;
	unit?: string;
	title?: string;
}

/** The full, untruncated text for a cell; the label is included because it is truncated too. */
export function cellHoverText(view: HoverableCell): string {
	const head = `${view.label}: ${view.value}${view.unit ? ` ${view.unit}` : ""}`;
	return view.title ? `${head} — ${view.title}` : head;
}

/** Is this element's text cut off? 1 px tolerance: sub-pixel metrics push `scrollWidth` past `clientWidth` on visible text. */
export function isClipped(
	el: { scrollWidth: number; clientWidth: number } | null | undefined,
): boolean {
	return !!el && el.scrollWidth > el.clientWidth + 1;
}

/** The narrowest a cell may be squeezed, rem, fixed per field so columns do not shift. At 1366 px the default
 *  sixteen-cell row gave 77 px a cell, which showed "DISARM…" and "AUTO.MIS…", so the two state words reserve room. */
export const CELL_MIN_REM: Record<string, number> = { mode: 7.5, armed: 5.25 };
// 4.125 rem (66 px), not 4.5: at 4.5 the sixteen-cell row needed 1337 px and scrolled on a 1280 px laptop.
// At 66 px the row is 1253 px and the longest numeric reading ("1234.5", 63 px) still fits.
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

/** Width of a value in the strip's 13 px monospace (0.6 em per glyph) plus the cell's padding, px. */
export const CELL_PAD_PX = 16;
export function cellTextPx(text: string): number {
	return text.length * 13 * 0.6 + CELL_PAD_PX;
}

/** What a cell shows when it has nothing to show. */
export const NO_VALUE = "—";

/** A reading at fixed precision, or NO_VALUE. Never "-0": "-0 %" flickering against "0 %" reads as movement. */
export function fmtNum(v: unknown, digits = 1): string {
	if (typeof v !== "number" || !Number.isFinite(v)) return NO_VALUE;
	const s = v.toFixed(digits);
	return Number(s) === 0 ? s.replace("-", "") : s;
}

/** The pack's net current with an explicit sign: `current` is charge-positive (docs/ws-contract.md). */
export function netAmpsView(v: unknown, digits = 1): { value: string; title: string } {
	const value = fmtNum(v, digits);
	if (value === NO_VALUE) return { value, title: "net pack current: + charging, − discharging" };
	const n = Number(value);
	if (n > 0) return { value: `+${value}`, title: "charging: the array is producing more than the load draws" };
	if (n < 0) return { value, title: "discharging: the load is drawing more than the array produces" };
	return { value, title: "balanced: the array is covering the load" };
}

/** The battery cell's colour: the autopilot's own warning, on the number it is about. */
export function batteryTone(warning: string | null | undefined): string {
	const w = (warning ?? "").toLowerCase();
	if (w === "critical" || w === "emergency") return "font-semibold text-red-400";
	if (w) return "font-semibold text-amber-300";
	return "text-white";
}

/** Whether two cell views draw the same thing, so an unchanged cell skips its re-render. */
export function sameCellView<T extends object>(a: T, b: T): boolean {
	if (a === b) return true;
	const ka = Object.keys(a) as Array<keyof T>;
	if (ka.length !== Object.keys(b).length) return false;
	return ka.every((k) => Object.is(a[k], b[k]));
}

/** No vehicle data for this long and the frame is frozen, ms. */
export const STALE_DATA_MS = 3000;

/** How stale the heartbeat-borne readings (mode, armed, failsafe) are, ms, or undefined while current: their freshness is the link's. */
export function heartbeatStaleMs(linkState: string, dataAgeMs: unknown): number | undefined {
	const age = typeof dataAgeMs === "number" && Number.isFinite(dataAgeMs) ? dataAgeMs : undefined;
	if (age !== undefined && age > STALE_DATA_MS) return age;
	if (linkState === "stale" || linkState === "lost") return age ?? STALE_DATA_MS;
	return undefined;
}

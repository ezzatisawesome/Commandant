// Will PX4 actually RUN this plan? PX4 validates at the MODE CHANGE, not the
// upload: it acks the upload "accepted" and then refuses AUTO.MISSION.
// MEASURED against a live PX4: (1) MIS_TKO_LAND_REQ = 2 with bare waypoints
// uploaded fine and would not run; (2) with a landing added 349 m after a
// waypoint 160 m above it (24.6 deg against FW_LND_ANG = 5) it still would not,
// which is why this computes geometry instead of counting item kinds.
// Findings are DATA (code, item, chip text, tooltip) so the UI can point at the row.

import type { FenceItem, MissionItem } from "@/types/app";
import { distanceM, fenceViolation, isNum } from "@/scene/flightGeometry";

/** PX4 parameter deciding whether a plan must carry takeoff/landing items. */
export const TKO_LAND_REQ_PARAM = "MIS_TKO_LAND_REQ";

/** PX4 parameter for the fixed-wing landing glide slope, in degrees. */
export const LND_ANG_PARAM = "FW_LND_ANG";

/** A landing point this far above home is almost certainly a mistake (m). */
export const LAND_ALT_TOLERANCE_M = 5;

/** Reads a live PX4 parameter value, or undefined if it is not known yet. */
export type ParamLookup = (name: string) => number | undefined;

export type BlockerCode =
	| "needs-takeoff"
	| "needs-landing"
	| "needs-either"
	| "land-altitude"
	| "approach-too-steep"
	| "fence-breach";

export interface Blocker {
	code: BlockerCode;
	/** The mission item this is about, or null when it is about the plan. */
	seq: number | null;
	/** Two or three words, for a chip or a row flag. */
	short: string;
	/** The whole story, for a tooltip. Names the parameter behind it. */
	detail: string;
}

/** PX4's MIS_TKO_LAND_REQ: 0 none, 1 takeoff, 2 landing, 3 both, 4 either. A
 *  value not recognised yields no finding instead of a wrong one. */
export function needsTakeoff(req: number): boolean {
	return req === 1 || req === 3;
}

export function needsLanding(req: number): boolean {
	return req === 2 || req === 3;
}

export function needsEither(req: number): boolean {
	return req === 4;
}

const positioned = (it: MissionItem) =>
	typeof it.lat === "number" && typeof it.lon === "number";

const toRad = (d: number) => (d * Math.PI) / 180;

export interface LandingGeometry {
	/** seq of the landing item, and of the waypoint the approach starts from. */
	landSeq: number;
	fromSeq: number;
	/** Horizontal run from the approach waypoint to the landing point, metres. */
	runM: number;
	/** Height the aircraft must lose over that run, metres. */
	dropM: number;
	/** Glide slope the plan therefore demands, degrees. */
	slopeDeg: number;
	/** Altitude of the landing item itself, metres (relative to home). */
	landAltM: number;
}

/** The approach geometry of the plan's landing; null with no positioned landing
 *  item or nothing positioned before it. */
export function landingGeometry(items: MissionItem[]): LandingGeometry | null {
	const landIdx = items.findIndex((it) => it.kind === "land" && positioned(it));
	if (landIdx < 0) return null;
	// The approach is flown from the last positioned item before the landing.
	let prev: MissionItem | undefined;
	for (let i = landIdx - 1; i >= 0; i--) {
		if (positioned(items[i])) { prev = items[i]; break; }
	}
	if (!prev) return null;

	const land = items[landIdx];
	const landAltM = Number.isFinite(land.alt) ? (land.alt as number) : 0;
	const prevAltM = Number.isFinite(prev.alt) ? (prev.alt as number) : 0;
	const runM = distanceM(prev.lat!, prev.lon!, land.lat!, land.lon!);
	const dropM = prevAltM - landAltM;
	// A level or climbing "approach" has no slope problem to report.
	const slopeDeg = dropM <= 0 || runM <= 0 ? 0 : (Math.atan2(dropM, runM) * 180) / Math.PI;
	return { landSeq: land.seq, fromSeq: prev.seq, runM, dropM, slopeDeg, landAltM };
}

/** Horizontal run needed to lose `dropM` at `slopeDeg`, metres. */
export function runNeededM(dropM: number, slopeDeg: number): number {
	if (slopeDeg <= 0 || dropM <= 0) return 0;
	return dropM / Math.tan(toRad(slopeDeg));
}

/** The configured landing slope, if PX4 has told us. */
export function landingSlopeLimit(param: ParamLookup): number | undefined {
	const v = param(LND_ANG_PARAM);
	return v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** How far the landing must be from its approach waypoint to be flyable,
 *  metres: the radius the globe draws. Undefined when it cannot be computed. */
export function minLegalRunM(items: MissionItem[], param: ParamLookup): number | undefined {
	const geom = landingGeometry(items);
	const limit = landingSlopeLimit(param);
	if (!geom || limit === undefined || geom.dropM <= 0) return undefined;
	return runNeededM(geom.dropM, limit);
}

/** Mission kinds carrying a position to check against the fence. Not `rtl`: it
 *  goes up with lat/lon zero and would breach every fence at null island. */
const POSITIONAL_KINDS = new Set([
	"takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_turns", "loiter_to_alt", "land",
]);

/** Everything predictable that will stop PX4 flying this plan. Silent about
 *  what it cannot check: no parameters read means no findings, not guesses. */
export function missionBlockers(
	items: MissionItem[], param: ParamLookup, fence: FenceItem[] = [],
): Blocker[] {
	if (items.length === 0) return [];
	const out: Blocker[] = [];

	// --- required items ---------------------------------------------------
	const req = param(TKO_LAND_REQ_PARAM);
	if (req !== undefined && Number.isFinite(req)) {
		const takeoff = items.some((it) => it.kind === "takeoff");
		const land = items.some((it) => it.kind === "land");
		const tag = `${TKO_LAND_REQ_PARAM} = ${req}`;
		if (needsEither(req) && !takeoff && !land) {
			out.push({
				code: "needs-either", seq: null, short: "needs takeoff or landing",
				detail: `PX4 requires this plan to contain a takeoff or a landing item (${tag}); it has neither, so AUTO.MISSION will be refused.`,
			});
		} else {
			if (needsTakeoff(req) && !takeoff) {
				out.push({
					code: "needs-takeoff", seq: null, short: "needs a takeoff",
					detail: `PX4 requires a takeoff item (${tag}); this plan has none, so AUTO.MISSION will be refused even though the upload succeeds.`,
				});
			}
			if (needsLanding(req) && !land) {
				out.push({
					code: "needs-landing", seq: null, short: "needs a landing",
					detail: `PX4 requires a landing item (${tag}); this plan has none, so AUTO.MISSION will be refused even though the upload succeeds.`,
				});
			}
		}
	}

	// --- landing approach -------------------------------------------------
	// A landing item must also be reachable on the configured glide slope.
	const geom = landingGeometry(items);
	if (geom) {
		if (geom.landAltM > LAND_ALT_TOLERANCE_M) {
			out.push({
				code: "land-altitude", seq: geom.landSeq,
				short: `landing is ${Math.round(geom.landAltM)} m up`,
				detail: `The landing item sits ${Math.round(geom.landAltM)} m above home, but a landing is where the aircraft touches down — its altitude should normally be 0. Drag its ▲ handle down, or type 0.`,
			});
		}
		const limit = landingSlopeLimit(param);
		if (limit !== undefined && geom.slopeDeg > limit + 0.1) {
			const need = runNeededM(geom.dropM, limit);
			out.push({
				code: "approach-too-steep", seq: geom.landSeq,
				short: `approach ${geom.slopeDeg.toFixed(0)}° > ${limit}°`,
				detail: `The approach is too steep: losing ${Math.round(geom.dropM)} m over ${Math.round(geom.runM)} m needs ${geom.slopeDeg.toFixed(1)}°, but PX4 will only fly ${limit}° (${LND_ANG_PARAM}). Move the landing to about ${Math.round(need)} m from item ${geom.fromSeq}, or lower that waypoint.`,
			});
		}
	}

	// --- geofence ---------------------------------------------------------
	// PX4 enforces the fence in FLIGHT, not at upload: a plan outside it acks
	// "accepted" and then breaches mid-mission (GF_ACTION defaults to Hold).
	// Checked against the DRAFT fence, the one about to be uploaded with this
	// plan; the live breach readout uses the vehicle's.
	for (const it of items) {
		if (!POSITIONAL_KINDS.has(it.kind)) continue;
		if (!isNum(it.lat) || !isNum(it.lon)) continue;
		const broken = fenceViolation(it.lat, it.lon, fence);
		if (broken === null) continue;
		const excl = broken.includes("exclusion");
		const shape = broken.includes("circle") ? "circle" : "polygon";
		out.push({
			code: "fence-breach", seq: it.seq,
			short: excl ? "inside an exclusion fence" : "outside the fence",
			detail: excl
				? `This item is inside an exclusion ${shape}. PX4 accepts the upload and enforces the fence in flight, so the aircraft would breach here mid-mission and act on GF_ACTION.`
				: `This item is outside the inclusion ${shape}. PX4 accepts the upload and enforces the fence in flight, so the aircraft would breach here mid-mission and act on GF_ACTION.`,
		});
		break;   // one is enough to stop the plan; name the first.
	}

	return out;
}

/** The blockers attached to one item, for a row flag. */
export function blockersForSeq(blockers: Blocker[], seq: number): Blocker[] {
	return blockers.filter((b) => b.seq === seq);
}

/** Does this plan look runnable? */
export function missionLooksRunnable(
	items: MissionItem[], param: ParamLookup, fence: FenceItem[] = [],
): boolean {
	return items.length > 0 && missionBlockers(items, param, fence).length === 0;
}

/** A ParamLookup over the console's params store shape. */
export function lookupFrom(params: Record<string, { value: number }>): ParamLookup {
	return (name) => params[name]?.value;
}

/** What the readiness chip says. An EMPTY blocker list before the parameters
 *  are read is not "ready". MEASURED on the JSBSim rig: bare waypoints read as
 *  ready, uploaded, and PX4 refused AUTO.MISSION (MIS_TKO_LAND_REQ = 2), the
 *  one time the console had not yet read the parameter. Hence "unchecked". */
export type Readiness = "ready" | "blocked" | "unchecked";

export function readinessState(blockers: Blocker[], ruleKnown: boolean): Readiness {
	if (blockers.length > 0) return "blocked";
	return ruleKnown ? "ready" : "unchecked";
}

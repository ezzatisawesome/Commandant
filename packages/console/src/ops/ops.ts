// The ops plan (stations, VLOS limit, practice faults), mirroring gs/practice.py's rules, which are the enforced ones.
// Plus the "can they see it" geometry, as pure functions with the terrain passed in so they test without Cesium.

import { R_EARTH_M, bearingDeg, distanceM } from "@/scene/flightGeometry";
import type { MissionItem } from "@/types/app";
import { EXPECT_WITHIN_S, EYE_M, FAULT_KINDS as GS_FAULT_KINDS, VLOS_M, type Limits } from "@/link/protocol.gen";

export type Role = "pic" | "vo" | "gcs" | "launch" | "spectator";

export interface Station {
	id: string;
	role: Role;
	name: string;
	lat: number;
	lon: number;
	/** Eye height above the ground, m. */
	eyeM: number;
}

export type FaultKind = keyof typeof GS_FAULT_KINDS;

export type FaultTrigger =
	| { at: "time"; s: number }
	| { at: "waypoint"; seq: number }
	| { at: "manual" };

export interface FaultExpect {
	/** The flight mode a correct response puts the aircraft in, e.g. AUTO.RTL. */
	mode: string;
	withinS: number;
}

export interface PlannedFault {
	id: string;
	kind: FaultKind;
	label: string;
	trigger: FaultTrigger;
	params: Record<string, number | string>;
	expect: FaultExpect | null;
	/** What the crew is supposed to do, in words: the briefing, not the grade. */
	note: string;
}

export interface OpsPlan {
	version: 1;
	name: string;
	/** How far from a pilot or observer the aircraft may go, m. */
	vlosM: number;
	stations: Station[];
	faults: PlannedFault[];
}

export const EMPTY_PLAN: OpsPlan = { version: 1, name: "", vlosM: VLOS_M.default, stations: [], faults: [] };

export const ROLES: Record<Role, { label: string; short: string; color: string; holdsVlos: boolean }> = {
	pic: { label: "Pilot in command", short: "PIC", color: "#f0abfc", holdsVlos: true },
	vo: { label: "Visual observer", short: "VO", color: "#c4b5fd", holdsVlos: true },
	gcs: { label: "Ground station", short: "GCS", color: "#93c5fd", holdsVlos: false },
	launch: { label: "Launch / recovery", short: "L/R", color: "#fcd34d", holdsVlos: false },
	spectator: { label: "Spectator area", short: "SPEC", color: "#d1d5db", holdsVlos: false },
};

export interface FaultParamSpec {
	key: string;
	label: string;
	unit: string;
	default: number;
	min: number;
	max: number;
	step: number;
}

export interface FaultKindSpec {
	label: string;
	route: "sim" | "mav" | "gs";
	needs: string;
	params: FaultParamSpec[];
}

// What each parameter is called on screen; its default and limits are gs's (gs/protocol.py FAULT_KINDS),
// which practice.py enforces.
type Look = { label: string; unit: string; step: number };
const DUR: Look = { label: "lasts", unit: "s (0 = until cleared)", step: 5 };
const LOOKS: Record<FaultKind, { label: string; needs: string; params: Record<string, Look> }> = {
	gust: {
		label: "Wind gust", needs: "the sim run started through AircraftSim's API (make dev)",
		params: {
			speedMps: { label: "speed", unit: "m/s", step: 0.5 },
			fromDeg: { label: "from", unit: "° (where it blows from)", step: 5 },
			rampS: { label: "ramps in over", unit: "s", step: 1 },
			holdS: { label: "holds for", unit: "s", step: 5 },
		},
	},
	cloud: {
		label: "Cloud (solar drops)", needs: "the sim run started through AircraftSim's API (make dev)",
		params: { irradianceWm2: { label: "irradiance", unit: "W/m²", step: 10 }, durationS: DUR },
	},
	cell_sag: {
		label: "Battery cell sag", needs: "the sim run started through AircraftSim's API, with its battery model",
		params: {
			cell: { label: "cell", unit: "#", step: 1 },
			dropV: { label: "drops by", unit: "V", step: 0.05 },
			durationS: DUR,
		},
	},
	rail_fault: { label: "Power rail fault", needs: "the firmware_itl rig (a simulated PowerBoard)", params: { durationS: DUR } },
	gps_loss: { label: "GPS loss", needs: "SYS_FAILURE_EN = 1 on PX4, or it refuses", params: { durationS: DUR } },
	airspeed_fail: { label: "Airspeed sensor failure", needs: "SYS_FAILURE_EN = 1 on PX4, or it refuses", params: { durationS: DUR } },
	link_loss: {
		label: "Telemetry link loss", needs: "nothing: gs itself goes silent. NAV_DLL_ACT decides what PX4 does",
		params: { durationS: { ...DUR, unit: "s" } },
	},
};

export const FAULT_KINDS = Object.fromEntries(Object.entries(LOOKS).map(([kind, look]) => {
	const gs = GS_FAULT_KINDS[kind as FaultKind];
	const params = Object.entries(gs.params as Record<string, Limits>).map(([key, lim]) =>
		({ key, ...look.params[key], default: lim.default, min: lim.min, max: lim.max }));
	return [kind, { label: look.label, route: gs.route, needs: look.needs, params }];
})) as Record<FaultKind, FaultKindSpec>;

export function newFault(kind: FaultKind, id: string): PlannedFault {
	const params: Record<string, number | string> = {};
	for (const p of FAULT_KINDS[kind].params) params[p.key] = p.default;
	if (kind === "rail_fault") params.rail = "BATT1";
	return { id, kind, label: "", trigger: { at: "manual" }, params, expect: null, note: "" };
}

/** The first problem gs would refuse the plan for, or null. */
export function planProblem(plan: OpsPlan): string | null {
	if (!(plan.vlosM >= VLOS_M.min && plan.vlosM <= VLOS_M.max)) return `the VLOS limit must be ${VLOS_M.min}..${VLOS_M.max} m`;
	const ids = new Set<string>();
	for (const s of plan.stations) {
		if (ids.has(s.id)) return `id ${s.id} is used twice`;
		ids.add(s.id);
		if (!(s.eyeM >= EYE_M.min && s.eyeM <= EYE_M.max)) return `${s.name || ROLES[s.role].short}: eye height must be ${EYE_M.min}..${EYE_M.max} m`;
	}
	for (const f of plan.faults) {
		if (ids.has(f.id)) return `id ${f.id} is used twice`;
		ids.add(f.id);
		const name = f.label || FAULT_KINDS[f.kind].label;
		for (const p of FAULT_KINDS[f.kind].params) {
			const v = f.params[p.key];
			if (typeof v !== "number" || !Number.isFinite(v) || v < p.min || v > p.max) {
				return `${name}: ${p.label} must be ${p.min}..${p.max}`;
			}
		}
		if (f.kind === "rail_fault" && !/^[A-Z0-9_]{1,16}$/.test(String(f.params.rail ?? ""))) {
			return `${name}: the rail must be a board rail name like BATT1`;
		}
		if (f.trigger.at === "time" && !(f.trigger.s >= 0)) return `${name}: the time must be T+0 or later`;
		if (f.trigger.at === "waypoint" && !(Number.isInteger(f.trigger.seq) && f.trigger.seq >= 0)) {
			return `${name}: pick a waypoint number`;
		}
		if (f.expect && !/^[A-Z0-9_.]{1,32}$/.test(f.expect.mode)) return `${name}: expected mode like AUTO.RTL`;
		if (f.expect && !(f.expect.withinS >= EXPECT_WITHIN_S.min && f.expect.withinS <= EXPECT_WITHIN_S.max)) {
			return `${name}: the response window must be ${EXPECT_WITHIN_S.min}..${EXPECT_WITHIN_S.max} s`;
		}
	}
	return null;
}

/** Equal on everything gs holds; order matters, it is the panel's list order. */
export function samePlan(a: OpsPlan | null, b: OpsPlan | null): boolean {
	if (a === null || b === null) return a === b;
	return JSON.stringify(normalised(a)) === JSON.stringify(normalised(b));
}

function normalised(p: OpsPlan) {
	return {
		name: p.name, vlosM: p.vlosM,
		stations: p.stations.map((s) => [s.id, s.role, s.name, round(s.lat, 7), round(s.lon, 7), s.eyeM]),
		faults: p.faults.map((f) => [f.id, f.kind, f.label, f.trigger, f.params, f.expect, f.note]),
	};
}
const round = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

// --- the file --------------------------------------------------------------------

const FILE_TYPE = "commandant-ops";

export function toOpsFile(plan: OpsPlan): string {
	return JSON.stringify({ fileType: FILE_TYPE, ...plan }, null, 2);
}

/** A plan read from a file, or why not: fills what an older file lacks and refuses what gs would. */
export function fromOpsFile(text: string): { plan: OpsPlan } | { error: string } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { error: "not JSON" };
	}
	if (!raw || typeof raw !== "object" || (raw as { fileType?: unknown }).fileType !== FILE_TYPE) {
		return { error: "not a Commandant ops file" };
	}
	const r = raw as Partial<OpsPlan>;
	const stations = (Array.isArray(r.stations) ? r.stations : []).filter((s): s is Station =>
		!!s && typeof s.id === "string" && s.role in ROLES
		&& Number.isFinite(s.lat) && Number.isFinite(s.lon))
		.map((s) => ({ ...s, name: s.name ?? "", eyeM: Number.isFinite(s.eyeM) ? s.eyeM : EYE_M.default }));
	const faults = (Array.isArray(r.faults) ? r.faults : []).filter((f): f is PlannedFault =>
		!!f && typeof f.id === "string" && f.kind in FAULT_KINDS)
		.map((f) => ({ ...newFault(f.kind, f.id), ...f, params: { ...newFault(f.kind, f.id).params, ...f.params } }));
	const plan: OpsPlan = {
		version: 1, name: typeof r.name === "string" ? r.name : "",
		vlosM: Number.isFinite(r.vlosM) ? (r.vlosM as number) : 1000, stations, faults,
	};
	const problem = planProblem(plan);
	return problem ? { error: problem } : { plan };
}

export function opsFilename(now: Date = new Date(), name = ""): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	return `${slug || "ops"}-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.ops.json`;
}

// --- seeing it -------------------------------------------------------------------

export interface Point3 { lat: number; lon: number; alt: number }

/** Terrain height MSL at a point, or undefined where it is not known (tiles not loaded, or no terrain). */
export type HeightAt = (lat: number, lon: number) => number | undefined;

export interface LookAngles {
	groundM: number;
	slantM: number;
	bearingDeg: number;
	/** Above the observer's horizontal, degrees. */
	elevDeg: number;
}

/** From an eye to a target, with the earth's curvature in the elevation (d²/2R drop, 0.3 m at 2 km). */
export function lookAngles(eye: Point3, target: Point3): LookAngles {
	const g = distanceM(eye.lat, eye.lon, target.lat, target.lon);
	const rise = target.alt - eye.alt - (g * g) / (2 * R_EARTH_M);
	return {
		groundM: g,
		slantM: Math.hypot(g, rise),
		bearingDeg: bearingDeg(eye.lat, eye.lon, target.lat, target.lon),
		elevDeg: (Math.atan2(rise, g) * 180) / Math.PI,
	};
}

/** The angle an object of `sizeM` subtends at `rangeM`, in arcminutes. */
export function apparentArcmin(sizeM: number, rangeM: number): number {
	if (!(rangeM > 0)) return Infinity;
	return ((2 * Math.atan(sizeM / 2 / rangeM)) * 180 / Math.PI) * 60;
}

/** The full Moon's width, the one angular size everyone has a feel for. */
export const MOON_ARCMIN = 31;

/** A 7 m wingspan, the airframe's, when the model carries no loads to read it from. */
export const DEFAULT_SPAN_M = 7;

/** Is the sight line clear of terrain: true, false, or null when some terrain is unknown (never report that as clear).
 *  Sampled: 64 steps over 2 km is one per 31 m, enough for a ridge, not a tree. */
export function lineOfSight(eye: Point3, target: Point3, heightAt: HeightAt, steps = 64): boolean | null {
	const g = distanceM(eye.lat, eye.lon, target.lat, target.lon);
	let unknown = false;
	for (let i = 1; i < steps; i++) {
		const t = i / steps;
		// The first few metres are the ground the observer is standing on.
		if (t * g < 5) continue;
		const lat = eye.lat + (target.lat - eye.lat) * t;
		const lon = eye.lon + (target.lon - eye.lon) * t;
		const d = t * g;
		const ray = eye.alt + (target.alt - eye.alt) * t + (d * (g - d)) / (2 * R_EARTH_M);
		const h = heightAt(lat, lon);
		if (h === undefined) {
			unknown = true;
			continue;
		}
		if (h > ray) return false;
	}
	return unknown ? null : true;
}

export interface PathSample extends Point3 { seq: number }

/** The mission's legs and loiter circles as MSL points every `stepM`. RTL has no position, so its leg is not sampled. */
export function missionPath(items: MissionItem[], homeAltM: number, stepM = 40): PathSample[] {
	type Placed = MissionItem & { lat: number; lon: number };
	const pts = items.filter((it): it is Placed => it.kind !== "rtl" && Number.isFinite(it.lat)
		&& Number.isFinite(it.lon) && !(it.lat === 0 && it.lon === 0));
	const out: PathSample[] = [];
	const at = (it: MissionItem) => homeAltM + (Number.isFinite(it.alt) ? (it.alt as number) : 0);
	for (let i = 0; i < pts.length; i++) {
		const a = pts[i];
		out.push({ lat: a.lat, lon: a.lon, alt: at(a), seq: a.seq });
		const radius = a.kind.startsWith("loiter") ? Number(a.params?.radius ?? 0) || 80 : 0;
		if (radius > 0) {
			const n = Math.max(12, Math.ceil((2 * Math.PI * radius) / stepM));
			for (let k = 0; k < n; k++) {
				const th = (2 * Math.PI * k) / n;
				out.push({
					lat: a.lat + ((radius * Math.cos(th)) / R_EARTH_M) * (180 / Math.PI),
					lon: a.lon + ((radius * Math.sin(th)) / (R_EARTH_M * Math.cos((a.lat * Math.PI) / 180))) * (180 / Math.PI),
					alt: at(a), seq: a.seq,
				});
			}
		}
		const b = pts[i + 1];
		if (!b) continue;
		const d = distanceM(a.lat, a.lon, b.lat, b.lon);
		const n = Math.floor(d / stepM);
		for (let k = 1; k < n; k++) {
			const t = k / n;
			out.push({
				lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t,
				alt: at(a) + (at(b) - at(a)) * t, seq: b.seq,
			});
		}
	}
	return out;
}

export interface StationReport {
	maxRangeM: number;
	minElevDeg: number;
	/** The smallest the aircraft looks from here along the plan, arcmin. */
	minArcmin: number;
	/** Waypoint numbers on legs that go past the VLOS limit, or behind terrain. */
	beyondVlos: number[];
	blocked: number[];
	/** Share of the path checked whose terrain was not known. */
	unknownShare: number;
	samples: number;
}

export function stationReport(
	station: Station, groundM: number, path: PathSample[], vlosM: number, spanM: number, heightAt: HeightAt,
): StationReport {
	const eye: Point3 = { lat: station.lat, lon: station.lon, alt: groundM + station.eyeM };
	const beyond = new Set<number>();
	const blocked = new Set<number>();
	let maxRange = 0, minElev = Infinity, unknown = 0;
	for (const p of path) {
		const a = lookAngles(eye, p);
		maxRange = Math.max(maxRange, a.slantM);
		minElev = Math.min(minElev, a.elevDeg);
		if (a.groundM > vlosM) beyond.add(p.seq);
		const los = lineOfSight(eye, p, heightAt, 32);
		if (los === false) blocked.add(p.seq);
		else if (los === null) unknown++;
	}
	return {
		maxRangeM: maxRange,
		minElevDeg: path.length ? minElev : 0,
		minArcmin: path.length ? apparentArcmin(spanM, maxRange) : 0,
		beyondVlos: [...beyond].sort((x, y) => x - y),
		blocked: [...blocked].sort((x, y) => x - y),
		unknownShare: path.length ? unknown / path.length : 0,
		samples: path.length,
	};
}

/** Ground eye camera pitch, radians: the horizon stays in frame until the aircraft would leave the top margin,
 *  since aiming straight at an aircraft 35 degrees up showed empty sky. `centre` (binoculars) aims straight at it. */
// Measured off the flight page: the telemetry strip covers the bottom ~15 % and the heading tape the top ~10 %,
// so a horizon held 15 % up sat exactly under the strip and the aircraft under the tape.
export const HORIZON_FROM_BOTTOM = 0.25;
const TOP_MARGIN = 0.18;
export function eyePitchRad(elevRad: number, fovyRad: number, centre = false): number {
	if (centre) return elevRad;
	const horizonHeld = fovyRad * (0.5 - HORIZON_FROM_BOTTOM);   // pitch that puts the horizon there
	const keepsTarget = elevRad - fovyRad * (0.5 - TOP_MARGIN);   // least pitch with the target in frame
	return Math.max(Math.min(elevRad, horizonHeld), keepsTarget);
}

/** Vertical field of view at a magnification: 1 is the 60-degree naked-eye frame, 7 about 9.4 degrees. */
export const EYE_FOVY_DEG = 60;
export const EYE_MAX_ZOOM = 20;
export function zoomFovyRad(zoom: number): number {
	const z = Math.min(Math.max(zoom, 1), EYE_MAX_ZOOM);
	return 2 * Math.atan(Math.tan((EYE_FOVY_DEG * Math.PI) / 360) / z);
}

/** Where a person is looking: compass heading and pitch above the horizon, radians. */
export interface Head { heading: number; pitch: number }

/** Turn the head by a pixel drag: the scene moves with the pointer, one pixel per pixel's worth of angle; pitch stops short of vertical. */
export function dragHead(head: Head, dx: number, dy: number, fovyRad: number, heightPx: number): Head {
	const perPx = fovyRad / Math.max(heightPx, 1);
	const limit = Math.PI / 2 - 0.01;
	const heading = head.heading - dx * perPx;
	return {
		heading: ((heading % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI),
		pitch: Math.min(Math.max(head.pitch + dy * perPx, -limit), limit),
	};
}

/** Solar noon at a longitude, epoch ms: the ground view's sky when no sim clock drives it. */
export function solarNoonMs(lonDeg: number, day: Date = new Date()): number {
	return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12) - (lonDeg / 15) * 3_600_000;
}

/** "T+04:12", or "T+—" before the clock has started. */
export function tPlus(s: number | null | undefined): string {
	if (s === null || s === undefined || !Number.isFinite(s)) return "T+—";
	const sign = s < 0 ? "-" : "+";
	const a = Math.abs(Math.round(s));
	const p = (n: number) => String(n).padStart(2, "0");
	return `T${sign}${a >= 3600 ? `${Math.floor(a / 3600)}:` : ""}${p(Math.floor((a % 3600) / 60))}:${p(a % 60)}`;
}

/** "a 7 m aircraft looks like 2.1′, a fifteenth of the Moon". */
export function sizeWords(arcmin: number): string {
	if (!Number.isFinite(arcmin)) return "—";
	const moon = arcmin / MOON_ARCMIN;
	const rel = moon >= 1 ? `${moon.toFixed(1)}× the Moon` : `1/${Math.round(1 / moon)} of the Moon`;
	return `${arcmin < 10 ? arcmin.toFixed(1) : Math.round(arcmin)}′ (${rel})`;
}

// --- the session, as gs reports it -----------------------------------------------

export type FaultState = "pending" | "firing" | "active" | "cleared" | "failed" | "skipped";

export interface FaultEvent {
	faultId: string;
	state: FaultState;
	how?: string;
	firedAtS?: number | null;
	clearsAtS?: number;
	clearedAtS?: number | null;
	clearedHow?: string;
	modeAtFire?: string | null;
	fireText?: string;
	clearText?: string;
	verdict?: { state: "watching" | "pass" | "fail"; mode: string; withinS: number; responseS?: number; text?: string } | null;
}

export interface PracticeState {
	enabled: boolean;
	active: boolean;
	/** T+0 on gs's monotonic clock (frame.upMs), or null before the vehicle arms. */
	clockUpMs: number | null;
	events: FaultEvent[];
	modes: { atS: number | null; mode: string }[];
}

export function debriefMarkdown(plan: OpsPlan, s: PracticeState): string {
	const lines = [`# Practice debrief${plan.name ? `: ${plan.name}` : ""}`, ""];
	const byId = new Map(plan.faults.map((f) => [f.id, f]));
	lines.push("| Fault | Fired | Response | Notes |", "|---|---|---|---|");
	for (const e of s.events) {
		const f = byId.get(e.faultId);
		const name = f ? (f.label || FAULT_KINDS[f.kind].label) : e.faultId;
		const fired = e.state === "pending" || e.state === "skipped" ? e.state
			: e.state === "failed" ? "did not inject" : `${tPlus(e.firedAtS)} (${e.how ?? ""})`;
		const v = e.verdict;
		const resp = !v ? "—" : v.state === "pass" ? `✓ ${v.mode} in ${v.responseS}s`
			: v.state === "fail" ? `✗ ${v.text ?? ""}` : "watching";
		lines.push(`| ${name} | ${fired} | ${resp} | ${(e.state === "failed" ? e.fireText : f?.note) ?? ""} |`);
	}
	if (s.modes.length) {
		lines.push("", "Modes: " + s.modes.map((m) => `${tPlus(m.atS)} ${m.mode}`).join(" → "));
	}
	return lines.join("\n");
}

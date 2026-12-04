// The ops plan: who stands where on the day, the visual-line-of-sight limit they
// are held to, and the faults a practice session throws. The console authors it,
// gs holds the shared copy and hands it to every console (gs/practice.py is the
// authority on what a valid plan is; this mirrors its rules so the panel can say
// what is wrong while it is being written, not after Share).
//
// Also the geometry of "can they see it": from a person standing at a station,
// how far away the aircraft is, how high it is above their horizon, how big it
// looks, and whether a hill is in the way. Pure functions with the terrain
// passed in, so they test without Cesium and the layer and the panel cannot
// disagree.

import { R_EARTH_M, bearingDeg, distanceM } from "@/lib/flightGeometry";
import type { MissionItem } from "@/types/app";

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

export type FaultKind =
	| "gust" | "cloud" | "cell_sag" | "rail_fault" | "gps_loss" | "airspeed_fail" | "link_loss";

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

export const EMPTY_PLAN: OpsPlan = { version: 1, name: "", vlosM: 1000, stations: [], faults: [] };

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

/** Where a fault goes, and what has to be true for it to happen at all. */
export interface FaultKindSpec {
	label: string;
	route: "sim" | "mav" | "gs";
	needs: string;
	params: FaultParamSpec[];
}

const dur = (d: number, min = 0): FaultParamSpec =>
	({ key: "durationS", label: "lasts", unit: "s (0 = until cleared)", default: d, min, max: 7200, step: 5 });

// Mirrors FAULT_KINDS in gs/practice.py, which is the one that is enforced.
export const FAULT_KINDS: Record<FaultKind, FaultKindSpec> = {
	gust: {
		label: "Wind gust", route: "sim",
		needs: "the sim run started through AircraftSim's API (make dev)",
		params: [
			{ key: "speedMps", label: "speed", unit: "m/s", default: 6, min: 0.1, max: 30, step: 0.5 },
			{ key: "fromDeg", label: "from", unit: "° (where it blows from)", default: 270, min: 0, max: 360, step: 5 },
			{ key: "rampS", label: "ramps in over", unit: "s", default: 8, min: 0, max: 120, step: 1 },
			{ key: "holdS", label: "holds for", unit: "s", default: 30, min: 1, max: 3600, step: 5 },
		],
	},
	cloud: {
		label: "Cloud (solar drops)", route: "sim",
		needs: "the sim run started through AircraftSim's API (make dev)",
		params: [
			{ key: "irradianceWm2", label: "irradiance", unit: "W/m²", default: 150, min: 0, max: 1400, step: 10 },
			dur(120),
		],
	},
	cell_sag: {
		label: "Battery cell sag", route: "sim",
		needs: "the sim run started through AircraftSim's API, with its battery model",
		params: [
			{ key: "cell", label: "cell", unit: "#", default: 0, min: 0, max: 31, step: 1 },
			{ key: "dropV", label: "drops by", unit: "V", default: 0.4, min: 0.01, max: 2, step: 0.05 },
			dur(60),
		],
	},
	rail_fault: {
		label: "Power rail fault", route: "sim",
		needs: "the firmware_itl rig (a simulated PowerBoard)",
		params: [dur(0)],
	},
	gps_loss: {
		label: "GPS loss", route: "mav",
		needs: "SYS_FAILURE_EN = 1 on PX4, or it refuses",
		params: [dur(30)],
	},
	airspeed_fail: {
		label: "Airspeed sensor failure", route: "mav",
		needs: "SYS_FAILURE_EN = 1 on PX4, or it refuses",
		params: [dur(60)],
	},
	link_loss: {
		label: "Telemetry link loss", route: "gs",
		needs: "nothing: gs itself goes silent. NAV_DLL_ACT decides what PX4 does",
		params: [{ ...dur(20, 1), unit: "s" }],
	},
};

/** A fault of `kind` with every parameter at its default. */
export function newFault(kind: FaultKind, id: string): PlannedFault {
	const params: Record<string, number | string> = {};
	for (const p of FAULT_KINDS[kind].params) params[p.key] = p.default;
	if (kind === "rail_fault") params.rail = "BATT1";
	return { id, kind, label: "", trigger: { at: "manual" }, params, expect: null, note: "" };
}

/** What is wrong with a plan gs would refuse, or null. Says the first problem,
 *  by name, the way gs does. */
export function planProblem(plan: OpsPlan): string | null {
	if (!(plan.vlosM >= 50 && plan.vlosM <= 10000)) return "the VLOS limit must be 50..10000 m";
	const ids = new Set<string>();
	for (const s of plan.stations) {
		if (ids.has(s.id)) return `id ${s.id} is used twice`;
		ids.add(s.id);
		if (!(s.eyeM >= 0 && s.eyeM <= 30)) return `${s.name || ROLES[s.role].short}: eye height must be 0..30 m`;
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
		if (f.expect && !(f.expect.withinS >= 1 && f.expect.withinS <= 600)) {
			return `${name}: the response window must be 1..600 s`;
		}
	}
	return null;
}

/** Equal on everything gs holds, so "shared" means the same plan, not the same
 *  object. Order matters: it is the order the panel lists them in. */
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

/** A plan read from a file, or why it is not one. Fills what an older file lacks,
 *  and refuses what gs would, so opening a file cannot produce a plan that then
 *  will not share. */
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
		.map((s) => ({ ...s, name: s.name ?? "", eyeM: Number.isFinite(s.eyeM) ? s.eyeM : 1.7 }));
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

/** Terrain height MSL at a point, or undefined where it is not known (Cesium's
 *  globe.getHeight: tiles not loaded yet, or no terrain on an offline hub). */
export type HeightAt = (lat: number, lon: number) => number | undefined;

export interface LookAngles {
	groundM: number;
	slantM: number;
	bearingDeg: number;
	/** Above the observer's horizontal, degrees. */
	elevDeg: number;
}

/** From an eye to a target. Includes the earth's curvature in the elevation
 *  (the target drops by d²/2R below the eye's horizontal), which is 0.3 m at
 *  2 km -- small, but it is free and the sign is easy to get wrong later. */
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

/** The full Moon is about 31 arcminutes across: the one angular size everyone
 *  has a feel for. */
export const MOON_ARCMIN = 31;

/** A 7 m wingspan, the airframe's, when the model carries no loads to read it from. */
export const DEFAULT_SPAN_M = 7;

/**
 * Is the line from eye to target clear of terrain?
 *
 * `true` clear, `false` blocked, `null` when some terrain along it is not known
 * -- which must not be reported as clear: "nothing in the way that I know of" on
 * a hub with no terrain tiles is every hill.
 *
 * Samples the ray rather than marching tiles; at the default 64 steps over 2 km
 * that is one sample per 31 m, enough for a ridge, not for a single tree (and
 * the terrain model has no trees either).
 */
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
		// The ray's height above sea level here, with the earth curving away
		// beneath it (equivalently: terrain rising toward a straight ray).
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

/**
 * Where the mission will take the aircraft, as points every `stepM`: the legs
 * between positioned items and the circle of every loiter. Heights are MSL
 * (`home` + the item's above-home alt), which is what an observer's eye is in.
 *
 * RTL has no position of its own, so its leg back is not sampled; the circle
 * around home that a return ends in is the launch area, which every station is
 * near by construction.
 */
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

/** How a station sees the whole planned flight. */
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

/**
 * How far up to point the ground eye camera, radians, to show an aircraft
 * `elevRad` above the horizon with a vertical field of view `fovyRad`.
 *
 * Aiming straight at it is wrong for a person on the ground: with the aircraft
 * 35 degrees up, the horizon falls below the frame and the view is an empty sky
 * with a speck in it -- which is what the first version showed, and read as
 * broken. Someone looking up still has the field in the bottom of their
 * vision. So the horizon is held HORIZON_FROM_BOTTOM up from the bottom edge
 * while the aircraft still fits under the top margin; only an aircraft higher
 * than that tips the view up after it. Binoculars are aimed at the target, so
 * `centre` aims straight at it.
 */
// Measured off the flight page, not chosen: the telemetry strip covers the
// bottom ~15 % of the screen and the heading tape the top ~10 %, so a horizon
// held 15 % up sat exactly under the strip and the aircraft under the tape.
export const HORIZON_FROM_BOTTOM = 0.25;
const TOP_MARGIN = 0.18;
export function eyePitchRad(elevRad: number, fovyRad: number, centre = false): number {
	if (centre) return elevRad;
	const horizonHeld = fovyRad * (0.5 - HORIZON_FROM_BOTTOM);   // pitch that puts the horizon there
	const keepsTarget = elevRad - fovyRad * (0.5 - TOP_MARGIN);   // least pitch with the target in frame
	return Math.max(Math.min(elevRad, horizonHeld), keepsTarget);
}

/** The ground view's vertical field of view at a magnification: 1 is the
 *  60-degree-tall naked-eye frame, 7 a 7x field glass (about 9.4 degrees). */
export const EYE_FOVY_DEG = 60;
export const EYE_MAX_ZOOM = 20;
export function zoomFovyRad(zoom: number): number {
	const z = Math.min(Math.max(zoom, 1), EYE_MAX_ZOOM);
	return 2 * Math.atan(Math.tan((EYE_FOVY_DEG * Math.PI) / 360) / z);
}

/** Where a person standing still is looking: compass heading and pitch above
 *  the horizon, radians. */
export interface Head { heading: number; pitch: number }

/**
 * Turn the head by a drag of (dx, dy) pixels on a frame `heightPx` tall
 * showing `fovyRad`. The scene moves with the pointer, as in a street-level
 * map: drag right to look left, drag down to look up. One pixel turns the
 * head by one pixel's worth of angle, so at 7x a drag is 7x finer. Pitch stops
 * just short of straight up and down, where the heading stops meaning anything.
 */
export function dragHead(head: Head, dx: number, dy: number, fovyRad: number, heightPx: number): Head {
	const perPx = fovyRad / Math.max(heightPx, 1);
	const limit = Math.PI / 2 - 0.01;
	const heading = head.heading - dx * perPx;
	return {
		heading: ((heading % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI),
		pitch: Math.min(Math.max(head.pitch + dy * perPx, -limit), limit),
	};
}

/** Solar noon at a longitude on the given day, as epoch ms: when no sim clock
 *  is driving the sky, the ground view is shown at midday so there is a sky to
 *  see the aircraft against. */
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

/** The debrief as Markdown, for pasting into the team's channel. */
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

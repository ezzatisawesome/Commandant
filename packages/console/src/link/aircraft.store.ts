import { atom } from "nanostores";
import { Cartesian3 } from "cesium";
import type { Entity } from "cesium";

import type { TelemetryFrame } from "@/types/app";
import { isNum } from "@/scene/flightGeometry";

// Latest telemetry frame, at the full link rate (25 Hz); Cesium reads it.
export const $aircraftStore = atom<TelemetryFrame | null>(null);

// The same frame at 10 Hz for React subscribers: re-rendering a React tree
// 25 times a second competes with Cesium for the main thread.
const HUD_INTERVAL_MS = 100;
export const $hudFrame = atom<TelemetryFrame | null>(null);
let lastHudAt = 0;

/** The clock to difference for rate decisions: gs's monotonic uptime when the
 *  daemon provides it, else the wall-clock `t` it has always sent. */
function frameClock(frame: TelemetryFrame): number {
	return isNum(frame.upMs) ? frame.upMs! : frame.t;
}

// Every wire `null` becomes `undefined`: the UI sees "present" or "absent".
export function sanitizeFrame<T extends object>(frame: T): T {
	const out = frame as Record<string, unknown>;
	for (const k in out) {
		if (out[k] === null) out[k] = undefined;
	}
	return frame;
}

// The Cesium model entity, published by Aircraft.tsx for the camera to track.
export const $aircraftEntityStore = atom<Entity | null>(null);

// --- segmented trail ---------------------------------------------------------
// MEASURED: a Cesium polyline whose `positions` reference changes re-uploads the
// WHOLE vertex buffer: 6.3 changes/s against a 3000-point trail is 17,500
// points/s (~420 KB/s), 63 million points an hour, per trail. So a trail is
// FROZEN CHUNKS, uploaded once each, plus one short active tail (~11x less).
const TRAIL_CHUNK = 250;
const TRAIL_MAX_CHUNKS = 12;        // 12 x 250 = 3000 points, as before

const TRAIL_MAX = 3000;
// A step beyond this (m) is a glitch frame or a new run, not flight: chording to
// it draws a stray line across the map.
const TRAIL_JUMP_M = 2000;
export const $trailStore = atom<Cartesian3[]>([]);

/** A path stored as frozen chunks plus one short active tail. */
export interface SegmentedTrail {
	/** Closed segments; each inner array's reference never changes again. */
	chunks: ReturnType<typeof atom<Cartesian3[][]>>;
	/** The active segment, the only thing ever re-uploaded. */
	tail: ReturnType<typeof atom<Cartesian3[]>>;
	append(point: Cartesian3): void;
	clear(): void;
	/** Every point, oldest first. For tests; the renderer does NOT use this. */
	all(): Cartesian3[];
}

function createSegmentedTrail(): SegmentedTrail {
	const chunks = atom<Cartesian3[][]>([]);
	const tail = atom<Cartesian3[]>([]);
	return {
		chunks,
		tail,
		append(point) {
			const t = tail.get();
			if (t.length >= TRAIL_CHUNK) {
				// Freeze the tail as a chunk, then start the next one at its last
				// point so the drawn segments join with no gap.
				const next = [...chunks.get(), t];
				chunks.set(next.length > TRAIL_MAX_CHUNKS
					? next.slice(next.length - TRAIL_MAX_CHUNKS) : next);
				tail.set([t[t.length - 1], point]);
				return;
			}
			tail.set([...t, point]);
		},
		clear() {
			if (chunks.get().length) chunks.set([]);
			if (tail.get().length) tail.set([]);
		},
		all() {
			const out: Cartesian3[] = [];
			for (const c of chunks.get()) out.push(...c);
			out.push(...tail.get());
			return out;
		},
	};
}

/** The flown path (cyan) and the commanded setpoint path (orange). */
export const flownTrail = createSegmentedTrail();
export const targetTrail = createSegmentedTrail();

export const $trailChunks = flownTrail.chunks;
export const $trailTail = flownTrail.tail;
export const $targetChunks = targetTrail.chunks;
export const $targetTail = targetTrail.tail;

function clearSegmented(): void {
	flownTrail.clear();
	targetTrail.clear();
}

export function trailAllPoints(): Cartesian3[] {
	return flownTrail.all();
}

// The autopilot's commanded setpoint path (POSITION_TARGET_GLOBAL_INT), drawn
// against the flown one: a loiter that closes in one and not the other says
// whether tracking or the loiter centre is at fault.
export const $targetTrailStore = atom<Cartesian3[]>([]);

// Recent frames for the sparklines, downsampled in time.
const HISTORY_INTERVAL_MS = 250; // 4 Hz
const HISTORY_MAX = 480; // ~2 minutes
export const $historyStore = atom<TelemetryFrame[]>([]);

// The link state of the last frame: a rising edge is a new run, which starts
// with a clean trail and history instead of chording back to the last one.
let wasConnected = false;

/** Break the paths and the sparkline history: the next connected frame starts
 *  a fresh run. A console<->gs SOCKET drop sends no `connected:false` frame to
 *  trip the edge above, so the path was drawn straight across the outage. */
export function markLinkDiscontinuity(): void {
	wasConnected = false;
}

/** Set only if it would change anything: a fresh `[]` on an empty store still
 *  notifies every subscriber and re-uploads an empty vertex buffer. */
function clearIfNeeded<T>(store: { get(): T[]; set(v: T[]): void }) {
	if (store.get().length !== 0) store.set([]);
}

export function pushFrame(frame: TelemetryFrame) {
	sanitizeFrame(frame);
	if (frame.connected && !wasConnected) {
		clearIfNeeded($trailStore);
		clearIfNeeded($historyStore);
		clearIfNeeded($targetTrailStore);
		clearSegmented();
	}
	wasConnected = frame.connected;

	$aircraftStore.set(frame);
	// Throttle on gs's MONOTONE clock: `t` steps when NTP lands on the hub (a Pi
	// with no RTC) and the HUD stopped updating until it caught up. Any backward
	// move shows the frame now: a stalled HUD is never the safer failure.
	const clock = frameClock(frame);
	if (clock - lastHudAt >= HUD_INTERVAL_MS || clock < lastHudAt || !frame.connected) {
		lastHudAt = clock;
		$hudFrame.set(frame);
	}

	// The downsampled history, on the same monotone clock.
	const hist = $historyStore.get();
	const lastSample = hist[hist.length - 1];
	const lastClock = lastSample ? frameClock(lastSample) : 0;
	if (!lastSample || clock - lastClock >= HISTORY_INTERVAL_MS || clock < lastClock) {
		const next = hist.length >= HISTORY_MAX ? hist.slice(hist.length - HISTORY_MAX + 1) : hist.slice();
		next.push(frame);
		$historyStore.set(next);
	}

	// No valid fix (or the null-island sentinel): no point, so the polyline does
	// not shoot a chord off to (0,0).
	if (!hasFix(frame.lat, frame.lon) || !isNum(frame.alt)) {
		return;
	}

	const point = Cartesian3.fromDegrees(frame.lon!, frame.lat!, frame.alt);
	const before = $trailStore.get();
	const after = appendTrail(before, point);
	if (after !== before) {
		// The segmented copy sees only the points appendTrail accepted.
		$trailStore.set(after);
		flownTrail.append(point);
	}

	// The setpoint is drawn at the aircraft's altitude so the two paths are
	// coplanar; its own altitude frame is unreliable.
	if (!hasFix(frame.targetLat, frame.targetLon)) {
		return;
	}
	const target = Cartesian3.fromDegrees(frame.targetLon!, frame.targetLat!, frame.alt);
	const tBefore = $targetTrailStore.get();
	const tAfter = appendTrail(tBefore, target);
	if (tAfter !== tBefore) {
		$targetTrailStore.set(tAfter);
		targetTrail.append(target);
	}
}

// A usable horizontal fix: finite, and not the null-island (0,0) sentinel.
export function hasFix(lat?: number, lon?: number): boolean {
	return (
		lat !== undefined && lon !== undefined &&
		Number.isFinite(lat) && Number.isFinite(lon) &&
		(Math.abs(lat) > 1e-4 || Math.abs(lon) > 1e-4)
	);
}

// Minimum spacing between trail points: at 25 Hz and 15 m/s every frame is
// 0.6 m, which burned the 3000-point cap in 2 minutes.
const TRAIL_MIN_STEP_M = 2;

// Append to a bounded trail, DROPPING a glitch point instead of chording to it.
export function appendTrail(trail: Cartesian3[], point: Cartesian3): Cartesian3[] {
	const last = trail[trail.length - 1];
	if (last) {
		const d = Cartesian3.distance(last, point);
		if (d > TRAIL_JUMP_M) return trail; // outlier — ignore it, keep the existing path intact
		if (d < TRAIL_MIN_STEP_M) return trail; // hasn't moved enough to be worth a vertex
	}
	const next = trail.length >= TRAIL_MAX ? trail.slice(trail.length - TRAIL_MAX + 1) : trail.slice();
	next.push(point);
	return next;
}

export function clearTrail() {
	$trailStore.set([]);
	$targetTrailStore.set([]);
	clearSegmented();
}

/** Forget the run: both paths and the sparkline history. A new run (the
 *  vehicle rebooted) starts from nothing rather than joining on to the last. */
export function clearRun() {
	clearTrail();
	clearIfNeeded($historyStore);
}

/** gs's `history` message: the run so far, sent to a console as it connects. */
export interface HistoryMessage {
	/** Flown path, [lat, lon, alt] oldest first, already thinned like appendTrail. */
	track: [number, number, number][];
	/** Commanded path, same form, at the aircraft's altitude. */
	target: [number, number, number][];
	/** Recent frames, one per HISTORY_INTERVAL_MS, oldest first. */
	frames: TelemetryFrame[];
}

/** Rebuild the trails and history from gs's copy of the run, replacing what is
 *  on screen, so a reloaded or late page shows where the aircraft has been. */
export function loadHistory(h: HistoryMessage) {
	clearRun();
	const load = (rows: [number, number, number][], store: typeof $trailStore, seg: SegmentedTrail) => {
		const pts = (rows ?? []).map(([lat, lon, alt]) => Cartesian3.fromDegrees(lon, lat, alt));
		if (!pts.length) return;
		store.set(pts.slice(-TRAIL_MAX));
		for (const p of pts.slice(-TRAIL_MAX)) seg.append(p);
	};
	load(h.track, $trailStore, flownTrail);
	load(h.target, $targetTrailStore, targetTrail);
	const frames = (h.frames ?? []).map((f) => sanitizeFrame(f)).slice(-HISTORY_MAX);
	if (frames.length) $historyStore.set(frames);
	// The live frames that follow continue this run, not a new one.
	if (h.track?.length || frames.length) wasConnected = true;
}

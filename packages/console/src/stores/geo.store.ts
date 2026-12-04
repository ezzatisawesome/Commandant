import { atom } from "nanostores";

import type { FenceItem, FenceKind, RallyItem } from "@/types/app";
import { $missionEdit } from "@/stores/mission.store";
import { $opsEdit } from "@/stores/ops.store";

// Geofence and rally authoring, mirroring mission.store: $fenceItems / $rallyItems are the EDITABLE drafts, pushed and pulled over the mission handshake by mission_type.
export const $fenceItems = atom<FenceItem[]>([]);

/** The fence the VEHICLE is enforcing (`null` = unknown). The BREACHED readout must use this: against the draft it went GREEN when the draft was dragged outward while PX4 enforced the small one. */
export const $vehicleFence = atom<FenceItem[] | null>(null);

/** Does the draft still describe the enforced fence? `false` when unknown; compared on the fields that decide where the boundary is. */
export function fenceMatchesVehicle(
	draft: FenceItem[] = $fenceItems.get(),
	vehicle: FenceItem[] | null = $vehicleFence.get(),
): boolean {
	if (vehicle === null) return false;
	if (draft.length !== vehicle.length) return false;
	return draft.every((d, i) => {
		const v = vehicle[i];
		return d.kind === v.kind
			&& Math.abs(d.lat - v.lat) < 1e-7
			&& Math.abs(d.lon - v.lon) < 1e-7
			&& Math.abs((d.params?.radius ?? 0) - (v.params?.radius ?? 0)) < 0.5;
	});
}

/** Record the fence the vehicle is enforcing: a readback, or an accepted push. */
export function setVehicleFence(items: FenceItem[] | null) {
	$vehicleFence.set(items === null ? null : items.map((it) => ({ ...it })));
}
export const $rallyItems = atom<RallyItem[]>([]);

// Geo authoring mode, separate from mission edit so the two do not fight over clicks.
export const $geoEdit = atom<boolean>(false);

/** Turn on exactly one globe-placing mode, or none: with mission and geo edit both on, ONE click added a waypoint AND a fence vertex (found by a browser end-to-end test). */
export function setPlacingTarget(target: "mission" | "fence" | "ops" | null) {
	$missionEdit.set(target === "mission");
	$geoEdit.set(target === "fence");
	// Ops stations are the third thing a globe click can place (OpsLayer).
	$opsEdit.set(target === "ops");
}
export const $geoPlaceKind = atom<FenceKind | "rally">("fence_inclusion");

const POLYGON_KINDS: FenceKind[] = ["fence_inclusion", "fence_exclusion"];
/** Two points bound no area. Mirrors FENCE_POLYGON_MIN_VERTICES in gs. */
export const FENCE_POLYGON_MIN_VERTICES = 3;
const CIRCLE_KINDS: FenceKind[] = ["fence_circle_inclusion", "fence_circle_exclusion"];

export function isPolygonKind(kind: FenceKind): boolean {
	return POLYGON_KINDS.includes(kind);
}
export function isCircleKind(kind: FenceKind): boolean {
	return CIRCLE_KINDS.includes(kind);
}

function reseq<T extends { seq: number }>(items: T[]): T[] {
	return items.map((it, i) => ({ ...it, seq: i }));
}

// --- fence ------------------------------------------------------------------
export function setFenceItems(items: FenceItem[]) {
	$fenceItems.set(reseq(items));
}
export function addFencePoint(kind: FenceKind, lat: number, lon: number) {
	const items = $fenceItems.get();
	// Circles default to a 100 m radius; polygon vertices carry no param until push.
	const params = isCircleKind(kind) ? { radius: 100 } : undefined;
	$fenceItems.set(reseq([...items, { seq: items.length, kind, lat, lon, params }]));
}
export function updateFenceItem(seq: number, patch: Partial<FenceItem>) {
	$fenceItems.set($fenceItems.get().map((it) => (it.seq === seq ? { ...it, ...patch } : it)));
}
export function moveFencePoint(seq: number, lat: number, lon: number) {
	updateFenceItem(seq, { lat, lon });
}
export function removeFenceItem(seq: number) {
	setFenceItems($fenceItems.get().filter((it) => it.seq !== seq));
}

/** Insert a vertex right after `seq`, inheriting its kind: appending lands at the END of the run, leaving a spur; inserting keeps winding order so the grabbed edge bends. */
export function insertFencePointAfter(seq: number, lat: number, lon: number) {
	const items = $fenceItems.get();
	const i = items.findIndex((it) => it.seq === seq);
	if (i < 0) return;
	const kind = items[i].kind;
	// Only polygon runs have edges to subdivide; a circle has no vertex order.
	if (!isPolygonKind(kind)) return;
	const next = [...items];
	next.splice(i + 1, 0, { seq: seq + 1, kind, lat, lon });
	setFenceItems(next);
}
export function clearFence() {
	$fenceItems.set([]);
}

// Stamp each polygon vertex with its run's vertexCount at push time (MAVLink fence convention: param1 = vertices in that polygon).
export function fenceItemsForPush(): FenceItem[] {
	const items = $fenceItems.get();
	const out: FenceItem[] = items.map((it) => ({ ...it, params: { ...it.params } }));
	let i = 0;
	while (i < out.length) {
		const it = out[i];
		if (isPolygonKind(it.kind)) {
			let j = i;
			while (j < out.length && out[j].kind === it.kind) j++;
			const count = j - i;
			for (let k = i; k < j; k++) out[k].params = { ...out[k].params, vertexCount: count };
			i = j;
		} else {
			i++;
		}
	}
	return out;
}

/** Why this fence cannot be uploaded, or null. A mirror of the rule gs enforces, applied while authoring; gs stays the authority. */
export function fenceGeometryProblem(items: FenceItem[] = $fenceItems.get()): string | null {
	let i = 0;
	while (i < items.length) {
		const kind = items[i].kind;
		if (isPolygonKind(kind)) {
			let j = i;
			while (j < items.length && items[j].kind === kind) j++;
			const count = j - i;
			if (count < FENCE_POLYGON_MIN_VERTICES) {
				const what = kind === "fence_exclusion" ? "exclusion" : "inclusion";
				return `the ${what} polygon at #${items[i].seq} has ${count} `
					+ `vertex${count === 1 ? "" : "es"} — a polygon needs ${FENCE_POLYGON_MIN_VERTICES}`;
			}
			i = j;
			continue;
		}
		if (isCircleKind(kind)) {
			const r = items[i].params?.radius ?? 0;
			if (!(r > 0)) return `the circle at #${items[i].seq} has no radius`;
		}
		i++;
	}
	return null;
}

// --- rally ------------------------------------------------------------------
export function setRallyItems(items: RallyItem[]) {
	$rallyItems.set(reseq(items));
}
export function addRallyPoint(lat: number, lon: number, alt: number) {
	const items = $rallyItems.get();
	$rallyItems.set(reseq([...items, { seq: items.length, kind: "rally", lat, lon, alt }]));
}
export function updateRallyItem(seq: number, patch: Partial<RallyItem>) {
	$rallyItems.set($rallyItems.get().map((it) => (it.seq === seq ? { ...it, ...patch } : it)));
}
export function moveRallyPoint(seq: number, lat: number, lon: number) {
	updateRallyItem(seq, { lat, lon });
}
export function removeRallyItem(seq: number) {
	setRallyItems($rallyItems.get().filter((it) => it.seq !== seq));
}
export function clearRally() {
	$rallyItems.set([]);
}

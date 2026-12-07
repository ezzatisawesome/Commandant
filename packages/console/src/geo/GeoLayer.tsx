"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";
import {
	Cartesian2,
	Cartesian3,
	Cartographic,
	CallbackProperty,
	CallbackPositionProperty,
	Color,
	Ellipsoid,
	EllipsoidGeodesic,
	Entity,
	LabelStyle,
	Math as CesiumMath,
	PolygonHierarchy,
	SceneTransforms,
	ScreenSpaceEventHandler,
	ScreenSpaceEventType,
	VerticalOrigin,
} from "cesium";

import { $viewerStore } from "@/scene/cesium.store";
import { IS_VIEW } from "@/shell/envs";
import { $aircraftEntityStore, $aircraftStore } from "@/link/aircraft.store";
import { $cameraMode, $showFence } from "@/scene/viewControls.store";
import { FenceMaterialProperty } from "@/geo/fenceMaterial";
import { endHandleDrag, setHandleDrag } from "@/mission/drag.store";
import { openRadiusEntry } from "@/mission/radiusEntry.store";
import { enuBearing, enuOffset } from "@/scene/enu";
import {
	$fenceItems,
	$rallyItems,
	$geoEdit,
	$geoPlaceKind,
	addFencePoint,
	addRallyPoint,
	insertFencePointAfter,
	isCircleKind,
	isPolygonKind,
	moveFencePoint,
	moveRallyPoint,
	updateFenceItem,
	updateRallyItem,
} from "@/geo/geo.store";
import { ALT_SAMPLE_M, altDeltaFromDrag, clampAlt, clampRadius, snap } from "@/mission/grabbers";
import { authoringAltM, drawHeightM, homeAltM } from "@/scene/altFrames";
import { firstTaggedId, tagSeq } from "@/scene/pickTag";
import { ALT_HANDLE_OFFSET_PX, ALT_HANDLE_PX, ALT_HANDLE_RALLY } from "@/mission/altHandle";
import type { FenceItem } from "@/types/app";

// Inclusion = green (fly inside), exclusion = red (keep out). Rally = cyan.
const INCLUSION = Color.LIME;
const EXCLUSION = Color.RED;

function fenceColor(kind: FenceItem["kind"]): Color {
	return kind.includes("exclusion") ? EXCLUSION : INCLUSION;
}

// Geofence and rally authoring and rendering on the globe, mirroring MissionLayer.
// A fence has no altitude on the MAVLink wire (PX4 fences are lateral), so the wall stands from the terrain to a height just above the aircraft.
const FENCE_BASE_M = 0;
// 300 m with 150 m of headroom over a 120 m loiter filled the sky from inside the field.
const FENCE_MIN_TOP_M = 120;
const FENCE_HEADROOM_M = 40;

function fenceCeilingM(): number {
	const alt = $aircraftStore.get()?.alt;
	return typeof alt === "number" && Number.isFinite(alt)
		? Math.max(FENCE_MIN_TOP_M, alt + FENCE_HEADROOM_M)
		: FENCE_MIN_TOP_M;
}

// The ceiling in steps, so a static wall is rebuilt when the aircraft climbs past its top, not on every metre.
const FENCE_CEILING_STEP_M = 50;
function fenceCeilingStepM(): number {
	return Math.ceil(fenceCeilingM() / FENCE_CEILING_STEP_M) * FENCE_CEILING_STEP_M;
}

// Spacing of the wall's points along the ground (see the wall's positions).
const FENCE_SAMPLE_M = 10;

/** The closed ring through `pts`, a point every `stepM` and the first repeated at the end; ECEF chords sag only millimetres over these distances. */
function resampleRing(pts: Cartesian3[], stepM: number): Cartesian3[] {
	const out: Cartesian3[] = [];
	for (let k = 0; k < pts.length; k++) {
		const a = pts[k];
		const b = pts[(k + 1) % pts.length];
		const n = Math.max(1, Math.ceil(Cartesian3.distance(a, b) / stepM));
		for (let s = 0; s < n; s++) out.push(Cartesian3.lerp(a, b, s / n, new Cartesian3()));
	}
	if (out.length) out.push(Cartesian3.clone(out[0]));
	return out;
}

function ringPerimeterM(pts: Cartesian3[]): number {
	let m = 0;
	for (let k = 0; k < pts.length; k++) m += Cartesian3.distance(pts[k], pts[(k + 1) % pts.length]);
	return m;
}

export default function GeoLayer() {
	const $viewer = useStore($viewerStore);

	useEffect(() => {
		if (!$viewer) return;
		// Grabbers show only in geo-edit mode and never in the read-only build.
		const editing = () => !IS_VIEW && $geoEdit.get();

		// Entities are rebuilt only on a STRUCTURAL change; positions and radii are read live through callback properties.
		// Where on its rim a circle fence's radius grabber rides, radians CCW from east: it follows the pointer while dragged.
		const rimBearing = new Map<number, number>();
		const bearingOf = (seq: number) => rimBearing.get(seq) ?? 0;
		const centreOf = (seq: number): Cartesian3 | undefined => {
			const cur = $fenceItems.get().find((x) => x.seq === seq);
			return cur ? Cartesian3.fromDegrees(cur.lon, cur.lat, FENCE_BASE_M) : undefined;
		};
		const rimOf = (seq: number, metres: number): Cartesian3 | undefined => {
			const centre = centreOf(seq);
			if (!centre) return undefined;
			const b = bearingOf(seq);
			return enuOffset(centre, metres * Math.cos(b), metres * Math.sin(b), 0);
		};

		let ents: Entity[] = [];
		let structure = "";
		const rebuild = () => {
			const sig = $fenceItems.get().map((it) => `${it.seq}:${it.kind}`).join(",")
				+ "|" + $rallyItems.get().map((it) => it.seq).join(",")
				// Edit mode and fence visibility are structural: they add or remove entities.
				+ `|${editing() ? 1 : 0}|${$showFence.get() ? 1 : 0}`
				// A static wall is drawn to the ceiling it was built with.
				+ `|${fenceCeilingStepM()}`;
			if (sig === structure) return;
			structure = sig;
			ents.forEach((e) => $viewer.entities.remove(e));
			ents = [];
			// A hidden fence draws nothing, except while editing it.
			const fence = $showFence.get() || editing() ? $fenceItems.get() : [];
			// Live polygon vertices for the run [i, j) of the same kind.
			const ringPoints = (kind: FenceItem["kind"], i: number, j: number) => {
				const cur = $fenceItems.get();
				const pts: Cartesian3[] = [];
				for (let k = i; k < j && k < cur.length; k++) {
					const g = cur[k];
					if (g.kind !== kind) break;
					pts.push(Cartesian3.fromDegrees(g.lon, g.lat, 0));
				}
				return pts;
			};
			const polyPositions = (kind: FenceItem["kind"], i: number, j: number) => () => {
				const pts = ringPoints(kind, i, j);
				return pts.length >= 3 ? new PolygonHierarchy(pts) : undefined;
			};

			// Polygons: each contiguous run of the same polygon kind is one polygon.
			let i = 0;
			while (i < fence.length) {
				const it = fence[i];
				if (isPolygonKind(it.kind)) {
					let j = i;
					while (j < fence.length && fence[j].kind === it.kind) j++;
					const group = fence.slice(i, j);
					// The run's bounds, fixed now: the callbacks run every frame after the loop has moved `i` on, and reading `i`/`j` there gave an empty slice and no wall.
					const i0 = i, j0 = j;
					if (group.length >= 3) {
						const col = fenceColor(it.kind);
						const exclusion = it.kind.includes("exclusion");
						// Static unless editing: a CallbackProperty geometry is rebuilt every frame, so an untouched fence was re-tessellated 60 times a second.
						const live = editing();
						const prop = <T,>(f: () => T): T | CallbackProperty =>
							live ? new CallbackProperty(f, false) : f();
						const corners = () => ringPoints(it.kind, i0, j0);
						const dense = () => resampleRing(corners(), FENCE_SAMPLE_M);
						// A fence is a VOLUME, so it is drawn as a wall on the terrain: a ground outline is invisible at a shallow camera angle.
						ents.push($viewer.entities.add({
							wall: {
								// Evenly spaced points, not the corners: Cesium spreads a wall's texture by vertex, so a 300 m edge and a 5 m one got the same share.
								positions: prop(() => (corners().length >= 3 ? dense() : undefined)) as never,
								minimumHeights: prop(() => new Array(dense().length).fill(FENCE_BASE_M)) as never,
								maximumHeights: prop(() => new Array(dense().length).fill(fenceCeilingStepM())) as never,
								// Chain-link mesh with a cutaway toward the followed aircraft (lib/fenceMaterial); exclusion cells are less open.
								material: new FenceMaterialProperty({
									color: col,
									cellAlpha: exclusion ? 0.12 : 0.04,
									perimeterM: () => ringPerimeterM(corners()),
									heightM: () => fenceCeilingStepM() - FENCE_BASE_M,
									aircraft: (time) => {
										if ($cameraMode.get() === "free") return undefined;
										return $aircraftEntityStore.get()?.position?.getValue(time);
									},
									viewMatrix: () => $viewer.camera.viewMatrix,
								}),
								// No outline: it draws a vertical line at every sample point, uncut by the cutaway.
								outline: false,
							},
						}));
						// Ground line where the wall meets the terrain; the top rail is drawn by the wall's material so the cutaway removes it too.
						ents.push($viewer.entities.add({
							polyline: {
								positions: prop(() => {
									const pts = corners();
									if (pts.length < 3) return undefined;
									return [...pts, pts[0]];
								}) as never,
								width: 4,
								clampToGround: true,
								material: col.withAlpha(0.95),
							},
						}));
						// Translucent floor, so the footprint is still legible from above.
						ents.push($viewer.entities.add({
							polygon: {
								hierarchy: prop(polyPositions(it.kind, i0, j0)) as never,
								material: col.withAlpha(exclusion ? 0.16 : 0.07),
								outline: true,
								outlineColor: col.withAlpha(0.8),
							},
						}));
					}
					i = j;
				} else {
					i++;
				}
			}

			// Circle fences: one ellipse per circle item, radius from params.
			for (const c of fence) {
				if (!isCircleKind(c.kind)) continue;
				const seq = c.seq;
				const col = fenceColor(c.kind);
				const exclusion = c.kind.includes("exclusion");
				const radiusOf = () =>
					$fenceItems.get().find((x) => x.seq === seq)?.params?.radius ?? 100;
				const radius = new CallbackProperty(radiusOf, false);
				const centre = () => $fenceItems.get().find((x) => x.seq === seq);

				// A cylinder: a circle fence is a volume, and a flat disc does not read as one.
				ents.push($viewer.entities.add({
					position: new CallbackPositionProperty(() => {
						const cur = centre();
						if (!cur) return undefined;
						const ceil = fenceCeilingM();
						return Cartesian3.fromDegrees(cur.lon, cur.lat, (FENCE_BASE_M + ceil) / 2);
					}, false),
					cylinder: {
						length: new CallbackProperty(
							() => Math.max(10, fenceCeilingM() - FENCE_BASE_M), false,
						) as unknown as number,
						topRadius: radius,
						bottomRadius: radius,
						material: col.withAlpha(exclusion ? 0.22 : 0.10),
						outline: true,
						outlineColor: col.withAlpha(0.85),
						numberOfVerticalLines: 16,
					},
				}));
				// Footprint on the ground for the top-down view.
				ents.push($viewer.entities.add({
					position: new CallbackPositionProperty(() => {
						const cur = centre();
						return cur ? Cartesian3.fromDegrees(cur.lon, cur.lat, 0) : undefined;
					}, false),
					ellipse: {
						semiMajorAxis: radius,
						semiMinorAxis: radius,
						material: col.withAlpha(exclusion ? 0.16 : 0.07),
						outline: true,
						outlineColor: col.withAlpha(0.8),
					},
				}));
			}

			// Draggable, numbered markers for every fence point, ON THE GROUND where the boundary is (not at the aircraft's altitude).
			for (const it of fence) {
				const seq = it.seq;
				const circle = isCircleKind(it.kind);
				ents.push($viewer.entities.add({
					id: `geo-fence-${seq}`,
					position: new CallbackPositionProperty(() => {
						const cur = $fenceItems.get().find((x) => x.seq === seq);
						return cur ? Cartesian3.fromDegrees(cur.lon, cur.lat, FENCE_BASE_M) : undefined;
					}, false),
					point: {
						pixelSize: circle ? 11 : 9,
						color: fenceColor(it.kind),
						outlineColor: Color.BLACK,
						outlineWidth: 1,
						// Stays grabbable when its own wall is between it and the camera.
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
					label: {
						text: circle ? `C${seq}` : `${seq}`, font: "11px monospace", fillColor: Color.WHITE,
						style: LabelStyle.FILL, verticalOrigin: VerticalOrigin.BOTTOM,
						pixelOffset: new Cartesian2(0, -10),
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
				}));

				// A rim grabber for a circle fence's radius, as the mission layer gives a loiter.
				if (circle && editing()) {
					const radiusOf = () =>
						clampRadius($fenceItems.get().find((x) => x.seq === seq)?.params?.radius ?? 100);
					ents.push($viewer.entities.add({
						id: `geo-circle-r-${seq}`,
						position: new CallbackPositionProperty(() => rimOf(seq, radiusOf()), false),
						point: {
							pixelSize: 9, color: Color.WHITE, outlineColor: fenceColor(it.kind),
							outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
						label: {
							text: new CallbackProperty(() => `${Math.round(radiusOf())} m`, false),
							font: "10px monospace", fillColor: Color.WHITE,
							style: LabelStyle.FILL, verticalOrigin: VerticalOrigin.BOTTOM,
							pixelOffset: new Cartesian2(0, -10),
							disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
					}));
				}
			}

			// Midpoint handles, one per polygon EDGE, in edit mode: pulling one splits that edge in place.
			if (editing()) {
				let a = 0;
				while (a < fence.length) {
					const first = fence[a];
					if (!isPolygonKind(first.kind)) { a++; continue; }
					let b = a;
					while (b < fence.length && fence[b].kind === first.kind) b++;
					const run = fence.slice(a, b);
					if (run.length >= 2) {
						for (let k = 0; k < run.length; k++) {
							// The closing edge (last to first) gets a handle too.
							const from = run[k];
							const to = run[(k + 1) % run.length];
							if (run.length === 2 && k === 1) break; // a 2-point run has one edge
							ents.push($viewer.entities.add({
								id: `geo-mid-${from.seq}`,
								position: new CallbackPositionProperty(() => {
									const cur = $fenceItems.get();
									const p = cur.find((x) => x.seq === from.seq);
									const q = cur.find((x) => x.seq === to.seq);
									if (!p || !q) return undefined;
									return Cartesian3.fromDegrees((p.lon + q.lon) / 2, (p.lat + q.lat) / 2, FENCE_BASE_M);
								}, false),
								point: {
									pixelSize: 6,
									color: fenceColor(first.kind).withAlpha(0.5),
									outlineColor: Color.WHITE.withAlpha(0.7),
									outlineWidth: 1,
									disableDepthTestDistance: Number.POSITIVE_INFINITY,
								},
							}));
						}
					}
					a = b;
				}
			}

			// Rally points DO carry an altitude on the wire, so each is drawn at its own, on a stem.
			for (const it of $rallyItems.get()) {
				const seq = it.seq;
				// Stored above home, drawn at MSL.
				const rallyRelAlt = () => {
					const cur = $rallyItems.get().find((x) => x.seq === seq);
					return cur && Number.isFinite(cur.alt) ? (cur.alt as number) : 0;
				};
				const rallyAlt = () => drawHeightM(rallyRelAlt(), homeAltM($aircraftStore.get()));
				ents.push($viewer.entities.add({
					polyline: {
						positions: new CallbackProperty(() => {
							const cur = $rallyItems.get().find((x) => x.seq === seq);
							if (!cur) return undefined;
							return [
								Cartesian3.fromDegrees(cur.lon, cur.lat, 0),
								Cartesian3.fromDegrees(cur.lon, cur.lat, rallyAlt()),
							];
						}, false),
						width: 1,
						material: Color.CYAN.withAlpha(0.35),
					},
				}));
				ents.push($viewer.entities.add({
					id: `geo-rally-${seq}`,
					position: new CallbackPositionProperty(() => {
						const cur = $rallyItems.get().find((x) => x.seq === seq);
						return cur ? Cartesian3.fromDegrees(cur.lon, cur.lat, rallyAlt()) : undefined;
					}, false),
					point: {
						pixelSize: 11, color: Color.CYAN, outlineColor: Color.BLACK, outlineWidth: 1,
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
					label: {
						text: `R${seq}`, font: "11px monospace", fillColor: Color.CYAN,
						style: LabelStyle.FILL, verticalOrigin: VerticalOrigin.BOTTOM,
						pixelOffset: new Cartesian2(0, -10),
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
				}));
				// Rally altitude grabber, same gesture as a waypoint's.
				if (editing()) {
					ents.push($viewer.entities.add({
						id: `geo-rally-alt-${seq}`,
						position: new CallbackPositionProperty(() => {
							const cur = $rallyItems.get().find((x) => x.seq === seq);
							return cur ? Cartesian3.fromDegrees(cur.lon, cur.lat, rallyAlt()) : undefined;
						}, false),
						// A billboard, not a point: only a billboard takes a pixel offset, which keeps the handle clear of its marker at every zoom.
						billboard: {
							image: ALT_HANDLE_RALLY,
							width: ALT_HANDLE_PX,
							height: ALT_HANDLE_PX,
							verticalOrigin: VerticalOrigin.CENTER,
							pixelOffset: new Cartesian2(0, ALT_HANDLE_OFFSET_PX),
							disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
						label: {
							text: new CallbackProperty(() => `${Math.round(rallyRelAlt())} m`, false),
							font: "10px monospace", fillColor: Color.CYAN,
							style: LabelStyle.FILL, verticalOrigin: VerticalOrigin.CENTER,
							pixelOffset: new Cartesian2(16, ALT_HANDLE_OFFSET_PX),
							disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
					}));
				}
			}
			$viewer.scene.requestRender();
		};
		rebuild();
		const unsubF = $fenceItems.subscribe(rebuild);
		const unsubR = $rallyItems.subscribe(rebuild);
		const unsubE = $geoEdit.subscribe(rebuild);
		const unsubS = $showFence.subscribe(rebuild);
		const unsubA = $aircraftStore.subscribe(rebuild);

		// --- authoring: click to place, drag to move/resize/reshape ----------
		const handler = new ScreenSpaceEventHandler($viewer.scene.canvas);
		type Drag =
			| { what: "fence"; seq: number }
			| { what: "rally"; seq: number }
			| { what: "radius"; seq: number }
			| { what: "rally-alt"; seq: number; startAlt: number; from: Cartesian2 };
		let drag: Drag | null = null;
		let didDrag = false;
		// The held handle's tag, and what it is changing, for the cursor's readout.
		const dragTag = (d: Drag) => `${{
			radius: "geo-circle-r-", "rally-alt": "geo-rally-alt-", rally: "geo-rally-", fence: "geo-fence-",
		}[d.what]}${d.seq}`;
		const dragLabel = (d: Drag): string => {
			if (d.what === "radius") {
				const r = $fenceItems.get().find((x) => x.seq === d.seq)?.params?.radius;
				return `Fence circle · radius ${Math.round(Number(r) || 0)} m`;
			}
			if (d.what === "rally-alt") {
				const a = $rallyItems.get().find((x) => x.seq === d.seq)?.alt;
				return `Rally ${d.seq} · alt ${Math.round(Number(a) || 0)} m`;
			}
			return d.what === "rally" ? `Rally ${d.seq} · moving` : `Fence point ${d.seq} · moving`;
		};

		const ground = (p: Cartesian2) => {
			const cart = $viewer.camera.pickEllipsoid(p, $viewer.scene.globe.ellipsoid);
			if (!cart) return null;
			const geo = Cartographic.fromCartesian(cart);
			return { lat: CesiumMath.toDegrees(geo.latitude), lon: CesiumMath.toDegrees(geo.longitude) };
		};

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (IS_VIEW || !$geoEdit.get() || didDrag) return;
			const at = ground(m.position);
			if (!at) return;
			const kind = $geoPlaceKind.get();
			// A rally point starts at the aircraft's current altitude.
			if (kind === "rally") addRallyPoint(at.lat, at.lon, clampAlt(authoringAltM($aircraftStore.get()).alt));
			else addFencePoint(kind, at.lat, at.lon);
		}, ScreenSpaceEventType.LEFT_CLICK);

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (IS_VIEW) return;  // read-only: nothing is draggable
			// drillPick, not pick: walls and cylinders are drawn OVER their own vertex markers, so scene.pick returned the untagged wall and the drag never armed.
			const id = firstTaggedId(
				$viewer.scene.drillPick(m.position, 12),
				["geo-circle-r-", "geo-rally-alt-", "geo-mid-", "geo-rally-", "geo-fence-"],
			);
			if (id === null) return;

			const radSeq = tagSeq(id, "geo-circle-r-");
			const rAltSeq = tagSeq(id, "geo-rally-alt-");
			const midSeq = tagSeq(id, "geo-mid-");
			const rallySeq = tagSeq(id, "geo-rally-");
			const fenceSeq = tagSeq(id, "geo-fence-");

			if (radSeq !== null) {
				drag = { what: "radius", seq: radSeq };
			} else if (rAltSeq !== null) {
				const cur = $rallyItems.get().find((x) => x.seq === rAltSeq);
				drag = {
					what: "rally-alt", seq: rAltSeq,
					startAlt: cur && Number.isFinite(cur.alt) ? (cur.alt as number) : 0,
					from: m.position.clone(),
				};
			} else if (midSeq !== null) {
				// Grabbing a midpoint inserts a real vertex at the cursor (seq = edge's first vertex + 1, keeping winding order) and drags it as a corner.
				const at = ground(m.position);
				if (!at) return;
				insertFencePointAfter(midSeq, at.lat, at.lon);
				drag = { what: "fence", seq: midSeq + 1 };
			} else if (rallySeq !== null) {
				drag = { what: "rally", seq: rallySeq };
			} else if (fenceSeq !== null) {
				drag = { what: "fence", seq: fenceSeq };
			} else {
				return;
			}
			didDrag = false;
			$viewer.scene.screenSpaceCameraController.enableInputs = false;
			setHandleDrag(dragTag(drag), dragLabel(drag));
		}, ScreenSpaceEventType.LEFT_DOWN);

		const applyDrag = (d: Drag, m: { endPosition: Cartesian2 }) => {

			if (d.what === "radius") {
				// Radius is the ground distance from the circle's centre to the cursor.
				const cur = $fenceItems.get().find((x) => x.seq === d.seq);
				if (!cur) return;
				const at = ground(m.endPosition);
				if (!at) return;
				const geodesic = new EllipsoidGeodesic(
					Cartographic.fromDegrees(cur.lon, cur.lat),
					Cartographic.fromDegrees(at.lon, at.lat),
					Ellipsoid.WGS84,
				);
				const centre = centreOf(d.seq);
				if (centre) rimBearing.set(d.seq, enuBearing(centre, Cartesian3.fromDegrees(at.lon, at.lat)));
				didDrag = true;
				updateFenceItem(d.seq, {
					params: { ...cur.params, radius: snap(clampRadius(geodesic.surfaceDistance)) },
				});
				$viewer.scene.requestRender();
				return;
			}

			if (d.what === "rally-alt") {
				// Same screen-space vertical projection as a waypoint's altitude grabber.
				const cur = $rallyItems.get().find((x) => x.seq === d.seq);
				if (!cur) return;
				const here = Number.isFinite(cur.alt) ? (cur.alt as number) : 0;
				// Project at the MSL draw height; apply the result to the stored above-home value.
				const drawn = drawHeightM(here, homeAltM($aircraftStore.get()));
				const base = Cartesian3.fromDegrees(cur.lon, cur.lat, drawn);
				const higher = Cartesian3.fromDegrees(cur.lon, cur.lat, drawn + ALT_SAMPLE_M);
				const s0 = SceneTransforms.worldToWindowCoordinates($viewer.scene, base);
				const s1 = SceneTransforms.worldToWindowCoordinates($viewer.scene, higher);
				if (!s0 || !s1) return;
				const delta = altDeltaFromDrag(
					{ x: m.endPosition.x - d.from.x, y: m.endPosition.y - d.from.y },
					{ x: s1.x - s0.x, y: s1.y - s0.y },
				);
				didDrag = true;
				updateRallyItem(d.seq, { alt: snap(clampAlt(d.startAlt + delta)) });
				$viewer.scene.requestRender();
				return;
			}

			// Lateral move of a fence vertex / circle centre / rally point.
			const at = ground(m.endPosition);
			if (!at) return;
			didDrag = true;
			if (d.what === "fence") moveFencePoint(d.seq, at.lat, at.lon);
			else moveRallyPoint(d.seq, at.lat, at.lon);
		};

		handler.setInputAction((m: { endPosition: Cartesian2 }) => {
			if (!drag) return;
			applyDrag(drag, m);
			setHandleDrag(dragTag(drag), dragLabel(drag));
		}, ScreenSpaceEventType.MOUSE_MOVE);

		// A circle's rim clicked without moving: type the diameter instead.
		const askRadius = (seq: number, at: Cartesian2) => {
			const cur = $fenceItems.get().find((x) => x.seq === seq);
			if (!cur) return;
			openRadiusEntry({
				x: at.x, y: at.y,
				title: `Fence circle ${seq}`,
				radiusM: clampRadius(cur.params?.radius ?? 100),
				apply: (r) => {
					const now = $fenceItems.get().find((x) => x.seq === seq);
					if (now) updateFenceItem(seq, { params: { ...now.params, radius: r } });
					$viewer.scene.requestRender();
				},
			});
		};

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (drag) {
				if (drag.what === "radius" && !didDrag) askRadius(drag.seq, m.position);
				drag = null;
				endHandleDrag();
				$viewer.scene.screenSpaceCameraController.enableInputs = true;
				// A press on a handle is never also a ground click: suppress the trailing LEFT_CLICK.
				didDrag = true;
				setTimeout(() => { didDrag = false; }, 0);
			}
		}, ScreenSpaceEventType.LEFT_UP);

		return () => {
			unsubF();
			unsubR();
			unsubE();
			unsubS();
			unsubA();
			handler.destroy();
			ents.forEach((e) => $viewer.entities.remove(e));
			ents = [];
			endHandleDrag();
			$viewer.scene.screenSpaceCameraController.enableInputs = true;
		};
	}, [$viewer]);

	return null;
}

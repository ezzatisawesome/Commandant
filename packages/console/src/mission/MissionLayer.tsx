"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";
import {
	ArcType,
	Cartesian2,
	Cartesian3,
	Cartographic,
	CallbackProperty,
	CallbackPositionProperty,
	Color,
	ColorMaterialProperty,
	Ellipsoid,
	EllipsoidGeodesic,
	Entity,
	HeightReference,
	HorizontalOrigin,
	LabelStyle,
	Math as CesiumMath,
	SceneTransforms,
	ScreenSpaceEventHandler,
	ScreenSpaceEventType,
	VerticalOrigin,
} from "cesium";

import { $viewerStore } from "@/scene/cesium.store";
import { $showPlan } from "@/scene/viewControls.store";
import { IS_VIEW } from "@/shell/envs";
import {
	$missionItems,
	$missionCurrent,
	$missionReached,
	missionMatchesVehicle,
	$missionEdit,
	addWaypoint,
	isLoiterKind,
	kindHasPosition,
	loiterSummary,
	speedNote,
	stackIndex,
	moveItemPosition,
	updateItem,
} from "@/mission/mission.store";
import {
	ALT_SAMPLE_M,
	clampAlt,
	clampRadius,
	defaultRadius,
	radiusParamKey,
	resizedRadius,
	ringRadiusM,
	snap,
	altDeltaFromDrag,
} from "@/mission/grabbers";
import { firstTaggedId, tagSeq } from "@/scene/pickTag";
import { $params } from "@/params/params.store";
import { landingGeometry, landingSlopeLimit, lookupFrom, minLegalRunM } from "@/mission/missionCheck";
import { authoringAltM, drawHeightM, homeAltM } from "@/scene/altFrames";
import { ALT_HANDLE_MISSION, ALT_HANDLE_OFFSET_PX, ALT_HANDLE_PX } from "@/mission/altHandle";
import { $aircraftStore } from "@/link/aircraft.store";
import { $eyeStation, $opsEdit } from "@/ops/ops.store";
import { endHandleDrag, setHandleDrag } from "@/mission/drag.store";
import { openRadiusEntry } from "@/mission/radiusEntry.store";
import { enuBearing, enuOffset } from "@/scene/enu";
import type { MissionItem } from "@/types/app";

// Mission authoring and rendering on the globe: the route, a numbered marker per item at its OWN altitude on a stem, and in edit mode an altitude and a radius grabber.
/** Straight segments in a drawn orbit: 5 degrees each, built once per orbit rather than per frame. */
const RING_SEGMENTS = 72;
/** Height of one line of marker label, px, for stacking co-located items. */
const LABEL_LINE_PX = 18;

export default function MissionLayer() {
	const $viewer = useStore($viewerStore);

	useEffect(() => {
		if (!$viewer) return;

		const itemOf = (seq: number): MissionItem | undefined =>
			$missionItems.get().find((x) => x.seq === seq);
		// An item's `alt` is metres ABOVE HOME; Cesium draws MSL, so every height goes through drawHeightM (the raw number drew the plan low by home's elevation).
		const home = () => homeAltM($aircraftStore.get());
		const altOf = (it: MissionItem | undefined) =>
			drawHeightM(it?.alt, home());
		// The authored value itself, for the readout and the drag arithmetic.
		const relAltOf = (it: MissionItem | undefined) =>
			it && Number.isFinite(it.alt) ? (it.alt as number) : 0;
		// Grabbers show only in edit mode and never in the read-only build.
		const editing = () => !IS_VIEW && $missionEdit.get();

		const radiusOf = (it: MissionItem | undefined): number | null => {
			if (!it) return null;
			const key = radiusParamKey(it.kind);
			if (!key) return null;
			const v = it.params?.[key];
			// The magnitude: a loiter radius is signed (negative = counter-clockwise).
			return Number.isFinite(v) && v !== 0 ? ringRadiusM(v as number) : null;
		};

		const posOf = (seq: number): Cartesian3 | undefined => {
			const it = itemOf(seq);
			if (!it || it.lat === undefined || it.lon === undefined) return undefined;
			return Cartesian3.fromDegrees(it.lon, it.lat, altOf(it));
		};

		// Where on its ring an item's radius grabber rides, radians CCW from east: it follows the pointer while dragged and stays where it was left.
		const rimBearing = new Map<number, number>();
		const bearingOf = (seq: number) => rimBearing.get(seq) ?? 0;
		const rimOf = (seq: number, metres: number): Cartesian3 | undefined => {
			const centre = posOf(seq);
			if (!centre) return undefined;
			const b = bearingOf(seq);
			return enuOffset(centre, metres * Math.cos(b), metres * Math.sin(b), 0);
		};

		// The landing approach, drawn so it can be dragged into compliance: red when steeper than FW_LND_ANG, with a ring the landing must sit outside.
		// MEASURED: a 24.6 degree approach against a 5 degree limit was refused only via STATUSTEXT, which looked like "setting mission doesn't work".
		const approachGeom = () => landingGeometry($missionItems.get());
		const approachOk = () => {
			const g = approachGeom();
			const limit = landingSlopeLimit(lookupFrom($params.get()));
			if (!g || limit === undefined) return true;   // nothing known against it
			return g.slopeDeg <= limit + 0.1;
		};

		const approach = $viewer.entities.add({
			polyline: {
				positions: new CallbackProperty(() => {
					const g = approachGeom();
					if (!g) return undefined;
					const items = $missionItems.get();
					const from = items.find((x) => x.seq === g.fromSeq);
					const to = items.find((x) => x.seq === g.landSeq);
					if (!from || !to || from.lat === undefined || to.lat === undefined) return undefined;
					return [
						Cartesian3.fromDegrees(from.lon!, from.lat, altOf(from)),
						Cartesian3.fromDegrees(to.lon!, to.lat, altOf(to)),
					];
				}, false),
				width: 3,
				material: new ColorMaterialProperty(
					new CallbackProperty(
						() => (approachOk() ? Color.LIME.withAlpha(0.85) : Color.ORANGERED.withAlpha(0.9)),
						false,
					),
				),
				arcType: ArcType.NONE,
			},
		});

		// The ring: put the landing beyond this and the slope is legal.
		const legalRing = $viewer.entities.add({
			position: new CallbackPositionProperty(() => {
				const g = approachGeom();
				if (!g || approachOk()) return undefined;   // only shown while it matters
				const from = $missionItems.get().find((x) => x.seq === g.fromSeq);
				return from && from.lat !== undefined
					? Cartesian3.fromDegrees(from.lon!, from.lat, 0)
					: undefined;
			}, false),
			ellipse: {
				semiMajorAxis: new CallbackProperty(
					() => minLegalRunM($missionItems.get(), lookupFrom($params.get())) ?? 0, false,
				) as unknown as number,
				semiMinorAxis: new CallbackProperty(
					() => minLegalRunM($missionItems.get(), lookupFrom($params.get())) ?? 0, false,
				) as unknown as number,
				height: 0 as unknown as number,
				material: Color.TRANSPARENT,
				outline: true,
				outlineColor: Color.ORANGERED.withAlpha(0.5),
			},
		});

		// Route through positioned items at their planned altitudes, live from the store.
		const route = $viewer.entities.add({
			polyline: {
				positions: new CallbackProperty(() => {
					const pts = $missionItems.get()
						.filter((it) => kindHasPosition(it.kind) && it.lat !== undefined && it.lon !== undefined)
						.map((it) => Cartesian3.fromDegrees(it.lon!, it.lat!, altOf(it)));
					return pts.length >= 2 ? pts : undefined;
				}, false),
				width: 2,
				material: Color.WHITE.withAlpha(0.7),
				arcType: ArcType.NONE,
			},
		});

		// One marker, stem and (in edit mode) grabbers per positioned item, rebuilt only on a STRUCTURAL change; a drag updates through the callback properties.
		let markers: Entity[] = [];
		let structure = "";
		const rebuildMarkers = () => {
			const sig = $missionItems.get()
				.map((it) => `${it.seq}:${it.kind}:${kindHasPosition(it.kind) && it.lat !== undefined ? 1 : 0}`
					+ `:${stackIndex($missionItems.get(), it.seq)}`)
				.join(",") + `|${editing() ? 1 : 0}`;
			if (sig === structure) return;
			structure = sig;
			markers.forEach((m) => $viewer.entities.remove(m));
			markers = [];
			for (const it of $missionItems.get()) {
				if (!kindHasPosition(it.kind) || it.lat === undefined || it.lon === undefined) continue;
				const seq = it.seq;
				const colour = () => {
					// Execution state is a seq into the VEHICLE's mission; a diverged draft renumbers itself, so highlight nothing rather than the wrong item.
					if (!missionMatchesVehicle()) return Color.WHITE.withAlpha(0.55);
					if ($missionCurrent.get() === seq) return Color.YELLOW;
					const reached = $missionReached.get();
					if (reached !== null && seq <= reached) return Color.LIME.withAlpha(0.7);
					return Color.WHITE;
				};

				// The stem, terrain up to the planned altitude: it makes the altitude visible and grabbable.
				markers.push($viewer.entities.add({
					polyline: {
						positions: new CallbackProperty(() => {
							const cur = itemOf(seq);
							if (!cur || cur.lat === undefined || cur.lon === undefined) return undefined;
							return [
								Cartesian3.fromDegrees(cur.lon, cur.lat, 0),
								Cartesian3.fromDegrees(cur.lon, cur.lat, altOf(cur)),
							];
						}, false),
						width: 1,
						material: Color.WHITE.withAlpha(0.35),
						arcType: ArcType.NONE,
					},
				}));

				// Ground tick: keeps the footprint readable from straight down, where stems foreshorten to nothing.
				markers.push($viewer.entities.add({
					position: new CallbackPositionProperty(() => {
						const cur = itemOf(seq);
						if (!cur || cur.lat === undefined || cur.lon === undefined) return undefined;
						return Cartesian3.fromDegrees(cur.lon, cur.lat, 0);
					}, false),
					point: {
						pixelSize: 4,
						color: Color.WHITE.withAlpha(0.4),
						heightReference: HeightReference.NONE,
					},
				}));

				markers.push($viewer.entities.add({
					// id tags the marker so the drag handler can map a pick back to a seq.
					id: `mission-wp-${seq}`,
					position: new CallbackPositionProperty(() => posOf(seq), false),
					point: {
						pixelSize: 12,
						color: new CallbackProperty(colour, false),
						outlineColor: Color.BLACK,
						outlineWidth: 1,
						// Grabbable even behind a fence wall or terrain.
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
					label: {
						text: `${seq}`,
						font: "12px monospace",
						fillColor: Color.BLACK,
						style: LabelStyle.FILL,
						verticalOrigin: VerticalOrigin.CENTER,
						pixelOffset: new Cartesian2(0, 0),
					},
				}));

				// Altitude readout beside the marker, solid white on a dark pill: 10 px at 75 % alpha was illegible over bright terrain.
				markers.push($viewer.entities.add({
					position: new CallbackPositionProperty(() => posOf(seq), false),
					label: {
						// The authored altitude above home (what the table shows and PX4 flies), plus a loiter's orbit, which the route line does not show.
						text: new CallbackProperty(() => {
							const cur = itemOf(seq);
							const orbit = loiterSummary(cur);
							// A speed change has no place of its own: it is written on the item the aircraft sets off for at that speed.
							const speed = speedNote($missionItems.get(), seq);
							return `${Math.round(relAltOf(cur))} m${orbit ? ` · ${orbit}` : ""}${speed ? ` · ${speed}` : ""}`;
						}, false),
						font: "bold 12px ui-monospace, Menlo, monospace",
						fillColor: Color.WHITE,
						style: LabelStyle.FILL,
						showBackground: true,
						backgroundColor: Color.BLACK.withAlpha(0.55),
						backgroundPadding: new Cartesian2(5, 3),
						verticalOrigin: VerticalOrigin.CENTER,
						// Left-anchored, and one line lower per earlier item at the same place so stacked labels do not overprint.
						horizontalOrigin: HorizontalOrigin.LEFT,
						pixelOffset: new Cartesian2(12, 12 + LABEL_LINE_PX * stackIndex($missionItems.get(), seq)),
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
				}));

				// A loiter's orbit, always drawn (not only in edit mode), as a polyline because an ellipse outline is one pixel wide; it takes the item's execution colour.
				if (isLoiterKind(it.kind)) {
					let ringKey = "";
					let ringPts: Cartesian3[] | undefined;
					markers.push($viewer.entities.add({
						polyline: {
							positions: new CallbackProperty(() => {
								const cur = itemOf(seq);
								const centre = posOf(seq);
								if (!cur || !centre) return undefined;
								const r = radiusOf(cur) ?? defaultRadius(cur.kind);
								// Rebuilt only when the orbit itself changes, not per frame.
								const key = `${cur.lat},${cur.lon},${altOf(cur)},${r}`;
								if (key !== ringKey) {
									ringKey = key;
									ringPts = Array.from({ length: RING_SEGMENTS + 1 }, (_, i) => {
										const a = (i / RING_SEGMENTS) * 2 * Math.PI;
										return enuOffset(centre, r * Math.cos(a), r * Math.sin(a), 0);
									});
								}
								return ringPts;
							}, false),
							width: 2,
							material: new ColorMaterialProperty(new CallbackProperty(colour, false)),
							arcType: ArcType.NONE,
						},
					}));
				}

				if (!editing()) continue;

				// The vertical grabber: a chevron offset above the marker in PIXELS, so it is reachable at every zoom and never contends for the marker's pick.
				markers.push($viewer.entities.add({
					id: `mission-alt-${seq}`,
					position: new CallbackPositionProperty(() => posOf(seq), false),
					billboard: {
						image: ALT_HANDLE_MISSION,
						width: ALT_HANDLE_PX,
						height: ALT_HANDLE_PX,
						verticalOrigin: VerticalOrigin.CENTER,
						pixelOffset: new Cartesian2(0, ALT_HANDLE_OFFSET_PX),
						// Reachable even behind terrain or inside a fence volume.
						disableDepthTestDistance: Number.POSITIVE_INFINITY,
					},
				}));

				// --- the radial grabber ---------------------------------------
				const key = radiusParamKey(it.kind);
				if (key) {
					const ringRadius = () => radiusOf(itemOf(seq)) ?? defaultRadius(it.kind);
					// The ring: the dimension, drawn at the item's altitude.
					markers.push($viewer.entities.add({
						position: new CallbackPositionProperty(() => posOf(seq), false),
						ellipse: {
							semiMajorAxis: new CallbackProperty(ringRadius, false) as unknown as number,
							semiMinorAxis: new CallbackProperty(ringRadius, false) as unknown as number,
							height: new CallbackProperty(() => altOf(itemOf(seq)), false) as unknown as number,
							material: Color.AQUA.withAlpha(0.06),
							outline: true,
							outlineColor: Color.AQUA.withAlpha(0.55),
						},
					}));
					markers.push($viewer.entities.add({
						id: `mission-rad-${seq}`,
						position: new CallbackPositionProperty(
							() => rimOf(seq, ringRadius()), false,
						),
						point: {
							pixelSize: 9,
							color: Color.AQUA,
							outlineColor: Color.BLACK,
							outlineWidth: 1,
							disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
						label: {
							text: new CallbackProperty(() => `${Math.round(ringRadius())} m`, false),
							font: "bold 11px ui-monospace, Menlo, monospace",
							fillColor: Color.AQUA,
							style: LabelStyle.FILL,
							showBackground: true,
							backgroundColor: Color.BLACK.withAlpha(0.55),
							backgroundPadding: new Cartesian2(4, 2),
							verticalOrigin: VerticalOrigin.BOTTOM,
							pixelOffset: new Cartesian2(0, -12),
							disableDepthTestDistance: Number.POSITIVE_INFINITY,
						},
					}));
				}
			}
			showPlan();
		};
		// The View panel's Plan word hides the drawing (never while editing it); the plan itself is untouched.
		const showPlan = () => {
			const on = $showPlan.get() || editing();
			for (const e of [approach, legalRing, route, ...markers]) if (e.show !== on) e.show = on;
			$viewer.scene.requestRender();
		};
		rebuildMarkers();
		const unsubItems = $missionItems.subscribe(rebuildMarkers);
		// Toggling edit mode adds/removes the grabbers, so it is a structural change.
		const unsubEdit = $missionEdit.subscribe(() => { rebuildMarkers(); showPlan(); });
		const unsubShow = $showPlan.listen(showPlan);

		// --- authoring: double-click to add, drag to move/raise/resize --------
		const handler = new ScreenSpaceEventHandler($viewer.scene.canvas);

		// A drag-release also fires LEFT_CLICK, so `didDrag` skips the add.
		type Drag =
			| { what: "move"; seq: number }
			| { what: "alt"; seq: number; startAlt: number; from: Cartesian2 }
			| { what: "radius"; seq: number };
		let drag: Drag | null = null;
		let didDrag = false;
		// The held handle's tag, and what it is changing, for the cursor's readout.
		const dragTag = (d: Drag) =>
			`${d.what === "alt" ? "mission-alt-" : d.what === "radius" ? "mission-rad-" : "mission-wp-"}${d.seq}`;
		const dragLabel = (d: Drag): string => {
			const it = itemOf(d.seq);
			if (d.what === "alt") return `WP ${d.seq} · alt ${Math.round(relAltOf(it))} m`;
			if (d.what === "radius") {
				const r = it ? (radiusOf(it) ?? defaultRadius(it.kind)) : 0;
				return `WP ${d.seq} · radius ${Math.round(r)} m`;
			}
			return `WP ${d.seq} · moving`;
		};
		// Cesium delivers LEFT_CLICK then LEFT_DOUBLE_CLICK for one gesture; this stops the double-click adding a second waypoint.
		let justAdded = false;

		// Drop a waypoint under the cursor at the aircraft's current altitude, on the terrain where tiles are loaded, else the ellipsoid.
		const addAt = (px: Cartesian2) => {
			const scene = $viewer.scene;
			const ray = scene.camera.getPickRay(px);
			const cart = (ray ? scene.globe.pick(ray, scene) : undefined)
				?? scene.camera.pickEllipsoid(px, scene.globe.ellipsoid);
			if (!cart) return false;
			const geo = Cartographic.fromCartesian(cart);
			addWaypoint(
				CesiumMath.toDegrees(geo.latitude),
				CesiumMath.toDegrees(geo.longitude),
				clampAlt(authoringAltM($aircraftStore.get()).alt),
			);
			return true;
		};

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (IS_VIEW || !$missionEdit.get() || didDrag) return;
			if (addAt(m.position)) {
				justAdded = true;
				setTimeout(() => { justAdded = false; }, 400);
			}
		}, ScreenSpaceEventType.LEFT_CLICK);

		// Double-click drops a waypoint and turns edit mode on. Cesium's default double-click tracks the picked entity (snapping the camera to the aircraft), so it is removed.
		$viewer.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (IS_VIEW || didDrag) return;
			// Placing crew stations, or standing at one: the click is not for us.
			if ($opsEdit.get() || $eyeStation.get()) return;
			// Never on an existing marker or grabber: that double-click is aimed at the waypoint.
			const onHandle = firstTaggedId(
				$viewer.scene.drillPick(m.position, 8),
				["mission-alt-", "mission-rad-", "mission-wp-"],
			) !== null;
			if (onHandle) return;
			if (!justAdded) addAt(m.position);
			justAdded = false;
			$missionEdit.set(true);
			$viewer.scene.requestRender();
		}, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

		// Arm a drag on LEFT_DOWN, with camera inputs disabled so the globe does not pan.
		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (IS_VIEW) return;  // read-only: nothing is draggable
			// drillPick, not pick: the topmost primitive is often a fence wall or the ring, not the handle.
			const id = firstTaggedId(
				$viewer.scene.drillPick(m.position, 8),
				["mission-alt-", "mission-rad-", "mission-wp-"],
			);
			if (id === null) return;

			const altSeq = tagSeq(id, "mission-alt-");
			const radSeq = tagSeq(id, "mission-rad-");
			const wpSeq = tagSeq(id, "mission-wp-");

			if (altSeq !== null) {
				// Above home, the frame updateItem stores; altOf() is MSL and would jump the waypoint up by home's elevation.
				drag = { what: "alt", seq: altSeq, startAlt: relAltOf(itemOf(altSeq)), from: m.position.clone() };
			} else if (radSeq !== null) {
				drag = { what: "radius", seq: radSeq };
			} else if (wpSeq !== null) {
				drag = { what: "move", seq: wpSeq };
			} else {
				return;
			}
			didDrag = false;
			$viewer.scene.screenSpaceCameraController.enableInputs = false;
			setHandleDrag(dragTag(drag), dragLabel(drag));
		}, ScreenSpaceEventType.LEFT_DOWN);

		const applyDrag = (drag: Drag, m: { endPosition: Cartesian2 }) => {
			if (drag.what === "alt") {
				// Resolve the drag along the local vertical as it projects on screen, from two samples ALT_SAMPLE_M apart.
				const base = posOf(drag.seq);
				if (!base) return;
				const it = itemOf(drag.seq);
				if (!it || it.lat === undefined || it.lon === undefined) return;
				const higher = Cartesian3.fromDegrees(it.lon, it.lat, altOf(it) + ALT_SAMPLE_M);
				const s0 = SceneTransforms.worldToWindowCoordinates($viewer.scene, base);
				const s1 = SceneTransforms.worldToWindowCoordinates($viewer.scene, higher);
				if (!s0 || !s1) return;
				const delta = altDeltaFromDrag(
					{ x: m.endPosition.x - drag.from.x, y: m.endPosition.y - drag.from.y },
					{ x: s1.x - s0.x, y: s1.y - s0.y },
				);
				didDrag = true;
				updateItem(drag.seq, { alt: snap(clampAlt(drag.startAlt + delta)) });
				$viewer.scene.requestRender();
				return;
			}

			if (drag.what === "radius") {
				// Radius is the ground distance from the item to the cursor.
				const it = itemOf(drag.seq);
				if (!it || it.lat === undefined || it.lon === undefined) return;
				const key = radiusParamKey(it.kind);
				if (!key) return;
				const cart = $viewer.camera.pickEllipsoid(m.endPosition, $viewer.scene.globe.ellipsoid);
				if (!cart) return;
				const cursor = Cartographic.fromCartesian(cart);
				const centre = Cartographic.fromDegrees(it.lon, it.lat);
				const at = posOf(drag.seq);
				if (at) rimBearing.set(drag.seq, enuBearing(at, cart));
				const geodesic = new EllipsoidGeodesic(centre, cursor, Ellipsoid.WGS84);
				didDrag = true;
				updateItem(drag.seq, {
					// Keeps the item's turn direction: the ring is resized, not reversed.
					params: { ...it.params, [key]: resizedRadius(it.params?.[key], snap(clampRadius(geodesic.surfaceDistance))) },
				});
				$viewer.scene.requestRender();
				return;
			}

			const cart = $viewer.camera.pickEllipsoid(m.endPosition, $viewer.scene.globe.ellipsoid);
			if (!cart) return;
			const geo = Cartographic.fromCartesian(cart);
			didDrag = true;
			moveItemPosition(
				drag.seq,
				CesiumMath.toDegrees(geo.latitude),
				CesiumMath.toDegrees(geo.longitude),
			);
		};

		handler.setInputAction((m: { endPosition: Cartesian2 }) => {
			if (!drag) return;
			applyDrag(drag, m);
			setHandleDrag(dragTag(drag), dragLabel(drag));
		}, ScreenSpaceEventType.MOUSE_MOVE);

		// A radius grabber clicked without moving: type the diameter instead.
		const askRadius = (seq: number, at: Cartesian2) => {
			const it = itemOf(seq);
			const key = it ? radiusParamKey(it.kind) : null;
			if (!it || !key) return;
			openRadiusEntry({
				x: at.x, y: at.y,
				title: `WP ${seq} ${key === "radius" ? "orbit" : "accept"}`,
				radiusM: radiusOf(it) ?? defaultRadius(it.kind),
				apply: (r) => {
					const cur = itemOf(seq);
					if (cur) updateItem(seq, { params: { ...cur.params, [key]: resizedRadius(cur.params?.[key], r) } });
					$viewer.scene.requestRender();
				},
			});
		};

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (drag !== null) {
				if (drag.what === "radius" && !didDrag) askRadius(drag.seq, m.position);
				drag = null;
				endHandleDrag();
				$viewer.scene.screenSpaceCameraController.enableInputs = true;
				// A press on a handle is never also a ground click: suppress the trailing LEFT_CLICK, cleared next tick.
				didDrag = true;
				setTimeout(() => { didDrag = false; }, 0);
			}
		}, ScreenSpaceEventType.LEFT_UP);

		return () => {
			unsubItems();
			unsubEdit();
			unsubShow();
			handler.destroy();
			markers.forEach((m) => $viewer.entities.remove(m));
			markers = [];
			$viewer.entities.remove(route);
			$viewer.entities.remove(approach);
			$viewer.entities.remove(legalRing);
			endHandleDrag();
			$viewer.scene.screenSpaceCameraController.enableInputs = true;
		};
	}, [$viewer]);

	return null;
}

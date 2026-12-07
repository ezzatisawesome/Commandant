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
	ConstantProperty,
	Entity,
	HeightReference,
	JulianDate,
	Matrix4,
	LabelStyle,
	Math as CesiumMath,
	PerspectiveFrustum,
	PolylineDashMaterialProperty,
	ScreenSpaceEventHandler,
	ScreenSpaceEventType,
	Transforms,
	VerticalOrigin,
	sampleTerrainMostDetailed,
} from "cesium";

import { $viewerStore } from "@/scene/cesium.store";
import { setPlacingTarget } from "@/geo/geo.store";
import { $aircraftEntityStore } from "@/link/aircraft.store";
import {
	$opsShown, $opsEdit, $opsPlacing, $eyeStation, $eyeZoom, $eyeTracking, $eyeHead, $eyeRealistic, $eyeMidday,
	$showSightLines, $terrain,
	addStation, updateStation, autoShare,
} from "@/ops/ops.store";
import { telemetryClient } from "@/link/telemetry";
import type { CameraMode } from "@/scene/cameraRig";
import { $cameraMode, $showTriad, $showHorizPlane, $showClearance } from "@/scene/viewControls.store";
import {
	EYE_MAX_ZOOM, ROLES, dragHead, eyePitchRad, lineOfSight, solarNoonMs, zoomFovyRad, type HeightAt, type Station,
} from "@/ops/ops";
import { $aircraftStore } from "@/link/aircraft.store";
import { distanceM, isNum } from "@/scene/flightGeometry";
import { easedPose } from "@/scene/poseEase";
import { firstTaggedId } from "@/scene/pickTag";
import { IS_VIEW } from "@/shell/envs";

// The ops plan on the globe (stations, VLOS rings, sight lines) and the ground eye view from a station,
// with the aircraft at its real size and the marker dot and 15 m body axes hidden.

// The naked-eye frame is fixed tall (EYE_FOVY_DEG): 60 degrees across a laptop is only 36 tall, too short for horizon plus aircraft.
const NATURAL_FOV_DEG = 60;     // the view put back on leaving, if Cesium had none
// Past this the view is a glass: aimed straight at the aircraft, no look-here ring.
const GLASS_ZOOM = 3;
const SIGHT_COLOR = {
	clear: Color.WHITE.withAlpha(0.55),
	beyond: Color.fromCssColorString("#fbbf24"),
	blocked: Color.RED,
	unknown: Color.GRAY.withAlpha(0.6),
} as const;

export default function OpsLayer() {
	const $viewer = useStore($viewerStore);
	const plan = useStore($opsShown);

	// Here, not in the panel: a station dragged with the panel closed is a plan change too.
	useEffect(() => autoShare((p) => telemetryClient.pushOps(p)), []);

	useEffect(() => {
		if (!$viewer) return;
		const heightAt: HeightAt = (lat, lon) => {
			const h = $viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
			return isNum(h) ? h : undefined;
		};
		$terrain.set(heightAt);
		return () => $terrain.set(null);
	}, [$viewer]);

	// Rebuilt on any plan change, so a moved station cannot leave a ring behind.
	useEffect(() => {
		if (!$viewer) return;
		const ents: Entity[] = [];
		const add = (e: Entity.ConstructorOptions) => ents.push($viewer.entities.add(e));

		for (const st of plan.stations) {
			const role = ROLES[st.role];
			const color = Color.fromCssColorString(role.color);
			add({
				id: `ops-st-${st.id}`,
				position: Cartesian3.fromDegrees(st.lon, st.lat),
				point: {
					pixelSize: 10, color, outlineColor: Color.BLACK, outlineWidth: 1.5,
					heightReference: HeightReference.CLAMP_TO_GROUND,
					disableDepthTestDistance: Number.POSITIVE_INFINITY,
				},
				label: {
					text: st.name || role.short,
					font: "11px sans-serif", fillColor: color, outlineColor: Color.BLACK, outlineWidth: 3,
					style: LabelStyle.FILL_AND_OUTLINE, verticalOrigin: VerticalOrigin.BOTTOM,
					pixelOffset: new Cartesian2(0, -10),
					heightReference: HeightReference.CLAMP_TO_GROUND,
					disableDepthTestDistance: Number.POSITIVE_INFINITY,
				},
			});
			if (!role.holdsVlos) continue;

			const ring: Cartesian3[] = [];
			const N = 96;
			for (let k = 0; k <= N; k++) {
				const th = (2 * Math.PI * k) / N;
				const dLat = (plan.vlosM * Math.cos(th)) / 111_320;
				const dLon = (plan.vlosM * Math.sin(th)) / (111_320 * Math.cos(CesiumMath.toRadians(st.lat)));
				ring.push(Cartesian3.fromDegrees(st.lon + dLon, st.lat + dLat));
			}
			add({ polyline: { positions: ring, width: 1.5, material: color.withAlpha(0.5), clampToGround: true } });

			// The sight line, judged twice a second, not per frame: 64 terrain reads per station.
			let state: keyof typeof SIGHT_COLOR = "unknown";
			let judgedAt = 0;
			const eyeOf = () => {
				const g = $viewer.scene.globe.getHeight(Cartographic.fromDegrees(st.lon, st.lat));
				return isNum(g) ? { lat: st.lat, lon: st.lon, alt: g + st.eyeM } : null;
			};
			add({
				polyline: {
					arcType: ArcType.NONE, width: 1.5,
					show: new CallbackProperty(() => $showSightLines.get() && !$eyeStation.get() && !!easedPose(), false),
					positions: new CallbackProperty(() => {
						const p = easedPose();
						const eye = eyeOf();
						if (!p || !eye) return [];
						const now = performance.now();
						if (now - judgedAt > 500) {
							judgedAt = now;
							const target = { lat: p.lat, lon: p.lon, alt: p.alt };
							const los = lineOfSight(eye, target, $terrain.get() ?? (() => undefined));
							state = los === false ? "blocked"
								: distanceM(eye.lat, eye.lon, p.lat, p.lon) > plan.vlosM ? "beyond"
									: los === null ? "unknown" : "clear";
						}
						return [Cartesian3.fromDegrees(eye.lon, eye.lat, eye.alt), Cartesian3.fromDegrees(p.lon, p.lat, p.alt)];
					}, false),
					material: new PolylineDashMaterialProperty({
						color: new CallbackProperty(() => SIGHT_COLOR[state], false), dashLength: 12,
					}),
				},
			});
		}
		$viewer.scene.requestRender();
		return () => {
			if ($viewer.isDestroyed()) return;
			ents.forEach((e) => $viewer.entities.remove(e));
			$viewer.scene.requestRender();
		};
	}, [$viewer, plan]);

	// Placing: a ground click drops the role or the picked-up station; a station can also be dragged.
	useEffect(() => {
		if (!$viewer || IS_VIEW) return;
		const scene = $viewer.scene;
		const canvas = scene.canvas;
		const handler = new ScreenSpaceEventHandler(canvas);
		const groundAt = (at: Cartesian2): { lat: number; lon: number } | null => {
			const ray = scene.camera.getPickRay(at);
			const cart = (ray ? scene.globe.pick(ray, scene) : undefined)
				?? scene.camera.pickEllipsoid(at, scene.globe.ellipsoid);
			if (!cart) return null;
			const geo = Cartographic.fromCartesian(cart);
			return { lat: CesiumMath.toDegrees(geo.latitude), lon: CesiumMath.toDegrees(geo.longitude) };
		};
		const stationAt = (at: Cartesian2): string | null => {
			const hit = firstTaggedId(scene.drillPick(at, 8), ["ops-st-"]);
			return hit ? hit.slice("ops-st-".length) : null;
		};

		handler.setInputAction((m: { position: Cartesian2 }) => {
			if (!$opsEdit.get() || $eyeStation.get()) return;
			const id = stationAt(m.position);
			if (id) {
				$opsPlacing.set({ mode: "move", id });
				return;
			}
			const at = groundAt(m.position);
			if (!at) return;
			const { lat, lon } = at;
			const placing = $opsPlacing.get();
			// One click, one station, so a stray click afterwards adds nothing.
			if (placing.mode === "move") updateStation(placing.id, { lat, lon });
			else addStation(placing.role, lat, lon);
			setPlacingTarget(null);
		}, ScreenSpaceEventType.LEFT_CLICK);

		// The globe's pan is off for the drag, or the map would slide out from under the station.
		let dragging: { id: string; inputs: boolean } | null = null;
		let hoverAt = 0;
		const setCursor = (c: string) => { if (canvas.style.cursor !== c) canvas.style.cursor = c; };
		handler.setInputAction((m: { position: Cartesian2 }) => {
			if ($eyeStation.get()) return;
			const id = stationAt(m.position);
			if (!id) return;
			const c = scene.screenSpaceCameraController;
			dragging = { id, inputs: c.enableInputs };
			c.enableInputs = false;
			setCursor("grabbing");
		}, ScreenSpaceEventType.LEFT_DOWN);
		handler.setInputAction((m: { endPosition: Cartesian2 }) => {
			if (dragging) {
				const at = groundAt(m.endPosition);
				if (at) updateStation(dragging.id, at);
				return;
			}
			// Picking is not free: the hover cursor is checked a few times a second.
			const now = performance.now();
			if (now - hoverAt < 100 || $eyeStation.get()) return;
			hoverAt = now;
			setCursor(stationAt(m.endPosition) ? "grab" : "");
		}, ScreenSpaceEventType.MOUSE_MOVE);
		const drop = () => {
			if (!dragging) return;
			scene.screenSpaceCameraController.enableInputs = dragging.inputs;
			dragging = null;
			setCursor("grab");
		};
		handler.setInputAction(drop, ScreenSpaceEventType.LEFT_UP);
		window.addEventListener("pointerup", drop);
		return () => {
			drop();
			window.removeEventListener("pointerup", drop);
			handler.destroy();
			setCursor("");
		};
	}, [$viewer]);

	useEffect(() => {
		if (!$viewer) return;
		const scene = $viewer.scene;
		const camera = $viewer.camera;
		let saved: {
			camera: CameraMode; triad: boolean; plane: boolean; clearance: boolean; fov: number;
			position: Cartesian3; direction: Cartesian3; up: Cartesian3;
			clock: JulianDate | null;
		} | null = null;
		// Ground under the station: getHeight first (instant), then the terrain provider's exact answer.
		let ground: { id: string; h: number; exact: boolean } | null = null;

		const station = (): Station | undefined =>
			$opsShown.get().stations.find((s) => s.id === $eyeStation.get());

		const groundOf = (st: Station): number => {
			if (ground?.id === st.id && ground.exact) return ground.h;
			const quick = scene.globe.getHeight(Cartographic.fromDegrees(st.lon, st.lat));
			if (ground?.id !== st.id) {
				ground = { id: st.id, h: isNum(quick) ? quick : 0, exact: false };
				const carto = [Cartographic.fromDegrees(st.lon, st.lat)];
				void sampleTerrainMostDetailed(scene.terrainProvider, carto).then((r) => {
					if (ground?.id === st.id && isNum(r[0]?.height)) {
						ground = { id: st.id, h: r[0].height, exact: true };
						scene.requestRender();
					}
				}).catch(() => { /* an ellipsoid with no terrain: 0 is right */ });
			} else if (isNum(quick)) {
				ground.h = quick;
			}
			return ground.h;
		};

		const realism = (on: boolean) => {
			const plane = $aircraftEntityStore.get();
			if (plane?.point) plane.point.show = new ConstantProperty(!on);
			if (saved) {
				$showTriad.set(on ? false : saved.triad);
				$showHorizPlane.set(on ? false : saved.plane);
				$showClearance.set(on ? false : saved.clearance);
			}
		};

		const enter = () => {
			const frustum = camera.frustum as PerspectiveFrustum;
			saved = {
				camera: $cameraMode.get(), triad: $showTriad.get(), plane: $showHorizPlane.get(),
				clearance: $showClearance.get(),
				fov: frustum.fov ?? CesiumMath.toRadians(NATURAL_FOV_DEG),
				// World frame: camera.position is aircraft-relative while tracking, and restoring it showed a blank blue screen.
				position: Cartesian3.clone(camera.positionWC), direction: Cartesian3.clone(camera.directionWC),
				up: Cartesian3.clone(camera.upWC),
				clock: null,
			};
			// No sim time of day: show midday at the station, not this computer's night, and say so (EyeView).
			const st = station();
			if (st && $aircraftStore.get()?.sunEpochMs === undefined) {
				saved.clock = JulianDate.clone($viewer.clock.currentTime);
				$viewer.clock.currentTime = JulianDate.fromDate(new Date(solarNoonMs(st.lon)));
				$eyeMidday.set(true);
			}
			$cameraMode.set("free");
			$viewer.trackedEntity = undefined;
			$eyeTracking.set(true);
			// The globe's own pan, tilt and zoom would walk the camera away from the station.
			scene.screenSpaceCameraController.enableInputs = false;
			realism($eyeRealistic.get());
		};

		const leave = () => {
			if (!saved) return;
			const s = saved;
			realism(false);
			saved = null;
			if (s.clock && $aircraftStore.get()?.sunEpochMs === undefined) $viewer.clock.currentTime = s.clock;
			$eyeMidday.set(false);
			scene.screenSpaceCameraController.enableInputs = true;
			(camera.frustum as PerspectiveFrustum).fov = s.fov;
			camera.lookAtTransform(Matrix4.IDENTITY);
			camera.setView({ destination: s.position, orientation: { direction: s.direction, up: s.up } });
			$cameraMode.set(s.camera);
			ground = null;
			scene.requestRender();
		};

		const aim = () => {
			const st = station();
			if (!st) {
				if ($eyeStation.get()) $eyeStation.set(null);
				return;
			}
			const eye = Cartesian3.fromDegrees(st.lon, st.lat, groundOf(st) + st.eyeM);
			const p = easedPose();
			const zoom = $eyeZoom.get();
			const frustum = camera.frustum as PerspectiveFrustum;
			const aspect = frustum.aspectRatio !== undefined && frustum.aspectRatio > 0 ? frustum.aspectRatio : 1;
			const fovy = zoomFovyRad(zoom);
			frustum.fov = aspect >= 1 ? 2 * Math.atan(Math.tan(fovy / 2) * aspect) : fovy;
			const enu = Transforms.eastNorthUpToFixedFrame(eye);
			let { heading, pitch } = $eyeHead.get();
			if ($eyeTracking.get()) {
				// The target in the station's ENU frame; with no aircraft, the horizon to the north.
				const target = p ? Cartesian3.fromDegrees(p.lon, p.lat, p.alt)
					: Cartesian3.fromDegrees(st.lon, st.lat + 0.01, groundOf(st) + st.eyeM);
				const local = Matrix4.multiplyByPoint(Matrix4.inverseTransformation(enu, new Matrix4()), target, new Cartesian3());
				heading = Math.atan2(local.x, local.y);
				pitch = eyePitchRad(Math.atan2(local.z, Math.hypot(local.x, local.y)), fovy, zoom >= GLASS_ZOOM);
				const was = $eyeHead.get();
				if (Math.abs(was.heading - heading) > 1e-4 || Math.abs(was.pitch - pitch) > 1e-4) $eyeHead.set({ heading, pitch });
			}
			const along = (x: number, y: number, z: number) =>
				Matrix4.multiplyByPointAsVector(enu, new Cartesian3(x, y, z), new Cartesian3());
			const cp = Math.cos(pitch), sp = Math.sin(pitch), sh = Math.sin(heading), ch = Math.cos(heading);
			camera.setView({
				destination: eye,
				orientation: { direction: along(sh * cp, ch * cp, sp), up: along(-sh * sp, -ch * sp, cp) },
			});
		};

		// A look-here ring in the naked-eye view: a pixel is ~4 arcmin against an eye's ~1, so a glider
		// side-on at 600 m (half a pixel tall) is not drawn where a person would see it.
		const ring = $viewer.entities.add({
			position: new CallbackPositionProperty(() => {
				const p = easedPose();
				return p ? Cartesian3.fromDegrees(p.lon, p.lat, p.alt) : undefined;
			}, false),
			point: {
				pixelSize: 26, color: Color.TRANSPARENT, outlineColor: Color.WHITE.withAlpha(0.7), outlineWidth: 1.5,
				disableDepthTestDistance: Number.POSITIVE_INFINITY,
				show: new CallbackProperty(() => !!saved && $eyeZoom.get() < GLASS_ZOOM, false),
			},
		});

		// A drag turns the head and lets go of the aircraft; the wheel zooms.
		const input = new ScreenSpaceEventHandler(scene.canvas);
		let dragging = false;
		input.setInputAction(() => { if (saved) dragging = true; }, ScreenSpaceEventType.LEFT_DOWN);
		input.setInputAction(() => { dragging = false; }, ScreenSpaceEventType.LEFT_UP);
		input.setInputAction((m: { startPosition: Cartesian2; endPosition: Cartesian2 }) => {
			if (!saved || !dragging) return;
			const dx = m.endPosition.x - m.startPosition.x;
			const dy = m.endPosition.y - m.startPosition.y;
			if (dx === 0 && dy === 0) return;
			$eyeTracking.set(false);
			$eyeHead.set(dragHead($eyeHead.get(), dx, dy, zoomFovyRad($eyeZoom.get()), scene.canvas.clientHeight));
			scene.requestRender();
		}, ScreenSpaceEventType.MOUSE_MOVE);
		input.setInputAction((delta: number) => {
			if (!saved) return;
			$eyeZoom.set(Math.min(Math.max($eyeZoom.get() * Math.exp(delta * 0.002), 1), EYE_MAX_ZOOM));
		}, ScreenSpaceEventType.WHEEL);

		const onPre = scene.preRender.addEventListener(() => { if (saved) aim(); });
		const unsubEye = $eyeStation.subscribe((id) => {
			if (id && !saved) enter();
			else if (!id && saved) leave();
			ground = null;
			scene.requestRender();
		});
		const unsubZoom = $eyeZoom.subscribe(() => scene.requestRender());
		const unsubHead = $eyeHead.subscribe(() => scene.requestRender());
		const unsubTrack = $eyeTracking.subscribe(() => scene.requestRender());
		const unsubReal = $eyeRealistic.subscribe((on) => { if (saved) realism(on); scene.requestRender(); });
		// Tracking the aircraft again (any camera mode but Free) is a way out of the ground view too.
		const unsubFollow = $cameraMode.listen((m) => { if (m !== "free" && saved) $eyeStation.set(null); });

		return () => {
			onPre();
			if (!input.isDestroyed()) input.destroy();
			if (!$viewer.isDestroyed()) $viewer.entities.remove(ring);
			unsubEye();
			unsubZoom();
			unsubHead();
			unsubTrack();
			unsubReal();
			unsubFollow();
			if (!$viewer.isDestroyed()) leave();
		};
	}, [$viewer]);

	return null;
}

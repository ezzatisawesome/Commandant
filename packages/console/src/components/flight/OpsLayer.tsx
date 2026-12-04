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

import { $viewerStore } from "@/stores/cesium.store";
import { setPlacingTarget } from "@/stores/geo.store";
import { $aircraftEntityStore } from "@/stores/aircraft.store";
import {
	$opsShown, $opsEdit, $opsPlacing, $eyeStation, $eyeZoom, $eyeTracking, $eyeHead, $eyeRealistic, $eyeMidday,
	$showSightLines, $terrain,
	addStation, updateStation, autoShare,
} from "@/stores/ops.store";
import { telemetryClient } from "@/services/telemetry";
import { $followAircraft, $showTriad, $showHorizPlane, $showClearance } from "@/stores/viewControls.store";
import {
	EYE_MAX_ZOOM, ROLES, dragHead, eyePitchRad, lineOfSight, solarNoonMs, zoomFovyRad, type HeightAt, type Station,
} from "@/lib/ops";
import { $aircraftStore } from "@/stores/aircraft.store";
import { distanceM, isNum } from "@/lib/flightGeometry";
import { easedPose } from "@/lib/poseEase";
import { firstTaggedId } from "@/lib/pickTag";
import { IS_VIEW } from "@/lib/envs";

// The ops plan on the globe: where each person stands, the ring a pilot or
// observer has to keep the aircraft inside, and a sight line from each of them
// to the aircraft that says whether they can actually see it.
//
// And the ground eye view: the camera stands at a station, at eye height, and
// keeps the aircraft in frame -- or, once dragged, looks wherever the person
// turns their head, and the wheel zooms like a field glass. The model is drawn at its real
// size, so from 800 m it is the speck it will be on the day -- which is the
// point. In that view the marker dot and the 15 m body axes are hidden, since
// both make the aircraft look far larger than it is.

// The naked-eye frame is fixed TALL, not wide (EYE_FOVY_DEG): Cesium's fov is
// the wider dimension, and 60 degrees across a laptop screen is only 36
// degrees tall -- too short to hold the horizon and an aircraft 35 degrees up
// in one frame, so the ground view was empty sky.
const NATURAL_FOV_DEG = 60;     // the view put back on leaving, if Cesium had none
// Past this the view is a glass, aimed straight at the aircraft and with no
// look-here ring, which it no longer needs.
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

	// gs holds whatever this console is planning, with no Share step. Here
	// rather than in the panel, because a station dragged with the panel
	// closed is a plan change too.
	useEffect(() => autoShare((p) => telemetryClient.pushOps(p)), []);

	// Terrain under any point, from tiles already in memory.
	useEffect(() => {
		if (!$viewer) return;
		const heightAt: HeightAt = (lat, lon) => {
			const h = $viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
			return isNum(h) ? h : undefined;
		};
		$terrain.set(heightAt);
		return () => $terrain.set(null);
	}, [$viewer]);

	// Stations, their VLOS rings and their sight lines. Rebuilt on any plan
	// change: there are a few dozen at most, and a rebuild cannot leave a ring
	// behind for a station that moved.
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

			// The VLOS ring, on the ground.
			const ring: Cartesian3[] = [];
			const N = 96;
			for (let k = 0; k <= N; k++) {
				const th = (2 * Math.PI * k) / N;
				const dLat = (plan.vlosM * Math.cos(th)) / 111_320;
				const dLon = (plan.vlosM * Math.sin(th)) / (111_320 * Math.cos(CesiumMath.toRadians(st.lat)));
				ring.push(Cartesian3.fromDegrees(st.lon + dLon, st.lat + dLat));
			}
			add({ polyline: { positions: ring, width: 1.5, material: color.withAlpha(0.5), clampToGround: true } });

			// The sight line to the aircraft, coloured by what it meets. Judged
			// twice a second, not per frame: 64 terrain reads per station.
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

	// Placing: a click on the ground drops the role being placed; a click on a
	// station picks it up, and the next click on the ground puts it down there.
	// And at any time, a station can be dragged across the ground.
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
			// One click, one station: the panel's role and Move buttons start
			// each placing, so a stray click afterwards adds nothing.
			if (placing.mode === "move") updateStation(placing.id, { lat, lon });
			else addStation(placing.role, lat, lon);
			setPlacingTarget(null);
		}, ScreenSpaceEventType.LEFT_CLICK);

		// Dragging. The globe's own pan is off for the drag, or the map would
		// slide out from under the person being moved. Each move is saved, so
		// the ring and the sight line follow and the panel re-checks.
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
			// A grab hand over a station says it can be moved. Picking is
			// not free, so a few times a second is enough for a cursor.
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

	// The ground eye view.
	useEffect(() => {
		if (!$viewer) return;
		const scene = $viewer.scene;
		const camera = $viewer.camera;
		// What entering the view changed, put back on leaving it.
		let saved: {
			follow: boolean; triad: boolean; plane: boolean; clearance: boolean; fov: number;
			position: Cartesian3; direction: Cartesian3; up: Cartesian3;
			clock: JulianDate | null;
		} | null = null;
		// The ground under the current station. getHeight first (instant, from
		// loaded tiles), then the terrain provider's own answer, which is right
		// even where the tiles have not streamed in yet.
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
				// The plumb line to the terrain is not something anyone on the
				// ground can see either.
				$showClearance.set(on ? false : saved.clearance);
			}
		};

		const enter = () => {
			const frustum = camera.frustum as PerspectiveFrustum;
			saved = {
				follow: $followAircraft.get(), triad: $showTriad.get(), plane: $showHorizPlane.get(),
				clearance: $showClearance.get(),
				fov: frustum.fov ?? CesiumMath.toRadians(NATURAL_FOV_DEG),
				// World frame. While the chase camera tracks the aircraft,
				// camera.position is relative to the aircraft, and restoring
				// that as a world position put the camera near the earth's
				// centre: "back to map" showed a blank blue screen.
				position: Cartesian3.clone(camera.positionWC), direction: Cartesian3.clone(camera.directionWC),
				up: Cartesian3.clone(camera.upWC),
				clock: null,
			};
			// Without the sim's time of day the clock is this computer's, and
			// at night the sky is black and the aircraft is a speck on nothing.
			// Show midday at the station instead, and say so (EyeView).
			const st = station();
			if (st && $aircraftStore.get()?.sunEpochMs === undefined) {
				saved.clock = JulianDate.clone($viewer.clock.currentTime);
				$viewer.clock.currentTime = JulianDate.fromDate(new Date(solarNoonMs(st.lon)));
				$eyeMidday.set(true);
			}
			$followAircraft.set(false);
			$viewer.trackedEntity = undefined;
			$eyeTracking.set(true);
			// The person stands still: the globe's own pan, tilt and zoom
			// would walk the camera away from the station. A drag turns the
			// head and the wheel zooms instead (below).
			scene.screenSpaceCameraController.enableInputs = false;
			realism($eyeRealistic.get());
		};

		const leave = () => {
			if (!saved) return;
			const s = saved;
			realism(false);
			saved = null;
			// Give the clock back, unless the sim has started driving it since.
			if (s.clock && $aircraftStore.get()?.sunEpochMs === undefined) $viewer.clock.currentTime = s.clock;
			$eyeMidday.set(false);
			scene.screenSpaceCameraController.enableInputs = true;
			(camera.frustum as PerspectiveFrustum).fov = s.fov;
			camera.lookAtTransform(Matrix4.IDENTITY);
			camera.setView({ destination: s.position, orientation: { direction: s.direction, up: s.up } });
			$followAircraft.set(s.follow);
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
				// The target in this person's own east-north-up frame: its
				// bearing and its elevation above their horizon. No aircraft:
				// the horizon to the north, so the view still shows the field.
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

		// A ring around the aircraft in the naked-eye view. The aircraft stays
		// at its true size, but a screen resolves about 4x worse than an eye (a
		// pixel here is ~4 arcmin; an eye picks out ~1), so a glider seen side-on
		// from 600 m -- a fuselage half a pixel tall -- is simply not drawn, where
		// the person standing there would see it. The ring says where to look;
		// the binoculars do not need it.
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

		// Looking around. A drag turns the head (and lets go of the aircraft);
		// the wheel zooms, finer at higher power, as a zoom glass would.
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
		// Following the aircraft again is a way out of the ground view too.
		const unsubFollow = $followAircraft.subscribe((on) => { if (on && saved) $eyeStation.set(null); });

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

"use client";

import { useEffect, useRef } from "react";
import { useStore } from "@nanostores/react";
import {
	ArcType,
	BoundingSphere,
	Cartesian2,
	Cartesian3,
	Cartographic,
	CallbackProperty,
	CallbackPositionProperty,
	Color,
	ColorGeometryInstanceAttribute,
	ColorMaterialProperty,
	ComponentDatatype,
	Entity,
	Geometry,
	GeometryAttribute,
	GeometryInstance,
	HeadingPitchRoll,
	Math as CesiumMath,
	Matrix3,
	Matrix4,
	PerInstanceColorAppearance,
	PolygonHierarchy,
	Primitive,
	PrimitiveType,
	PropertyBag,
	Quaternion,
	ScreenSpaceEventHandler,
	SceneMode,
	ScreenSpaceEventType,
	Transforms,
} from "cesium";

import { $viewerStore } from "@/stores/cesium.store";
import {
	$aircraftStore, $trailChunks, $trailTail, $targetChunks, $targetTail,
	$aircraftEntityStore, hasFix,
} from "@/stores/aircraft.store";
import { isNum } from "@/lib/flightGeometry";
import {
	$showTriad, $showHorizPlane, $followAircraft, $exaggerateSurfaces, SURFACE_EXAGGERATION, $showWingLoads,
} from "@/stores/viewControls.store";
import { $linkState } from "@/stores/link.store";
import { $eyeStation, $opsEdit } from "@/stores/ops.store";
import { pushStatus } from "@/stores/statustext.store";
import { telemetryClient } from "@/services/telemetry";
import { IS_VIEW } from "@/lib/envs";
import { nodeTransformations } from "@/lib/modelAnimation";
import { MODEL_URL, loadModelMeta } from "@/stores/modelMeta.store";
import { dimmed, overlayLight } from "@/lib/overlayLight";
import { easedPose, startPoseEasing } from "@/lib/poseEase";

// Opaque on purpose: a translucent line records no depth, so the cloud pass (cloudSky.ts) drew distant cloud over a nearer line.
const TRACK_COLOR = Color.CYAN;
const TARGET_COLOR = Color.ORANGE;
const PLANE_FILL = Color.WHITE.withAlpha(0.15);
const PLANE_EDGE = Color.WHITE.withAlpha(0.7);
const fillScratch = new Color();
const edgeScratch = new Color();

// Live aircraft: a glTF model driven by MAVLink pose plus a flight-path trail; entities read the store inside CallbackProperty.
export default function Aircraft() {
	const $viewer = useStore($viewerStore);
	const entitiesRef = useRef<string[]>([]);

	const showTriad = useStore($showTriad);
	const showHorizPlane = useStore($showHorizPlane);

	const axesRef = useRef<Entity[]>([]);
	const horizPlaneRef = useRef<Entity | null>(null);

	// The telemetry client is a shared singleton, so the command controls send over the same socket.
	useEffect(() => {
		telemetryClient.connect();
		return () => telemetryClient.disconnect();
	}, []);

	useEffect(() => {
		if (!$viewer) return;

		entitiesRef.current.forEach((id) => $viewer.entities.removeById(id));

		// Drawn at the eased pose (lib/poseEase), so the aircraft moves at the display's rate, not in 40 ms steps.
		const stopEasing = startPoseEasing();

		const positionProp = new CallbackPositionProperty(() => {
			const p = easedPose();
			return p ? Cartesian3.fromDegrees(p.lon, p.lat, p.alt) : undefined;
		}, false);

		// Reconciles the glTF's authoring axes with Cesium's body frame (heading, pitch, roll in deg).
		const CORRECTION = HeadingPitchRoll.fromDegrees(0, 90, 180);
		const correctionQuat = Quaternion.fromHeadingPitchRoll(CORRECTION);

		// This source has pitch and roll about swapped axes for our frame, so they go into the swapped HPR slots. Model, triad and plane share this one builder.
		function flightQuat(position: Cartesian3, f: { yaw?: number; pitch?: number; roll?: number }): Quaternion {
			const hpr = new HeadingPitchRoll(f.yaw ?? 0, -(f.roll ?? 0), f.pitch ?? 0);
			return Transforms.headingPitchRollQuaternion(position, hpr);
		}

		function currentOrientation(): Quaternion | undefined {
			const p = easedPose();
			if (!p) return undefined;
			const position = Cartesian3.fromDegrees(p.lon, p.lat, p.alt);
			return Quaternion.multiply(flightQuat(position, p), correctionQuat, new Quaternion());
		}

		const orientationProp = new CallbackProperty(() => currentOrientation(), false);

		const model = $viewer.entities.add({
			position: positionProp,
			orientation: orientationProp,
			// Shows even if the glTF fails to load, and gives the entity a bounding sphere for camera framing.
			point: {
				pixelSize: 12,
				color: Color.YELLOW,
				outlineColor: Color.BLACK,
				outlineWidth: 1,
			},
			model: {
				// True size (the glTF is in metres, ~7 m span); the yellow point keeps it locatable when zoomed out.
				uri: MODEL_URL,
				scale: 1.0,
			},
			// Chase-camera offset (east, north, up, m): close enough to see the control surfaces on a 6 m aircraft.
			viewFrom: new Cartesian3(-30, 0, 12),
		});

		// Surfaces, propeller and lift bars move as the model's glTF extras say (stores/modelMeta, lib/modelAnimation).
		let animating = true;
		let drawn = 0;   // frames actually rendered: preRender fires only for those
		const countFrame = $viewer.scene.preRender.addEventListener(() => { drawn++; });
		void loadModelMeta().then((meta) => {
			if (!animating || !meta?.animation || $viewer.isDestroyed() || !model.model) return;
			model.model.nodeTransformations = new PropertyBag(nodeTransformations(meta.animation, {
				frame: () => $aircraftStore.get(),
				frameNumber: () => drawn,
				surfaceGain: () => ($exaggerateSurfaces.get() ? SURFACE_EXAGGERATION : 1),
				showLiftBars: () => $showWingLoads.get(),
			}));
		});

		// Body-frame triad from the flight orientation: X red (forward), Y green, Z blue.
		const AXIS_LEN = 15; // metres
		const bodyRot = () => {
			const p = easedPose();
			if (!p) return undefined;
			const position = Cartesian3.fromDegrees(p.lon, p.lat, p.alt);
			return { position, rot: Matrix3.fromQuaternion(flightQuat(position, p), new Matrix3()) };
		};
		function axisLine(axis: Cartesian3, color: Color): Entity {
			return $viewer!.entities.add({
				polyline: {
					width: 3,
					material: color,
					arcType: ArcType.NONE,
					positions: new CallbackProperty(() => {
						const b = bodyRot();
						if (!b) return undefined;
						const dir = Matrix3.multiplyByVector(b.rot, axis, new Cartesian3());
						const tip = Cartesian3.add(
							b.position,
							Cartesian3.multiplyByScalar(dir, AXIS_LEN, new Cartesian3()),
							new Cartesian3(),
						);
						return [b.position, tip];
					}, false),
				},
			});
		}
		const axisX = axisLine(new Cartesian3(1, 0, 0), Color.RED);
		const axisY = axisLine(new Cartesian3(0, 1, 0), Color.GREEN);
		const axisZ = axisLine(new Cartesian3(0, 0, 1), Color.BLUE);
		axesRef.current = [axisX, axisY, axisZ];

		// The local horizontal plane: an always-level east-north quad at the aircraft, the reference for pitch and bank.
		const PLANE_HALF = 12; // metres, half-extent of the quad
		const horizPlaneCorners = () => {
			const p = easedPose();
			if (!p) return undefined;
			const position = Cartesian3.fromDegrees(p.lon, p.lat, p.alt);
			const enu = Matrix4.getMatrix3(Transforms.eastNorthUpToFixedFrame(position), new Matrix3());
			const east = Matrix3.getColumn(enu, 0, new Cartesian3());
			const north = Matrix3.getColumn(enu, 1, new Cartesian3());
			const corner = (se: number, sn: number) => {
				const p = Cartesian3.clone(position, new Cartesian3());
				Cartesian3.add(p, Cartesian3.multiplyByScalar(east, se * PLANE_HALF, new Cartesian3()), p);
				Cartesian3.add(p, Cartesian3.multiplyByScalar(north, sn * PLANE_HALF, new Cartesian3()), p);
				return p;
			};
			return [corner(1, 1), corner(1, -1), corner(-1, -1), corner(-1, 1)];
		};
		const horizPlane = $viewer.entities.add({
			// Shown only outside 3D; see placePlane below.
			show: false,
			polygon: {
				hierarchy: new CallbackProperty(() => {
					const c = horizPlaneCorners();
					return c ? new PolygonHierarchy(c) : undefined;
				}, false),
				perPositionHeight: true,
				// Dimmed at night (lib/overlayLight), like every unlit overlay.
				material: new ColorMaterialProperty(new CallbackProperty(() => dimmed(PLANE_FILL, fillScratch), false)),
				outline: true,
				outlineColor: new CallbackProperty(() => dimmed(PLANE_EDGE, edgeScratch), false),
			},
		});
		horizPlaneRef.current = horizPlane;

		// The same quad built once for 3D and carried by a model matrix (honoured only in 3D). MEASURED (production build, headless M1 over
		// Metal, 25 Hz): a CallbackProperty polygon is rebuilt on every clock tick, the largest per-frame cost the console added.
		const quad = new Float64Array([
			PLANE_HALF, PLANE_HALF, 0, PLANE_HALF, -PLANE_HALF, 0,
			-PLANE_HALF, -PLANE_HALF, 0, -PLANE_HALF, PLANE_HALF, 0,
		]);
		const quadSphere = new BoundingSphere(Cartesian3.ZERO, PLANE_HALF * Math.SQRT2);
		const position = (values: Float64Array) => new GeometryAttribute({
			componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values,
		});
		const planeFill = $viewer.scene.primitives.add(new Primitive({
			geometryInstances: new GeometryInstance({
				geometry: new Geometry({
					attributes: {
						position: position(quad),
						normal: new GeometryAttribute({
							componentDatatype: ComponentDatatype.FLOAT, componentsPerAttribute: 3,
							values: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
						}),
					} as never,
					indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
					primitiveType: PrimitiveType.TRIANGLES,
					boundingSphere: quadSphere,
				}),
				id: "fill",
				attributes: { color: ColorGeometryInstanceAttribute.fromColor(PLANE_FILL) },
			}),
			appearance: new PerInstanceColorAppearance({ closed: false, flat: false, translucent: true }),
			asynchronous: false,
			show: false,
		})) as Primitive;
		const planeOutline = $viewer.scene.primitives.add(new Primitive({
			geometryInstances: new GeometryInstance({
				geometry: new Geometry({
					attributes: { position: position(quad) } as never,
					indices: new Uint16Array([0, 1, 1, 2, 2, 3, 3, 0]),
					primitiveType: PrimitiveType.LINES,
					boundingSphere: quadSphere,
				}),
				id: "edge",
				attributes: { color: ColorGeometryInstanceAttribute.fromColor(PLANE_EDGE) },
			}),
			appearance: new PerInstanceColorAppearance({
				flat: true, translucent: true,
				renderState: { lineWidth: 1 },   // the entity outline default, which no GPU clamps
			}),
			asynchronous: false,
			show: false,
		})) as Primitive;
		// Before each frame: carry the quad to the drawn pose and decide which of the two draws it.
		let planeLight = 1;    // the overlay light the primitives' colours were last set for
		const placePlane = $viewer.scene.preUpdate.addEventListener(() => {
			const wanted = $showHorizPlane.get();
			const in3D = $viewer.scene.mode === SceneMode.SCENE3D;
			const p = in3D && wanted ? easedPose() : null;
			if (p) {
				Transforms.eastNorthUpToFixedFrame(
					Cartesian3.fromDegrees(p.lon, p.lat, p.alt), undefined, planeFill.modelMatrix,
				);
				Matrix4.clone(planeFill.modelMatrix, planeOutline.modelMatrix);
				// Dimmed at night like the entity path; written only when the light has moved.
				const light = overlayLight();
				if (light !== planeLight && planeFill.ready && planeOutline.ready) {
					planeLight = light;
					planeFill.getGeometryInstanceAttributes("fill").color =
						ColorGeometryInstanceAttribute.toValue(dimmed(PLANE_FILL, fillScratch, light));
					planeOutline.getGeometryInstanceAttributes("edge").color =
						ColorGeometryInstanceAttribute.toValue(dimmed(PLANE_EDGE, edgeScratch, light));
				}
			}
			planeFill.show = planeOutline.show = p !== null;
			const entityShown = wanted && !in3D;
			if (horizPlane.show !== entityShown) horizPlane.show = entityShown;
		});

		// The flight path is frozen chunks plus one short tail. MEASURED: a polyline whose positions array changes re-uploads its whole buffer
		// (3000 points at 6.3 changes/s = 17,500 points/s, 420 KB/s); chunks upload once, 22x less. ArcType.NONE: fixes are metres apart.
		const chunkEntities: Entity[] = [];
		const syncChunks = (chunks: readonly Cartesian3[][]) => {
			while (chunkEntities.length < chunks.length) {
				const idx = chunkEntities.length;
				chunkEntities.push($viewer.entities.add({
					polyline: {
						positions: chunks[idx] as Cartesian3[],  // static: uploaded once, never again
						width: 2,
						material: TRACK_COLOR,
						arcType: ArcType.NONE,
					},
				}));
			}
			while (chunkEntities.length > chunks.length) {
				const e = chunkEntities.pop();
				if (e) $viewer.entities.remove(e);
			}
			$viewer.scene.requestRender();
		};
		syncChunks($trailChunks.get());
		const unsubChunks = $trailChunks.subscribe(syncChunks);

		const trail = $viewer.entities.add({
			polyline: {
				positions: new CallbackProperty(() => $trailTail.get(), false),
				width: 2,
				material: TRACK_COLOR,
				arcType: ArcType.NONE,
			},
		});

		// The commanded setpoint path (POSITION_TARGET_GLOBAL_INT) in orange: divergence from the cyan track is the tracking error.
		const targetChunkEntities: Entity[] = [];
		const syncTargetChunks = (chunks: readonly Cartesian3[][]) => {
			while (targetChunkEntities.length < chunks.length) {
				const idx = targetChunkEntities.length;
				targetChunkEntities.push($viewer.entities.add({
					polyline: {
						positions: chunks[idx] as Cartesian3[],
						width: 2,
						material: TARGET_COLOR,
						arcType: ArcType.NONE,
					},
				}));
			}
			while (targetChunkEntities.length > chunks.length) {
				const e = targetChunkEntities.pop();
				if (e) $viewer.entities.remove(e);
			}
			$viewer.scene.requestRender();
		};
		syncTargetChunks($targetChunks.get());
		const unsubTargetChunks = $targetChunks.subscribe(syncTargetChunks);

		const targetTrail = $viewer.entities.add({
			polyline: {
				positions: new CallbackProperty(() => $targetTail.get(), false),
				width: 2,
				material: TARGET_COLOR,
				arcType: ArcType.NONE,
			},
		});

		// The single point PX4 is steering toward.
		const targetPoint = $viewer.entities.add({
			position: new CallbackPositionProperty(() => {
				const f = $aircraftStore.get();
				if (!f || !hasFix(f.targetLat, f.targetLon) || !isNum(f.alt)) {
					return undefined;
				}
				return Cartesian3.fromDegrees(f.targetLon!, f.targetLat!, f.alt);
			}, false),
			point: {
				pixelSize: 9,
				color: Color.ORANGE,
				outlineColor: Color.BLACK,
				outlineWidth: 1,
			},
		});

		entitiesRef.current = [
			model.id, trail.id, targetTrail.id, targetPoint.id,
			axisX.id, axisY.id, axisZ.id, horizPlane.id,
		];
		$aircraftEntityStore.set(model);
		// Follow is applied here, where the entity lives, so the View panel closing does not cancel it.
		const unsubFollow = $followAircraft.subscribe((on) => {
			if ($viewer.isDestroyed()) return;
			if (on) $viewer.trackedEntity = model;
			else if ($viewer.trackedEntity === model) $viewer.trackedEntity = undefined;
		});

		// Fly to here: double-click (so it does not fight drag/zoom) commands a reposition; gs enforces authority and its ack goes to the status log.
		const clickHandler = new ScreenSpaceEventHandler($viewer.scene.canvas);
		clickHandler.setInputAction((movement: { position: Cartesian2 }) => {
			if (IS_VIEW) return;  // the viewer never commands a reposition
			if ($linkState.get() !== "alive") return;
			// Placing crew stations, or looking from one: a double-click is a gesture at the plan, not a command.
			if ($opsEdit.get() || $eyeStation.get()) return;
			const cart = $viewer.camera.pickEllipsoid(
				movement.position,
				$viewer.scene.globe.ellipsoid,
			);
			if (!cart) return;
			const geo = Cartographic.fromCartesian(cart);
			const lat = CesiumMath.toDegrees(geo.latitude);
			const lon = CesiumMath.toDegrees(geo.longitude);
			// Hold the aircraft's current altitude (amsl).
			const alt = $aircraftStore.get()?.alt ?? 0;
			pushStatus(6, `fly-to ${lat.toFixed(5)}, ${lon.toFixed(5)}`);
			telemetryClient
				.sendCommand("reposition", { lat, lon, alt })
				.then((ack) => pushStatus(ack.ok ? 6 : 4, `reposition: ${ack.text}`))
				.catch((err) => pushStatus(4, `reposition failed: ${err instanceof Error ? err.message : "error"}`));
		}, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

		// Fly to the aircraft once, on the first fix, unless following.
		let flown = false;
		const unsubscribe = $aircraftStore.subscribe((f) => {
			if (flown || !f || !hasFix(f.lat, f.lon) || !isNum(f.alt)) {
				return;
			}
			flown = true;
			if ($followAircraft.get()) return;   // the chase camera already has it
			$viewer.camera.flyTo({
				destination: Cartesian3.fromDegrees(f.lon!, f.lat!, f.alt! + 1200),
				duration: 1.5,
			});
		});

		return () => {
			stopEasing();
			unsubFollow();
			if (!$viewer.isDestroyed() && $viewer.trackedEntity === model) $viewer.trackedEntity = undefined;
			animating = false;
			countFrame();
			unsubscribe();
			unsubChunks();
			unsubTargetChunks();
			chunkEntities.forEach((e) => $viewer.entities.remove(e));
			targetChunkEntities.forEach((e) => $viewer.entities.remove(e));
			chunkEntities.length = 0;
			targetChunkEntities.length = 0;
			clickHandler.destroy();
			$aircraftEntityStore.set(null);
			axesRef.current = [];
			horizPlaneRef.current = null;
			placePlane();
			if (!$viewer.isDestroyed()) {
				$viewer.scene.primitives.remove(planeFill);
				$viewer.scene.primitives.remove(planeOutline);
			}
			entitiesRef.current.forEach((id) => $viewer.entities.removeById(id));
			entitiesRef.current = [];
		};
	}, [$viewer]);

	useEffect(() => {
		axesRef.current.forEach((e) => (e.show = showTriad));
		$viewer?.scene.requestRender();
	}, [showTriad, $viewer]);
	useEffect(() => {
		// placePlane decides per frame which one shows; this only asks for that frame.
		$viewer?.scene.requestRender();
	}, [showHorizPlane, $viewer]);

	return null;
}

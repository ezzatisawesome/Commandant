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
	Entity,
	LabelStyle,
	Math as CesiumMath,
	SceneTransforms,
	ScreenSpaceEventHandler,
	ScreenSpaceEventType,
	VerticalOrigin,
} from "cesium";

import { $viewerStore } from "@/scene/cesium.store";
import { $handleDrag } from "@/mission/drag.store";
import { isGrabId, isOverHandle, withinReach } from "@/scene/pickTag";
import { isTouchPrimary } from "@/scene/touchCamera";

// The cursor's plumb line: a vertical rod over the picked ground point, a ring where it lands, and lat/lon/terrain elevation beside its head.
// It hides over a grabbable handle, and while one is HELD ($handleDrag) it plants where the drag began, turns aqua and shows the drag's label.

const STEM_MIN_M = 120;   // always stand this tall, even flat-on from above
const STEM_FRAC = 0.04;   // ...and taller as the camera pulls back

const IDLE = Color.WHITE;
const HELD = Color.AQUA;

export default function CursorGround() {
	const $viewer = useStore($viewerStore);

	useEffect(() => {
		if (!$viewer) return;
		// Not on a touch screen: Cesium synthesises one MOUSE_MOVE per touch, so the rod would sit where the operator last tapped.
		if (isTouchPrimary()) return;

		// The live cursor target, read by the callbacks below, so a mouse-move is an assignment and a requestRender, not a rebuild.
		let ground: Cartographic | null = null;
		let stem = STEM_MIN_M;

		const atHeight = (extra: number): Cartesian3 | undefined =>
			ground
				? Cartesian3.fromDegrees(
					CesiumMath.toDegrees(ground.longitude),
					CesiumMath.toDegrees(ground.latitude),
					ground.height + extra,
				)
				: undefined;

		const groundPos = () => atHeight(0);
		const topPos = () => atHeight(stem);
		const held = () => $handleDrag.get() !== null;
		const tint = (alpha: number) => (held() ? HELD : IDLE).withAlpha(alpha);

		const ents: Entity[] = [];

		ents.push($viewer.entities.add({
			polyline: {
				positions: new CallbackProperty(() => {
					const a = topPos();
					const b = groundPos();
					return a && b ? [a, b] : undefined;
				}, false),
				width: new CallbackProperty(() => (held() ? 3 : 1.5), false) as unknown as number,
				material: new ColorMaterialProperty(new CallbackProperty(() => tint(held() ? 0.9 : 0.6), false)),
				arcType: ArcType.NONE,
			},
		}));

		// The head dot, at the TOP of the stem (at the foot it overlapped the ring), depth test off so it survives a grazing view.
		ents.push($viewer.entities.add({
			position: new CallbackPositionProperty(topPos, false),
			point: {
				pixelSize: new CallbackProperty(() => (held() ? 9 : 6), false) as unknown as number,
				color: new CallbackProperty(() => tint(0.85), false) as unknown as Color,
				outlineColor: Color.BLACK.withAlpha(0.8),
				outlineWidth: 1,
				disableDepthTestDistance: Number.POSITIVE_INFINITY,
			},
		}));

		// The landing ring, readable from straight down where the stem foreshortens to nothing.
		ents.push($viewer.entities.add({
			position: new CallbackPositionProperty(groundPos, false),
			ellipse: {
				semiMajorAxis: new CallbackProperty(() => stem * 0.12, false) as unknown as number,
				semiMinorAxis: new CallbackProperty(() => stem * 0.12, false) as unknown as number,
				height: new CallbackProperty(() => ground?.height ?? 0, false) as unknown as number,
				// Outline only: a transparent fill with callback radii was re-tessellated every frame and took a slot in every drillPick under the pointer.
				fill: false,
				outline: true,
				outlineColor: new CallbackProperty(() => tint(0.45), false) as unknown as Color,
			},
		}));

		// Ground truth beside the head: the numbers a position alone cannot say.
		ents.push($viewer.entities.add({
			position: new CallbackPositionProperty(topPos, false),
			label: {
				text: new CallbackProperty(() => {
					if (!ground) return "";
					const drag = $handleDrag.get();
					if (drag) return drag.label;
					const lat = CesiumMath.toDegrees(ground.latitude);
					const lon = CesiumMath.toDegrees(ground.longitude);
					return `${lat.toFixed(5)}, ${lon.toFixed(5)}\n${Math.round(ground.height)} m MSL`;
				}, false),
				font: new CallbackProperty(() => (held() ? "bold 11px monospace" : "10px monospace"), false) as unknown as string,
				fillColor: new CallbackProperty(() => tint(held() ? 1 : 0.8), false) as unknown as Color,
				style: LabelStyle.FILL,
				verticalOrigin: VerticalOrigin.BOTTOM,
				// Clear of the head dot at this same position.
				pixelOffset: new Cartesian2(12, -6),
				disableDepthTestDistance: Number.POSITIVE_INFINITY,
			},
		}));

		let shown = false;
		const setShown = (next: boolean) => {
			shown = next;
			for (const e of ents) e.show = next;
		};
		setShown(false);

		const handler = new ScreenSpaceEventHandler($viewer.scene.canvas);

		// Could a handle be under this pixel at all? Answered from the handles' own screen positions before asking the scene.
		// MEASURED (headless M1, Metal, loiter, mouse sweeping the globe): the drillPick was 229 ms of main-thread time per second of mouse movement, 42 % of the page; it now runs only within HANDLE_REACH_PX of a handle.
		const scratchPx = new Cartesian2();
		const handleNear = (px: Cartesian2): boolean => {
			const scene = $viewer.scene;
			const time = $viewer.clock.currentTime;
			for (const e of $viewer.entities.values) {
				if (!isGrabId(e.id) || !e.isShowing) continue;
				const at = e.position?.getValue(time);
				if (!at) continue;
				const s = SceneTransforms.worldToWindowCoordinates(scene, at, scratchPx);
				if (s && withinReach(s, px)) return true;
			}
			return false;
		};

		const canvas = $viewer.scene.canvas;
		const setPointer = (c: string) => { if (canvas.style.cursor !== c) canvas.style.cursor = c; };
		// Set once a held drag has planted the rod; cleared on release.
		let planted = false;
		const unsubDrag = $handleDrag.subscribe((d) => {
			setPointer(d ? "grabbing" : "");
			if (!d) planted = false;
			if (!$viewer.isDestroyed()) $viewer.scene.requestRender();
		});

		// Stand the rod on the ground under a pixel, or hide it off the globe.
		const placeAt = (px: Cartesian2) => {
			const scene = $viewer.scene;
			// Terrain first so the stem stands on the hill being looked at; the ellipsoid is the fallback while tiles stream.
			const ray = scene.camera.getPickRay(px);
			const hit = (ray ? scene.globe.pick(ray, scene) : undefined)
				?? scene.camera.pickEllipsoid(px, scene.globe.ellipsoid);
			const was = ground !== null;
			if (!hit) {
				ground = null;
				if (was) { setShown(false); scene.requestRender(); }
				return;
			}
			ground = Cartographic.fromCartesian(hit);
			// Scale the stem with viewing distance.
			const dist = Cartesian3.distance(scene.camera.positionWC, hit);
			stem = Math.max(STEM_MIN_M, dist * STEM_FRAC);
			if (!was || !shown) setShown(true);
			scene.requestRender();
		};

		handler.setInputAction((m: { startPosition: Cartesian2; endPosition: Cartesian2 }) => {
			const scene = $viewer.scene;
			// A handle is held: plant the rod where the drag began (the first move starts at the press) and leave it there.
			if (held()) {
				if (!planted) { planted = true; placeAt(m.startPosition); }
				return;
			}
			// Over a draggable handle: stand down so the handle is visible. drillPick, since the topmost primitive is routinely not a handle.
			const overHandle = handleNear(m.endPosition)
				&& isOverHandle(scene.drillPick(m.endPosition, 6));
			setPointer(overHandle ? "grab" : "");
			if (overHandle) {
				if (ground !== null || shown) {
					ground = null;
					setShown(false);
					scene.requestRender();
				}
				return;
			}
			placeAt(m.endPosition);
		}, ScreenSpaceEventType.MOUSE_MOVE);

		// Leaving the canvas takes the cursor's shadow with it.
		const onLeave = () => {
			ground = null;
			setShown(false);
			if (!$viewer.isDestroyed()) $viewer.scene.requestRender();
		};
		$viewer.scene.canvas.addEventListener("pointerleave", onLeave);

		return () => {
			$viewer.scene.canvas.removeEventListener("pointerleave", onLeave);
			unsubDrag();
			setPointer("");
			handler.destroy();
			ents.forEach((e) => $viewer.entities.remove(e));
		};
	}, [$viewer]);

	return null;
}

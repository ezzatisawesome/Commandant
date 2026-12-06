"use client";

import { useEffect, useRef } from "react";
import { Cartesian3, Color, HeadingPitchRange, Math as CesiumMath, PropertyBag, Viewer } from "cesium";

import { ensureCesiumBase } from "@/scene/Globe";
import { MODEL_URL, loadModelMeta } from "@/scene/modelMeta.store";
import { modelOrientation, nodeTransformations, type SurfaceSpec } from "@/scene/modelAnimation";

// The aircraft's own model (public/models/solar-airplane.glb), alone, with each control surface at the angle
// `deg` gives for its channel ("aileron", "elevator", "rudder"), or neutral where that is null. The model, its
// orientation and its moving parts are the flight scene's (scene/modelAnimation.ts); only the angles differ.

const AT = Cartesian3.fromDegrees(0, 0, 0);

export function SurfaceViewer({ deg }: { deg: Record<string, number | null> }) {
	const host = useRef<HTMLDivElement>(null);
	const angles = useRef(deg);
	angles.current = deg;

	useEffect(() => {
		if (!host.current) return;
		ensureCesiumBase();
		const viewer = new Viewer(host.current, {
			globe: false, skyBox: false, skyAtmosphere: false, baseLayer: false,
			timeline: false, animation: false, geocoder: false, homeButton: false, sceneModePicker: false,
			navigationHelpButton: false, baseLayerPicker: false, fullscreenButton: false, infoBox: false,
			selectionIndicator: false,
		});
		viewer.creditDisplay.container.style.display = "none";
		viewer.scene.backgroundColor = Color.fromCssColorString("#0a0a0a");
		const entity = viewer.entities.add({
			position: AT,
			orientation: modelOrientation(AT, { yaw: 0, pitch: 0, roll: 0 }),
			model: { uri: MODEL_URL, scale: 1.0 },
		});
		let alive = true;
		void loadModelMeta().then((meta) => {
			if (!alive || !meta?.animation || viewer.isDestroyed() || !entity.model) return;
			entity.model.nodeTransformations = new PropertyBag(nodeTransformations(meta.animation, {
				frame: () => null,
				frameNumber: () => 0,
				showLiftBars: () => false,
				surfaceDeg: (s: SurfaceSpec) => angles.current[s.channel] ?? null,
			}));
		});
		// From behind and above the left wing: ailerons, elevator and rudder all in view.
		viewer.camera.lookAt(AT, new HeadingPitchRange(CesiumMath.toRadians(220), CesiumMath.toRadians(-22), 11));
		return () => {
			alive = false;
			setTimeout(() => { if (!viewer.isDestroyed()) viewer.destroy(); }, 0);
		};
	}, []);

	return <div ref={host} className="h-64 w-full overflow-hidden rounded border border-white/10" />;
}

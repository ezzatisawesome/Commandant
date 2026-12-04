"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";
import {
	CustomShader, LightingModel, UniformType, createGooglePhotorealistic3DTileset, type Cesium3DTileset,
} from "cesium";

import { $viewerStore } from "@/stores/cesium.store";
import { $showPhotoreal, $photorealState } from "@/stores/viewControls.store";
import { $aircraftStore } from "@/stores/aircraft.store";
import { groundLight } from "@/lib/renderQuality";

// Google's photorealistic 3D tiles: the buildings and trees of Google Earth, in
// place of the terrain and imagery while the View panel's toggle is on. They
// stream from Google through the Cesium Ion account, so they need internet (the
// field hub usually has none; the toggle then says so and the map stays as it
// was) and each load is a billed session. Google's terms require its
// attribution on screen, so the credits Globe hides are shown while they are.
// Their daylight is baked into the photographs, so the scene's lighting does
// not reach them: a small shader dims and greys them with the sim's daylight,
// as the imagery is (renderQuality groundLight), or night would be noon.
export default function PhotorealLayer() {
	const viewer = useStore($viewerStore);
	const on = useStore($showPhotoreal);

	useEffect(() => {
		if (!viewer || !on) return;
		let tileset: Cesium3DTileset | null = null;
		let cancelled = false;
		// The credits sit at the foot of the globe, where the telemetry strip
		// covers them; Google's attribution has to be seen, so it rides above
		// the strip, however tall the strip grows.
		const bottom = viewer.bottomContainer as HTMLElement;
		const strip = document.querySelector<HTMLElement>("[data-telemetry-strip]");
		const liftCredits = () => {
			bottom.style.bottom = `${strip ? Math.ceil(strip.getBoundingClientRect().height) + 4 : 0}px`;
			bottom.style.zIndex = "45";
		};
		const sizes = strip ? new ResizeObserver(liftCredits) : null;
		if (strip) sizes!.observe(strip);
		$photorealState.set("loading");
		const night = new CustomShader({
			lightingModel: LightingModel.UNLIT,
			uniforms: {
				u_brightness: { type: UniformType.FLOAT, value: 1 },
				u_saturation: { type: UniformType.FLOAT, value: 1 },
			},
			fragmentShaderText: `
				void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
					float grey = dot(material.diffuse, vec3(0.2126, 0.7152, 0.0722));
					material.diffuse = mix(vec3(grey), material.diffuse, u_saturation) * u_brightness;
				}`,
		});
		let lastDay = -1;
		const follow = () => {
			const day = $aircraftStore.get()?.daylight ?? 1;
			if (Math.abs(day - lastDay) < 0.005) return;
			lastDay = day;
			const g = groundLight(day);
			night.setUniform("u_brightness", g.brightness);
			night.setUniform("u_saturation", g.saturation);
			viewer.scene.requestRender();
		};
		const stopFollow = $aircraftStore.listen(follow);
		createGooglePhotorealistic3DTileset().then((ts) => {
			if (cancelled || viewer.isDestroyed()) { ts.destroy(); return; }
			ts.customShader = night;
			follow();
			tileset = viewer.scene.primitives.add(ts) as Cesium3DTileset;
			// The tiles carry their own ground; the globe under them would show
			// through wherever the two disagree.
			viewer.scene.globe.show = false;
			viewer.creditDisplay.container.style.display = "";
			liftCredits();
			$photorealState.set("on");
			viewer.scene.requestRender();
		}).catch((err) => {
			console.warn("photorealistic 3D tiles unavailable", err);
			if (!cancelled) $photorealState.set("unavailable");
		});
		return () => {
			cancelled = true;
			stopFollow();
			sizes?.disconnect();
			bottom.style.bottom = "";
			bottom.style.zIndex = "";
			$photorealState.set("off");
			if (viewer.isDestroyed()) return;
			if (tileset) viewer.scene.primitives.remove(tileset);
			viewer.scene.globe.show = true;
			viewer.creditDisplay.container.style.display = "none";
			viewer.scene.requestRender();
		};
	}, [viewer, on]);

	return null;
}

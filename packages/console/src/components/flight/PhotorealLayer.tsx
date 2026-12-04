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

// Google's photorealistic 3D tiles in place of terrain and imagery. They need internet and each load is a billed session; Google's terms
// require its attribution on screen. Their daylight is baked in, so a shader dims them with the sim's daylight (renderQuality groundLight).
export default function PhotorealLayer() {
	const viewer = useStore($viewerStore);
	const on = useStore($showPhotoreal);

	useEffect(() => {
		if (!viewer || !on) return;
		let tileset: Cesium3DTileset | null = null;
		let cancelled = false;
		// Google's attribution has to be seen, so the credits ride above the telemetry strip, however tall it grows.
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
			// The tiles carry their own ground; the globe under them would show through where the two disagree.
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

"use client";

import { useEffect } from "react";
import { $mapImagery, $mapTerrain } from "@/scene/map.store";
import { Viewer, Ion, createWorldTerrainAsync, ArcGisMapServerImageryProvider } from "cesium";

import envs from "@/shell/envs";
import { $viewerStore } from "@/scene/cesium.store";
import { driveRendering } from "@/scene/driveRendering";
import { applyQuality, QUALITY } from "@/scene/renderQuality";
import { applyTouchCamera } from "@/scene/touchCamera";

/** Cesium fetches Workers/Assets/Widgets from here (copied by scripts/copy-cesium.mjs): set before any Viewer. */
export function ensureCesiumBase() {
	(window as unknown as { CESIUM_BASE_URL: string }).CESIUM_BASE_URL = "/cesium";
}

// Generic Cesium globe: owns only the Viewer and container; domain layers add entities via $viewerStore.
export default function Globe() {

	useEffect(() => {
		// Two Viewers on one element throws (React dev remounts / Strict Mode).
		if ($viewerStore.get()) return;

		// Cesium fetches Workers/Assets/Widgets from here (copied by scripts/copy-cesium.mjs). Set before creating the Viewer.
		ensureCesiumBase();

		// Tile-caching service worker: fast reloads and offline regions. Safe to call repeatedly.
		if ("serviceWorker" in navigator) {
			navigator.serviceWorker
				.register("/cesium-sw.js")
				.catch((err) => console.warn("Cesium SW registration failed", err));
		}

		Ion.defaultAccessToken = envs.CESIUM_KEY;
		const viewer = new Viewer("cesiumContainer", {
			// On-demand rendering: otherwise a parked aircraft still cost ~60 fps of globe. driveRendering() below requests frames when data moves.
			requestRenderMode: true,
			// Redraw at least this often so the sun angle, atmosphere and terrain streaming keep up when data is static.
			maximumRenderTimeChange: 0.5,
			timeline: false,
			geocoder: false, // Search button
			homeButton: false,
			navigationHelpButton: false,
			baseLayerPicker: false, // Imagery layer picker
			sceneModePicker: true, // Need this functionality
			animation: false,
			fullscreenButton: false,
			infoBox: false, // sandboxed iframe (top-right) that overlaps the HUD + throws a sandbox console error
			selectionIndicator: false,
			// No default base layer: it would start Cesium World Imagery (Bing) only to be thrown away. MEASURED on a cold load: Esri was in
			// place by ~750 ms and the Bing metadata had not returned (~1,050 ms). Time to a loaded globe is unchanged, ~2.2 s.
			baseLayer: false,
		});
		viewer.creditDisplay.container.style.display = "none"; // Hide Cesium logo
		(window as unknown as { __cesiumViewer: typeof viewer }).__cesiumViewer = viewer; // handy for debugging / tests
		$viewerStore.set(viewer);

		// Day/night: the globe is shaded from the sun's position, and the clock follows the sim's time of day (telemetry `sunEpochMs`).
		viewer.scene.globe.enableLighting = true;
		// Night itself (dark ground, haze, stars) follows the sim's `daylight` (renderQuality.applyDaylight).
		viewer.clock.shouldAnimate = false; // time comes from telemetry, not wall-clock

		// Cesium World Terrain with normals (renderQuality.terrainNormals). Loads async; guard against the viewer being destroyed first.
		createWorldTerrainAsync({ requestVertexNormals: QUALITY.terrainNormals }).then((terrainProvider) => {
			if (!viewer.isDestroyed()) viewer.terrainProvider = terrainProvider;
			$mapTerrain.set("ok");
		}).catch(() => {
			// No internet is the normal field condition on this hub: keep the flat ellipsoid, and say why the hills are missing.
			$mapTerrain.set("unavailable");
		});

		// Esri World Imagery: crisper than the default, no key. Loads async.
		ArcGisMapServerImageryProvider.fromUrl(
			"https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer",
		).then((esri) => {
			if (viewer.isDestroyed()) return;
			viewer.imageryLayers.removeAll();
			viewer.imageryLayers.addImageryProvider(esri);
			$mapImagery.set("ok");
		}).catch(() => {
			// Offline there is no imagery to fall back to: say so, while the aircraft, mission and fence keep being drawn.
			$mapImagery.set("unavailable");
		});

		// Quality settings (scene/renderQuality.ts): measured, this removes two full-screen antialiasing passes per frame and roughly halves first-load tile traffic.
		applyQuality(viewer);

		// Gesture feel (scene/touchCamera.ts), applied unconditionally so the practice console behaves like the one in the hand.
		applyTouchCamera(viewer);

		// What makes requestRenderMode safe with CallbackProperty-driven entities.
		const stopDriving = driveRendering(viewer);

		// Cleanup: clear the shared store, then destroy THIS viewer once the unmount is over. Leaving the page
		// (Flight -> Console, inside the shell) unmounts the globe and every layer in one commit, and a layer's
		// cleanup removes its entities from the viewer it was given: destroyed first, that threw.
		return () => {
			stopDriving();
			$viewerStore.set(null);
			setTimeout(() => { if (!viewer.isDestroyed()) viewer.destroy(); }, 0);
		};
	}, []);

	return (
		// `dvh`, not `vh`: on mobile `100vh` ignores the browser's toolbars, so the globe was ~90 px too tall. `w-full`: `w-screen` overflows past a scrollbar gutter.
		<div id="cesiumContainer" className="h-[100dvh] w-full" />
	);
}

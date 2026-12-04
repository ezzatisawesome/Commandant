"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";
import {
	Cartesian3, Color, Ellipsoid, JulianDate, Matrix3, Simon1994PlanetaryPositions, SunLight, Transforms,
} from "cesium";

import { $viewerStore } from "@/stores/cesium.store";
import { $aircraftStore, hasFix } from "@/stores/aircraft.store";
import { $showClouds } from "@/stores/viewControls.store";
import { bakeNoise, easeCover, fieldQuantiles, layerFor, thresholdFor } from "@/lib/cloudField";
import { addCloudSky, type CloudSky, type CloudState } from "@/components/flight/cloudSky";
import type { TelemetryFrame } from "@/types/app";

// The weather as someone outside sees it: cloud coming over the field, and the
// light going grey under it. Driven by the sim's `cloudCover` (gs SCENE_KEYS),
// which every console gets and none shows as a reading, so a crew drilling a
// cloud sees it in the sky and has to find what it does in the instruments.
// The cloud itself is cloudSky.ts; `daylight` darkens it at night, and the
// sun's height (from the sim's clock) warms it at dawn and dusk. A change in
// cover fades in over a few seconds, so cloud rolls in and clears like weather.

/** Cesium's sun light at its default strength. */
const SUN_INTENSITY = 2.0;
/** Below this sun height the light warms, to amber at the horizon. */
const GOLDEN_DEG = 10;
const GOLDEN = new Color(1.0, 0.82, 0.62, 1.0);

const sunScratch = new Cartesian3();
const upScratch = new Cartesian3();
const rotScratch = new Matrix3();
/** The sun's height above the horizon at `at`, degrees, by the scene's clock. */
function sunElevationDeg(time: JulianDate, at: Cartesian3): number {
	const icrf = Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, sunScratch);
	const toFixed = Transforms.computeIcrfToFixedMatrix(time, rotScratch)
		?? Transforms.computeTemeToPseudoFixedMatrix(time, rotScratch);
	const sun = Matrix3.multiplyByVector(toFixed, icrf, sunScratch);
	const dir = Cartesian3.normalize(Cartesian3.subtract(sun, at, sun), sun);
	const up = Ellipsoid.WGS84.geodeticSurfaceNormal(at, upScratch);
	return (Math.asin(Math.min(1, Math.max(-1, Cartesian3.dot(dir, up)))) * 180) / Math.PI;
}

export default function SkyLayer() {
	const viewer = useStore($viewerStore);

	useEffect(() => {
		if (!viewer) return;
		const scene = viewer.scene;
		const sun = new SunLight({ intensity: SUN_INTENSITY });
		scene.light = sun;
		const sky = scene.skyAtmosphere;
		// Baked once per viewer, a few tens of ms; the same field every time.
		const noise = bakeNoise();
		const sorted = fieldQuantiles(noise);
		const state: CloudState = { baseM: 0, depthM: 0, threshold: 2, cover: 0, daylight: 1 };
		let clouds: CloudSky | null = null;
		let origin: Cartesian3 | null = null;
		let shown = "";
		// What the sim (or the View toggle) asks for, and what is drawn now.
		let target = 0, drawn = 0, day = 1;
		let last = performance.now();
		let warmedAt: JulianDate | null = null;

		// Golden hour: white sunlight warms toward amber as the sun nears the
		// horizon. Re-worked every minute of sim time, not every frame.
		const warm = () => {
			const now = viewer.clock.currentTime;
			if (!origin || (warmedAt && Math.abs(JulianDate.secondsDifference(now, warmedAt)) < 60)) return;
			warmedAt = JulianDate.clone(now, warmedAt ?? undefined);
			const k = Math.min(1, Math.max(0, (GOLDEN_DEG - sunElevationDeg(now, origin)) / GOLDEN_DEG));
			Color.lerp(Color.WHITE, GOLDEN, k, sun.color);
			scene.requestRender();
		};

		const apply = (f: TelemetryFrame | null) => {
			if (!f) return;
			if (!origin) {
				const home = hasFix(f.homeLat, f.homeLon);
				if (!home && !hasFix(f.lat, f.lon)) return;
				// Centred on the field: the shader works in metres from here, which
				// a 32-bit float holds to the centimetre over any view of it.
				origin = Cartesian3.fromDegrees(home ? f.homeLon! : f.lon!, home ? f.homeLat! : f.lat!,
					(f.homeAlt ?? f.alt ?? 0) as number);
			}
			// The light warms whether or not the sim models cloud.
			warm();
			if (f.cloudCover === undefined) return;
			clouds ??= addCloudSky(scene, origin, noise, () => state);
			// Hidden by the View panel: a clear sky, whatever the sim says.
			target = $showClouds.get() ? Math.min(1, Math.max(0, f.cloudCover)) : 0;
			day = Math.min(1, Math.max(0, f.daylight ?? 1));
			paint();
			// An idle scene draws no frames to step the fade, so ask for one.
			if (drawn !== target) scene.requestRender();
		};

		const paint = () => {
			if (!clouds) return;
			const cover = drawn;
			// Only when it changes: a frame arrives 25 times a second.
			const key = `${cover.toFixed(3)}/${day.toFixed(3)}`;
			if (key === shown) return;
			shown = key;
			Object.assign(state, layerFor(cover), { threshold: thresholdFor(sorted, cover), cover, daylight: day });
			// A clear sky costs nothing: the passes are off.
			clouds.stage.enabled = cover > 0.005;
			sun.intensity = SUN_INTENSITY * (1 - 0.55 * cover);
			if (sky) {
				sky.brightnessShift = -0.25 * cover;
				sky.saturationShift = -0.6 * cover;
			}
			scene.requestRender();
		};

		// Each rendered frame steps the drawn cover toward the target, and asks
		// for the next frame until it lands.
		const step = () => {
			const now = performance.now();
			const dt = (now - last) / 1000;
			last = now;
			if (drawn === target) return;
			drawn = easeCover(drawn, target, Math.min(dt, 0.25));
			paint();
			scene.requestRender();
		};
		const stopStep = scene.preRender.addEventListener(step);

		apply($aircraftStore.get());
		const stop = $aircraftStore.listen(apply);
		const stopToggle = $showClouds.listen(() => apply($aircraftStore.get()));
		return () => {
			stop();
			stopToggle();
			stopStep();
			clouds?.destroy();
			if (!viewer.isDestroyed() && sky) { sky.brightnessShift = 0; sky.saturationShift = 0; }
		};
	}, [viewer]);

	return null;
}

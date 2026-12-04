import { describe, it, expect } from "vitest";

import {
	applyDaylight, applyQuality, QUALITY, NIGHT_GROUND, STARS_BELOW, TWILIGHT,
	type DaylightTarget, type QualityTarget,
} from "@/lib/renderQuality";

// These settings were Cesium defaults nobody chose. Pinning them matters because
// a default can change under a dependency bump and quietly put two full-screen
// antialiasing passes, or 871 KB of star field, back on a machine already
// sharing its cores with a flight simulator.

function fakeViewer(): QualityTarget {
	return {
		scene: {
			msaaSamples: 4,
			fog: { enabled: true },
			globe: { maximumScreenSpaceError: 2, lightingFadeOutDistance: 1e7, lightingFadeInDistance: 2e7 },
			skyAtmosphere: { perFragmentAtmosphere: false, atmosphereLightIntensity: 50 },
			postProcessStages: { fxaa: { enabled: true }, bloom: { enabled: false } },
			skyBox: { show: true },
			sun: { show: true },
			moon: { show: true },
		},
	};
}

describe("render quality", () => {
	it("turns off both antialiasing passes", () => {
		// Together these are 6.6 of the 6.3 ms measured saving (they overlap
		// slightly). MSAA alone is 4.70 ms of it.
		const v = applyQuality(fakeViewer());
		expect(v.scene.msaaSamples).toBe(1);
		expect(v.scene.postProcessStages.fxaa.enabled).toBe(false);
	});

	it("leaves terrain refinement at Cesium's default", () => {
		// Raising it was measured at 0.40 ms per frame and 38 KB out of 7.3 MB,
		// both inside noise, so it was reverted rather than kept for the look of
		// an optimisation. This test is what stops it drifting back in.
		expect(QUALITY.maximumScreenSpaceError).toBe(2);
		expect(applyQuality(fakeViewer()).scene.globe.maximumScreenSpaceError).toBe(2);
	});

	it("removes the eager skybox object rather than just hiding it", () => {
		// `show = false` would still leave the six cube faces fetched: Cesium
		// requests them when the skybox is constructed. Dropping the object is
		// what saves the 871 KB on a day session; the stars come at night.
		expect(QUALITY.skyBox).toBe("night");
		expect(applyQuality(fakeViewer()).scene.skyBox).toBeUndefined();
	});

	it("shows the sun and moon, which the ground view looks at", () => {
		const v = applyQuality(fakeViewer());
		expect(v.scene.sun?.show).toBe(true);
		expect(v.scene.moon?.show).toBe(true);
	});

	it("lights the terrain at every range, not only from orbit", () => {
		// Cesium's fade is over distance from the earth's centre, so its defaults
		// left any camera near the ground unlit: noon at midnight.
		const g = applyQuality(fakeViewer()).scene.globe;
		expect(g.lightingFadeOutDistance).toBeLessThan(6.3e6);
		expect(g.lightingFadeInDistance).toBeLessThan(6.3e6);
	});

	it("keeps the measured-out passes off: per-pixel sky and bloom", () => {
		const v = applyQuality(fakeViewer());
		expect(v.scene.skyAtmosphere?.perFragmentAtmosphere).toBe(false);
		expect(v.scene.postProcessStages.bloom?.enabled).toBe(false);
		expect(v.scene.skyAtmosphere?.atmosphereLightIntensity).toBe(QUALITY.skyLightIntensity);
		expect(v.scene.highDynamicRange).toBe(QUALITY.highDynamicRange);
	});

	it("keeps fog, which the day/night lighting reads against", () => {
		expect(applyQuality(fakeViewer()).scene.fog.enabled).toBe(true);
	});

	it("survives a viewer with no skybox, sun or moon at all", () => {
		// Cesium constructs these lazily in some configurations, and a viewer
		// created without them must not throw on startup.
		const bare: QualityTarget = {
			scene: {
				msaaSamples: 4,
				fog: { enabled: true },
				globe: { maximumScreenSpaceError: 2 },
				postProcessStages: { fxaa: { enabled: true } },
			},
		};
		expect(() => applyQuality(bare)).not.toThrow();
		expect(bare.scene.msaaSamples).toBe(1);
	});

	it("can be overridden for a machine that wants the pretty version", () => {
		const v = applyQuality(fakeViewer(), {
			...QUALITY, msaaSamples: 4, fxaa: true, maximumScreenSpaceError: 1.5, skyBox: true,
		});
		expect(v.scene.msaaSamples).toBe(4);
		expect(v.scene.globe.maximumScreenSpaceError).toBe(1.5);
		expect(v.scene.skyBox?.show).toBe(true);
		expect(v.scene.sun?.show).toBe(true);
	});
});

function fakeSky(): DaylightTarget & { made: number } {
	const layer = { brightness: 1, saturation: 1 };
	const v = {
		made: 0,
		scene: {
			globe: { atmosphereBrightnessShift: 0 },
			skyBox: undefined as { show: boolean } | undefined,
			moon: { show: true },
			backgroundColor: { red: 0, green: 0, blue: 0 },
		},
		imageryLayers: { length: 1, get: () => layer },
	};
	return v;
}
const stars = (v: { made: number }) => () => { v.made++; return { show: true }; };

describe("daylight", () => {
	it("leaves the day alone", () => {
		const v = fakeSky();
		applyDaylight(v, 1, stars(v));
		expect(v.scene.globe.atmosphereBrightnessShift).toBe(0);
		expect(v.imageryLayers.get(0).brightness).toBe(1);
		expect(v.imageryLayers.get(0).saturation).toBe(1);
		expect(v.made).toBe(0);
	});

	it("takes the light off the ground at night, and puts the stars out", () => {
		// Cesium keeps 30% ambient with the sun down: grey dusk at midnight.
		const v = fakeSky();
		applyDaylight(v, 0, stars(v));
		expect(v.scene.globe.atmosphereBrightnessShift).toBe(-1);
		expect(v.imageryLayers.get(0).brightness).toBeCloseTo(NIGHT_GROUND);
		expect(v.scene.skyBox?.show).toBe(true);
		expect(v.scene.backgroundColor.blue).toBe(0);
	});

	it("fetches the stars once, the first night, and hides them by day", () => {
		const v = fakeSky();
		applyDaylight(v, 1, stars(v));
		expect(v.scene.skyBox).toBeUndefined();          // a day session never fetches them
		applyDaylight(v, 0, stars(v));
		applyDaylight(v, 0.01, stars(v));
		applyDaylight(v, 1, stars(v));
		expect(v.made).toBe(1);
		expect(v.scene.skyBox?.show).toBe(false);
		applyDaylight(v, STARS_BELOW / 2, stars(v));
		expect(v.made).toBe(1);
		expect(v.scene.skyBox?.show).toBe(true);
	});

	it("puts the twilight blue behind the sky at dusk", () => {
		const v = fakeSky();
		applyDaylight(v, 0.5, stars(v));
		expect(v.scene.backgroundColor.blue).toBeCloseTo(TWILIGHT.blue);
		applyDaylight(v, 0.05, stars(v));
		expect(v.scene.backgroundColor.blue).toBeGreaterThan(0);
		expect(v.scene.backgroundColor.blue).toBeLessThan(TWILIGHT.blue);
	});

	it("hides the moon by day, where Cesium draws its dark side black", () => {
		const v = fakeSky();
		applyDaylight(v, 1, stars(v));
		expect(v.scene.moon?.show).toBe(false);
		applyDaylight(v, 0, stars(v));
		expect(v.scene.moon?.show).toBe(true);
	});

	it("clamps a daylight outside 0..1", () => {
		const v = fakeSky();
		applyDaylight(v, 3, stars(v));
		expect(v.scene.globe.atmosphereBrightnessShift).toBe(0);
		applyDaylight(v, -1, stars(v));
		expect(v.imageryLayers.get(0).brightness).toBeCloseTo(NIGHT_GROUND);
	});
});

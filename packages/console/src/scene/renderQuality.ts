// Render quality for the globe, as data. Every value was measured on an Apple M1 (ANGLE Metal) against a live link; numbers in docs/layout.md.

export interface QualitySettings {
	/** Multisample count, 1 disables MSAA. MEASURED: 4 to 1 took 4.70 ms off a 14.10 ms frame, three quarters of the total win. */
	msaaSamples: number;
	/** Full-screen antialiasing pass on top of MSAA. MEASURED: 1.90 ms per frame. */
	fxaa: boolean;
	/** Terrain/imagery refinement, px of allowed error. Cesium's default, pinned so a dependency bump cannot change it.
	 *  MEASURED: 3 bought 0.40 ms (noise) and 38 KB of 7.3 MB first-load traffic, for coarser terrain; reverted. */
	maximumScreenSpaceError: number;
	/** Distance fog over terrain: it is how the globe reads as having depth. */
	fog: boolean;
	/** Star-field cube map: never, always, or built the first time the sim says it is dark (a day session never fetches it).
	 *  MEASURED: 871 KB over six JPEGs. At night, stars on/off: 7x 55.0/53.8 fps, naked eye 60/60, chase 52.5/52.7. */
	skyBox: boolean | "night";
	/** The sun's disc and glow, and the moon (not the lighting).
	 *  MEASURED at golden hour, on/off: 7x 58.3/58.2 fps, naked eye 59.9/60.1, chase 50.4/52.3 (noise is +-2 there). */
	celestialBodies: boolean;
	/** Light the terrain at every range: Cesium fades globe lighting out near the ground, so terrain was lit as noon at midnight.
	 *  MEASURED on/off: 7x 55.1/55.6 fps. */
	lightingAtEveryRange: boolean;
	/** Request terrain with per-vertex normals, so hills are shaded by the sun. Needs Ion.
	 *  MEASURED on/off: 7x 58.7/57.9 fps, naked eye 59.9/60.0, chase 54.5/53.1. Cold-load terrain 3.7 MB with normals, 4.5 MB stripped. */
	terrainNormals: boolean;
	/** HDR with Cesium's tonemapper (PBR neutral): the sky and a sunset do not clip.
	 *  MEASURED on/off: 7x 54.1/58.1 fps (~1.3 ms, the dearest thing kept), naked eye 60.0/59.9, chase 50.4/51.3. */
	highDynamicRange: boolean;
	/** Strength of the sun in the sky's scattering (Cesium: 50). At 50 a sunset from the ground was a dim olive band.
	 *  ACES, FILMIC and exposure 1.3 were tried and rejected: grey skies, washed out behind the HUD. */
	skyLightIntensity: number;
	/** Scatter the sky per pixel. MEASURED, and REJECTED: 7x 52.5 on against 57.3 off, and screenshots could not be told apart. */
	perFragmentSky: boolean;
	/** Full-screen bloom. MEASURED, and REJECTED: 7x 49.0 on against 55.1 off, the most expensive thing tried. */
	bloom: boolean;
}

export const QUALITY: QualitySettings = {
	msaaSamples: 1,
	fxaa: false,
	maximumScreenSpaceError: 2,
	fog: true,
	skyBox: "night",
	celestialBodies: true,
	lightingAtEveryRange: true,
	terrainNormals: true,
	highDynamicRange: true,
	skyLightIntensity: 80,
	perFragmentSky: false,
	bloom: false,
};

/** The bits of a Cesium viewer this touches, so tests can pass a double. */
export interface QualityTarget {
	scene: {
		msaaSamples: number;
		highDynamicRange?: boolean;
		fog: { enabled: boolean };
		globe: {
			maximumScreenSpaceError: number;
			lightingFadeOutDistance?: number;
			lightingFadeInDistance?: number;
		};
		skyAtmosphere?: { perFragmentAtmosphere: boolean; atmosphereLightIntensity: number } | undefined;
		postProcessStages: { fxaa: { enabled: boolean }; bloom?: { enabled: boolean } };
		skyBox?: { show: boolean } | undefined;
		sun?: { show: boolean } | undefined;
		moon?: { show: boolean } | undefined;
	};
}

/** Apply the settings. `terrainNormals` is not here: it is an option of the terrain request Globe makes. */
export function applyQuality<T extends QualityTarget>(
	viewer: T, q: QualitySettings = QUALITY,
): T {
	const s = viewer.scene;
	s.msaaSamples = q.msaaSamples;
	s.postProcessStages.fxaa.enabled = q.fxaa;
	if (s.postProcessStages.bloom) s.postProcessStages.bloom.enabled = q.bloom;
	s.highDynamicRange = q.highDynamicRange;
	s.globe.maximumScreenSpaceError = q.maximumScreenSpaceError;
	if (q.lightingAtEveryRange) {
		// Both below the earth's radius: the fade is measured from the earth's centre.
		s.globe.lightingFadeOutDistance = 1;
		s.globe.lightingFadeInDistance = 2;
	}
	if (s.skyAtmosphere) {
		s.skyAtmosphere.perFragmentAtmosphere = q.perFragmentSky;
		s.skyAtmosphere.atmosphereLightIntensity = q.skyLightIntensity;
	}
	s.fog.enabled = q.fog;
	// `show = false` is not enough: Cesium has already requested the six faces. Dropping the object prevents the fetch.
	if (q.skyBox !== true) s.skyBox = undefined;
	else if (s.skyBox) s.skyBox.show = true;
	if (s.sun) s.sun.show = q.celestialBodies;
	if (s.moon) s.moon.show = q.celestialBodies;
	return viewer;
}

// Daylight (0 night .. 1 day, sent by the sim): with the sun down Cesium still draws the ground at ambient 30%, so these follow it.

/** Ground brightness at full night, as a fraction of day: keeps the ridgeline readable. */
export const NIGHT_GROUND = 0.12;
/** Colour left in the ground at night: the eye sees little at night. */
export const NIGHT_SATURATION = 0.35;
/** Daylight above which the ground is at full brightness. */
export const FULL_DAY = 0.3;
/** Daylight below which the stars are out (and first fetched): the cube map is opaque, so twilight must have faded first. */
export const STARS_BELOW = 0.03;
/** Twilight blue behind the sky: Cesium's atmosphere goes black and translucent just after sunset, so the clear colour shows. */
export const TWILIGHT = { red: 0.05, green: 0.09, blue: 0.2 };
/** Daylight above which the twilight blue is at full strength. */
export const TWILIGHT_FULL = 0.15;
/** Daylight above which the moon is hidden: Cesium draws its unlit part black. */
export const MOON_BELOW = 0.35;

export interface DaylightTarget {
	scene: {
		globe: { atmosphereBrightnessShift: number };
		skyBox?: { show: boolean } | undefined;
		moon?: { show: boolean } | undefined;
		backgroundColor: { red: number; green: number; blue: number };
	};
	imageryLayers: { length: number; get(i: number): { brightness: number; saturation: number } };
}

const smooth = (x: number) => { const t = Math.min(1, Math.max(0, x)); return t * t * (3 - 2 * t); };

/** Ground brightness and saturation at this daylight (PhotorealLayer applies it to Google's 3D tiles). */
export function groundLight(day: number): { brightness: number; saturation: number } {
	const lit = smooth(Math.min(1, Math.max(0, day)) / FULL_DAY);
	return {
		brightness: NIGHT_GROUND + (1 - NIGHT_GROUND) * lit,
		saturation: NIGHT_SATURATION + (1 - NIGHT_SATURATION) * lit,
	};
}

/** Follow the sim's daylight. `makeStars` is called at most once, the first time it is dark, when `q.skyBox` is "night". */
export function applyDaylight<T extends DaylightTarget>(
	viewer: T, day: number, makeStars: () => { show: boolean }, q: QualitySettings = QUALITY,
): T {
	const s = viewer.scene;
	const d = Math.min(1, Math.max(0, day));
	// The blue haze over terrain: full by day, none at night (-1).
	s.globe.atmosphereBrightnessShift = d - 1;
	const { brightness, saturation } = groundLight(d);
	for (let i = 0; i < viewer.imageryLayers.length; i++) {
		const layer = viewer.imageryLayers.get(i);
		layer.brightness = brightness;
		layer.saturation = saturation;
	}
	const blue = smooth(d / TWILIGHT_FULL);
	s.backgroundColor.red = TWILIGHT.red * blue;
	s.backgroundColor.green = TWILIGHT.green * blue;
	s.backgroundColor.blue = TWILIGHT.blue * blue;
	if (s.moon) s.moon.show = q.celestialBodies && d < MOON_BELOW;
	if (q.skyBox === "night") {
		const dark = d < STARS_BELOW;
		if (dark && !s.skyBox) s.skyBox = makeStars();
		if (s.skyBox) s.skyBox.show = dark;
	}
	return viewer;
}

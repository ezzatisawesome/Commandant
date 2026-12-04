// Render quality for the globe.
//
// Cesium's defaults are tuned for a demo on an idle machine, and for a scene
// that might be viewed from orbit. Nobody chose them here; they were never set.
// This console is a moving map of terrain and a flight path, running beside a
// SITL simulator that takes three of eight cores, in a browser also holding a
// 25 Hz websocket.
//
// Every value below was measured rather than assumed, on an Apple M1 through
// ANGLE's Metal backend, against a live link with a moving aircraft. The numbers
// are in docs/layout.md. One setting was measured, found not to earn its cost,
// and reverted — that note is kept deliberately.
//
// Separated from the component and expressed as data so the choices are visible,
// reviewable and testable, rather than scattered assignments in an effect.

export interface QualitySettings {
	/** Multisample count. 1 disables MSAA.
	 *
	 *  MEASURED: the single largest fixed cost in the default configuration.
	 *  4 -> 1 took 4.70 ms off a 14.10 ms frame, three quarters of the total win.
	 *  What it smooths is terrain and polyline edges on a map that is moving. */
	msaaSamples: number;
	/** The extra full-screen antialiasing pass, on top of MSAA.
	 *
	 *  MEASURED: 1.90 ms per frame. Two antialiasing passes over a full viewport
	 *  for a scene whose polylines already carry their own width and blending. */
	fxaa: boolean;
	/** Terrain/imagery refinement, in pixels of allowed error.
	 *
	 *  LEFT AT CESIUM'S DEFAULT, deliberately. Raising it to 3 was tried: it
	 *  bought 0.40 ms per frame, within run-to-run noise, and changed first-load
	 *  traffic by 38 KB out of 7.3 MB — the tile set at this camera is governed
	 *  by the terrain provider's available levels, not by this number. Coarser
	 *  terrain for nothing, so it was reverted. Pinned here so a dependency bump
	 *  cannot change it silently. */
	maximumScreenSpaceError: number;
	/** Distance fog over terrain. Kept: it is how the globe reads as having
	 *  depth, and the day/night lighting reads against the same haze. */
	fog: boolean;
	/** The star-field cube map behind the globe: never, always, or only once
	 *  the sim says it is dark (`applyDaylight`).
	 *
	 *  MEASURED: 871 KB over six JPEG requests, fetched eagerly on every cold
	 *  load, which is why it was off. "night" builds it the first time the sky
	 *  is dark, so a day session never fetches it; the files are Cesium's own,
	 *  served from /cesium, so it works with no internet.
	 *
	 *  MEASURED at night, stars on/off: 7x 55.0/53.8 fps, naked eye 60/60,
	 *  chase 52.5/52.7. No cost. */
	skyBox: boolean | "night";
	/** The rendered sun and moon in the sky.
	 *
	 *  Not the lighting -- `globe.enableLighting` and the clock drive that.
	 *  These are the sun's disc and glow, and the moon, which a crew sees from
	 *  the ground at golden hour and at night. Both are local (the glow is
	 *  generated, the moon is an 18 KB texture under /cesium).
	 *
	 *  MEASURED at golden hour, on/off: 7x 58.3/58.2 fps, naked eye 59.9/60.1,
	 *  chase 50.4/52.3 (noise is +-2 there). */
	celestialBodies: boolean;
	/** Light the terrain at every range, not only from orbit.
	 *
	 *  Cesium fades globe lighting out below a quarter of the earth's
	 *  circumference of camera distance, measured from the earth's centre, so
	 *  from anywhere near the ground the terrain was lit as noon at midnight.
	 *  Setting the fade distances below the earth's radius keeps the sun's
	 *  lighting on at every range. It matters most offline, where there are
	 *  no terrain normals and this is the only shading there is.
	 *
	 *  MEASURED on/off: 7x 55.1/55.6 fps. A shader branch, no cost. */
	lightingAtEveryRange: boolean;
	/** Request terrain with per-vertex normals, so hills are shaded by the sun:
	 *  bright on the sunward slope, dark on the far one, long at golden hour.
	 *  Without it Cesium shades the ellipsoid, and the hills read flat. Needs
	 *  Ion; offline there is no terrain at all, with or without.
	 *
	 *  MEASURED on/off: 7x 58.7/57.9 fps, naked eye 59.9/60.0, chase
	 *  54.5/53.1. Cold-load terrain 3.7 MB with normals against 4.5 MB with
	 *  them stripped from the same requests: no added traffic. */
	terrainNormals: boolean;
	/** High dynamic range rendering with Cesium's tonemapper (PBR neutral).
	 *  The sky keeps its gradient and a sunset its colour instead of clipping,
	 *  and the shaded terrain keeps its contrast.
	 *
	 *  MEASURED on/off: 7x 54.1/58.1 fps (the dearest thing kept, ~1.3 ms,
	 *  with the ground view still well over its 38 fps floor), naked eye
	 *  60.0/59.9, chase 50.4/51.3. */
	highDynamicRange: boolean;
	/** Strength of the sun in the sky's scattering (Cesium: 50). Not the
	 *  terrain's light. At 50 a sunset seen from the ground was a dim olive
	 *  band; 80 gives it its glow and a paler, hazier noon. ACES and FILMIC
	 *  tonemapping, and exposure 1.3, were tried instead and rejected: grey
	 *  skies, and a washed-out sky behind the HUD. A uniform: no cost. */
	skyLightIntensity: number;
	/** Scatter the sky per pixel rather than per vertex.
	 *
	 *  MEASURED, and REJECTED: 7x 52.5 on against 57.3 off, and side-by-side
	 *  screenshots at sunset and dusk could not be told apart. */
	perFragmentSky: boolean;
	/** The full-screen bloom stage.
	 *
	 *  MEASURED, and REJECTED: 7x 49.0 on against 55.1 off, the most
	 *  expensive thing tried, to blur every bright pixel on a screen that is
	 *  mostly bright sky. The sun keeps its own glow (scene.sunBloom), which
	 *  is counted in celestialBodies. */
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

/** Shape of the bits of a Cesium viewer this touches, so the function can be
 *  called with a test double instead of a real WebGL context. */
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

/** Apply the settings to a viewer. Returns the target, for chaining in tests.
 *  `terrainNormals` is not here: it is an option of the terrain request,
 *  which Globe makes. */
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
		// Both below the earth's radius: the fade is over distance from the
		// earth's centre, so no camera is ever inside it.
		s.globe.lightingFadeOutDistance = 1;
		s.globe.lightingFadeInDistance = 2;
	}
	if (s.skyAtmosphere) {
		s.skyAtmosphere.perFragmentAtmosphere = q.perFragmentSky;
		s.skyAtmosphere.atmosphereLightIntensity = q.skyLightIntensity;
	}
	s.fog.enabled = q.fog;
	// `show = false` is not enough for the skybox: Cesium has already requested
	// the six cube faces by then. Dropping the object is what prevents the
	// fetch, and Cesium treats a missing skyBox as "draw no stars". At "night"
	// applyDaylight builds one when it is first dark.
	if (q.skyBox !== true) s.skyBox = undefined;
	else if (s.skyBox) s.skyBox.show = true;
	if (s.sun) s.sun.show = q.celestialBodies;
	if (s.moon) s.moon.show = q.celestialBodies;
	return viewer;
}

// --- the light of the day -------------------------------------------------
//
// `daylight` (0 night .. 1 day) is what someone outdoors sees, sent by the sim
// on every frame. The sun's direction alone already shades the terrain and the
// sky; what it does not do is take the light away: with the sun below the
// horizon Cesium still draws the ground at its ambient 30%, a grey dusk at
// midnight. These are the few things that follow the daylight instead.

/** Ground brightness at full night, as a fraction of day. A moonless field is
 *  near black; this keeps the ridgeline against the sky readable. */
export const NIGHT_GROUND = 0.12;
/** Colour left in the ground at night: the eye sees little at night. */
export const NIGHT_SATURATION = 0.35;
/** Daylight above which the ground is at full brightness: dusk dims it, the
 *  sun's own angle does the rest. */
export const FULL_DAY = 0.3;
/** Daylight below which the stars are out (and first fetched). Low enough
 *  that the twilight below has faded to near black: the cube map is opaque,
 *  and switching it on over a blue sky would be a visible step. */
export const STARS_BELOW = 0.03;
/** The deep blue of twilight, behind the sky. Cesium's atmosphere turns black
 *  within a few degrees of the sun setting (its light rays hit the earth), and
 *  goes translucent as it does, so the clear colour behind it shows through:
 *  this colour is the dusk sky, and under a sunset it is the blue overhead. */
export const TWILIGHT = { red: 0.05, green: 0.09, blue: 0.2 };
/** Daylight above which the twilight blue is at full strength. */
export const TWILIGHT_FULL = 0.15;
/** Daylight above which the moon is hidden. Cesium draws its unlit part
 *  black, so a crescent by day was a black disc on a blue sky. */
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

/** How bright, and how coloured, the ground is at this daylight. The imagery
 *  follows it here; Google's 3D tiles, whose daylight is baked into their
 *  photographs, follow it in PhotorealLayer. */
export function groundLight(day: number): { brightness: number; saturation: number } {
	const lit = smooth(Math.min(1, Math.max(0, day)) / FULL_DAY);
	return {
		brightness: NIGHT_GROUND + (1 - NIGHT_GROUND) * lit,
		saturation: NIGHT_SATURATION + (1 - NIGHT_SATURATION) * lit,
	};
}

/** Follow the sim's daylight. `makeStars` builds the star field; it is called
 *  at most once, the first time it is dark, when `q.skyBox` is "night". */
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

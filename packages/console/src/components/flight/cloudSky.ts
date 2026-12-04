// The cloud layer, drawn as a post-process over the finished scene.
//
// Why not Cesium's CloudCollection: its clouds are camera-facing sprites. From
// the ground they are round puffs with no base, they stop where the sprites
// stop rather than running to the horizon, and filling a sky with them at 7x
// is overdraw on overdraw. What a crew outside sees is a field of cloud with
// flat bases at one height, lit tops, grey undersides and shadows moving over
// the ground; that is a slab of cloud, so each pixel's ray is marched through
// a slab instead.
//
// The cloud is a height field over the ground (lib/cloudField.ts): where the
// field is over the threshold there is cloud, from the common base up to a top
// that rises with the field, so the masses have flat bases and domed tops,
// and the deck closes over as the threshold drops. Two passes:
//   1. at half resolution, search each ray for where it enters cloud, then
//      take a few short steps in, building up opacity and light, each lit by
//      how much cloud lies toward the sun (premultiplied RGBA);
//   2. at full resolution, cast the cloud's shadow onto the ground, and lay
//      the cloud over the scene, never over anything nearer than the cloud.
// The noise is looked up from a baked texture, never computed per step: at 7x
// the whole frame is sky.

import * as Cesium from "cesium";
import {
	Cartesian3, Cartesian4, Matrix3, Matrix4, PixelFormat, PostProcessStage, PostProcessStageComposite, Transforms,
	type Scene,
} from "cesium";

import { DETAIL_W, MACRO_W, NOISE_PX, TILE_M } from "@/lib/cloudField";

/** What the shader is told each frame. */
export interface CloudState {
	baseM: number;
	depthM: number;
	threshold: number;
	cover: number;
	daylight: number;
}

// Shared by both passes: the field, the ray, the slab.
const COMMON = /* glsl */ `
uniform sampler2D depthTexture;
uniform sampler2D u_noise;
uniform mat3 u_toEnu;
uniform vec3 u_eye;
uniform vec4 u_layer;   // base m, depth m, threshold, cover
uniform float u_day;
in vec2 v_textureCoordinates;

// Field values over which a cloud rises from nothing to its full height.
const float EDGE = 0.28;

// The ground one pixel covers where the field is being read, m. The mip level
// is chosen from it explicitly: lookups inside a loop that breaks early have no
// screen derivatives to choose one by, and guessed levels speckle the sky.
float g_footprint = 1.0;

vec4 look(vec2 xy, float tileM) {
	return textureLod(u_noise, xy / tileM, max(log2(g_footprint * ${NOISE_PX.toFixed(1)} / tileM), 0.0));
}

// Ground covered by one pixel at distance t along ray d (stretched where the
// ray grazes the layer).
void footprintAt(float t, vec3 d) {
	g_footprint = t * 2.0 * czm_inverseProjection[1][1] / czm_viewport.w / sqrt(max(abs(d.z), 0.05));
}

float massAt(vec2 xy) {
	return look(xy, ${TILE_M.mass.toFixed(1)}).r
		+ ${MACRO_W.toFixed(3)} * (look(xy + 0.37 * ${TILE_M.macro.toFixed(1)}, ${TILE_M.macro.toFixed(1)}).g - 0.5);
}

// 0 clear sky .. 1 a cloud at its full height. The billows are looked up a
// little further along with height, so the sides are not one shape extruded.
float heightAt(vec2 xy, float lift) {
	float f = massAt(xy) + ${DETAIL_W.toFixed(3)} * (look(xy + lift * ${TILE_M.detail.toFixed(1)}, ${TILE_M.detail.toFixed(1)}).b - 0.5);
	return smoothstep(u_layer.z, u_layer.z + EDGE, f);
}

// This pixel's ray, in metres east/north/up of the field.
vec3 rayEnu(vec2 uv) {
	vec4 ec = czm_inverseProjection * vec4(2.0 * uv - 1.0, 0.0, 1.0);
	return normalize(u_toEnu * (czm_inverseViewRotation * normalize(ec.xyz / ec.w)));
}

// How far along the ray the scene is; open sky is very far.
float sceneDistance(vec2 uv) {
	// Open sky is told by the stored depth: undone from log depth, the clear
	// value need not come back as exactly 1.
	float raw = texture(depthTexture, uv).r;
	if (raw >= 1.0) return 1.0e9;
	float depth = czm_reverseLogDepth(raw);
	vec4 ec = czm_inverseProjection * vec4(2.0 * uv - 1.0, 2.0 * depth - 1.0, 1.0);
	return length(ec.xyz / ec.w);
}

// Where the ray is inside the slab between lo and hi: (enter, leave).
vec2 slab(vec3 o, vec3 d, float lo, float hi) {
	if (abs(d.z) < 1.0e-5) return (o.z > lo && o.z < hi) ? vec2(0.0, 1.0e9) : vec2(0.0, -1.0);
	float a = (lo - o.z) / d.z, b = (hi - o.z) / d.z;
	return vec2(max(min(a, b), 0.0), max(a, b));
}

vec3 sunEnu() { return normalize(u_toEnu * czm_sunDirectionWC); }
`;

const MARCH = /* glsl */ `${COMMON}
const int STEPS = 32;
// The steps into the cloud once it is found, and their length, m.
const int INNER = 8;
const float INNER_M = 28.0;
// Past this the ray stops: what lies beyond is lost in the haze anyway.
const float REACH = 16000.0;

// How far the billows shift with height, in tiles of their noise: enough that
// a side is not one outline extruded, little enough that it stays one surface.
const float LIFT = 0.06;

// Small rounded swellings, a few hundred metres across: the cauliflower.
const float BILLOW_M = 900.0;

// The cloud's top at a point, m above the base: flat base, domed top, rising
// with the field, swelling in billows.
float topAt(vec2 xy, float zf) {
	float b = look(xy + vec2(0.5, -0.3) * zf * BILLOW_M, BILLOW_M).b;
	float h = heightAt(xy, zf * LIFT);
	// A steep lip at the edge of the footprint: a side that thins to nothing at
	// the base slips between the steps, and shows as a line of sky between a
	// cloud's base and its flank.
	return u_layer.y * 0.92 * sqrt(h) * (0.8 + 0.25 * b) + 60.0 * smoothstep(0.0, 0.06, h);
}

// How a step of the search goes: its length, how finely the field is read,
// and the scale of a near miss.
struct Search { float dt; float fp; float slack; };

// Where the ray, from tFrom, first goes into cloud; -1 if it does not before
// tEnd. Sampling a density instead turns every flank into stair steps at any
// affordable step count; finding the crossing and refining it gives clean
// edges with few steps. Also notes how near the ray came, for a see-through
// edge where it only grazed one.
float findHit(vec3 d, float tFrom, float tEnd, Search s, inout float near, inout float tNear) {
	float base = u_layer.x, depth = u_layer.y;
	float tPrev = tFrom, gPrev = -1.0;
	for (int i = 0; i <= STEPS; i++) {
		float ti = tFrom + s.dt * float(i);
		if (ti > tEnd) break;
		vec3 p = u_eye + d * ti;
		footprintAt(ti, d);
		g_footprint = max(g_footprint, s.fp);
		float z = p.z - base;
		// > 0 inside the cloud. Half a metre in, not zero: entering at the base,
		// z is zero give or take rounding, and a clear gap would count as a hit.
		float g = topAt(p.xy, z / depth) - z - 0.5;
		if (g > 0.0) {
			if (i == 0) return ti;
			// Three secant steps between the last point outside and this one.
			float a = tPrev, ga = gPrev, b = ti, gb = g;
			for (int k = 0; k < 3; k++) {
				float m = mix(a, b, ga / (ga - gb));
				vec3 q = u_eye + d * m;
				float gm = topAt(q.xy, (q.z - base) / depth) - (q.z - base) - 0.5;
				if (gm > 0.0) { b = m; gb = gm; } else { a = m; ga = gm; }
			}
			return b;
		}
		if (g / s.slack > near) { near = g / s.slack; tNear = ti; }
		tPrev = ti; gPrev = g;
	}
	return -1.0;
}

// The light on the cloud, set once per pixel.
vec3 g_sun, g_sunCol, g_amb;
float g_glow, g_direct, g_jitter;

// From where the ray met the cloud, a few short steps into it build up its
// opacity and its light: soft edges, and each point lit by how much cloud lies
// between it and the sun, so the flanks away from the sun and the base beneath
// fall into the cloud's own shadow.
void gather(vec3 d, float tHit, inout vec3 col, inout float T) {
	float base = u_layer.x, depth = u_layer.y;
	for (int j = 0; j < INNER; j++) {
		// Starting a little short of the crossing: where exactly it was found
		// jumps between neighbouring rays, and the opacity built up must not.
		vec3 q = u_eye + d * max(tHit + INNER_M * (float(j) - 1.5 + g_jitter), 0.0);
		float zq = q.z - base;
		if (zq < 0.0) continue;
		float zfq = zq / depth;
		float topq = topAt(q.xy, zfq);
		float dens = smoothstep(0.0, 60.0, topq - zq);
		if (dens <= 0.0) continue;
		vec3 l = q + g_sun * 80.0;
		float shade = exp(-max(topAt(l.xy, (l.z - base) / depth) - (l.z - base), 0.0) / 70.0);
		float hfq = clamp(zfq / 0.95, 0.0, 1.0);
		// The low flanks are lit only dimly, by sun that has come through the
		// field around them; without it a base's thin rim glows white.
		float low = 0.3 + 0.7 * smoothstep(0.0, 0.3, hfq);
		// Where the cloud above is thin, daylight comes through it: an overcast
		// is lighter and darker in patches, not one grey.
		float thin = 1.0 - smoothstep(0.15, 0.9, topq / depth);
		vec3 c = g_amb * (0.6 + 0.4 * hfq) + g_sunCol * (g_direct * shade * low + 0.3 * thin * (1.0 - hfq)
			+ 0.5 * g_glow * (1.0 - dens));
		float a = 1.0 - exp(-dens * INNER_M * 0.045);
		col += T * a * c;
		T *= 1.0 - a;
	}
}

void main() {
	vec2 uv = v_textureCoordinates;
	vec3 d = rayEnu(uv);
	vec2 t = slab(u_eye, d, u_layer.x, u_layer.x + u_layer.y);
	float tEnd = min(min(t.y, sceneDistance(uv)), t.x + REACH);
	if (tEnd <= t.x) { out_FragColor = vec4(0.0); return; }

	Search s;
	s.dt = (tEnd - t.x) / float(STEPS);
	// The field is read no finer than the steps can follow, or a cloud smaller
	// than a step is hit by one pixel and missed by the next: a speckled sky.
	s.fp = 0.5 * s.dt * length(d.xy);
	s.slack = s.dt * abs(d.z) + 15.0;
	float near = -1.0e9, tNear = t.x;
	float tHit = findHit(d, t.x, tEnd, s, near, tNear);
	float edge = 1.0;
	if (tHit < 0.0) {
		edge = smoothstep(-1.0, 0.0, near);
		if (edge <= 0.0) { out_FragColor = vec4(0.0); return; }
		tHit = tNear;
	}

	float cover = u_layer.w;
	g_sun = sunEnu();
	// The sun's light: warm and weak as it nears the horizon, gone below it.
	float up = smoothstep(-0.06, 0.12, g_sun.z);
	g_sunCol = mix(vec3(1.0, 0.55, 0.3), vec3(1.0, 0.97, 0.93), smoothstep(0.03, 0.45, g_sun.z)) * up * u_day;
	// The light from the rest of the sky: blue-grey under a clear sky, flat and
	// dimmer under a deck, near black at night.
	g_amb = mix(vec3(0.62, 0.68, 0.78), vec3(0.6, 0.61, 0.64), cover) * mix(0.03, 1.0, u_day) * (1.0 - 0.15 * cover);
	// Light scattered forward through the cloud's thin edges, toward the sun.
	g_glow = pow(max(dot(d, g_sun), 0.0), 8.0);
	g_direct = 1.0 - 0.55 * cover;
	// Interleaved-gradient dither of where the steps into the cloud fall:
	// through binoculars a fixed spacing shows as ribs along every flank;
	// dithered, it is a fine grain the upscale smooths.
	g_jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));

	vec3 col = vec3(0.0);
	float T = 1.0;
	gather(d, tHit, col, T);
	// A thin rim met first leaves the cloud behind it still to find: without
	// this, a line of sky shows between a base and the flank above it.
	if (T > 0.15 && edge >= 1.0) {
		float from = tHit + INNER_M * (float(INNER) - 1.5);
		float t2 = findHit(d, from, tEnd, s, near, tNear);
		if (t2 > 0.0) gather(d, t2, col, T);
	}
	// Far cloud fades into the sky behind it.
	float fade = edge * exp(-tHit / 26000.0);
	out_FragColor = vec4(col, 1.0 - T) * fade;
}
`;

const COMPOSE = /* glsl */ `${COMMON}
uniform sampler2D colorTexture;
uniform sampler2D cloudTexture;

// The half-resolution cloud, filtered here: another stage's output is read
// nearest-texel, which draws its edges as stairs.
vec4 cloudAt(vec2 uv) {
	ivec2 size = textureSize(cloudTexture, 0);
	vec2 st = uv * vec2(size) - 0.5;
	ivec2 i = ivec2(floor(st));
	vec2 f = st - floor(st);
	ivec2 hi = size - 1;
	vec4 a = texelFetch(cloudTexture, clamp(i, ivec2(0), hi), 0);
	vec4 b = texelFetch(cloudTexture, clamp(i + ivec2(1, 0), ivec2(0), hi), 0);
	vec4 c = texelFetch(cloudTexture, clamp(i + ivec2(0, 1), ivec2(0), hi), 0);
	vec4 d = texelFetch(cloudTexture, clamp(i + ivec2(1, 1), ivec2(0), hi), 0);
	return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
	vec2 uv = v_textureCoordinates;
	vec4 scene = texture(colorTexture, uv);
	vec4 cloud = cloudAt(uv);
	float dist = sceneDistance(uv);
	if (dist < 1.0e8) {
		vec3 d = rayEnu(uv);
		float base = u_layer.x;
		// Nothing nearer than the cloud is behind it: keeps the half-resolution
		// cloud off the aircraft's edges.
		vec2 t = slab(u_eye, d, base, base + u_layer.y);
		if (t.y <= t.x || dist <= t.x) cloud = vec4(0.0);
		// The cloud's shadow on whatever is below it, cast along the sun.
		vec3 p = u_eye + d * dist;
		vec3 sun = sunEnu();
		if (sun.z > 0.03 && p.z < base) {
			vec2 q = p.xy + sun.xy * ((base + 0.25 * u_layer.y - p.z) / sun.z);
			footprintAt(dist, d);
			float h = heightAt(q, 0.1);
			float strength = (0.45 + 0.2 * u_layer.w) * u_day * smoothstep(0.03, 0.2, sun.z);
			scene.rgb *= 1.0 - strength * smoothstep(0.0, 0.45, h);
		}
	}
	out_FragColor = vec4(scene.rgb * (1.0 - cloud.a) + cloud.rgb, scene.a);
}
`;

// Cesium's renderer classes are public in the build but not in its types.
interface RendererClasses {
	Texture: new (o: object) => { generateMipmap(): void; destroy(): void };
	Sampler: new (o: object) => object;
}
const GL_REPEAT = 0x2901, GL_LINEAR = 0x2601, GL_LINEAR_MIPMAP_LINEAR = 0x2703;

export interface CloudSky {
	stage: PostProcessStageComposite;
	destroy(): void;
}

/** Make the two passes and add them to the scene, centred on the field. */
export function addCloudSky(
	scene: Scene, origin: Cartesian3, noise: Uint8ClampedArray, state: () => CloudState,
): CloudSky {
	const { Texture, Sampler } = Cesium as unknown as RendererClasses;
	// Repeating and mipmapped: the field tiles, and far cloud is read from the
	// small mips rather than sparkling.
	const tex = new Texture({
		context: (scene as unknown as { context: object }).context,
		source: { width: NOISE_PX, height: NOISE_PX, arrayBufferView: new Uint8Array(noise.buffer) },
		pixelFormat: PixelFormat.RGBA,
		sampler: new Sampler({
			wrapS: GL_REPEAT, wrapT: GL_REPEAT,
			minificationFilter: GL_LINEAR_MIPMAP_LINEAR, magnificationFilter: GL_LINEAR,
		}),
	});
	tex.generateMipmap();

	const toEnu = Matrix4.inverseTransformation(Transforms.eastNorthUpToFixedFrame(origin), new Matrix4());
	const rot = Matrix4.getMatrix3(toEnu, new Matrix3());
	const eye = new Cartesian3(), layer = new Cartesian4();
	const uniforms = {
		u_noise: () => tex,
		u_toEnu: () => rot,
		u_eye: () => Matrix4.multiplyByPoint(toEnu, scene.camera.positionWC, eye),
		u_layer: () => {
			const s = state();
			return Cartesian4.fromElements(s.baseM, s.depthM, s.threshold, s.cover, layer);
		},
		u_day: () => state().daylight,
	};
	const march = new PostProcessStage({ fragmentShader: MARCH, uniforms, textureScale: 0.5 });
	const compose = new PostProcessStage({
		fragmentShader: COMPOSE,
		uniforms: { ...uniforms, cloudTexture: march.name },
	});
	const stage = new PostProcessStageComposite({ stages: [march, compose], inputPreviousStageTexture: false });
	scene.postProcessStages.add(stage);
	return {
		stage,
		destroy() {
			if (!scene.isDestroyed()) scene.postProcessStages.remove(stage);
			tex.destroy();
		},
	};
}

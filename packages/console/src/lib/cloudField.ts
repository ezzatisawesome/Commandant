// The cloud field: where the cloud is, and how much of the sky it takes.
//
// The sky is drawn by a post-process (components/flight/cloudSky.ts) that
// marches each pixel's ray through a slab of cloud. Noise computed in the
// shader costs too much at 7x, where the whole frame is sky, so the field is
// baked here once into a small tiling texture and the shader only looks it up.
// Baked, not random: the same sky comes back every time.
//
// `cloudCover` from the sim is the fraction of the sky the cloud hides. The
// threshold that gives that fraction is read off the very texture the shader
// samples, so 0.3 means three tenths of the ground lies under cloud.

/** Texels along one side of the baked texture. */
export const NOISE_PX = 256;

/** Metres across one tile of each lookup. Incommensurate, so their sum does
 *  not repeat within the view; the shader uses the same numbers. */
export const TILE_M = { mass: 7000, macro: 31000, detail: 2600 } as const;
/** How much the macro field (clouds bunching into fields and gaps) moves the
 *  masses, and the billows at their edges. Same in the shader. */
export const MACRO_W = 0.5;
export const DETAIL_W = 0.1;

// A fixed integer hash on the lattice, so periodic noise tiles exactly.
function hash(x: number, y: number, seed: number): number {
	let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Value noise on a lattice of `cells` per tile, wrapping at the edge.
function noise(u: number, v: number, cells: number, seed: number): number {
	const x = u * cells, y = v * cells;
	const xi = Math.floor(x), yi = Math.floor(y);
	const fx = x - xi, fy = y - yi;
	const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
	const w = (n: number) => ((n % cells) + cells) % cells;
	const a = hash(w(xi), w(yi), seed), b = hash(w(xi + 1), w(yi), seed);
	const c = hash(w(xi), w(yi + 1), seed), d = hash(w(xi + 1), w(yi + 1), seed);
	return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}

function fbm(u: number, v: number, cells: number, octaves: number, seed: number): number {
	let s = 0, amp = 0.5, norm = 0;
	for (let o = 0; o < octaves; o++) {
		s += amp * noise(u, v, cells << o, seed + o * 31);
		norm += amp;
		amp *= 0.5;
	}
	return s / norm;
}

/** RGBA bytes, NOISE_PX square: R the cloud masses, G the macro field, B the
 *  billows, each stretched to fill 0..255. */
export function bakeNoise(px = NOISE_PX): Uint8ClampedArray {
	const chans = [
		{ cells: 6, octaves: 5, seed: 11 },
		{ cells: 3, octaves: 3, seed: 23 },
		{ cells: 8, octaves: 4, seed: 37 },
	];
	const out = new Uint8ClampedArray(px * px * 4);
	chans.forEach(({ cells, octaves, seed }, ch) => {
		const vals = new Float32Array(px * px);
		let lo = Infinity, hi = -Infinity;
		for (let j = 0; j < px; j++) for (let i = 0; i < px; i++) {
			const f = fbm(i / px, j / px, cells, octaves, seed);
			vals[j * px + i] = f;
			lo = Math.min(lo, f); hi = Math.max(hi, f);
		}
		for (let k = 0; k < vals.length; k++) out[k * 4 + ch] = Math.round(((vals[k] - lo) / (hi - lo)) * 255);
	});
	for (let k = 0; k < px * px; k++) out[k * 4 + 3] = 255;
	return out;
}

/** The field's value at a ground point, m east/north of the field, exactly as
 *  the shader forms it (nearest texel rather than filtered: close enough to
 *  pick a threshold by). */
export function fieldAt(tex: Uint8ClampedArray, x: number, y: number, px = NOISE_PX): number {
	const at = (m: number, ch: number, off: number) => {
		const i = ((Math.floor((x / m + off) * px) % px) + px) % px;
		const j = ((Math.floor((y / m + off) * px) % px) + px) % px;
		return tex[(j * px + i) * 4 + ch] / 255;
	};
	return at(TILE_M.mass, 0, 0) + MACRO_W * (at(TILE_M.macro, 1, 0.37) - 0.5)
		+ DETAIL_W * (at(TILE_M.detail, 2, 0) - 0.5);
}

/** Field values over a wide fixed sample of ground, sorted: the distribution a
 *  cover is read from. */
export function fieldQuantiles(tex: Uint8ClampedArray, n = 4096): Float32Array {
	const vals = new Float32Array(n);
	let s = 12345;
	const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	for (let k = 0; k < n; k++) vals[k] = fieldAt(tex, (r() - 0.5) * 60_000, (r() - 0.5) * 60_000);
	return vals.sort();
}

/** The field value above which there is cloud, for this cover (0..1). */
export function thresholdFor(sorted: Float32Array, cover: number): number {
	const c = Math.min(1, Math.max(0, cover));
	const k = Math.min(sorted.length - 1, Math.max(0, Math.round((1 - c) * (sorted.length - 1))));
	return sorted[k];
}

export interface CloudLayer {
	/** Cloud base, m above the field. */
	baseM: number;
	/** Depth of the slab the tops can rise into, m. */
	depthM: number;
}

/** The layer as the cover builds: a few fair-weather cumulus with high flat
 *  bases, growing deeper as they multiply, then lowering into a grey deck
 *  whose tops flatten as it closes in. */
export function layerFor(cover: number): CloudLayer {
	const c = Math.min(1, Math.max(0, cover));
	const grow = Math.min(1, c / 0.6);
	const deck = Math.max(0, (c - 0.6) / 0.4);
	return {
		baseM: 1100 - 300 * c,
		depthM: 300 + 600 * grow - 250 * deck,
	};
}

/** Seconds over which a change in cover settles: cloud comes over and clears
 *  like weather, not like a switch. About 95% there after three of these. */
export const COVER_EASE_S = 2;

/** The cover to draw `dt` seconds on from `shown`, easing toward `target`;
 *  it lands exactly once it is too close to see the difference. */
export function easeCover(shown: number, target: number, dt: number): number {
	const next = shown + (target - shown) * (1 - Math.exp(-Math.max(0, dt) / COVER_EASE_S));
	return Math.abs(target - next) < 0.002 ? target : next;
}

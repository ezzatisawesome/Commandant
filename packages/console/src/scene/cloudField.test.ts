import { describe, expect, it } from "vitest";

import { bakeNoise, easeCover, fieldAt, fieldQuantiles, layerFor, thresholdFor, COVER_EASE_S, NOISE_PX } from "@/scene/cloudField";

const tex = bakeNoise();
const sorted = fieldQuantiles(tex);

describe("cloud field", () => {
	it("bakes the same sky every time", () => {
		expect(bakeNoise()).toEqual(tex);
		expect(tex.length).toBe(NOISE_PX * NOISE_PX * 4);
	});

	it("covers the fraction of the ground the cover asks for", () => {
		// Over a fresh sample of ground, not the one the threshold was read from.
		for (const cover of [0.2, 0.5, 0.85]) {
			const th = thresholdFor(sorted, cover);
			let under = 0, n = 0;
			for (let x = -20_000; x < 20_000; x += 397) for (let y = -20_000; y < 20_000; y += 401) {
				n++;
				if (fieldAt(tex, x, y) > th) under++;
			}
			expect(under / n).toBeGreaterThan(cover - 0.08);
			expect(under / n).toBeLessThan(cover + 0.08);
		}
	});

	it("is clear at no cover and closed at full", () => {
		expect(thresholdFor(sorted, 0)).toBe(sorted[sorted.length - 1]);
		expect(thresholdFor(sorted, 1)).toBe(sorted[0]);
	});

	it("lowers the base and flattens the tops as it closes in", () => {
		const few = layerFor(0.2), broken = layerFor(0.6), deck = layerFor(1);
		expect(deck.baseM).toBeLessThan(few.baseM);
		expect(broken.depthM).toBeGreaterThan(few.depthM);
		expect(deck.depthM).toBeLessThan(broken.depthM);
	});

	it("fades cloud in and out rather than switching it", () => {
		// One frame on, barely moved; three time constants on, nearly there.
		expect(easeCover(0, 0.85, 1 / 60)).toBeLessThan(0.01);
		let c = 0;
		for (let t = 0; t < 3 * COVER_EASE_S; t += 1 / 60) c = easeCover(c, 0.85, 1 / 60);
		expect(c).toBeGreaterThan(0.8);
		expect(c).toBeLessThan(0.85);
		// And it lands, so a settled sky stops asking for frames.
		for (let t = 0; t < 10 * COVER_EASE_S; t += 1 / 60) c = easeCover(c, 0.85, 1 / 60);
		expect(c).toBe(0.85);
		// Clearing eases the same way.
		expect(easeCover(0.85, 0, 1)).toBeGreaterThan(0.4);
	});
});

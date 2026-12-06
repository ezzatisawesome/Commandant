import { describe, it, expect } from "vitest";
import { Color } from "cesium";

import { NIGHT_FLOOR, dimmed, overlayLight } from "@/scene/overlayLight";

describe("overlayLight: unlit overlays follow the daylight", () => {
	it("is full by day, the floor at night, and full with no sim saying", () => {
		expect(overlayLight(1)).toBe(1);
		expect(overlayLight(0)).toBe(NIGHT_FLOOR);
		expect(overlayLight(undefined)).toBe(1);
	});

	it("dims the colour and keeps its alpha", () => {
		const c = dimmed(Color.WHITE.withAlpha(0.15), new Color(), overlayLight(0));
		expect(c.red).toBeCloseTo(NIGHT_FLOOR);
		expect(c.alpha).toBeCloseTo(0.15);
	});
});

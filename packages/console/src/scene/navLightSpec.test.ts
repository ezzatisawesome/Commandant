import { describe, expect, it } from "vitest";

import { NAV_LIGHTS, STROBE_ON_S, STROBE_PERIOD_S, navLightAlpha, strobeOn } from "@/scene/navLightSpec";

describe("nav lights", () => {
	it("are red on the left tip, green on the right", () => {
		const red = NAV_LIGHTS.find((l) => l.color === "red")!, green = NAV_LIGHTS.find((l) => l.color === "green")!;
		expect(red.at[1]).toBeLessThan(0);
		expect(green.at[1]).toBeGreaterThan(0);
	});

	it("show at night and are gone by day", () => {
		expect(navLightAlpha(0)).toBe(1);
		expect(navLightAlpha(1)).toBe(0);
		expect(navLightAlpha(undefined)).toBe(0);
		const dusk = navLightAlpha(0.4);
		expect(dusk).toBeGreaterThan(0);
		expect(dusk).toBeLessThan(1);
	});

	it("strobe once a period, briefly", () => {
		let lit = 0;
		const n = 1200;
		for (let i = 0; i < n; i++) if (strobeOn((i / n) * STROBE_PERIOD_S)) lit++;
		expect(lit / n).toBeCloseTo(STROBE_ON_S / STROBE_PERIOD_S, 2);
		expect(strobeOn(-0.05 + STROBE_PERIOD_S)).toBe(false);
	});
});

import { describe, it, expect } from "vitest";

import { cellHoverText, isClipped } from "@/shell/strip";

describe("what a clipped telemetry cell reveals on hover", () => {
	it("names the channel as well as the value, since the label is clipped too", () => {
		// The case that motivated this: the label is what gets cut, so a tooltip
		// of the value alone leaves you guessing which channel you are reading.
		expect(cellHoverText({ label: "GLOBAL_POSITION_INT", value: "123.4", unit: "m" }))
			.toBe("GLOBAL_POSITION_INT: 123.4 m");
	});

	it("omits the unit cleanly when a channel has none", () => {
		expect(cellHoverText({ label: "MODE", value: "AUTO.MISSION" }))
			.toBe("MODE: AUTO.MISSION");
	});

	it("keeps the cell's own explanation when it has one", () => {
		expect(cellHoverText({
			label: "AGL", value: "12", unit: "m",
			title: "Above ground level, from terrain under the aircraft",
		})).toBe("AGL: 12 m — Above ground level, from terrain under the aircraft");
	});

	it("reveals an em dash placeholder rather than claiming a reading", () => {
		// A missing value is shown as an em dash in the strip; the hover text must
		// not dress that up into something that looks like data.
		expect(cellHoverText({ label: "WIND", value: "—", unit: "m/s" }))
			.toBe("WIND: — m/s");
	});
});

describe("deciding whether a cell is actually cut off", () => {
	it.each([
		["is true when the text overflows its slice of the row", 180, true],
		["is false when the text fits", 72, false],
	])("%s", (_name, scrollWidth, clipped) => {
		expect(isClipped({ scrollWidth, clientWidth: 96 })).toBe(clipped);
	});

	it("tolerates a sub-pixel overflow, which is not clipping", () => {
		// Text metrics report a fraction over the box on fully visible text; without the tolerance the bubble appears.
		expect(isClipped({ scrollWidth: 97, clientWidth: 96 })).toBe(false);
		expect(isClipped({ scrollWidth: 98, clientWidth: 96 })).toBe(true);
	});

	it("is false for a cell that has not mounted yet", () => {
		expect(isClipped(null)).toBe(false);
		expect(isClipped(undefined)).toBe(false);
	});
});

describe("net amps is charge-positive, and says so", () => {
	it("marks a surplus with its plus sign, and a draw with its minus", async () => {
		const { netAmpsView } = await import("@/shell/strip");
		expect(netAmpsView(2.14)).toEqual({ value: "+2.1", title: expect.stringMatching(/^charging/) });
		expect(netAmpsView(-3.46)).toEqual({ value: "-3.5", title: expect.stringMatching(/^discharging/) });
	});
	it("does not sign a zero, or invent a reading", async () => {
		const { netAmpsView } = await import("@/shell/strip");
		expect(netAmpsView(-0.04).value).toBe("0.0");
		expect(netAmpsView(0.04).value).toBe("0.0");
		expect(netAmpsView(undefined).value).toBe("—");
		expect(netAmpsView(undefined).title).toMatch(/\+ charging/);
	});
});

describe("the battery cell takes the autopilot's warning", () => {
	it("is white until warned, amber when low, red when critical", async () => {
		const { batteryTone } = await import("@/shell/strip");
		expect(batteryTone(null)).toBe("text-white");
		expect(batteryTone(undefined)).toBe("text-white");
		expect(batteryTone("low")).toMatch(/amber/);
		expect(batteryTone("critical")).toMatch(/red/);
		expect(batteryTone("CRITICAL")).toMatch(/red/);
	});
});

import { describe, it, expect } from "vitest";

import { DEFAULT_VISIBLE, FIELD_CATALOG, DERIVED_KEYS } from "@/shell/displayConfig.store";
import { itemSim, itemSourced, sourceOf, sourceText } from "@/shell/sources";
import { readSrc } from "@/test/source";
import type { TelemetryFrame } from "@/types/app";

// What AircraftSim's flightlink declares (its manifest, carried by gs as the frame's `feed`).
const SITL: TelemetryFrame["feed"] = {
	run: "r2", rig: "sitl", aircraft: "rev7",
	fields: {
		genW: { slot: "solar", variant: "sim" }, irradiance: { slot: "environment", variant: "sim" },
		loadW: { slot: "power", variant: "sim" }, propW: { slot: "motor", variant: "sim" },
		motorCurrent: { slot: "motor", variant: "sim" }, sunEpochMs: { slot: "environment", variant: "sim" },
		daylight: { slot: "environment", variant: "sim" }, cloudCover: { slot: "environment", variant: "sim" },
	},
};
// A run with the motor on real hardware and no solar model.
const NO_SOLAR: TelemetryFrame["feed"] = {
	run: "r1", rig: "hitl_5x_motor", aircraft: "rev7",
	fields: {
		loadW: { slot: "power", variant: "sim" },
		propW: { slot: "motor", variant: "hw" }, motorCurrent: { slot: "motor", variant: "hw" },
	},
};
const frame = (over: Partial<TelemetryFrame>): TelemetryFrame =>
	({ connected: true, vehicleSource: "mavlink", ...over }) as TelemetryFrame;

const SOLAR_ITEMS = ["genW", "irradiance", "sunEl", "sunClock", "daylight", "clouds"];

describe("each displayed item from its real source", () => {
	it("a run without solar shows no solar item", () => {
		const f = frame({ feed: NO_SOLAR, loadW: 40, propW: 30 });
		for (const item of SOLAR_ITEMS) expect(itemSourced(item, f), item).toBe(false);
		expect(itemSourced("loadW", f)).toBe(true);
		expect(itemSourced("propW", f)).toBe(true);
	});

	it("a solar SITL run shows them, each marked SIM with where it came from", () => {
		const f = frame({ feed: SITL, genW: 80 });
		for (const item of SOLAR_ITEMS) expect(itemSourced(item, f), item).toBe(true);
		expect(itemSim("genW", f)).toBe(true);
		expect(sourceText("genW", f)).toBe("simulated (solar model) — AircraftSim rig sitl, rev7, run r2");
	});

	it("a value read off real hardware carries no SIM mark", () => {
		const f = frame({ feed: NO_SOLAR });
		expect(itemSim("propW", f)).toBe(false);
		expect(itemSim("loadW", f)).toBe(true);
		expect(sourceText("propW", f)).toContain("motor hardware");
	});

	it("a HITL run's battery is PX4's (the board's real packs), never a sim battery, and unmarked", () => {
		// even a stray manifest entry for it cannot make the vehicle's battery the sim's
		const f = frame({ feed: { ...NO_SOLAR!, fields: { ...NO_SOLAR!.fields, voltage: { slot: "battery", variant: "sim" } } },
			batterySource: "packs", voltage: 24.1 });
		for (const item of ["voltage", "current", "batteryRemaining"]) {
			expect(sourceOf(item, f), item).toBe("vehicle");
			expect(itemSourced(item, f)).toBe(true);
			expect(itemSim(item, f)).toBe(false);
		}
	});

	it("a real flight (no simulator feed) shows no feed item and every vehicle item", () => {
		const f = frame({});
		const feedItems = FIELD_CATALOG.filter((d) => sourceOf(d.key as string, f) !== "vehicle").map((d) => d.key);
		expect(feedItems).toEqual(["genW", "loadW", "propW", "motorCurrent", "irradiance"]);
		for (const key of DEFAULT_VISIBLE) expect(itemSourced(key, f), key).toBe(!feedItems.includes(key as never));
		for (const key of DERIVED_KEYS) expect(itemSourced(key, f), key).toBe(key !== "sunEl");
		for (const item of ["sunClock", "daylight", "clouds", "truthPose", "propSpin"]) expect(itemSourced(item, f)).toBe(false);
	});

	it("when the feed IS the vehicle, its battery needs the manifest too", () => {
		const bare = frame({ vehicleSource: "feed", voltage: 0 });
		expect(itemSourced("voltage", bare)).toBe(false);
		const f = frame({ vehicleSource: "feed", feed: { run: "p", rig: "power_only", aircraft: "rev7",
			fields: { voltage: { slot: "battery", variant: "sim" } } } });
		expect(itemSourced("voltage", f)).toBe(true);
		expect(itemSim("voltage", f)).toBe(true);
	});

	it("the strip and the sky ask the table, not the frame", () => {
		expect(readSrc("shell", "TelemetryStrip.tsx")).toContain("if (!itemSourced(key, f)) return null;");
		expect(readSrc("scene", "SkyLayer.tsx")).toContain('itemSourced("clouds", f)');
	});
});

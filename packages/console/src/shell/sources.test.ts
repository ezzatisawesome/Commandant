import { describe, it, expect } from "vitest";

import { DEFAULT_VISIBLE, FIELD_CATALOG, DERIVED_KEYS } from "@/shell/displayConfig.store";
import { itemSim, itemSourced, simSky, sourceOf, sourceText } from "@/shell/sources";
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
		const unsourced = FIELD_CATALOG.filter((d) => sourceOf(d.key as string, f) !== "vehicle").map((d) => d.key as string);
		// No MPPT was declared to gs (the frame's mpptNodes is empty), so no MPPT slot has a source either.
		const feedItems = unsourced.filter((k) => !k.startsWith("mppt"));
		expect(unsourced.filter((k) => k.startsWith("mppt")).length).toBe(FIELD_CATALOG.filter((d) => (d.key as string).startsWith("mppt")).length);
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

describe("the 3D sky follows the sim only while its run declares it", () => {
	it("a run's sun time and daylight, then nothing once the manifest is gone", () => {
		expect(simSky(frame({ feed: SITL, sunEpochMs: 5, daylight: 0.1 }))).toEqual({ sunEpochMs: 5, day: 0.1 });
		// The run ended: the last values may still be on the frame, but nothing in this run produces them.
		expect(simSky(frame({ sunEpochMs: 5, daylight: 0.1 }))).toBeNull();
		expect(simSky(frame({ feed: NO_SOLAR, sunEpochMs: 5, daylight: 0.1 }))).toBeNull();
	});
});

describe("the MPPTs gs was told about, and PX4's battery when the run gives it", () => {
	it("an MPPT slot not declared shows nothing", () => {
		const f = frame({ mpptNodes: [124] });
		expect(itemSourced("mppt1OutW", f)).toBe(true);
		expect(itemSourced("mppt2OutW", f)).toBe(false);
		expect(itemSourced("mppt1OutW", frame({}))).toBe(false);
	});
	it("PX4's battery is SIM only when the manifest says the run gives PX4 its pack, and only while not the packs", () => {
		const feed = { ...SITL!, px4Battery: { slot: "battery", variant: "sim" as const } };
		expect(itemSim("batteryRemaining", frame({ feed, batterySource: "px4_instance0" }))).toBe(true);
		expect(sourceText("voltage", frame({ feed, batterySource: "px4_instance0" }))).toContain("battery model");
		expect(itemSim("batteryRemaining", frame({ feed, batterySource: "packs" }))).toBe(false);
		expect(itemSim("batteryRemaining", frame({ feed: SITL, batterySource: "px4_instance0" }))).toBe(false);
	});
});

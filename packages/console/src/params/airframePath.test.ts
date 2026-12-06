import { describe, it, expect } from "vitest";

import { aircraftConfigPath, px4TomlParams, DIR_ENV, AIRCRAFT_ENV } from "@/params/airframePath";

describe("the aircraft's px4.toml is declared, never searched for", () => {
	it("is config/aircraft/<name>/px4.toml in the declared checkout", () => {
		expect(aircraftConfigPath("/repo/AircraftSim/", "rev7_stand")).toEqual({
			ok: true, name: "rev7_stand", path: "/repo/AircraftSim/config/aircraft/rev7_stand/px4.toml",
			airframePath: "/repo/AircraftSim/config/aircraft/rev7_stand/airframe.toml",
		});
	});

	it("refuses, naming what to set, when either is unset", () => {
		const none = aircraftConfigPath(undefined, undefined);
		expect(none.ok).toBe(false);
		if (!none.ok) expect(none.reason).toContain(`${DIR_ENV} and ${AIRCRAFT_ENV} not set`);
		const noName = aircraftConfigPath("/repo/AircraftSim", "");
		if (!noName.ok) expect(noName.reason).toContain(`${AIRCRAFT_ENV} not set`);
		expect(noName.ok).toBe(false);
	});

	it("refuses a relative checkout or a name that is a path", () => {
		expect(aircraftConfigPath("AircraftSim", "rev7").ok).toBe(false);
		expect(aircraftConfigPath("/repo/AircraftSim", "../rev7").ok).toBe(false);
		expect(aircraftConfigPath("/repo/AircraftSim", "rev7/px4.toml").ok).toBe(false);
	});
});

describe("reading [params] out of px4.toml", () => {
	const TOML = [
		"autostart_id = 1102",
		"[[actuators]]",
		"name = \"aileron\"",
		"[params]",
		"CA_AIRFRAME        = \"@wiring\"",
		"FW_AIRSPD_TRIM     = 11.0           # EAS",
		"RWTO_TKOFF         = 1              # kind: vehicle",
		"# FW_OLD = 3",
		"SYS_HAS_MAG = false",
		"[sensors.gps]",
		"NOT_A_PARAM = 4",
	].join("\n");

	it("takes the numeric literals of [params] only, comments stripped", () => {
		expect(px4TomlParams(TOML)).toEqual({ FW_AIRSPD_TRIM: 11, RWTO_TKOFF: 1, SYS_HAS_MAG: 0 });
	});
});

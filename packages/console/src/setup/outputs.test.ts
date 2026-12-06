import { describe, it, expect } from "vitest";

import { outputRows, testPwm } from "@/setup/outputs";
import { readSrc } from "@/test/source";
import { mpptPrecheck } from "@/setup/mppt";

describe("the board's outputs, from its params", () => {
	// rev7_stand's 5X: AUX1 ESC, AUX5 rudder, AUX6 elevator, AUX7 ailerons.
	const params = {
		PWM_AUX_FUNC1: 101, PWM_AUX_MIN1: 1000, PWM_AUX_MAX1: 2000, PWM_AUX_DIS1: 1000,
		PWM_AUX_FUNC5: 203, PWM_AUX_MIN5: 1100, PWM_AUX_MAX5: 1900,
		PWM_AUX_FUNC6: 202, PWM_AUX_FUNC7: 201, PWM_AUX_FUNC2: 0,
		CA_SV_CS0_TYPE: 15, CA_SV_CS1_TYPE: 3, CA_SV_CS2_TYPE: 4,
	};

	it("lists each driven output with its function, surface and limits", () => {
		const rows = outputRows(params);
		expect(rows.map((r) => [r.output, r.kind, r.n, r.surface])).toEqual([
			["AUX1", "motor", 1, null], ["AUX5", "servo", 3, "rudder"], ["AUX6", "servo", 2, "elevator"], ["AUX7", "servo", 1, "surface type 15"],
		]);
		expect(rows[0]).toMatchObject({ min: 1000, max: 2000, disarmed: 1000 });
	});

	it("a test value is the PWM PX4 will drive", () => {
		const [motor, rudder] = outputRows(params);
		expect(testPwm(motor, 0.25)).toBe(1250);
		expect(testPwm(rudder, 0)).toBe(1500);
		expect(testPwm(rudder, -1)).toBe(1100);
	});
});

describe("the Actuators view parses no airframe file", () => {
	it("has no surface parser: the view draws surfaces neutral until AircraftSim states the kinematics", async () => {
		const mod = await import("@/setup/outputs");
		expect(Object.keys(mod)).not.toContain("surfaceModels");
		expect(readSrc("setup/ActuatorsTab.tsx")).toContain("<SurfaceViewer deg={NEUTRAL} />");
		expect(readSrc("setup/ActuatorsTab.tsx")).not.toMatch(/controls\.surface|rateDegS|lagS/);
	});
});

describe("an MPPT setpoint, before PX4 sees it", () => {
	it("says PX4 will deny a voltage above its cap; PX4 stays the authority when the cap is unread", () => {
		expect(mpptPrecheck("vout_set", 25, 25.2)).toBeNull();
		expect(mpptPrecheck("vout_set", 26, 25.2)).toMatch(/above UAVCAN_MPPT_VMAX 25.2 V/);
		expect(mpptPrecheck("cvt_set", 26, undefined)).toBeNull();
		expect(mpptPrecheck("cvt_set", -1, 25.2)).toBe("a voltage above 0");
	});
});

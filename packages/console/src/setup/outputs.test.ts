import { describe, it, expect } from "vitest";

import { deflectionAt, framePwm, outputRows, surfaceModels, testPwm } from "@/setup/outputs";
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

describe("the airframe's surface kinematics", () => {
	const toml = `
[controls]
rudder_throw_deg = 20.0
[[controls.surface]]
name = "elevator"          # the h-stab
output = "AUX6"
pwm_us = [1000, 1250, 1500, 1750, 2000]
deflection_deg = [-15, -7, 0, 7.5, 15]
rate_deg_s = 60
lag_s = 0.05
[[controls.surface]]
name = "rudder"
output = "AUX5"
pwm_us = [1000, 2000]
deflection_deg = [-20]
[other]
x = 1
`;

	it("reads [[controls.surface]], and reports a table it cannot use", () => {
		const { surfaces, problems } = surfaceModels(toml);
		expect(surfaces).toEqual([{ name: "elevator", output: "AUX6", pwmUs: [1000, 1250, 1500, 1750, 2000],
			deflectionDeg: [-15, -7, 0, 7.5, 15], rateDegS: 60, lagS: 0.05 }]);
		expect(problems[0]).toMatch(/#2 \(rudder\)/);
	});

	it("deflection is linear between the measured points and held at the ends", () => {
		const [elev] = surfaceModels(toml).surfaces;
		expect(deflectionAt(elev, 1500)).toBe(0);
		expect(deflectionAt(elev, 1625)).toBeCloseTo(3.75);
		expect(deflectionAt(elev, 1125)).toBe(-11);
		expect(deflectionAt(elev, 900)).toBe(-15);
		expect(deflectionAt(elev, 2100)).toBe(15);
	});

	it("no table is no angles, never a guess", () => {
		expect(surfaceModels("[controls]\nelevator_throw_deg = 15.0\n").surfaces).toEqual([]);
	});

	it("in flight the PWM is gs's surface percentage undone", () => {
		expect(framePwm(0)).toBe(1500);
		expect(framePwm(-100)).toBe(1000);
		expect(framePwm(undefined)).toBeNull();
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

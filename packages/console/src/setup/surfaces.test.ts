import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { Quaternion } from "cesium";

import { glbExtras } from "@/scene/modelMeta.store";
import { nodeTransformations, type ModelAnimation } from "@/scene/modelAnimation";
import { outputRows, testPwm } from "@/setup/outputs";
import { channelDeg, deflectionAt, effect, functionPulse, liveKey, modelDeg, surfacesNow, type Controls, type Surface } from "@/setup/surfaces";
import { readSrc } from "@/test/source";

// rev7 as AircraftSim exports it (board params --json `controls`, through gs aircraft.py): the stab measured
// 2026-12-06 on a REVERSED output, the rudder measured, the ailerons an estimate.
const out = (output: string, reversed: boolean) => ({ output, role: null, minUs: 1000, maxUs: 2000, disarmedUs: 1500, reversed });
const STAB: Surface = {
	name: "stab", axis: "pitch", kind: "all_moving", pwmUs: [1000, 1500, 2000], deflectionDeg: [-30, 0, 30],
	neutralDeg: 0, pivotChordFraction: 0.25, source: "measured 2026-12-06", measured: true, convention: null, output: out("AUX6", true),
};
const RUDDER: Surface = { ...STAB, name: "rudder", axis: "yaw", kind: "hinged", pivotChordFraction: null, deflectionDeg: [30, 0, -30], output: out("AUX5", false) };
const AILERONS: Surface = { ...RUDDER, name: "ailerons", axis: "roll", deflectionDeg: [-17.4, 0, 17.4], measured: false, source: "derived", output: out("AUX7", false) };
const CONTROLS: Controls = { file: null, surfaces: [STAB, RUDDER, AILERONS] };

const BOARD = {
	PWM_AUX_FUNC1: 101, PWM_AUX_MIN1: 1000, PWM_AUX_MAX1: 2000,
	PWM_AUX_FUNC5: 204, PWM_AUX_MIN5: 1000, PWM_AUX_MAX5: 2000,
	PWM_AUX_FUNC6: 203, PWM_AUX_MIN6: 1000, PWM_AUX_MAX6: 2000,
	PWM_AUX_FUNC7: 201, PWM_AUX_MIN7: 1000, PWM_AUX_MAX7: 2000,
	PWM_AUX_REV: 1 << 5,          // AUX6
};

describe("a surface's map: the pulse on its output to its deflection", () => {
	it("joins the measured points with straight lines and holds the ends", () => {
		expect(deflectionAt(STAB, 1500)).toBe(0);
		expect(deflectionAt(STAB, 1250)).toBeCloseTo(-15);
		expect(deflectionAt(STAB, 2000)).toBe(30);
		expect(deflectionAt(STAB, 900)).toBe(-30);
		expect(deflectionAt(STAB, 2200)).toBe(30);
		const bent: Surface = { ...STAB, pwmUs: [1000, 1500, 1800, 2000], deflectionDeg: [-20, 0, 15, 18] };
		expect(deflectionAt(bent, 1900)).toBeCloseTo(16.5);
	});

	it("a reversed output: PX4's +1 is the low pulse, so +1 on the stab is LE down (nose-up)", () => {
		expect(functionPulse(STAB.output!, 1)).toBe(1000);
		expect(functionPulse(RUDDER.output!, 1)).toBe(2000);
		expect(deflectionAt(STAB, functionPulse(STAB.output!, 1))).toBe(-30);
		expect(effect("pitch", -30)).toBe("nose-up");
		expect(effect("yaw", deflectionAt(RUDDER, functionPulse(RUDDER.output!, 1)))).toBe("yaw right");
		const [, rudder, stab] = outputRows(BOARD);
		expect([stab.output, stab.reversed, rudder.reversed]).toEqual(["AUX6", true, false]);
		expect(testPwm(stab, 1)).toBe(1000);
		expect(testPwm(stab, -0.5)).toBe(1750);
		expect(testPwm(rudder, 1)).toBe(2000);
	});

	it("the model counts PX4's sign: every axis negated", () => {
		expect(modelDeg(30)).toBe(-30);
		expect(modelDeg(-17.4)).toBe(17.4);
		expect(modelDeg(0)).toBe(0);
	});
});

describe("each surface's angle now", () => {
	const rows = outputRows(BOARD);

	it("from the live pulse on its output, when the board drives one bank", () => {
		expect(liveKey("AUX6", rows)).toEqual({ key: "servo6" });
		const now = surfacesNow(CONTROLS, rows, { servo6: 1250, servo5: 2000, servo7: 1500 }, null);
		expect(now.map((n) => [n.surface.name, n.us, n.from, n.deg])).toEqual([
			["stab", 1250, "live", -15], ["rudder", 2000, "live", -30], ["ailerons", 1500, "live", 0],
		]);
		expect(channelDeg(now)).toEqual({ elevator: 15, rudder: 30, aileron: 0 });
	});

	it("from an actuator test's pulse while one runs", () => {
		const now = surfacesNow(CONTROLS, rows, { servo6: 1500 }, { output: "AUX6", pwm: 1000 });
		expect(now[0]).toMatchObject({ us: 1000, from: "test", deg: -30 });
	});

	it("neutral, saying why, with no pulse, two banks, or no output", () => {
		const two = outputRows({ ...BOARD, PWM_MAIN_FUNC1: 101 });
		const k = liveKey("AUX6", two);
		expect("reason" in k && k.reason).toMatch(/MAIN and AUX/);
		const now = surfacesNow({ file: null, surfaces: [STAB, { ...AILERONS, output: null }] }, two, { servo6: 1200 }, null);
		expect(now.map((n) => n.deg)).toEqual([null, null]);
		expect(now[1].why).toMatch(/no real output/);
		expect(channelDeg(now)).toEqual({ elevator: null, aileron: null, rudder: null });
		expect(surfacesNow(CONTROLS, rows, {}, null)[0].why).toMatch(/no live pulse on AUX6/);
	});
});

describe("the viewer", () => {
	const glb = readFileSync(join(__dirname, "..", "..", "public", "models", "solar-airplane.glb"));
	const meta = glbExtras(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)) as { animation: ModelAnimation };

	it("draws the stab as one all-moving node on the elevator channel, turned by the map's angle", () => {
		const stab = meta.animation.surfaces.find((s) => s.node === "stab");
		expect(stab).toMatchObject({ channel: "elevator" });
		expect(meta.animation.surfaces.map((s) => s.node)).not.toContain("elevator");
		const deg = channelDeg(surfacesNow(CONTROLS, outputRows(BOARD), { servo6: 2000 }, null));
		const nt = nodeTransformations({ surfaces: [stab!], propellers: [] }, {
			frame: () => null, frameNumber: () => 0, surfaceDeg: (s) => deg[s.channel] ?? null,
		});
		const q = nt.stab.rotation!.getValue(undefined as never) as Quaternion;
		// +30 deg aero (LE up, TE down) is -30 in PX4's sign; deg_per_pct < 0 turns it to +30 about the starboard
		// axis, which is trailing edge DOWN
		expect(2 * Math.asin(Math.abs(q.y)) * 180 / Math.PI).toBeCloseTo(30);
		expect(Math.sign(q.y)).toBe(1);
	});

	it("the Actuators tab draws through the map, labels each source, and parses no aircraft file", () => {
		const tab = readSrc("setup/ActuatorsTab.tsx");
		expect(tab).toContain("surfacesNow(controls");
		expect(tab).toMatch(/"measured" : "estimate"/);
		expect(tab).not.toMatch(/readFile|toml\.parse|fetch\(/);
		expect(tab).toContain("No surface model:");
	});
});

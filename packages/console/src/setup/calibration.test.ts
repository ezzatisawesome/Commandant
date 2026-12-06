import { describe, it, expect } from "vitest";

import { CAL_IDLE, calLost, calPrompt, calReduce, sensorStatus, type CalEvent } from "@/setup/calibration";
import { CAL_SILENCE_MS } from "@/link/protocol.gen";

const run = (events: CalEvent[]) => events.reduce(calReduce, CAL_IDLE);
const line = (text: string, at = 1000): CalEvent => ({ type: "line", text, at });

describe("a calibration follows PX4's own [cal] words", () => {
	it("started, progress, done", () => {
		const s = run([{ type: "asked", what: "gyro", at: 0 }, line("[cal] calibration started: 2 gyro"),
			line("[cal] progress <40>"), line("[cal] calibration done: gyro")]);
		expect(s.phase).toBe("done");
		expect(s.progress).toBe(100);
		expect(s.said).toEqual(["calibration started: 2 gyro", "progress <40>", "calibration done: gyro"]);
	});

	it("a failure is shown with PX4's text", () => {
		const s = run([{ type: "asked", what: "accel", at: 0 }, line("[cal] calibration started: 2 accel"),
			line("[cal] calibration failed: detected motion, hold still...")]);
		expect(s.phase).toBe("failed");
		expect(s.why).toBe("detected motion, hold still...");
	});

	it("the sides still wanted, as PX4 lists them", () => {
		const s = run([{ type: "asked", what: "accel", at: 0 }, line("[cal] pending: back front left right up down")]);
		expect(s.pending).toBe("back front left right up down");
	});

	it("silence for the limit is a failure, and anything PX4 says resets the clock", () => {
		let s = run([{ type: "asked", what: "mag", at: 0 }, line("[cal] calibration started: 2 mag", 1000)]);
		s = calReduce(s, { type: "tick", at: 1000 + CAL_SILENCE_MS - 1 });
		expect(s.phase).toBe("running");
		s = calReduce(s, { type: "tick", at: 1001 + CAL_SILENCE_MS });
		expect(s.phase).toBe("failed");
		expect(s.why).toMatch(/said nothing/);
	});

	it("a refused command fails it before it started; lines that are not [cal] are ignored", () => {
		expect(run([{ type: "asked", what: "level", at: 0 }, { type: "refused", text: "refused: the vehicle is armed", at: 1 }]).why)
			.toBe("refused: the vehicle is armed");
		expect(run([{ type: "asked", what: "level", at: 0 }, line("Preflight Fail: ekf2 missing data")]).phase).toBe("asked");
	});

	it("cancelled is cancelled", () => {
		expect(run([{ type: "asked", what: "airspeed", at: 0 }, line("[cal] calibration cancelled")]).phase).toBe("cancelled");
	});
});

describe("one prompt at a time, from PX4's words", () => {
	it("an accelerometer: the next side wanted, hold still, then the next", () => {
		let s = run([{ type: "asked", what: "accel", at: 0 }, line("[cal] calibration started: 2 accel"),
			line("[cal] pending: back front left right up down")]);
		expect(calPrompt(s.step)?.big).toBe("Tail down");
		s = calReduce(s, line("[cal] back orientation detected"));
		expect(calPrompt(s.step)).toEqual({ big: "Hold still", small: "Tail down" });
		s = calReduce(s, line("[cal] back side done, rotate to a different side"));
		expect(s.done).toEqual(["back"]);
		expect(calPrompt(s.step)?.big).toBe("Nose down");
	});

	it("a compass: rotate slowly on the side it is on; its per-side progress counts", () => {
		let s = run([{ type: "asked", what: "mag", at: 0 }, line("[cal] calibration started: 2 mag"),
			line("[cal] pending: down up"), line("[cal] down orientation detected"), line("[cal] Rotate vehicle")]);
		expect(calPrompt(s.step)).toEqual({ big: "Rotate slowly", small: "Level, right way up, turn it all the way round" });
		s = calReduce(s, line("[cal] down side calibration: progress <30>"));
		expect(s.progress).toBe(30);
	});

	it("gyro and level: don't touch it; airspeed: cover, then blow", () => {
		expect(calPrompt(run([{ type: "asked", what: "gyro", at: 0 }, line("[cal] calibration started: 2 gyro")]).step)?.big).toBe("Don't touch it");
		const a = run([{ type: "asked", what: "airspeed", at: 0 }, line("[cal] calibration started: 2 airspeed"), line("[cal] Ensure sensor is not measuring wind")]);
		expect(calPrompt(a.step)?.big).toBe("Cover the pitot");
		expect(calPrompt(calReduce(a, line("[cal] Blow into front of pitot without touching")).step)?.big).toBe("Blow into the pitot");
	});
});

describe("calibrated, from the board's params", () => {
	it("a slot holding a device id is calibrated; none is not", () => {
		expect(sensorStatus("gyro", { CAL_GYRO0_ID: 2490378, CAL_GYRO1_ID: 0 })).toBe("calibrated");
		expect(sensorStatus("accel", { CAL_ACC0_ID: 0, CAL_ACC1_ID: 0 })).toBe("not");
		expect(sensorStatus("gyro", {})).toBe("unknown");
	});

	it("a compass slot must be enabled; no compass fitted is absent", () => {
		expect(sensorStatus("mag", { CAL_MAG0_ID: 396809, CAL_MAG0_PRIO: 0 })).toBe("not");
		expect(sensorStatus("mag", { CAL_MAG0_ID: 396809, CAL_MAG0_PRIO: 50 })).toBe("calibrated");
		expect(sensorStatus("mag", { SYS_HAS_MAG: 0, CAL_MAG0_ID: 0 })).toBe("absent");
	});

	it("level and airspeed are their offsets", () => {
		expect(sensorStatus("level", { SENS_BOARD_X_OFF: 0, SENS_BOARD_Y_OFF: 0 })).toBe("not");
		expect(sensorStatus("level", { SENS_BOARD_X_OFF: 0.4, SENS_BOARD_Y_OFF: 0 })).toBe("calibrated");
		expect(sensorStatus("airspeed", { SENS_DPRES_OFF: 1.7 })).toBe("calibrated");
		expect(sensorStatus("airspeed", { CAL_GYRO0_ID: 1 })).toBe("absent");
	});
});

describe("the board against the copy gs kept", () => {
	const saved = { CAL_GYRO0_ID: 2490378, CAL_GYRO0_XOFF: 0.0123, SENS_BOARD_X_OFF: 0.4 };
	it("a wiped board: every write that puts it back", () => {
		const lost = calLost(saved, { CAL_GYRO0_ID: 0, CAL_GYRO0_XOFF: 0, SENS_BOARD_X_OFF: 0 });
		expect(lost?.wiped).toBe(true);
		expect(lost?.changes.map((c) => c.name)).toEqual(["CAL_GYRO0_ID", "CAL_GYRO0_XOFF", "SENS_BOARD_X_OFF"]);
	});
	it("one sensor reset to 0 is lost too", () => {
		expect(calLost(saved, { ...saved, CAL_GYRO0_ID: 0 })).toMatchObject({ wiped: true });
	});
	it("a recalibrated board differs but is not wiped", () => {
		expect(calLost(saved, { ...saved, CAL_GYRO0_XOFF: 0.02 })).toMatchObject({ wiped: false });
	});
	it("nothing to say: matching, not read in full, or no copy", () => {
		expect(calLost(saved, { ...saved })).toBeNull();
		expect(calLost(saved, { CAL_GYRO0_ID: 0 })).toBeNull();
		expect(calLost(null, saved)).toBeNull();
	});
});

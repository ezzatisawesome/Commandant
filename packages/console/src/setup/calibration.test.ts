import { describe, it, expect } from "vitest";

import { CAL_IDLE, calReduce, type CalEvent } from "@/setup/calibration";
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

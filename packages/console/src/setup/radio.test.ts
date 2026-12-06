import { describe, it, expect } from "vitest";

import { CAL_IDLE, RC_CHAN_CNT, calReduce, calResult, channelCal, modeSlot, normalise, radioUncalibrated, receiverState, type CalState } from "@/setup/radio";
import type { TelemetryFrame } from "@/types/app";

describe("a channel as PX4 reads it", () => {
	const cal = { min: 1000, trim: 1500, max: 2000, rev: false, dz: 0 };

	it("is -1..1 about the trim, and reversed by REV", () => {
		expect(normalise(1500, cal)).toBe(0);
		expect(normalise(2000, cal)).toBe(1);
		expect(normalise(1000, cal)).toBe(-1);
		expect(normalise(1750, cal)).toBe(0.5);
		expect(normalise(1750, { ...cal, rev: true })).toBe(-0.5);
		expect(normalise(2200, cal)).toBe(1);   // clamped
	});

	it("a throttle trimmed at its bottom reads 0..1", () => {
		const thr = { min: 1000, trim: 1000, max: 2000, rev: false, dz: 0 };
		expect(normalise(1000, thr)).toBe(0);
		expect(normalise(1500, thr)).toBe(0.5);
	});

	it("is unknown until the board has given every part of the calibration", () => {
		expect(channelCal({ RC1_MIN: 1000, RC1_TRIM: 1500, RC1_MAX: 2000 }, 1)).toBeNull();
		expect(channelCal({ RC1_MIN: 1000, RC1_TRIM: 1500, RC1_MAX: 2000, RC1_REV: -1 }, 1)).toEqual({ min: 1000, trim: 1500, max: 2000, rev: true, dz: 0 });
	});
});

describe("the mode switch's slot, as rc_update computes it", () => {
	it("a three-position switch lands in slots 1, 4 and 6", () => {
		expect(modeSlot(-1)).toBe(1);
		expect(modeSlot(0)).toBe(4);
		expect(modeSlot(1)).toBe(6);
	});

	it("six evenly spaced positions are six slots", () => {
		const slots = [-1, -0.6, -0.2, 0.2, 0.6, 1].map(modeSlot);
		expect(slots).toEqual([1, 2, 3, 4, 5, 6]);
	});
});

describe("the radio calibration wizard", () => {
	const run = (events: Parameters<typeof calReduce>[1][]) => events.reduce(calReduce, CAL_IDLE);

	it("centre, travel, review: trims from the centre, ranges from the travel", () => {
		const s = run([
			{ type: "start" },
			{ type: "capture_centre", channels: [1500, 1502, 1000, 1500] },
			{ type: "sample", channels: [1000, 1100, 1000, 1500] },
			{ type: "sample", channels: [2000, 1900, 2000, 1500] },
			{ type: "finish" },
		]);
		expect(s.step).toBe("review");
		const r = calResult(s);
		expect(r.values).toEqual({
			RC1_MIN: 1000, RC1_MAX: 2000, RC1_TRIM: 1500,
			RC2_MIN: 1100, RC2_MAX: 1900, RC2_TRIM: 1502,
			RC3_MIN: 1000, RC3_MAX: 2000, RC3_TRIM: 1000,
			RC_CHAN_CNT: 4,
		});
		// Channel 4 never moved: its calibration is not rewritten.
		expect(Object.keys(r.values).some((k) => k.startsWith("RC4_"))).toBe(false);
	});

	it("writes the receiver's channel count, without which PX4 ignores the radio", () => {
		const at = (v: number) => Array.from({ length: 16 }, () => v);
		const s: CalState = { step: "review", count: 16, trim: at(1500), min: at(1500), max: [2000, ...at(1500).slice(1)], problem: null };
		s.min[0] = 1000;
		expect(calResult(s).values[RC_CHAN_CNT]).toBe(16);
		expect(calResult({ ...s, max: at(1500), min: at(1500) }).values).toEqual({});     // nothing calibrated: no count either
	});

	it("calls the radio uncalibrated only when the board says RC_CHAN_CNT is 0", () => {
		expect(radioUncalibrated({ RC_CHAN_CNT: 0 })).toBe(true);
		expect(radioUncalibrated({ RC_CHAN_CNT: 18 })).toBe(false);
		expect(radioUncalibrated({})).toBe(false);      // not read yet: no claim either way
	});

	it("will not finish when nothing moved, and says why", () => {
		const s = run([{ type: "start" }, { type: "capture_centre", channels: [1500, 1500] }, { type: "finish" }]);
		expect(s.step).toBe("travel");
		expect(s.problem).toMatch(/no channel moved/);
	});

	it("needs RC channels to start", () => {
		const s = run([{ type: "start" }, { type: "capture_centre", channels: [] }]);
		expect(s.step).toBe("centre");
		expect(s.problem).toMatch(/no RC channels/);
	});

	it("refuses a range outside PX4's bounds rather than clamping it", () => {
		const s: CalState = { step: "review", count: 1, trim: [1500], min: [700], max: [2000], problem: null };
		const r = calResult(s);
		expect(r.values).toEqual({});
		expect(r.refused[0]).toMatch(/channel 1: min 700/);
	});

	it("ignores a channel with no value while sampling", () => {
		const s = run([{ type: "start" }, { type: "capture_centre", channels: [1500] }, { type: "sample", channels: [0] }]);
		expect(s.min).toEqual([1500]);
	});
});

describe("the receiver, said once", () => {
	const frame = (over: Partial<TelemetryFrame>) => ({ connected: true, ages: { rc: 100 }, rcCount: 18, rcReceiver: null, ...over }) as TelemetryFrame;

	it("channels arriving with no RC sensor in PX4 is a receiver heard, not none", () => {
		expect(receiverState(frame({})).kind).toBe("heard");
	});

	it("no receiver only when no channels arrive, or none in them", () => {
		expect(receiverState(frame({ rcCount: 0 })).kind).toBe("none");
		expect(receiverState(frame({ ages: { rc: 60_000 } })).kind).toBe("none");
		expect(receiverState(frame({ ages: {}, rcCount: undefined })).kind).toBe("none");
	});

	it("PX4's own verdict stands when it gives one", () => {
		expect(receiverState(frame({ rcReceiver: "ok" })).text).toBe("Receiver OK");
		expect(receiverState(frame({ rcReceiver: "fail" })).text).toBe("Receiver failing");
	});
});

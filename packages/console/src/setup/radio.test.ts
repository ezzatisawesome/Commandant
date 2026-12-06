import { describe, it, expect } from "vitest";

import { CAL_IDLE, RC_CHAN_CNT, calChecklist, stickChannels, calLoad, calReduce, calResult, calSave, channelCal, modeSlot, normalise, radioUncalibrated, rcLive, receiverState, type CalState } from "@/setup/radio";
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

	it("centre, travel, write: trims from the centre, ranges from the travel", () => {
		const s = run([
			{ type: "start" },
			{ type: "capture_centre", channels: [1500, 1502, 1000, 1500] },
			{ type: "sample", channels: [1000, 1100, 1000, 1500] },
			{ type: "sample", channels: [2000, 1900, 2000, 1500] },
			{ type: "finish" },
		]);
		expect(s.step).toBe("write");
		const r = calResult(s, new Set([1, 2, 3, 4]));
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
		const s: CalState = { step: "write", count: 16, trim: at(1500), min: at(1500), max: [2000, ...at(1500).slice(1)], levels: [], problem: null };
		s.min[0] = 1000;
		expect(calResult(s, new Set([1, 2, 3, 4])).values[RC_CHAN_CNT]).toBe(16);
		expect(calResult({ ...s, max: at(1500), min: at(1500) }, new Set([1, 2, 3, 4])).values).toEqual({});     // nothing calibrated: no count either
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
		const s: CalState = { step: "write", count: 1, trim: [1500], min: [700], max: [2000], levels: [], problem: null };
		const r = calResult(s, new Set([1, 2, 3, 4]));
		expect(r.values).toEqual({});
		expect(r.refused[0]).toMatch(/channel 1: min 700/);
	});

	it("ignores a channel with no value while sampling", () => {
		const s = run([{ type: "start" }, { type: "capture_centre", channels: [1500] }, { type: "sample", channels: [0] }]);
		expect(s.min).toEqual([1500]);
	});
});

describe("the calibration checklist and its resume", () => {
	const run = (events: Parameters<typeof calReduce>[1][]) => events.reduce(calReduce, CAL_IDLE);
	// throttle ch1, roll ch2, pitch ch3, yaw ch4, mode ch5 (three positions assigned); ch6 unmapped.
	const params = { RC_MAP_THROTTLE: 1, RC_MAP_ROLL: 2, RC_MAP_PITCH: 3, RC_MAP_YAW: 4, RC_MAP_FLTMODE: 5, COM_FLTMODE1: 0, COM_FLTMODE4: 1, COM_FLTMODE6: 3, COM_FLTMODE2: -1 };
	const centre = [1000, 1500, 1500, 1500, 1000, 1500];
	const done = (s: CalState) => Object.fromEntries(calChecklist(s, params).map((c) => [c.fn, c.done]));

	it("ticks a stick once it has covered its travel, and the switch once it has been in every position", () => {
		let s = run([{ type: "start" }, { type: "capture_centre", channels: centre }]);
		expect(done(s)).toEqual({ throttle: false, roll: false, pitch: false, yaw: false, mode: false });
		s = calReduce(s, { type: "sample", channels: [2000, 1000, 1500, 1500, 1500, 1500] });
		s = calReduce(s, { type: "sample", channels: [1000, 2000, 1800, 1500, 2000, 1500] });
		expect(done(s)).toEqual({ throttle: true, roll: true, pitch: false, yaw: false, mode: true });
	});

	it("a switch seen in two positions of three is not done; an unmapped function is not listed", () => {
		let s = run([{ type: "start" }, { type: "capture_centre", channels: centre }]);
		s = calReduce(s, { type: "sample", channels: [1000, 1500, 1500, 1500, 2000, 1500] });
		expect(done(s).mode).toBe(false);
		expect(calChecklist(s, { ...params, RC_MAP_YAW: 0 }).map((c) => c.fn)).not.toContain("yaw");
	});

	it("keeps the work in progress across a reload, and nothing else", () => {
		const s = run([{ type: "start" }, { type: "capture_centre", channels: centre }, { type: "sample", channels: [2000, 1000, 1500, 1500, 1500, 1500] }]);
		expect(calLoad(calSave(s))).toEqual(s);
		expect(calSave(CAL_IDLE)).toBeNull();
		expect(calSave({ ...s, step: "write" })).toBeNull();
		expect(calLoad("not json")).toEqual(CAL_IDLE);
		expect(calLoad(JSON.stringify({ step: "travel" }))).toEqual(CAL_IDLE);
	});
});

describe("the receiver, said once", () => {
	const frame = (over: Partial<TelemetryFrame>) => ({ connected: true, ages: { rc: 100 }, rcCount: 18, rcReceiver: null, ...over }) as TelemetryFrame;

	it("says gs's word: heard, not none, while channels arrive and PX4 does not use them", () => {
		expect(receiverState(frame({ rcState: "heard" })).text).toMatch(/^Receiver heard/);
		expect(receiverState(frame({ rcState: "none" })).text).toBe("No receiver");
		expect(receiverState(frame({ rcState: "ok" })).text).toBe("Receiver OK");
		expect(receiverState(frame({ rcState: "fail" })).text).toBe("Receiver failing");
	});

	it("a gs that does not say is no receiver, never a guess", () => {
		expect(receiverState(frame({})).kind).toBe("none");
		expect(receiverState(null).kind).toBe("none");
	});
});

describe("the pilot's commands, live", () => {
	// The bench: Q X7 -> X8R SBUS, throttle ch1 (trimmed at its bottom), roll 2, pitch 3, yaw 4, mode switch on 5.
	const cal = (n: number, trim = 1494) => ({ [`RC${n}_MIN`]: 982, [`RC${n}_TRIM`]: trim, [`RC${n}_MAX`]: 2006, [`RC${n}_REV`]: 1 });
	const board = {
		RC_CHAN_CNT: 16, RC_MAP_THROTTLE: 1, RC_MAP_ROLL: 2, RC_MAP_PITCH: 3, RC_MAP_YAW: 4, RC_MAP_FLTMODE: 5,
		...cal(1, 982), ...cal(2), ...cal(3), ...cal(4), ...cal(5), ...cal(6),
		COM_FLTMODE1: 0, COM_FLTMODE2: -1, COM_FLTMODE3: -1, COM_FLTMODE4: 1, COM_FLTMODE5: -1, COM_FLTMODE6: 3,
	};
	const live = (over: Partial<TelemetryFrame> = {}) => ({
		connected: true, ages: { rc: 80 }, rcCount: 16, rcRssi: 41, rcState: "ok", mode: "MANUAL",
		rc1: 982, rc2: 2006, rc3: 1494, rc4: 982, rc5: 982, rc6: 2006, ...over,
	}) as TelemetryFrame;
	const view = (f: TelemetryFrame | null, b: Record<string, number> = board) => {
		const v = rcLive(f, b);
		if (v.state !== "live") throw new Error(`not live: ${v.text}`);
		return v;
	};

	it("puts each stick where PX4 reads it, the throttle's whole travel on the gimbal", () => {
		const v = view(live());
		expect(v.sticks.throttle).toEqual({ ch: 1, us: 982, pos: -1 });
		expect(v.sticks.roll?.pos).toBe(1);
		expect(v.sticks.pitch?.pos).toBe(0);
		expect(v.sticks.yaw?.pos).toBe(-1);
		expect(view(live({ rc1: 2006 })).sticks.throttle?.pos).toBe(1);
		expect(v.rssi).toBe(41);
	});

	it("a reversed channel moves the dot the other way", () => {
		expect(view(live(), { ...board, RC2_REV: -1 }).sticks.roll?.pos).toBe(-1);
	});

	it("an unmapped function has no axis, and a channel with no calibration read has no position", () => {
		const v = view(live(), { ...board, RC_MAP_YAW: 0, RC3_TRIM: undefined as unknown as number });
		expect(v.sticks.yaw).toBeNull();
		expect(v.sticks.pitch).toEqual({ ch: 3, us: 1494, pos: null });
	});

	it("the mode switch: its assigned positions, the one it is in, and the mode PX4 reports", () => {
		const m = view(live()).mode!;
		expect(m.positions.map((p) => p.mode)).toEqual(["Manual", "Altitude", "Mission"]);
		expect([m.slot, m.px4, m.expected]).toEqual([1, "Manual", "Manual"]);
		const mid = view(live({ rc5: 1494, mode: "ALTCTL" })).mode!;
		expect([mid.slot, mid.px4]).toEqual([4, "Altitude"]);
		const up = view(live({ rc5: 2006, mode: "AUTO.LOITER" })).mode!;
		expect([up.slot, up.expected, up.px4]).toEqual([6, "Mission", "Hold"]);    // differs: said plainly
	});

	it("other mapped channels are aux bars; unmapped ones are not shown", () => {
		expect(view(live()).aux).toEqual([]);
		const v = view(live(), { ...board, RC_MAP_KILL_SW: 6, RC_MAP_AUX1: 0 });
		expect(v.aux).toEqual([{ name: "kill", ch: 6, us: 2006, pos: 1 }]);
	});

	it("no RC is one plain line, and so is RC lost", () => {
		expect(rcLive(null, board)).toMatchObject({ state: "none", text: "No RC" });
		expect(rcLive(live({ ages: {}, rcCount: undefined }), board)).toMatchObject({ state: "none", text: "No RC" });
		expect(rcLive(live({ ages: { rc: 9000 } }), board)).toMatchObject({ state: "none", tone: "lost", text: "RC lost · nothing from PX4 for 9 s" });
		expect(rcLive(live({ rcCount: 0 }), board)).toMatchObject({ state: "none", tone: "lost" });
		expect(rcLive(live({ rcState: "fail" }), board)).toMatchObject({ state: "none", text: "RC lost · PX4 reports the receiver failing" });
	});

	it("says when PX4 ignores the radio", () => {
		expect(view(live({ rcState: "heard" }), { ...board, RC_CHAN_CNT: 0 }).uncalibrated).toBe(true);
	});
});

describe("a switch's trim", () => {
	it("is the middle of its travel, not where it sat when the sticks were centred", () => {
		const n = 6;
		const fill = (v: number) => Array(n).fill(v);
		const s = { ...CAL_IDLE, step: "write", count: n, min: fill(982), max: fill(2006), trim: fill(1494) } as unknown as CalState;
		s.trim[0] = 982;    // throttle down
		s.trim[4] = 982;    // the mode switch was up at "sticks centred"
		const sticks = stickChannels({ RC_MAP_THROTTLE: 1, RC_MAP_ROLL: 2, RC_MAP_PITCH: 3, RC_MAP_YAW: 4, RC_MAP_FLTMODE: 5 });
		const r = calResult(s, sticks);
		expect(r.values.RC1_TRIM).toBe(982);     // a stick keeps its rest position
		expect(r.values.RC5_TRIM).toBe(1494);    // the switch: the middle
		expect(r.values.RC6_TRIM).toBe(1494);
	});
});

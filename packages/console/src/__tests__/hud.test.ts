import { describe, it, expect } from "vitest";

import {
	wrap180, wrap360, headingTicks, tapeTicks,
	ballPitchMarks, BALL_BANK_TICKS, bankMajor, rollLabel, pitchLabel,
	quantize, HUD_STEP, hudGating, altSub, HUD_GROUP_STALE_MS,
	TAPE_READOUT_HALF_PX, tapeLabelClear, tapeSpineBottomPx, SPEED_TAPE, ALT_TAPE,
	type TapeSpec,
} from "@/lib/hud";
import { FIELD_CATALOG } from "@/stores/displayConfig.store";
import { GROUP_STALE_MS, groupAgeMs, isNum } from "@/lib/flightGeometry";

// An instrument that is wrong is worse than no instrument: the operator reads it
// instead of thinking. So the symbology is pinned numerically — sign conventions
// above all, because an inverted horizon looks plausible in a screenshot and is
// lethal in use.

const BALL_R = 46;
const BALL_PX = 1.2;

describe("angle wrapping", () => {
	it("wraps differences into (-180, 180]", () => {
		expect(wrap180(0)).toBe(0);
		expect(wrap180(190)).toBe(-170);
		expect(wrap180(-190)).toBe(170);
		expect(wrap180(180)).toBe(180);
		expect(wrap180(540)).toBe(180);
	});

	it("wraps bearings into [0, 360)", () => {
		expect(wrap360(-10)).toBe(350);
		expect(wrap360(370)).toBe(10);
		expect(wrap360(360)).toBe(0);
	});
});

describe("heading tape", () => {
	it("puts the current heading under the pointer", () => {
		const ticks = headingTicks(90);
		const centre = ticks.find((t) => t.offsetDeg === 0);
		expect(centre?.deg).toBe(90);
		expect(centre?.label).toBe("E");
	});

	it("scrolls smoothly through north instead of jumping 360 degrees", () => {
		// Heading 005: the tape must show 350 and 000 to the LEFT, not at +350.
		const ticks = headingTicks(5);
		const byDeg = new Map(ticks.map((t) => [t.deg, t.offsetDeg]));
		expect(byDeg.get(350)).toBe(-15);
		expect(byDeg.get(0)).toBe(-5);
		expect(byDeg.get(10)).toBe(5);
		// Nothing may sit absurdly far off: every tick is inside the window.
		for (const t of ticks) expect(Math.abs(t.offsetDeg)).toBeLessThanOrEqual(40);
	});

	it("labels cardinals as letters and the rest as three digits", () => {
		const labels = headingTicks(0, 180, 10, 30)
			.filter((t) => t.label)
			.map((t) => t.label);
		expect(labels).toContain("N");
		expect(labels).toContain("E");
		expect(labels).toContain("S");
		expect(labels).toContain("W");
		expect(labels).toContain("030");
		expect(labels).toContain("210");
	});

	it("marks only labelled ticks as major", () => {
		for (const t of headingTicks(123)) {
			expect(t.major).toBe(t.label !== null);
		}
	});

	it("returns nothing for a missing heading rather than drawing north", () => {
		expect(headingTicks(NaN)).toEqual([]);
	});
});

describe("attitude ball", () => {
	it("puts the horizon at the aircraft reference in level flight", () => {
		// Pitch 0 -> the horizon sits at offset 0, which is where the fixed
		// aircraft reference is drawn. Anything else reads as a standing climb.
		const marks = ballPitchMarks(0, BALL_R, BALL_PX);
		expect(marks.some((m) => m.deg === 0)).toBe(false);   // horizon is its own line
		// The +10 mark is one scale step ABOVE the reference...
		expect(marks.find((m) => m.deg === 10)!.offsetPx).toBe(-10 * BALL_PX);
		// ...and -10 one step below.
		expect(marks.find((m) => m.deg === -10)!.offsetPx).toBe(10 * BALL_PX);
	});

	it("moves the scale DOWN as the nose comes up", () => {
		// The sign convention that matters most. At 10 degrees nose up, the mark
		// for 10 degrees is at the aircraft reference, not off near the rim.
		expect(ballPitchMarks(10, BALL_R, BALL_PX).find((m) => m.deg === 10)!.offsetPx)
			.toBe(0);
		// And the horizon-adjacent marks have all shifted downward.
		const level = ballPitchMarks(0, BALL_R, BALL_PX).find((m) => m.deg === -10)!;
		const climbing = ballPitchMarks(10, BALL_R, BALL_PX).find((m) => m.deg === -10)!;
		expect(climbing.offsetPx).toBeGreaterThan(level.offsetPx);
	});

	it("keeps every mark inside the disc", () => {
		for (const pitch of [-40, -10, 0, 10, 40, 85]) {
			for (const m of ballPitchMarks(pitch, BALL_R, BALL_PX)) {
				expect(Math.abs(m.offsetPx), `pitch ${pitch} deg ${m.deg}`)
					.toBeLessThanOrEqual(BALL_R);
			}
		}
	});

	it("lengthens every second mark, so the scale is countable", () => {
		const marks = ballPitchMarks(0, BALL_R, BALL_PX);
		for (const m of marks) expect(m.major).toBe(Math.abs(m.deg) % 20 === 0);
		expect(marks.find((m) => m.deg === 20)!.armPx)
			.toBeGreaterThan(marks.find((m) => m.deg === 10)!.armPx);
	});

	it("actually fits three marks either side at level flight", () => {
		// The scale and the cull margin have to be chosen together. At 1.7 px/deg
		// the 20 degree marks fell outside the disc, so the ball showed a horizon
		// and two anonymous ticks and no countable scale at all. This is that bug.
		const degs = ballPitchMarks(0, BALL_R, BALL_PX).map((m) => m.deg).sort((a, b) => a - b);
		expect(degs).toEqual([-30, -20, -10, 10, 20, 30]);
		expect(ballPitchMarks(0, BALL_R, BALL_PX).filter((m) => m.major)).toHaveLength(2);
	});

	it("returns nothing for a missing pitch rather than drawing level flight", () => {
		expect(ballPitchMarks(NaN, BALL_R, BALL_PX)).toEqual([]);
	});
});

describe("bank scale", () => {
	it("is symmetric about level", () => {
		for (const d of BALL_BANK_TICKS.filter((x) => x > 0)) {
			expect(BALL_BANK_TICKS).toContain(-d as never);
		}
	});

	it("is denser near level, where small corrections matter", () => {
		const gaps: number[] = [];
		for (let i = 1; i < BALL_BANK_TICKS.length; i++) {
			gaps.push(BALL_BANK_TICKS[i] - BALL_BANK_TICKS[i - 1]);
		}
		expect(Math.min(...gaps)).toBe(10);
		expect(Math.max(...gaps)).toBe(15);
	});

	it("marks level, 30 and 60 as major", () => {
		expect(bankMajor(0)).toBe(true);
		expect(bankMajor(30)).toBe(true);
		expect(bankMajor(-60)).toBe(true);
		expect(bankMajor(10)).toBe(false);
	});
});

describe("attitude in words", () => {
	it("says which way the aircraft is banked, the way it is read aloud", () => {
		expect(rollLabel(4)).toBe("4\u00b0 R");
		expect(rollLabel(-12)).toBe("12\u00b0 L");
		expect(rollLabel(0)).toBe("level");
	});

	it("signs the pitch explicitly, so -4 and 4 cannot be confused", () => {
		expect(pitchLabel(4)).toBe("+4\u00b0");
		expect(pitchLabel(-4)).toBe("-4\u00b0");
		expect(pitchLabel(0)).toBe("0\u00b0");
	});

	it("shows a dash rather than a zero when attitude is unknown", () => {
		expect(rollLabel(null)).toBe("--");
		expect(pitchLabel(null)).toBe("--");
		expect(rollLabel(NaN)).toBe("--");
		expect(pitchLabel(NaN)).toBe("--");
	});
});

describe("vertical tapes", () => {
	it("puts the current value at the pointer", () => {
		const ticks = tapeTicks(214, 2, 10, 4, 60);
		const at = ticks.find((t) => t.value === 214);
		expect(at?.offsetPx).toBe(0);
	});

	it("draws higher values above the pointer", () => {
		const ticks = tapeTicks(214, 2, 10, 4, 60);
		const above = ticks.find((t) => t.value === 220)!;
		const below = ticks.find((t) => t.value === 208)!;
		expect(above.offsetPx).toBeLessThan(0);   // negative y is up
		expect(below.offsetPx).toBeGreaterThan(0);
	});

	it("scales by pixels per unit", () => {
		const ticks = tapeTicks(100, 10, 20, 3, 90);
		const t = ticks.find((x) => x.value === 110)!;
		expect(t.offsetPx).toBe(-30);             // 10 units * 3 px
	});

	it("stays inside the requested half-height", () => {
		for (const t of tapeTicks(13.4, 1, 5, 6, 70)) {
			expect(Math.abs(t.offsetPx)).toBeLessThanOrEqual(70.0001);
		}
	});

	// The scale as Hud.tsx draws it for one spec.
	const drawn = (v: number, s: TapeSpec) =>
		tapeTicks(v, s.step, s.labelEvery, s.pxPerUnit, s.halfPx, s.min);

	it("never draws the speed tape below zero", () => {
		// Seen on a parked aircraft: the airspeed tape labelled "-5" under a
		// readout of 0.0, because the window reaches ten units below the pointer.
		for (const v of [0, 0.2, 2.4, 5, 9.8]) {
			const ticks = drawn(v, SPEED_TAPE);
			expect(ticks.filter((t) => t.value < 0), `at ${v}`).toEqual([]);
			expect(ticks.some((t) => t.label?.startsWith("-")), `at ${v}`).toBe(false);
			// Zero itself is on the scale, and everything above is untouched.
			expect(ticks[0].value, `at ${v}`).toBe(0);
			expect(ticks.at(-1)!.value, `at ${v}`).toBe(Math.floor(v + 92 / 9));
		}
		// Clear of the floor, the floor changes nothing.
		expect(drawn(15, SPEED_TAPE)).toEqual(tapeTicks(15, 1, 5, 9, 92));
	});

	it("ends the speed tape's spine at zero, and nowhere else", () => {
		const { pxPerUnit, halfPx, min } = SPEED_TAPE;
		expect(tapeSpineBottomPx(0, pxPerUnit, halfPx, min)).toBe(0);
		expect(tapeSpineBottomPx(2, pxPerUnit, halfPx, min)).toBe(18);
		expect(tapeSpineBottomPx(15, pxPerUnit, halfPx, min)).toBe(halfPx);
		// No reading: the bare spine keeps its full height, as before.
		expect(tapeSpineBottomPx(null, pxPerUnit, halfPx, min)).toBe(halfPx);
		expect(tapeSpineBottomPx(3, ALT_TAPE.pxPerUnit, ALT_TAPE.halfPx, ALT_TAPE.min))
			.toBe(ALT_TAPE.halfPx);
	});

	it("still draws the altitude tape below zero", () => {
		// MSL is negative at Badwater and on a baro that has drifted on the pad.
		const ticks = drawn(3, ALT_TAPE);
		expect(ticks[0].value).toBe(-16);
		expect(ticks.find((t) => t.value === -10)?.label).toBe("-10");
	});

	it("draws no scale label under the readout box", () => {
		// 15.0 m/s on the speed tape (9 px per m/s, labelled every 5): the "15"
		// label sits exactly behind the boxed "15.0" and showed through it.
		const at15 = tapeTicks(15, 1, 5, 9, 92).filter((t) => t.label && tapeLabelClear(t.offsetPx));
		expect(at15.map((t) => t.label)).toEqual(["5", "10", "20", "25"]);
		// Half a glyph of overlap is still overlap: a 12 px label is 6 px tall
		// either side of its own centre.
		expect(tapeLabelClear(TAPE_READOUT_HALF_PX + 5)).toBe(false);
		expect(tapeLabelClear(-(TAPE_READOUT_HALF_PX + 5))).toBe(false);
		expect(tapeLabelClear(TAPE_READOUT_HALF_PX + 6)).toBe(true);
		// Away from a labelled value nothing is hidden.
		const at17 = tapeTicks(17.5, 1, 5, 9, 92).filter((t) => t.label && tapeLabelClear(t.offsetPx));
		expect(at17.map((t) => t.label)).toEqual(["10", "15", "20", "25"]);
	});

	it("labels on the label interval only", () => {
		const ticks = tapeTicks(100, 2, 10, 4, 80);
		expect(ticks.find((t) => t.value === 100)?.label).toBe("100");
		expect(ticks.find((t) => t.value === 102)?.label).toBeNull();
	});

	it("snaps ticks to exact multiples despite float drift", () => {
		// 0.1-sized steps are where a naive accumulator produces 9.999999.
		for (const t of tapeTicks(13.37, 0.5, 2, 20, 60)) {
			expect(Math.abs(t.value * 2 - Math.round(t.value * 2))).toBeLessThan(1e-9);
		}
	});

	it("returns nothing for a missing value or a nonsense scale", () => {
		expect(tapeTicks(NaN, 2, 10, 4, 60)).toEqual([]);
		expect(tapeTicks(10, 0, 10, 4, 60)).toEqual([]);
		expect(tapeTicks(10, 2, 10, 0, 60)).toEqual([]);
	});
});

describe("input quantisation", () => {
	// This is a performance primitive, not cosmetic rounding: it exists so React
	// memo comparisons can succeed on a 10 Hz float feed. A quantiser that
	// returns a value differing in its last bits would defeat its own purpose, so
	// the identity below is the point of the whole function.

	it("returns a value that compares equal across repeated calls", () => {
		// The failure this guards: 0.1 + 0.2 arithmetic producing
		// 0.30000000000000004 and making every frame look like a change.
		const a = quantize(13.37, 0.2);
		const b = quantize(13.38, 0.2);
		expect(a).toBe(b);
		expect(Object.is(a, b)).toBe(true);
	});

	it("holds steady while the input jitters below the step", () => {
		// A real airspeed trace wobbling inside sensor noise must produce one
		// value, or the tape redraws for nothing.
		const jitter = [13.40, 13.42, 13.38, 13.45, 13.36, 13.41];
		const out = new Set(jitter.map((v) => quantize(v, HUD_STEP.speedMps)));
		expect(out.size).toBe(1);
	});

	it("still moves when the input genuinely moves", () => {
		expect(quantize(13.4, 0.2)).not.toBe(quantize(13.8, 0.2));
	});

	it("rounds to the nearest step, not toward zero", () => {
		expect(quantize(10.4, 0.5)).toBe(10.5);
		expect(quantize(10.2, 0.5)).toBe(10);
		expect(quantize(-10.4, 0.5)).toBe(-10.5);
	});

	it("passes through null for anything that is not a finite number", () => {
		// gs sends null for non-finite floats, and an instrument must show a dash
		// rather than a confident zero.
		expect(quantize(null, 0.5)).toBeNull();
		expect(quantize(undefined, 0.5)).toBeNull();
		expect(quantize(NaN, 0.5)).toBeNull();
		expect(quantize(Infinity, 0.5)).toBeNull();
		expect(quantize("12.3", 0.5)).toBeNull();
	});

	it("never rounds a value to beyond the precision its instrument shows", () => {
		// Every step is coarser than the smallest change the display can render.
		for (const step of Object.values(HUD_STEP)) {
			expect(step).toBeGreaterThan(0);
			expect(step).toBeLessThanOrEqual(1);
		}
	});

	it("keeps a quantised integer exact", () => {
		expect(quantize(214, 0.5)).toBe(214);
		expect(quantize(103, 1)).toBe(103);
	});
});

describe("every cell knows which stream it depends on (gs fault H19, completed)", () => {
	// gs reports an age per message GROUP, and only the wind readout was using
	// it. The rest of the panel went on showing the last value it received as
	// though it were live — and three of these streams are ones gs had to ASK
	// for, so a rebooted or reconfigured autopilot stops them while the frame
	// stays fresh.
	it("maps the fields that come from a MAVLink stream to that stream", () => {
		const byKey = Object.fromEntries(FIELD_CATALOG.map((d) => [d.key, d]));
		expect(byKey["airspeed"].group).toBe("airdata");
		expect(byKey["throttle"].group).toBe("airdata");
		expect(byKey["alt"].group).toBe("position");
		expect(byKey["heading"].group).toBe("airdata");     // VFR_HUD owns it (gs MAVLINK_OWNER)
		expect(byKey["roll"].group).toBe("attitude");
		expect(byKey["elevator"].group).toBe("actuators");
		expect(byKey["aileron"].group).toBe("actuators");
		expect(byKey["voltage"].group).toBe("battery");
		expect(byKey["batteryRemaining"].group).toBe("battery");
	});

	it("leaves fields with no MAVLink carrier ungrouped", () => {
		// The solar/power model comes from the sim's JSON feed, which has no
		// per-group age. Claiming one would be inventing a stream.
		const byKey = Object.fromEntries(FIELD_CATALOG.map((d) => [d.key, d]));
		for (const k of ["genW", "loadW", "propW", "motorCurrent", "irradiance"]) {
			expect(byKey[k].group).toBeUndefined();
		}
		// mode/armed ride the heartbeat; their freshness IS the link's, which the
		// link indicator already shows.
		expect(byKey["mode"].group).toBeUndefined();
		expect(byKey["armed"].group).toBeUndefined();
	});

	it("every group named by a field is one gs actually reports", () => {
		// A typo here would mean a cell that can never go cold, silently.
		const reported = new Set([
			"position", "attitude", "airdata", "wind", "gps", "battery",
			"actuators", "health", "ekf",
			"mppt1", "mppt2", "mppt3", "mppt4",
		]);
		for (const d of FIELD_CATALOG) {
			if (d.group !== undefined) expect(reported).toContain(d.group);
		}
	});
});

describe("the attitude ball blanks when ATTITUDE stops, not only when the link does", () => {
	// Hud.tsx already says "a HUD frozen at the last attitude is a lie" and
	// blanks the ball for a dead link. The same lie is available with the link
	// alive: the frame keeps arriving at 25 Hz carrying the last roll and pitch,
	// so linkState stays `alive` and the ball shows a confident attitude that is
	// minutes old. Pinned as the decision the component makes.
	const ballBlanked = (linkState: string, connected: boolean,
		ages: Record<string, number> | undefined) => {
		const age = groupAgeMs(ages, "attitude");
		const cold = isNum(age) && age > GROUP_STALE_MS;
		return linkState !== "alive" || !connected || cold;
	};

	it("blanks for a dead link, as it always did", () => {
		expect(ballBlanked("lost", false, { attitude: 40 })).toBe(true);
	});

	it("blanks when only the attitude stream has stopped", () => {
		// The link is fine — position is 40 ms old — and the attitude is four
		// minutes stale. This is the case that used to draw a confident ball.
		expect(ballBlanked("alive", true, { position: 40, attitude: 240_000 })).toBe(true);
	});

	it("draws normally when the attitude stream is live", () => {
		expect(ballBlanked("alive", true, { position: 40, attitude: 45 })).toBe(false);
	});

	it("draws normally when the daemon reports no ages (an older gs)", () => {
		expect(ballBlanked("alive", true, undefined)).toBe(false);
	});
});

describe("what the instruments are allowed to show", () => {
	// `dead` used to be one boolean — link down OR vehicle leg down OR the
	// ATTITUDE stream gone cold — and every instrument blanked on it. The third
	// is a different situation from the first two: it is the window after a
	// vehicle reboot where gs must re-request the extra streams, ATTITUDE has not
	// come back, and GLOBAL_POSITION_INT and VFR_HUD are arriving at full rate.
	// Altitude and airspeed are valid there, and they are the two numbers an
	// operator most needs when the aircraft has just rebooted mid-flight.
	const alive = { linkState: "alive", connected: true };

	it("blanks nothing while the link is alive and every stream is current", () => {
		const g = hudGating(alive.linkState, alive.connected, 120);
		expect(g.noTelemetry).toBe(false);
		expect(g.attitudeCold).toBe(false);
		expect(g.attitudeDead).toBe(false);
	});

	it("blanks attitude ONLY when the gyro goes quiet with the link up", () => {
		const g = hudGating(alive.linkState, alive.connected, HUD_GROUP_STALE_MS * 20);
		expect(g.attitudeCold).toBe(true);
		expect(g.attitudeDead).toBe(true);
		// The whole point: altitude and airspeed keep reading.
		expect(g.noTelemetry).toBe(false);
	});

	it("blanks everything when nothing is arriving", () => {
		for (const g of [
			hudGating("lost", true, 100),
			hudGating("stale", true, 100),
			hudGating("connecting", true, 100),
			hudGating("alive", false, 100),
			hudGating("alive", undefined, 100),
		]) {
			expect(g.noTelemetry).toBe(true);
			expect(g.attitudeDead).toBe(true);
		}
	});

	it("uses the same staleness threshold as every other cold-stream readout", () => {
		// Two names for one number: lib/hud.ts is import-free on purpose. If they
		// ever diverge the HUD and the telemetry strip disagree about whether a
		// stream has stopped, which is the sort of thing nobody notices until a
		// screenshot of two readouts contradicts itself.
		expect(HUD_GROUP_STALE_MS).toBe(GROUP_STALE_MS);
	});

	it("says nothing about attitude when the daemon reports no ages", () => {
		// An older gs, or a group never seen. Absent is not stale.
		expect(hudGating("alive", true, null).attitudeCold).toBe(false);
		expect(hudGating("alive", true, undefined).attitudeCold).toBe(false);
	});

	it("puts the attitude boundary exactly at the stale threshold", () => {
		expect(hudGating("alive", true, HUD_GROUP_STALE_MS).attitudeCold).toBe(false);
		expect(hudGating("alive", true, HUD_GROUP_STALE_MS + 1).attitudeCold).toBe(true);
	});
});

describe("the above-ground caption under the altitude tape", () => {
	// Tape renders `sub` unconditionally — it never looks at `value`. So on a
	// link loss the operator saw MSL as "---" with a confident, colour-coded
	// clearance figure directly beneath it, from before the outage, which (the
	// derived store having no clearing path on a socket drop) would never change
	// and never go away.
	it("is drawn with a figure while telemetry is arriving", () => {
		expect(altSub(false, 122.4)).toBe("122 AGL");
	});

	it("is not drawn at all when nothing is arriving", () => {
		expect(altSub(true, 122.4)).toBeUndefined();
	});

	it("is not drawn before terrain is known, link or no link", () => {
		expect(altSub(false, null)).toBeUndefined();
		expect(altSub(true, null)).toBeUndefined();
	});
});

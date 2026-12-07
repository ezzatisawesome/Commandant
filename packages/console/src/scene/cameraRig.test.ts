import { describe, it, expect } from "vitest";

import {
	CAMERA_MODES, CHASE_UP_RATIO, bodyAxes, nextMode, pilotView, smoothAngle, smoothDamp, tailView, topView, wheelRange,
} from "@/scene/cameraRig";

const deg = Math.PI / 180;
const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

describe("tail camera", () => {
	it("sits behind the heading and above, looking at the aircraft", () => {
		// Heading north: behind is south.
		const n = tailView(0, 25);
		close(n.eye, [0, -25, 25 * CHASE_UP_RATIO]);
		// Heading east (90 deg): behind is west.
		const e = tailView(90 * deg, 25);
		close(e.eye, [-25, 0, 6]);
		// Looks back at the origin (the aircraft): dir is -eye, normalised.
		const l = Math.hypot(...e.eye);
		close(e.dir, e.eye.map((v) => -v / l));
		expect(e.dir[2]).toBeLessThan(0);   // slightly down
	});
	it("keeps the horizon level: up is orthogonal to the look and has no sideways part", () => {
		for (const y of [0, 37, 180, -120]) {
			const v = tailView(y * deg, 25);
			expect(dot(v.dir, v.up)).toBeCloseTo(0, 9);
			// Sideways = the horizontal axis normal to the look: up has none of it.
			const side = [Math.cos(y * deg), -Math.sin(y * deg), 0];
			expect(dot(v.up, side)).toBeCloseTo(0, 9);
			expect(v.up[2]).toBeGreaterThan(0.9);
		}
	});
	it("scales the height with the distance (the wheel)", () => {
		expect(tailView(0, 50).eye[2]).toBeCloseTo(2 * tailView(0, 25).eye[2], 9);
		expect(wheelRange(25, 1, 8, 400)).toBeGreaterThan(25);
		expect(wheelRange(25, -1, 8, 400)).toBeLessThan(25);
		expect(wheelRange(8, -1, 8, 400)).toBe(8);
		expect(wheelRange(400, 1, 8, 400)).toBe(400);
	});
});

describe("smoothing", () => {
	it("a step settles without overshoot (critically damped) and is mostly there in a second", () => {
		let x = 0, v = 0, peak = 0;
		const trace: number[] = [];
		for (let i = 0; i < 120; i++) {           // 2 s at 60 fps
			[x, v] = smoothDamp(x, v, 1, 0.35, 1 / 60);
			peak = Math.max(peak, x);
			trace.push(x);
		}
		expect(peak).toBeLessThanOrEqual(1 + 1e-9);
		expect(trace[59]).toBeGreaterThan(0.9);   // 1 s
		expect(trace[5]).toBeLessThan(0.2);       // not a jump
		for (let i = 1; i < trace.length; i++) expect(trace[i]).toBeGreaterThanOrEqual(trace[i - 1] - 1e-12);
	});
	it("is the same curve at 10 Hz or 60 Hz steps (frame-rate independent)", () => {
		let a = 0, va = 0, b = 0, vb = 0;
		for (let i = 0; i < 60; i++) [a, va] = smoothDamp(a, va, 1, 0.35, 1 / 60);
		for (let i = 0; i < 10; i++) [b, vb] = smoothDamp(b, vb, 1, 0.35, 1 / 10);
		expect(Math.abs(a - b)).toBeLessThan(0.02);
	});
	it("turns the short way across north", () => {
		let h = 350 * deg, r = 0;
		for (let i = 0; i < 120; i++) [h, r] = smoothAngle(h, r, 10 * deg, 0.35, 1 / 60);
		expect(Math.atan2(Math.sin(h - 10 * deg), Math.cos(h - 10 * deg))).toBeCloseTo(0, 2);
		let g = 350 * deg, s = 0;
		[g, s] = smoothAngle(g, s, 10 * deg, 0.35, 1 / 60);
		expect(Math.sin(g - 350 * deg)).toBeGreaterThan(0);   // moved clockwise, through 0, not back through 180
	});
	it("a 10 Hz heading wobble is attenuated", () => {
		let h = 0, r = 0, peak = 0;
		for (let i = 0; i < 600; i++) {
			const t = i / 60;
			const target = 2 * deg * Math.sign(Math.sin(2 * Math.PI * 5 * t));   // +-2 deg flipping at 10 Hz
			[h, r] = smoothAngle(h, r, target, 0.35, 1 / 60);
			if (i > 120) peak = Math.max(peak, Math.abs(h));
		}
		expect(peak).toBeLessThan(0.5 * deg);
	});
});

describe("pilot camera", () => {
	it("level, heading north: looks north, up is up", () => {
		const v = pilotView(0, 0, 0);
		close(v.dir, [0, 1, 0]);
		close(v.up, [0, 0, 1]);
		expect(v.eye[1]).toBeGreaterThan(0);   // ahead of the origin: the nose
	});
	it("yaw turns it clockwise from north", () => {
		close(pilotView(0, 0, 90 * deg).dir, [1, 0, 0]);
		close(pilotView(0, 0, 180 * deg).dir, [0, -1, 0]);
	});
	it("pitch raises the look and tilts up back", () => {
		const v = pilotView(0, 10 * deg, 0);
		close(v.dir, [0, Math.cos(10 * deg), Math.sin(10 * deg)]);
		close(v.up, [0, -Math.sin(10 * deg), Math.cos(10 * deg)]);
	});
	it("a right bank tilts up toward the right wing (so the horizon tilts left, as the HUD ball does)", () => {
		const v = pilotView(30 * deg, 0, 0);
		close(v.dir, [0, 1, 0]);
		close(v.up, [Math.sin(30 * deg), 0, Math.cos(30 * deg)]);
	});
	it("the axes stay orthonormal and right-handed for any attitude", () => {
		const b = bodyAxes(20 * deg, -15 * deg, 123 * deg);
		expect(dot(b.fwd, b.right)).toBeCloseTo(0, 9);
		expect(dot(b.fwd, b.up)).toBeCloseTo(0, 9);
		// fwd x right = down in a right-handed body frame, so = -up.
		const c = [
			b.fwd[1] * b.right[2] - b.fwd[2] * b.right[1],
			b.fwd[2] * b.right[0] - b.fwd[0] * b.right[2],
			b.fwd[0] * b.right[1] - b.fwd[1] * b.right[0],
		];
		close(c, b.up.map((x) => -x));
	});
});

describe("top camera and the cycle", () => {
	it("looks straight down, north up", () => {
		const v = topView(150);
		close(v.eye, [0, 0, 150]);
		close(v.dir, [0, 0, -1]);
		close(v.up, [0, 1, 0]);
	});
	it("C cycles through every mode and back", () => {
		let m = CAMERA_MODES[0].mode;
		const seen = new Set<string>();
		for (let i = 0; i < CAMERA_MODES.length; i++) { seen.add(m); m = nextMode(m); }
		expect(seen.size).toBe(CAMERA_MODES.length);
		expect(m).toBe(CAMERA_MODES[0].mode);
		expect(CAMERA_MODES.map((x) => x.label)).toEqual(["Free", "Follow", "Tail", "Pilot", "Top"]);
	});
});

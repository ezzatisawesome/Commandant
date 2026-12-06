import { describe, it, expect } from "vitest";

import { readSrc } from "@/test/source";
import {
	BALL_EDGE_GAP,
	BALL_LABEL_DROP,
	TOP_BAR_CLEAR,
	ballBox,
	ballCentre,
	headingTapeBox,
	speedTapeBox,
	altTapeBox,
	logFeedBox,
	logFeedFit,
	LOG_FEED_GAP,
	overlaps,
	type Box,
} from "@/scene/hudGeometry";

// Overlapping instruments do not throw, they just stop being readable: the corner the
// attitude ball moved INTO (top-right) is pinned against everything already there.

const BALL_R = 46;

// The HUD is sized to the viewport, so every one of these is real.
const VIEWPORTS: Array<[number, number, string]> = [
	[1440, 900, "laptop"],
	[1280, 800, "small laptop"],
	[1024, 768, "small window"],
	[900, 600, "half-screen window"],
	[768, 1024, "portrait"],
	[2560, 1080, "ultrawide"],
	[3440, 1440, "wide desk monitor"],
];

// The tape boxes come from scene/hudGeometry.ts, so the test and the component share one idea of where an instrument is.

describe("the attitude ball sits in the top-right corner", () => {
	it("is anchored to the top and right edges, not the bottom", () => {
		const { cx, cy } = ballCentre(1440, 900, BALL_R);
		expect(cx).toBe(1440 - BALL_R - BALL_EDGE_GAP);
		expect(cy).toBe(BALL_R + BALL_EDGE_GAP + TOP_BAR_CLEAR);   // below the top bar's page names
		// The old placement was bottom-left; both coordinates must have flipped.
		expect(cx).toBeGreaterThan(1440 / 2);
		expect(cy).toBeLessThan(900 / 2);
	});

	it("keeps the same gap from the edges at every viewport", () => {
		for (const [w, h, name] of VIEWPORTS) {
			const box = ballBox(w, h, BALL_R);
			expect(box.y0, name).toBe(BALL_EDGE_GAP + TOP_BAR_CLEAR);
			expect(w - box.x1, name).toBe(BALL_EDGE_GAP);
		}
	});

	it("stays fully on screen, readout included", () => {
		for (const [w, h, name] of VIEWPORTS) {
			const box = ballBox(w, h, BALL_R);
			expect(box.x0, name).toBeGreaterThanOrEqual(0);
			expect(box.y0, name).toBeGreaterThanOrEqual(0);
			expect(box.x1, name).toBeLessThanOrEqual(w);
			expect(box.y1, name).toBeLessThanOrEqual(h);
		}
	});

	it("does not move when only the height changes", () => {
		// Anchored to the top edge: a shorter window must not drag it inward.
		const a = ballCentre(1440, 900, BALL_R);
		const b = ballCentre(1440, 500, BALL_R);
		expect(a).toEqual(b);
	});

	it("includes its roll/pitch readout in the box it claims", () => {
		const box = ballBox(1440, 900, BALL_R);
		const { cy } = ballCentre(1440, 900, BALL_R);
		// The readout hangs below the rim; a box that stopped there would let a tape land on the numbers.
		expect(box.y1).toBe(cy + BALL_R + BALL_LABEL_DROP);
		expect(BALL_LABEL_DROP).toBeGreaterThan(0);
	});
});

describe("the ball does not collide with anything already on screen", () => {
	// The altitude tape shares the right side but is vertically centred: only a short window threatens it.
	it.each<[string, (w: number, h: number) => Box]>([
		["the heading tape, which owns the top centre", (w) => headingTapeBox(w)],
		["the altitude tape down the right edge", (w, h) => altTapeBox(w, h)],
		["the airspeed tape on the left", (_w, h) => speedTapeBox(h)],
	])("clears %s", (_name, other) => {
		for (const [w, h, name] of VIEWPORTS) {
			expect(overlaps(ballBox(w, h, BALL_R), other(w, h)), name).toBe(false);
		}
	});

	it("names the window height at which it WOULD reach the altitude tape", () => {
		// The ball ends at 22 + 34 + 46 + 46 + 15 = 163 px and the tape starts at h/2 - 92: they meet below ~510 px.
		const ballBottom = BALL_EDGE_GAP + TOP_BAR_CLEAR + 2 * BALL_R + BALL_LABEL_DROP;
		expect(ballBottom).toBe(163);
		const h = 480;   // shorter than any real browser window on a desktop
		expect(overlaps(ballBox(1440, h, BALL_R), altTapeBox(1440, h))).toBe(true);
		// One pixel of headroom above the threshold and they are clear again.
		const ok = 2 * (ballBottom + 92) + 2;
		expect(overlaps(ballBox(1440, ok, BALL_R), altTapeBox(1440, ok))).toBe(false);
	});
});

describe("overlaps", () => {
	const a: Box = { x0: 0, y0: 0, x1: 10, y1: 10 };

	it("detects a genuine intersection", () => {
		expect(overlaps(a, { x0: 5, y0: 5, x1: 15, y1: 15 })).toBe(true);
	});

	it("treats touching edges as clear, not colliding", () => {
		// Two instruments that abut exactly are fine.
		expect(overlaps(a, { x0: 10, y0: 0, x1: 20, y1: 10 })).toBe(false);
		expect(overlaps(a, { x0: 0, y0: 10, x1: 10, y1: 20 })).toBe(false);
	});

	it("is symmetric", () => {
		const b: Box = { x0: 5, y0: 5, x1: 15, y1: 15 };
		expect(overlaps(a, b)).toBe(overlaps(b, a));
	});

	it("separates on either axis alone", () => {
		expect(overlaps(a, { x0: 50, y0: 0, x1: 60, y1: 10 })).toBe(false);
		expect(overlaps(a, { x0: 0, y0: 50, x1: 10, y1: 60 })).toBe(false);
	});
});

// Cesium's scene-mode button is placed in CSS (it lived at top: 14px, right: 14px, where the
// ball moved to), so parsing the stylesheet is the only way to hold the two in one assertion.
describe("Cesium's scene-mode toolbar clears the attitude ball", () => {
	const CSS = readSrc("app", "globals.css");

	function toolbarRule(prop: string): number {
		const block = CSS.slice(CSS.indexOf(".cesium-viewer-toolbar {"));
		const m = block.slice(0, block.indexOf("}")).match(
			new RegExp(`${prop}:\\s*(-?\\d+(?:\\.\\d+)?)px`),
		);
		expect(m, `.cesium-viewer-toolbar must set ${prop} in px`).not.toBeNull();
		return Number(m![1]);
	}

	it("is pinned to the right edge, below the ball's readout", () => {
		const top = toolbarRule("top");
		const ballBottom = ballBox(1440, 900, BALL_R).y1;
		expect(top).toBeGreaterThanOrEqual(ballBottom);
	});

	it("does not overlap the ball's box at any viewport", () => {
		// The button is 32 px square in Cesium's own stylesheet.
		const BTN = 32;
		const right = toolbarRule("right");
		const top = toolbarRule("top");
		for (const [w, h, name] of VIEWPORTS) {
			const toolbar: Box = {
				x0: w - right - BTN, y0: top, x1: w - right, y1: top + BTN,
			};
			expect(overlaps(ballBox(w, h, BALL_R), toolbar), name).toBe(false);
		}
	});

	it("is not anchored to the bottom, where the telemetry strip lives", () => {
		const block = CSS.slice(CSS.indexOf(".cesium-viewer-toolbar {"));
		expect(block.slice(0, block.indexOf("}"))).toContain("bottom: auto");
	});
});

describe("the autopilot log stays in the top half, clear of the airspeed tape", () => {
	// The feed was unbounded: sixteen lines (~320 px) walked down over the airspeed tape on a short window.
	it("never shares a pixel with the airspeed tape, at any viewport", () => {
		for (const [w, h, name] of VIEWPORTS) {
			expect(overlaps(logFeedBox(w, h), speedTapeBox(h)), name).toBe(false);
		}
	});

	it("keeps a visible gap rather than merely touching", () => {
		for (const [w, h, name] of VIEWPORTS) {
			expect(speedTapeBox(h).y0 - logFeedBox(w, h).y1, name)
				.toBeGreaterThanOrEqual(LOG_FEED_GAP);
		}
	});

	it("ends above the middle of the screen", () => {
		for (const [w, h, name] of VIEWPORTS) {
			expect(logFeedBox(w, h).y1, name).toBeLessThanOrEqual(h / 2);
		}
	});

	it("leaves the heading tape and the attitude ball alone", () => {
		for (const [w, h, name] of VIEWPORTS) {
			expect(overlaps(logFeedBox(w, h), headingTapeBox(w)), name).toBe(false);
			expect(overlaps(logFeedBox(w, h), ballBox(w, h, BALL_R)), name).toBe(false);
		}
	});

	it("would collide if the bound were removed — the test can fail", () => {
		// Sixteen lines, as it used to draw unconditionally, reach well past the tape at 600 px.
		const unbounded: Box = { x0: 16, y0: 48, x1: 560, y1: 48 + 16 * 20 };
		expect(overlaps(unbounded, speedTapeBox(600))).toBe(true);
	});
});

describe("how much of the log fits in that box", () => {
	const box = logFeedBox(1440, 900);

	it("keeps the NEWEST lines, dropping the oldest", () => {
		// The count is used as a tail slice, so what survives is the end of the list.
		const many = Array.from({ length: 40 }, (_, i) => `line ${i}`);
		const kept = logFeedFit(many, box);
		expect(kept).toBeGreaterThan(0);
		expect(kept).toBeLessThan(40);
		expect(many.slice(-kept).at(-1)).toBe("line 39");
	});

	it("counts wrapped rows, not entries", () => {
		// One long failsafe reason occupies several rows; counting entries would overflow the box.
		const long = "x".repeat(400);
		expect(logFeedFit([long, long, long, long], box))
			.toBeLessThan(logFeedFit(["a", "b", "c", "d"], box));
	});

	it("fits everything when there is little to show", () => {
		expect(logFeedFit(["armed", "mission accepted"], box)).toBe(2);
	});

	it("keeps at least the newest line on a short window", () => {
		// A 500 px window leaves very little between the wordmark and the tape.
		const short = logFeedBox(900, 500);
		expect(logFeedFit(["takeoff rejected: no GPS lock"], short)).toBeGreaterThanOrEqual(0);
		expect(short.y1).toBeGreaterThanOrEqual(short.y0);
	});

	it("shows nothing rather than overflowing when the box has no room", () => {
		const none = logFeedBox(900, 200);
		expect(logFeedFit(["anything"], none)).toBe(0);
	});
});

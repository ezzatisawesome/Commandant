import { describe, it, expect } from "vitest";

import { nextOpen } from "@/components/flight/Dock";
import { readSrc } from "./helpers/source";

// Every panel is a hole in the 3D view the operator reads; these tests hold the screen budget in place.

const PAGE = readSrc("app", "(gcs)", "flight", "page.tsx");
const SHELL = readSrc("shell", "Shell.tsx");
const DOCK = readSrc("components", "flight", "Dock.tsx");

const PANELS = [
	"MissionPanel", "GeoPanel", "ParamEditor", "AirframeConfig",
	"ViewControls", "CommandsPanel", "OpsPanel", "MissionView",
];

const FEED = readSrc("components", "flight", "LogFeed.tsx");
const STRIP = readSrc("components", "flight", "TelemetryStrip.tsx");

describe("flight page screen budget", () => {
	it("pins nothing to the left edge but the shell's bar", () => {
		// A `fixed` element with `left-` is how a left-hand panel gets built; the shell's bar (wordmark, pages,
		// link, claim) is the one allowance, and it passes clicks through except on its own controls.
		const leftAnchored = [...SHELL.matchAll(/className="([^"]*\bfixed\b[^"]*\bleft-[^"]*)"/g)]
			.map((m) => m[1]);
		expect(leftAnchored).toHaveLength(1);
		expect(leftAnchored[0]).toContain("pointer-events-none");
	});

	it("pins nothing on the flight page itself", () => {
		// Everything reaches the screen through the shell, the dock or an overlay.
		const fixedBlocks = [...PAGE.matchAll(/className="[^"]*\bfixed\b[^"]*"/g)];
		expect(fixedBlocks).toHaveLength(0);
		expect(PAGE).toContain("<Dock items={items} />");
		expect(PAGE).toContain("<Hud />");
	});

	it("draws attitude and heading as a HUD, not as boxed widgets", () => {
		// The HUD is the view FROM the aircraft; reintroducing a boxed instrument should fail here.
		expect(PAGE).not.toContain("HeadsUpInstruments");
		expect(PAGE).not.toContain("AttitudeIndicator");
		expect(PAGE).not.toContain("Compass");
	});

	it("routes every heavyweight panel through the dock", () => {
		const itemsAt = PAGE.indexOf("const all: (DockItem");
		const returnAt = PAGE.indexOf("\treturn (");
		expect(itemsAt).toBeGreaterThan(-1);
		for (const name of PANELS) {
			const uses = [...PAGE.matchAll(new RegExp(`<${name}\\s*/>`, "g"))];
			expect(uses, name).toHaveLength(1);
			const at = PAGE.indexOf(`<${name} />`);
			expect(at, `${name} must live in the dock item list`).toBeGreaterThan(itemsAt);
			expect(at, `${name} must not be rendered in the page body`).toBeLessThan(returnAt);
		}
	});

	it("keeps the top-left log feed a read-only tail, not a panel", () => {
		// Fixed to the left edge, which the budget otherwise forbids, so it must be inert and bounded. The
		// bound is a measured box (logFeedBox) that follows the viewport, not the old `left-4`/`max-w-` literals.
		const own = FEED.match(/className="([^"]*\bfixed\b[^"]*)"/s)?.[1] ?? "";
		expect(own).toContain("pointer-events-none");
		expect(own).toContain("overflow-hidden");
		expect(FEED).toContain("logFeedBox(");
		expect(FEED).toMatch(/maxWidth: box/);
		expect(FEED).toMatch(/maxHeight: box/);
		expect(FEED).toMatch(/const TAIL = \d+;/);
	});

	it("shows the status log instead of putting it behind a dock icon", () => {
		// There is one log surface, and it is legible: mono at 12px or more, with a tail deep enough to be a record.
		expect(PAGE).not.toContain("StatusLog");
		expect(PAGE).not.toContain("ScrollText");
		const px = Number(FEED.match(/text-\[(\d+)px\]/)?.[1] ?? 0);
		expect(px).toBeGreaterThanOrEqual(12);
		const tail = Number(FEED.match(/const TAIL = (\d+);/)?.[1] ?? 0);
		expect(tail).toBeGreaterThanOrEqual(12);
	});

	it("keeps vehicle health out of the dock and on the strip", () => {
		// "Is it safe to fly" must not cost a click, so the health chips are
		// pinned to the telemetry strip rather than living behind a dock icon.
		expect(STRIP).toContain("<HealthStrip />");
		expect(PAGE).not.toContain("HealthStrip");
	});

	it("spends at most five icons on the dock", () => {
		// The gutter is permanent screen real estate; only dock entries carry an icon, tabs are labelled words.
		const keys = [...PAGE.matchAll(/key: "([a-z]+)", label: "[^"]*", icon:/g)]
			.map((m) => m[1]);
		expect(keys.length).toBeGreaterThan(0);
		expect(keys.length).toBeLessThanOrEqual(5);
		expect(new Set(keys).size, "dock keys must be unique").toBe(keys.length);
		expect(PAGE).toContain("<PanelTabs");
	});

	it("leaves parameters and the crew panel out of the hosted view, and only those", () => {
		// The view build drops exactly the entries marked cockpitOnly (one filter, no per-entry ternaries).
		const cockpitOnly = [...PAGE.matchAll(/key: "([a-z]+)", label: "[^"]*", icon: [^,]*, cockpitOnly: true/g)]
			.map((m) => m[1]);
		expect(cockpitOnly.sort()).toEqual(["config", "ops"]);
		expect(PAGE).toContain("all.filter((i) => !(IS_VIEW && i.cockpitOnly))");
		expect(PAGE).not.toMatch(/\.\.\.\(IS_VIEW \?/);
	});

	it("keeps the dock a gutter rather than a sidebar", () => {
		// 36 px. Wide enough for a 28 px icon button, narrow enough that it reads as
		// an edge. A rail is what this replaced.
		expect(DOCK).toContain("w-9");
	});

	it("holds the icon rail still when a panel opens", () => {
		// In the rail's flex flow an opening panel moves the centred icons, so the same icon cannot be clicked to close it.
		expect(DOCK).toContain("absolute right-full");
		const wrapper = DOCK.match(/ref=\{wrap\} className="([^"]*)"/)?.[1] ?? "";
		expect(wrapper).toContain("-translate-y-1/2");
		expect(wrapper, "the rail wrapper must not lay the panel out in flow")
			.not.toContain("flex");
	});

	it("dismisses an open panel on Escape and on a click outside it", () => {
		expect(DOCK).toContain('e.key === "Escape"');
		// Capture phase matters: Cesium stops propagation on the canvas, so a bubbling listener never sees a globe click.
		expect(DOCK).toContain('"pointerdown", onDown, true');
	});
});

describe("dock panel selection", () => {
	it.each([
		["opens the clicked panel when nothing is open", null, "mission", "mission"],
		["replaces rather than adds, because two open panels is a rail again", "mission", "params", "params"],
		["closes when the open panel's own icon is clicked", "mission", "mission", null],
	])("%s", (_name, open, clicked, next) => {
		expect(nextOpen(open, clicked)).toBe(next);
	});

	it("never returns a pair", () => {
		// The signature is the guarantee: one key or none, so there is no
		// representation of "two panels open" to drift into.
		const out: unknown = nextOpen("a", "b");
		expect(Array.isArray(out)).toBe(false);
		expect(typeof out).toBe("string");
	});
});

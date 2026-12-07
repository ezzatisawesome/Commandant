import { describe, it, expect, beforeEach, vi } from "vitest";

import { readSrc } from "@/test/source";

// The stores read localStorage when the module loads, so each case imports a fresh copy.
const fresh = async () => {
	vi.resetModules();
	return import("@/scene/viewControls.store");
};

describe("view stores", () => {
	beforeEach(() => globalThis.localStorage?.clear());

	it("default: Follow, plan, fence and paths drawn", async () => {
		const s = await fresh();
		expect(s.$cameraMode.get()).toBe("follow");
		expect(s.$showPlan.get()).toBe(true);
		expect(s.$showFence.get()).toBe(true);
		expect(s.$showPaths.get()).toBe(true);
	});

	it("the camera mode and the Draw words are remembered per browser", async () => {
		const a = await fresh();
		a.$cameraMode.set("tail");
		a.$showPlan.set(false);
		a.$showPaths.set(false);
		a.$showFence.set(false);
		const b = await fresh();
		expect(b.$cameraMode.get()).toBe("tail");
		expect(b.$showPlan.get()).toBe(false);
		expect(b.$showPaths.get()).toBe(false);
		expect(b.$showFence.get()).toBe(false);
	});

	it("a junk or unreadable stored value falls back to the default", async () => {
		globalThis.localStorage.setItem("cmdt:view:camera", JSON.stringify("orbit"));
		globalThis.localStorage.setItem("cmdt:view:plan", "{not json");
		const s = await fresh();
		expect(s.$cameraMode.get()).toBe("follow");
		expect(s.$showPlan.get()).toBe(true);
	});

	it("storage that throws leaves the stores working for this session", async () => {
		const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
		const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
		try {
			const s = await fresh();
			expect(s.$cameraMode.get()).toBe("follow");
			s.$cameraMode.set("pilot");
			expect(s.$cameraMode.get()).toBe("pilot");
		} finally {
			get.mockRestore();
			set.mockRestore();
		}
	});
});

// The layers are Cesium components; pin that each draws through its store, and only the drawing.
describe("the layers respect the Draw words", () => {
	it("Aircraft: every flown-track and setpoint entity follows $showPaths", () => {
		const src = readSrc("scene", "Aircraft.tsx");
		// trail chunks, trail tail, target chunks, target tail, target point: born with the store's value...
		expect(src.match(/show: \$showPaths\.get\(\)/g)?.length).toBe(5);
		// ...and all switched together.
		expect(src).toMatch(/\$showPaths\.listen\(\(on\) => \{\s*for \(const e of \[trail, targetTrail, targetPoint, \.\.\.chunkEntities, \.\.\.targetChunkEntities\]\) e\.show = on;/);
	});
	it("MissionLayer: route, approach, ring and every marker follow $showPlan, never hidden while editing", () => {
		const src = readSrc("mission", "MissionLayer.tsx");
		expect(src).toContain("const on = $showPlan.get() || editing();");
		expect(src).toContain("for (const e of [approach, legalRing, route, ...markers]) if (e.show !== on) e.show = on;");
		expect(src).toContain("$showPlan.listen(showPlan)");
		// The plan's data is never touched by the word.
		expect(src).not.toMatch(/\$showPlan[^\n]*\$missionItems\.set/);
	});
	it("GeoLayer: the fence follows $showFence (except while editing)", () => {
		const src = readSrc("geo", "GeoLayer.tsx");
		expect(src).toContain("$showFence.get() || editing() ? $fenceItems.get() : []");
		expect(src).toContain("$showFence.subscribe(rebuild)");
	});
	it("Aircraft: the camera is driven from the eased pose, no second filter on it", () => {
		const drv = readSrc("scene", "cameraDriver.ts");
		expect(drv).toContain("easedPose()");
		expect(drv).not.toMatch(/\$aircraftStore/);
	});
});

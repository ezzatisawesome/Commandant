import { describe, it, expect } from "vitest";

import { readSrc } from "./helpers/source";

// A Cesium canvas cannot be mounted cheaply, so these are source-level guards: no entity rebuild
// per mouse-move, and a double-click that fights neither Cesium's default nor the single-click add.

const CURSOR = readSrc("components", "flight", "CursorGround.tsx");
const MISSION = readSrc("components", "flight", "MissionLayer.tsx");

describe("the cursor's vector to ground", () => {
	it("draws a vertical line from the picked point down to the ground", () => {
		expect(CURSOR).toContain("polyline");
		expect(CURSOR).toContain("ArcType.NONE");
		// Both ends share lat/lon and differ only in height — that is what makes
		// it a plumb line rather than a line to somewhere else.
		expect(CURSOR).toMatch(/const atHeight = \(extra: number\)/);
		expect(CURSOR).toContain("ground.height + extra");
	});

	it("picks terrain first and falls back to the ellipsoid", () => {
		// pickEllipsoid alone puts the stem underground anywhere with relief; globe.pick follows the loaded tiles.
		const at = CURSOR.indexOf("scene.globe.pick(ray, scene)");
		const fallback = CURSOR.indexOf("pickEllipsoid");
		expect(at).toBeGreaterThan(-1);
		expect(fallback).toBeGreaterThan(at);
	});

	it("creates its entities once, not per mouse-move", () => {
		// A mouse-move is an assignment plus a requestRender. If entities.add
		// appears inside the move handler, every pixel of travel churns the scene.
		const moveAt = CURSOR.indexOf("ScreenSpaceEventType.MOUSE_MOVE");
		const lastAdd = CURSOR.lastIndexOf("entities.add");
		expect(lastAdd).toBeGreaterThan(-1);
		expect(lastAdd).toBeLessThan(moveAt);
		expect(CURSOR).toContain("CallbackPositionProperty");
		expect(CURSOR).toContain("scene.requestRender()");
	});

	it("hides itself when the cursor is not on the globe", () => {
		// Sky, or off the canvas entirely. A stale stem left behind at the last
		// hit reads as a live measurement.
		expect(CURSOR).toContain("setShown(false)");
		expect(CURSOR).toContain('addEventListener("pointerleave"');
	});

	it("takes no clicks and adds no chrome", () => {
		expect(CURSOR).toContain("return null;");
		expect(CURSOR).not.toContain("LEFT_CLICK");
		expect(CURSOR).not.toContain("className");
	});
});

describe("double-click to place a waypoint", () => {
	it("binds the gesture and removes Cesium's own default", () => {
		// Cesium's default LEFT_DOUBLE_CLICK tracks the picked entity, which would
		// snap the camera onto the aircraft at the moment of placing a waypoint.
		expect(MISSION).toContain("ScreenSpaceEventType.LEFT_DOUBLE_CLICK");
		expect(MISSION).toContain(
			"$viewer.screenSpaceEventHandler.removeInputAction(ScreenSpaceEventType.LEFT_DOUBLE_CLICK)",
		);
	});

	it("shows what it just made", () => {
		// The point of the gesture: one move puts a waypoint on the globe AND
		// leaves it visible and grabbable, without arming edit mode first.
		const at = MISSION.indexOf("ScreenSpaceEventType.LEFT_DOUBLE_CLICK", 0);
		expect(at).toBeGreaterThan(-1);
		expect(MISSION).toContain("$missionEdit.set(true)");
	});

	it("yields one waypoint per gesture, not two", () => {
		// Cesium delivers LEFT_CLICK then LEFT_DOUBLE_CLICK for one gesture, which would stack two waypoints.
		expect(MISSION).toContain("let justAdded = false;");
		expect(MISSION).toContain("if (!justAdded) addAt(m.position);");
	});

	it("leaves an existing marker's own double-click alone", () => {
		// A double-click on a waypoint or a grabber is aimed at that item, not at
		// the ground behind it.
		expect(MISSION).toContain("const onHandle = firstTaggedId(");
		expect(MISSION).toContain("if (onHandle) return;");
	});

	it("never authors in the read-only build", () => {
		const dbl = MISSION.slice(MISSION.indexOf("LEFT_DOUBLE_CLICK", MISSION.indexOf("removeInputAction")));
		expect(dbl).toContain("if (IS_VIEW");
	});
});

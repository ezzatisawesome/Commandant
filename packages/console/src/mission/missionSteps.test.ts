import { describe, it, expect } from "vitest";

import { missionSteps } from "@/mission/mission.store";
import type { MissionItem } from "@/types/app";

// The hosted viewer's mission panel: the vehicle's plan, and where PX4 is in it, in words.
const PLAN: MissionItem[] = [
	{ seq: 0, kind: "takeoff", lat: 37.4015, lon: -122.154, alt: 20 },
	{ seq: 1, kind: "change_speed", params: { speed: 11, speedType: 0 } },
	{ seq: 2, kind: "loiter_unlim", lat: 37.4005, lon: -122.1549, alt: 121.92, params: { radius: -75 } },
];

describe("missionSteps", () => {
	it("marks the steps before PX4's current item done, and the current one", () => {
		expect(missionSteps(PLAN, 2).map((s) => s.state)).toEqual(["done", "done", "current"]);
		expect(missionSteps(PLAN, 0).map((s) => s.state)).toEqual(["current", "ahead", "ahead"]);
	});

	it("claims no position in the plan while PX4's current item is unknown", () => {
		expect(missionSteps(PLAN, null).every((s) => s.state === "ahead")).toBe(true);
	});

	it("says each item in words: what it is, its height, orbit and speed", () => {
		const s = missionSteps(PLAN, 0);
		expect(s.map((x) => x.label)).toEqual(["Take off", "Change speed", "Loiter"]);
		expect(s[0].detail).toBe("20 m");
		expect(s[1].detail).toBe("airspeed 11 m/s");
		expect(s[2].detail).toBe("122 m · r 75 m CCW");
	});

	it("shows a command this console has no word for by its kind", () => {
		const odd = [{ seq: 0, kind: "cmd_183" } as unknown as MissionItem];
		expect(missionSteps(odd, 0)[0].label).toBe("cmd_183");
	});
});

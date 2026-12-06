import { describe, expect, it } from "vitest";

import { faultDurationS, layoutTimeline, timelineTicks } from "@/ops/faultTimelineModel";
import { parseScript } from "@/ops/faultScript";

const plan = (text: string) => parseScript(text, ["a", "b", "c", "d", "e"]).faults;

describe("fault timeline", () => {
	it("knows how long each fault lasts", () => {
		const [gust, gps, rail] = plan("at 1:00 gust ramp 5s hold 30s\nat 2:00 gps loss 20s\nby hand rail fault BATT1");
		expect(faultDurationS(gust)).toBe(35);
		expect(faultDurationS(gps)).toBe(20);
		expect(faultDurationS(rail)).toBeNull();   // until cleared
	});

	it("puts what is due where its trigger says, and says what is next", () => {
		const t = layoutTimeline(plan("at 2:00 gps loss 20s\nat 1:00 gust ramp 5s hold 30s\nat wp 3 link loss\nby hand cloud"), [], 30);
		expect(t.bars.map((b) => [b.id, b.startS, b.endS, b.state])).toEqual([
			["b", 60, 95, "planned"], ["a", 120, 140, "planned"],
		]);
		expect(t.next).toEqual({ label: "Wind gust", inS: 30 });
		expect(t.atWaypoint).toEqual([{ id: "c", label: "Telemetry link loss", seq: 3 }]);
	});

	it("draws a fired fault where it really happened, and stacks overlaps", () => {
		const faults = plan("at 1:00 gust ramp 5s hold 30s\nat 1:10 gps loss 20s\nby hand link loss 20s");
		const t = layoutTimeline(faults, [
			{ faultId: "a", state: "active", firedAtS: 62, clearsAtS: 97 },
			{ faultId: "c", state: "cleared", firedAtS: 10, clearedAtS: 25 },
		], 80);
		const byId = Object.fromEntries(t.bars.map((b) => [b.id, b]));
		expect(byId.a).toMatchObject({ startS: 62, endS: 97, state: "active", lane: 0 });
		expect(byId.b).toMatchObject({ startS: 70, state: "planned", lane: 1 });   // overlaps the gust
		expect(byId.c).toMatchObject({ startS: 10, endS: 25, state: "cleared", lane: 0 });
		expect(t.lanes).toBe(2);
		expect(t.next).toBeNull();   // the GPS loss was due at 70; now is 80
	});

	it("ticks every 30 s, labelled each minute", () => {
		expect(timelineTicks(-40, 70)).toEqual([
			{ s: -30, label: null }, { s: 0, label: "0:00" }, { s: 30, label: null }, { s: 60, label: "1:00" },
		]);
	});
});

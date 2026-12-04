import { describe, it, expect } from "vitest";

import { emptyStateText } from "@/components/flight/LinkEmptyState";

// Two empty screens that looked the same and send the operator to different
// places: the daemon is not running, or the vehicle is not talking.
describe("empty state", () => {
	const EP = "ws://hub:8790";
	it("names the ground station when the socket is down", () => {
		const t = emptyStateText(false, "connecting", false, EP, false);
		expect(t?.title).toBe("No ground station");
		expect(t?.detail).toContain(EP);
		// `lost` and `connecting` alternate while retrying; the card must not flicker.
		expect(emptyStateText(false, "lost", false, EP, false)).toEqual(t);
	});
	it("names the vehicle when gs is up and has heard nothing", () => {
		expect(emptyStateText(true, "connecting", false, EP, false)?.title).toBe("No vehicle");
	});
	it("says nothing while a vehicle is on the link, or was", () => {
		expect(emptyStateText(true, "alive", true, EP, false)).toBeNull();
		expect(emptyStateText(true, "stale", true, EP, false)).toBeNull();
		expect(emptyStateText(true, "lost", true, EP, false)).toBeNull();
		// A dropped socket mid-flight is the strip's job; no card over the scene.
		expect(emptyStateText(false, "lost", true, EP, false)).toBeNull();
	});
	it("does not tell a viewer to start gs", () => {
		expect(emptyStateText(false, "lost", false, EP, true)?.detail).not.toContain("Start gs");
		expect(emptyStateText(true, "connecting", false, EP, true)?.title).toBe("No flight right now");
	});
});

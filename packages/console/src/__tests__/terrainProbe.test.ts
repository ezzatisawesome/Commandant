import { describe, it, expect } from "vitest";

import {
	createTerrainProbe, PROBE_MIN_INTERVAL_MS, PROBE_VALID_M,
} from "@/lib/terrainProbe";

// AGL must not depend on the camera. `globe.getHeight` answers from the tiles
// loaded for the current view, and zoomed out those are coarse: measured on the
// live console, the same parked aircraft read 343 ft AGL up close and 1003 ft
// with the camera at 2000 km.

const LAT = 37.4, LON = -122.15;
const settle = () => new Promise((r) => setTimeout(r, 0));

function rig(heights: Array<number | undefined | Error>) {
	let t = 0;
	const asked: Array<[number, number]> = [];
	const probe = createTerrainProbe((lat, lon) => {
		asked.push([lat, lon]);
		const h = heights.length > 1 ? heights.shift() : heights[0];
		return h instanceof Error ? Promise.reject(h) : Promise.resolve(h);
	}, () => t);
	return { probe, asked, advance: (ms: number) => { t += ms; } };
}

describe("terrain under the aircraft", () => {
	it("is unknown until the provider has answered, whatever the globe says", async () => {
		const { probe } = rig([15]);
		// The first seconds of a page load: the globe has only its coarsest tiles,
		// whose triangles pass 46 km under the surface here.
		expect(probe.heightAt(LAT, LON, -46_000)).toBeNull();
		await settle();
		expect(probe.heightAt(LAT, LON, -46_000)).toBe(15);
	});

	it("overrides the globe when the camera is too far out for it to be right", async () => {
		const { probe } = rig([15]);
		probe.heightAt(LAT, LON, null);
		await settle();
		// Camera at 2000 km: the globe said the ground was 200 m lower.
		expect(probe.heightAt(LAT, LON, -186)).toBe(15);
		// Up close the globe is exact and updates every frame, so it is used.
		expect(probe.heightAt(LAT, LON, 16.2)).toBe(16.2);
	});

	it("asks again as the aircraft moves, one request at a time and not faster than the interval", async () => {
		const { probe, asked, advance } = rig([15, 40]);
		probe.heightAt(LAT, LON, null);
		probe.heightAt(LAT, LON, null);
		expect(asked).toHaveLength(1);                   // one in flight
		await settle();
		const north = LAT + 30 / 111_320;                // 30 m on
		probe.heightAt(north, LON, null);
		expect(asked).toHaveLength(1);                   // too soon
		advance(PROBE_MIN_INTERVAL_MS);
		// Still answered from the sample 30 m back while the new one is fetched.
		expect(probe.heightAt(north, LON, null)).toBe(15);
		expect(asked).toHaveLength(2);
		await settle();
		expect(probe.heightAt(north, LON, null)).toBe(40);
	});

	it("stops answering from a sample the aircraft has left behind", async () => {
		const { probe, advance } = rig([15, new Error("offline")]);
		probe.heightAt(LAT, LON, null);
		await settle();
		advance(PROBE_MIN_INTERVAL_MS);
		const far = LAT + (PROBE_VALID_M + 10) / 111_320;
		expect(probe.heightAt(far, LON, 300)).toBeNull();
		await settle();                                   // the fetch failed
		expect(probe.heightAt(far, LON, 300)).toBeNull(); // and nothing is invented
	});

	it("passes the globe through when there is no provider to ask", () => {
		const probe = createTerrainProbe(null);
		expect(probe.heightAt(LAT, LON, 0)).toBe(0);
		expect(probe.heightAt(LAT, LON, null)).toBeNull();
	});
});

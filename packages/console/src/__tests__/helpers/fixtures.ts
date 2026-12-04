import type { FenceItem, TelemetryFrame } from "@/types/app";

// Coyote Hill, and the metres in a degree of latitude there.
export const LAT = 37.3985511;
export const LON = -122.148853;
export const M_PER_DEG = 111_320;

/** A connected frame `metres` north of Coyote Hill at time `t`. */
export const frameAt = (t: number, metres: number, over: Partial<TelemetryFrame> = {}): TelemetryFrame => ({
	t, connected: true,
	lat: LAT + metres / M_PER_DEG,
	lon: LON, alt: 233, ...over,
});

/** A square inclusion fence, `d` degrees either side of its centre. */
export const squareFence = (lat: number, lon: number, d: number): FenceItem[] =>
	[[-d, -d], [-d, d], [d, d], [d, -d]].map(([dy, dx], i) => ({
		seq: i, kind: "fence_inclusion" as const, lat: lat + dy, lon: lon + dx,
	}));

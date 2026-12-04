import { atom } from "nanostores";

// A ring's size typed in as a DIAMETER; the owning layer passes `apply`, so the box knows nothing of missions or fences.

export interface RadiusEntry {
	/** Canvas-relative pixel position of the handle. */
	x: number;
	y: number;
	/** What is being sized: "WP 2 orbit". */
	title: string;
	/** The ring's current radius, m. */
	radiusM: number;
	/** Set the ring's radius, m (already clamped). */
	apply: (radiusM: number) => void;
}

export const $radiusEntry = atom<RadiusEntry | null>(null);

export const openRadiusEntry = (e: RadiusEntry) => $radiusEntry.set(e);
export const closeRadiusEntry = () => $radiusEntry.set(null);

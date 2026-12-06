import type { TelemetryFrame } from "@/types/app";
import { FEED_KEYS, FEED_VEHICLE_KEYS } from "@/link/protocol.gen";

// What each displayed item is made of, and whether this run has a source for it. ONE table: an item
// whose fields no source in this run produces is not shown at all (no "0", no "—"). A field is the
// vehicle's (MAVLink: always sourced, "—" only while it has not arrived yet) or the simulator's feed
// (gs FEED_KEYS, and FEED_VEHICLE_KEYS when the feed is the vehicle). A feed field is sourced only
// while the feed's manifest (the frame's `feed`, gs) names it; with no simulator at all (a real
// flight) there is no manifest, so no feed item appears. A field the manifest says a model made is
// marked SIM; one read off real hardware (variant "hw") or from the vehicle is not.

/** The items that are not a strip field of their own (those need just their key). */
export const ITEM_FIELDS: Record<string, ReadonlyArray<keyof TelemetryFrame>> = {
	// derived strip cells (shell/derived.store.ts)
	aglFt: ["lat", "lon", "alt"],
	wind: [],                     // PX4's WIND_COV: the vehicle's
	drift: [],
	sunEl: ["sunEpochMs"],
	fenceDist: ["lat", "lon"],
	targetDist: ["lat", "lon"],
	wingBend: ["loadFactor"],
	loadEnv: ["loadFactor", "airspeed"],
	// the 3D scene
	sunClock: ["sunEpochMs"],
	daylight: ["daylight"],
	clouds: ["cloudCover"],
	truthPose: ["truthLat", "truthLon", "truthAlt"],
	propSpin: ["motorRpm"],
};

export function fieldsOf(item: string): ReadonlyArray<keyof TelemetryFrame> {
	return ITEM_FIELDS[item] ?? [item as keyof TelemetryFrame];
}

const FEED = new Set<string>(FEED_KEYS);
const FEED_VEHICLE = new Set<string>(FEED_VEHICLE_KEYS);

export interface FieldSource { slot: string; variant: "sim" | "hw" }

const BATTERY = new Set(["voltage", "current", "batteryRemaining"]);
const MPPT_SLOT = /^mppt(\d+)/;

/** "vehicle" (MAVLink), the feed's declared source, or null: nothing in this run produces it. An MPPT slot gs
 *  was not told about (the frame's mpptNodes) has no source. PX4's battery, while it is not the real packs, is
 *  the run's model when the manifest says the run gives PX4 its pack (px4Battery: SITL), and is marked so. */
export function sourceOf(key: string, f: TelemetryFrame | null | undefined): "vehicle" | FieldSource | null {
	const slot = MPPT_SLOT.exec(key);
	if (slot) return Number(slot[1]) <= (f?.mpptNodes?.length ?? 0) ? "vehicle" : null;
	const feedOwns = FEED.has(key) || (FEED_VEHICLE.has(key) && f?.vehicleSource === "feed");
	if (!feedOwns) {
		const px4Battery = f?.feed?.px4Battery;
		if (BATTERY.has(key) && px4Battery && f?.batterySource === "px4_instance0") return px4Battery;
		return "vehicle";
	}
	return f?.feed?.fields?.[key] ?? null;
}

/** Every field the item needs has a source in this run. */
export function itemSourced(item: string, f: TelemetryFrame | null | undefined): boolean {
	return fieldsOf(item).every((k) => sourceOf(k as string, f) !== null);
}

/** A model made at least one of the item's fields. */
export function itemSim(item: string, f: TelemetryFrame | null | undefined): boolean {
	return fieldsOf(item).some((k) => {
		const s = sourceOf(k as string, f);
		return s !== null && s !== "vehicle" && s.variant === "sim";
	});
}

/** Where the item's simulated or hardware-read fields come from, said for a hover; "" for the vehicle's. */
export function sourceText(item: string, f: TelemetryFrame | null | undefined): string {
	const parts = new Set<string>();
	for (const k of fieldsOf(item)) {
		const s = sourceOf(k as string, f);
		if (s && s !== "vehicle") parts.add(s.variant === "sim" ? `simulated (${s.slot} model)` : `${s.slot} hardware`);
	}
	if (!parts.size) return "";
	const run = f?.feed;
	const where = run ? [run.rig && `rig ${run.rig}`, run.aircraft, run.run && `run ${run.run}`].filter(Boolean).join(", ") : "";
	return `${[...parts].join(" + ")}${where ? ` — AircraftSim ${where}` : ""}`;
}

/** The simulated sky a frame gives the 3D scene: its sun time and daylight, only while the feed's manifest names
 *  them (a run that has ended has none, so the scene goes back to the real time and full day rather than holding
 *  the run's last value). `day` null: the run gives a sun time but no daylight. */
export function simSky(f: TelemetryFrame | null | undefined): { sunEpochMs: number; day: number | null } | null {
	if (!f || f.sunEpochMs === undefined || !itemSourced("sunClock", f)) return null;
	const day = f.daylight !== undefined && itemSourced("daylight", f) ? f.daylight
		: f.irradiance !== undefined && sourceOf("irradiance", f) !== null ? Math.min(1, f.irradiance / 200) : null;
	return { sunEpochMs: f.sunEpochMs, day };
}

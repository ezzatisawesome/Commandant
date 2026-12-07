import { atom, type WritableAtom } from "nanostores";

import { CHASE_BACK_M, TOP_UP_M, isCameraMode, type CameraMode } from "@/scene/cameraRig";

/** An atom remembered per browser. Storage can be missing or throw (private windows, tests): then it lasts this session only. */
export function rememberedAtom<T>(key: string, initial: T, valid: (v: unknown) => v is T): WritableAtom<T> {
	let start = initial;
	try {
		const raw = globalThis.localStorage?.getItem(key);
		if (raw != null) {
			const v: unknown = JSON.parse(raw);
			if (valid(v)) start = v;
		}
	} catch { /* the default */ }
	const a = atom<T>(start);
	a.listen((v) => {
		try { globalThis.localStorage?.setItem(key, JSON.stringify(v)); } catch { /* this session only */ }
	});
	return a;
}
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

// View toggles for the flight scene, shared by the ViewControls panel and the components that own the Cesium entities.
export const $showTriad = atom(true);
export const $showHorizPlane = atom(true);

// Situation overlays (SituationLayer.tsx): clearance is on by default because it is a safety readout; the vectors are opt-in.
export const $showClearance = atom(true);
export const $showWind = atom(false);
export const $showSun = atom(false);
// The geofence walls (GeoLayer), on by default. Hiding only stops the drawing: the vehicle enforces its fence either way.
export const $showFence = rememberedAtom("cmdt:view:fence", true, isBool);
// The mission's drawing (MissionLayer: route, markers, approach): hidden only while not editing it. The plan itself is untouched.
export const $showPlan = rememberedAtom("cmdt:view:plan", true, isBool);
// The flown track and the setpoint path and point (Aircraft.tsx). Hiding stops the drawing; the trail keeps being recorded.
export const $showPaths = rememberedAtom("cmdt:view:paths", true, isBool);

// The camera mode (scene/cameraRig). A store because the View panel unmounts on any press on the globe; Aircraft.tsx applies it.
export const $cameraMode = rememberedAtom<CameraMode>("cmdt:view:camera", "follow", isCameraMode);
const isRange = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
// The wheel's range in Tail (distance behind) and Top (height above), m.
export const $chaseBackM = rememberedAtom("cmdt:view:chaseBack", CHASE_BACK_M, isRange);
export const $topUpM = rememberedAtom("cmdt:view:topUp", TOP_UP_M, isRange);

// Draw surface deflections at SURFACE_EXAGGERATION x: in cruise the real ones are millimetres on a 7-8 cm chord.
export const $exaggerateSurfaces = atom(false);
export const SURFACE_EXAGGERATION = 4;

// Lift bars along the wing, scaled to the live load factor (lib/wingLoads).
export const $showWingLoads = atom(true);

// Clouds: the sim's weather (SkyLayer). On by default: a crew drilling a cloud has to be able to see it.
export const $showClouds = atom(true);

// Google's photorealistic 3D tiles (PhotorealLayer). Off by default: they need internet and each page load is a billed Ion session.
export const $showPhotoreal = atom(false);
export type PhotorealState = "off" | "loading" | "on" | "unavailable";
export const $photorealState = atom<PhotorealState>("off");

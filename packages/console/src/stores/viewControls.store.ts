import { atom } from "nanostores";

// View toggles for the flight scene, shared by the ViewControls panel and the components that own the Cesium entities.
export const $showTriad = atom(true);
export const $showHorizPlane = atom(true);

// Situation overlays (SituationLayer.tsx): clearance is on by default because it is a safety readout; the vectors are opt-in.
export const $showClearance = atom(true);
export const $showWind = atom(false);
export const $showSun = atom(false);
// The geofence walls (GeoLayer), on by default. Hiding only stops the drawing: the vehicle enforces its fence either way.
export const $showFence = atom(true);

// Chase camera. A store because the View panel unmounts on any press on the globe; Aircraft.tsx applies it as trackedEntity.
export const $followAircraft = atom(true);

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

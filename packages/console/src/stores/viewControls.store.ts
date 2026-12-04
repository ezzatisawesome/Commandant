import { atom } from "nanostores";

// Debug/inspection view toggles for the flight scene. Shared between the
// ViewControls panel (right rail) and the Aircraft component that owns the
// Cesium entities.
export const $showTriad = atom(true);
export const $showHorizPlane = atom(true);

// Situation overlays (see components/flight/SituationLayer.tsx). Default-on for
// clearance because it is a safety readout; the vector overlays are opt-in so
// the globe is not busy by default.
export const $showClearance = atom(true);
export const $showWind = atom(false);
export const $showSun = atom(false);
// The geofence walls and corners (GeoLayer). On by default, like clearance: a
// boundary is a safety readout. Hiding it only stops the drawing; the vehicle
// enforces its fence either way, and edit mode always shows it.
export const $showFence = atom(true);

// Follow the aircraft (chase camera). A store, not the View panel's own state:
// the panel unmounts when it closes -- and any press on the globe closes it --
// so a follow held there was cancelled by the first drag. Aircraft.tsx, which
// is always mounted, applies it as Cesium's trackedEntity. On by default: the
// chase view is what a viewer opens the page to see; untick it to roam.
export const $followAircraft = atom(true);

// Draw control-surface deflections at SURFACE_EXAGGERATION x their true angle.
// Off by default: in cruise the real deflections are a few degrees on a 7-8 cm
// chord -- millimetres -- and only visible this way. lib/modelAnimation.
export const $exaggerateSurfaces = atom(false);
export const SURFACE_EXAGGERATION = 4;

// Lift bars along the wing, scaled to the live load factor (lib/wingLoads).
export const $showWingLoads = atom(true);

// The scene. Clouds are the sim's weather as someone outside sees it
// (SkyLayer); off, the sky is clear whatever the sim says. On by default: a
// crew drilling a cloud has to be able to see it.
export const $showClouds = atom(true);

// Google's photorealistic 3D tiles (buildings, trees) in place of the terrain
// and imagery (PhotorealLayer). Off by default: they stream from Google, so the
// field hub, usually offline, cannot show them, and each page load is a billed
// session on the Cesium Ion account.
export const $showPhotoreal = atom(false);
export type PhotorealState = "off" | "loading" | "on" | "unavailable";
export const $photorealState = atom<PhotorealState>("off");

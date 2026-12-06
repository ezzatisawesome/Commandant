import { atom } from "nanostores";

/** Whether the globe's imagery and terrain loaded. Both need the internet, which the field hub lacks; the aircraft and plan are drawn from telemetry regardless. */
export type MapLayerState = "loading" | "ok" | "unavailable";

export const $mapImagery = atom<MapLayerState>("loading");
export const $mapTerrain = atom<MapLayerState>("loading");

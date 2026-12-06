import { Viewer } from "cesium";
import { atom } from "nanostores";

export const $viewerStore = atom<Viewer | null>(null);
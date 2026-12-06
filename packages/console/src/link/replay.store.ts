import { atom } from "nanostores";

/** True while the frames describe a recorded flight; gs marks every frame, so a console joining midway knows. */
export const $replay = atom(false);

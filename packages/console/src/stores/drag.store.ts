import { atom } from "nanostores";

// The handle being dragged, published by the layer that armed it so CursorGround draws a held handle, not a pending add.

export interface HandleDrag {
	/** The held handle's entity tag ("mission-rad-2"), as in lib/pickTag. */
	id: string;
	/** What the drag is changing, live: "WP 2 · radius 120 m". */
	label: string;
}

export const $handleDrag = atom<HandleDrag | null>(null);

export const setHandleDrag = (id: string, label: string) => $handleDrag.set({ id, label });
export const endHandleDrag = () => $handleDrag.set(null);

// Resolves the tagged handle under the mouse with drillPick: scene.pick returns only the topmost primitive, so a marker behind a fence wall was ungrabbable.

/** The shape of a Cesium drillPick entry we care about: `.id` may be an Entity. */
export interface PickLike {
	id?: unknown;
}

/** Read an entity id string off a pick entry, or null if it carries none. */
export function pickedId(pick: PickLike | null | undefined): string | null {
	if (!pick) return null;
	const entity = pick.id as { id?: unknown } | undefined;
	// `pick.id` is the Entity and `pick.id.id` our tag; a bare primitive has a string id itself.
	const raw = entity && typeof entity === "object" ? entity.id : pick.id;
	return typeof raw === "string" ? raw : null;
}

/** First id in depth order with one of `prefixes`; the caller passes small, precise handles first. */
export function firstTaggedId(picks: readonly (PickLike | null | undefined)[], prefixes: readonly string[]): string | null {
	for (const p of picks ?? []) {
		const id = pickedId(p);
		if (id === null) continue;
		if (prefixes.some((pre) => id.startsWith(pre))) return id;
	}
	return null;
}

/** Trailing integer of a tagged id ("mission-wp-12" -> 12), or null. */
export function tagSeq(id: string | null, prefix: string): number | null {
	if (!id || !id.startsWith(prefix)) return null;
	const tail = id.slice(prefix.length);
	// Digits only: `Number("")` is 0 and would resolve to item 0, dragging the wrong waypoint.
	if (!/^\d+$/.test(tail)) return null;
	const n = Number(tail);
	return Number.isSafeInteger(n) ? n : null;
}

/** Every GRABBABLE tag prefix, shared so the cursor overlay and the drag handlers agree on what is draggable. */
export const GRAB_PREFIXES = [
	"mission-alt-", "mission-rad-", "mission-wp-",
	"geo-circle-r-", "geo-rally-alt-", "geo-mid-", "geo-rally-", "geo-fence-",
] as const;

/** Is one of the grabbable handles under this pick list? */
export function isOverHandle(picks: readonly (PickLike | null | undefined)[]): boolean {
	return firstTaggedId(picks, GRAB_PREFIXES) !== null;
}

/** Does this entity id belong to a grabbable handle? */
export function isGrabId(id: unknown): boolean {
	return typeof id === "string" && GRAB_PREFIXES.some((pre) => id.startsWith(pre));
}

/** How far (CSS px) from its anchor a handle draws anything pickable: 26 px chevron offset, ~50 px labels. Grow it with any longer label. */
export const HANDLE_REACH_PX = 64;

/** Is `at` within `reach` pixels (a square, per axis) of the anchor `of`? */
export function withinReach(
	of: { x: number; y: number }, at: { x: number; y: number }, reach = HANDLE_REACH_PX,
): boolean {
	return Math.abs(of.x - at.x) <= reach && Math.abs(of.y - at.y) <= reach;
}

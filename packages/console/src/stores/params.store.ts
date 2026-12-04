import { atom } from "nanostores";

// Live PX4 parameter table, filled from gs's `param` stream after a `param_refresh` (services/telemetry.ts).
export interface ParamEntry {
	name: string;
	value: number;
	ptype: number;  // MAV_PARAM_TYPE
	index: number;  // position in the full list
}

export const $params = atom<Record<string, ParamEntry>>({});

// { received, count } while a full download is in flight, else null.
export const $paramProgress = atom<{ received: number; count: number } | null>(null);

/** True when the cached table predates a link drop: gs cannot announce a reboot it missed, so the values
 *  are kept on screen but marked unverified. */
export const $paramsStale = atom(false);

export function upsertParam(p: ParamEntry) {
	upsertParams([p]);
}

// One store write per batch: a clone and re-render per value of a ~1000-value list froze the editor.
export function upsertParams(list: ParamEntry[]) {
	if (list.length === 0) return;
	const next = { ...$params.get() };
	for (const p of list) next[p.name] = p;
	$params.set(next);
}

// Why the last refresh ended incomplete (e.g. "timeout"), or null.
export const $paramError = atom<string | null>(null);

export function setParamProgress(received: number, count: number, done = false, error?: string) {
	if (done) {
		$paramProgress.set(null);
		$paramError.set(error ?? null);
		return;
	}
	$paramError.set(null);
	$paramProgress.set({ received, count });
	// A refresh in flight is re-reading the vehicle, so the table is current again.
	$paramsStale.set(false);
}

export function clearParams() {
	$params.set({});
	$paramProgress.set(null);
	$paramError.set(null);
	$paramsStale.set(false);     // nothing cached, so nothing unverified
}

/** The link went away and came back: whatever is cached predates the gap. */
export function markParamsStale() {
	if (Object.keys($params.get()).length > 0) $paramsStale.set(true);
}

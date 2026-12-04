import { atom, computed } from "nanostores";
import { persistentAtom } from "@nanostores/persistent";

import {
	EMPTY_PLAN, FAULT_KINDS, ROLES, planProblem, samePlan,
	type Head, type HeightAt, type OpsPlan, type PlannedFault, type PracticeState, type Role, type Station,
} from "@/lib/ops";
import { IS_VIEW } from "@/lib/envs";
import { $commander } from "@/stores/link.store";

// The ops plan (lib/ops.ts) in three places, and they are different things:
//
//   $opsDraft   what this console is writing. Kept in localStorage, because a
//               day's plan is written the evening before, on a laptop that
//               then gets closed.
//   $opsShared  what gs holds and every console is shown -- the plan in force.
//               null until gs says, and again after a reconnect, because gs may
//               have restarted and forgotten it.
//   $opsShown   what the globe draws: the draft while authoring in the cockpit,
//               the shared plan on the read-only view (which cannot have a draft).

const json = {
	encode: (v: OpsPlan) => JSON.stringify(v),
	decode: (s: string): OpsPlan => {
		try {
			const v = JSON.parse(s) as OpsPlan;
			return v && Array.isArray(v.stations) && Array.isArray(v.faults) ? v : EMPTY_PLAN;
		} catch {
			return EMPTY_PLAN;
		}
	},
};

export const $opsDraft = persistentAtom<OpsPlan>("cmdt:opsDraft", EMPTY_PLAN, json);
export const $opsShared = atom<OpsPlan | null>(null);
export const $opsShown = computed([$opsDraft, $opsShared], (draft, shared) =>
	IS_VIEW ? (shared ?? EMPTY_PLAN) : draft);

/** Does the draft say what gs holds? */
export const $opsInSync = computed([$opsDraft, $opsShared], (d, s) => samePlan(d, s));

/** gs said what the shared plan is. A console with nothing of its own adopts it,
 *  and so does one that does not hold command: the commander's plan is the
 *  day's plan, and a teammate sees it without being told to click anything. */
export function receiveSharedPlan(plan: OpsPlan | null) {
	$opsShared.set(plan);
	const d = $opsDraft.get();
	if (plan && ((d.stations.length === 0 && d.faults.length === 0) || $commander.get() === false)) $opsDraft.set(plan);
}

/**
 * Keep gs holding this console's draft: there is no Share step. Pushed a
 * moment after the last edit (a station dragged across the map is one push,
 * not fifty), only by the console holding command, and only once the plan is
 * one gs would accept. Not gated on the aircraft: a plan is written with gs
 * up and nothing flying. With gs unreachable the push fails at once, and the
 * reconnect (the shared plan reset, the command claim answered) pushes again.
 * Returns the unsubscribe.
 */
export function autoShare(push: (plan: OpsPlan) => Promise<unknown>, delayMs = 600): () => void {
	if (IS_VIEW) return () => {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const check = () => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			const d = $opsDraft.get();
			if ($commander.get() === false) return;
			if (planProblem(d) || samePlan(d, $opsShared.get())) return;
			push(d).catch(() => { /* the next edit or reconnect tries again */ });
		}, delayMs);
	};
	const unsubs = [$opsDraft.listen(check), $opsShared.listen(check), $commander.listen(check)];
	check();
	return () => { clearTimeout(timer); unsubs.forEach((u) => u()); };
}

/** Every globe click while placing is a station; see geo.store setPlacingTarget,
 *  which keeps this and the mission/fence placing modes exclusive. */
export const $opsEdit = atom<boolean>(false);
/** What the next click places: a new station of a role, or an existing one moved. */
export const $opsPlacing = atom<{ mode: "new"; role: Role } | { mode: "move"; id: string }>(
	{ mode: "new", role: "pic" });

/** The station the camera is standing at, or null for the normal view. */
export const $eyeStation = atom<string | null>(null);
/** Magnification, 1 (naked eye) to EYE_MAX_ZOOM; the wheel sets it, and the
 *  binoculars button jumps to 7x, the common field glass a VO would carry. */
export const $eyeZoom = atom<number>(1);
/** Keep the head turned toward the aircraft. A drag looks around freely and
 *  turns this off; "track aircraft" turns it back on. */
export const $eyeTracking = atom<boolean>(true);
/** Where the person is looking, published by OpsLayer each frame it moves. */
export const $eyeHead = atom<Head>({ heading: 0, pitch: 0 });
/** Draw the aircraft only as itself while looking from the ground: no marker
 *  dot and no 15 m axes, which make it look far bigger than it is. */
export const $eyeRealistic = atom<boolean>(true);
/** True while the ground view is showing midday because no sim clock is
 *  driving the sky (the stand-in autopilot, or a sim that sends no time). */
export const $eyeMidday = atom<boolean>(false);
/** Sight lines from the pilot and observers to the aircraft, on the globe. */
export const $showSightLines = atom<boolean>(true);

/** Terrain height under a point, from the tiles the globe has loaded; published
 *  by OpsLayer so the panel's sight-line report reads the same ground the
 *  globe draws. null before the globe exists. */
export const $terrain = atom<HeightAt | null>(null);

/** The practice session, as gs last reported it. */
export const $practice = atom<PracticeState | null>(null);
/** gs was started with --practice: faults may be injected into what this
 *  console is showing. On every frame, like replay. */
export const $practiceMode = atom<boolean>(false);

let n = 0;
const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(n++).toString(36)}`;

function edit(fn: (p: OpsPlan) => OpsPlan) {
	$opsDraft.set(fn($opsDraft.get()));
}

export function setPlanFields(fields: Partial<Pick<OpsPlan, "name" | "vlosM">>) {
	edit((p) => ({ ...p, ...fields }));
}

export function addStation(role: Role, lat: number, lon: number): string {
	const id = newId("s");
	const count = $opsDraft.get().stations.filter((s) => s.role === role).length;
	const name = `${ROLES[role].short}${count ? ` ${count + 1}` : ""}`;
	edit((p) => ({ ...p, stations: [...p.stations, { id, role, name, lat, lon, eyeM: 1.7 }] }));
	return id;
}

export function updateStation(id: string, patch: Partial<Omit<Station, "id">>) {
	edit((p) => ({ ...p, stations: p.stations.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
}

export function removeStation(id: string) {
	edit((p) => ({ ...p, stations: p.stations.filter((s) => s.id !== id) }));
	if ($eyeStation.get() === id) $eyeStation.set(null);
}

/** The faults, as written in the Faults tab's script (faultScript.ts). */
export function setFaults(faults: PlannedFault[]) {
	edit((p) => ({ ...p, faults }));
}

export function faultName(f: PlannedFault): string {
	return f.label || FAULT_KINDS[f.kind].label;
}

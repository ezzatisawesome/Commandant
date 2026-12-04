import { atom, computed } from "nanostores";
import { persistentAtom } from "@nanostores/persistent";

import {
	EMPTY_PLAN, FAULT_KINDS, ROLES, planProblem, samePlan,
	type Head, type HeightAt, type OpsPlan, type PlannedFault, type PracticeState, type Role, type Station,
} from "@/lib/ops";
import { IS_VIEW } from "@/lib/envs";
import { $commander } from "@/stores/link.store";

// The ops plan in three places: $opsDraft (this console's, in localStorage), $opsShared (what gs holds,
// null until gs says and after a reconnect), $opsShown (what the globe draws: draft in the cockpit, shared on the view).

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

export const $opsInSync = computed([$opsDraft, $opsShared], (d, s) => samePlan(d, s));

/** gs said what the shared plan is: a console with no plan of its own, or without command, adopts it. */
export function receiveSharedPlan(plan: OpsPlan | null) {
	$opsShared.set(plan);
	const d = $opsDraft.get();
	if (plan && ((d.stations.length === 0 && d.faults.length === 0) || $commander.get() === false)) $opsDraft.set(plan);
}

/** Keep gs holding the draft: pushed debounced, only by the console holding command and only a valid plan. Returns the unsubscribe. */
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

/** Globe clicks place stations; geo.store setPlacingTarget keeps this exclusive with mission/fence placing. */
export const $opsEdit = atom<boolean>(false);
/** What the next click places: a new station of a role, or an existing one moved. */
export const $opsPlacing = atom<{ mode: "new"; role: Role } | { mode: "move"; id: string }>(
	{ mode: "new", role: "pic" });

/** The station the camera is standing at, or null for the normal view. */
export const $eyeStation = atom<string | null>(null);
/** Magnification, 1 (naked eye) to EYE_MAX_ZOOM. */
export const $eyeZoom = atom<number>(1);
/** Keep the head turned toward the aircraft; a drag turns this off. */
export const $eyeTracking = atom<boolean>(true);
/** Where the person is looking, published by OpsLayer each frame it moves. */
export const $eyeHead = atom<Head>({ heading: 0, pitch: 0 });
/** From the ground, no marker dot and no 15 m axes: they make the aircraft look far bigger than it is. */
export const $eyeRealistic = atom<boolean>(true);
/** True while the ground view shows midday because no sim clock drives the sky. */
export const $eyeMidday = atom<boolean>(false);
export const $showSightLines = atom<boolean>(true);

/** Terrain height from the globe's loaded tiles, published by OpsLayer so the panel reads the same ground; null before the globe exists. */
export const $terrain = atom<HeightAt | null>(null);

export const $practice = atom<PracticeState | null>(null);
/** gs was started with --practice: faults may be injected into what this console shows. */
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

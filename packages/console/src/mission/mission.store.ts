import { atom } from "nanostores";

import type { MissionItem, MissionKind } from "@/types/app";

// Mission planning. $missionItems is the operator's EDITABLE draft; $missionCurrent / $missionReached track live execution; $missionProgress drives the transfer bar.
export const $missionItems = atom<MissionItem[]>([]);
export const $missionCurrent = atom<number | null>(null);     // seq PX4 is flying toward
export const $missionReached = atom<number | null>(null);     // last seq reached
export const $missionProgress = atom<
	{ phase: "upload" | "download"; seq: number; count: number } | null
>(null);

// Authoring mode: when on, a left-click on the globe appends a waypoint (off by default so clicks do not fight camera pan).
export const $missionEdit = atom<boolean>(false);

/** What the VEHICLE holds, as distinct from the draft; `null` means unknown. Execution state is a seq into THIS list, so applying it to a renumbered draft highlights the wrong item. */
export const $vehicleMission = atom<MissionItem[] | null>(null);

/** Record what the vehicle holds: a readback, or an upload that was accepted. */
export function setVehicleMission(items: MissionItem[] | null) {
	$vehicleMission.set(items === null ? null : items.map((it) => ({ ...it })));
}

/** Does the draft still describe what the vehicle is flying? `false` when unknown (an unverified match is not a match). Compared on the fields that decide where the aircraft goes. */
export function missionMatchesVehicle(
	draft: MissionItem[] = $missionItems.get(),
	vehicle: MissionItem[] | null = $vehicleMission.get(),
): boolean {
	if (vehicle === null) return false;
	if (draft.length !== vehicle.length) return false;
	const near = (a: number | undefined, b: number | undefined, eps: number) =>
		(a ?? 0) === (b ?? 0) || Math.abs((a ?? 0) - (b ?? 0)) < eps;
	return draft.every((d, i) => {
		const v = vehicle[i];
		if (d.kind !== v.kind) return false;
		// A command has no place: a draft item converted from a waypoint still carries a lat/lon gs does not send.
		if (!kindHasPosition(d.kind)) return d.kind !== "change_speed" || sameParams(d, v);
		return near(d.lat, v.lat, 1e-7) && near(d.lon, v.lon, 1e-7)
			&& near(d.alt, v.alt, 0.5);
	});
}

function sameParams(a: MissionItem, b: MissionItem): boolean {
	const pa = a.params ?? {}, pb = b.params ?? {};
	return [...new Set([...Object.keys(pa), ...Object.keys(pb)])]
		.every((k) => Math.abs((pa[k] ?? 0) - (pb[k] ?? 0)) < 1e-4);
}

/** Are two plans the same in every field, params included? Decides whether a draft holds unsaved edits. */
export function sameMission(a: MissionItem[], b: MissionItem[]): boolean {
	return a.length === b.length && missionMatchesVehicle(a, b)
		&& a.every((it, i) => sameParams(it, b[i])
			&& (!kindHasPosition(it.kind) || Math.abs((it.alt ?? 0) - (b[i].alt ?? 0)) < 1e-3));
}

/** gs read the vehicle's mission (`vehicle_mission`). The DRAFT follows it only when empty or still the plan the vehicle held before; returns whether it was replaced. */
export function receiveVehicleMission(items: MissionItem[]): boolean {
	const draft = $missionItems.get();
	const before = $vehicleMission.get();
	const untouched = draft.length === 0 || (before !== null && sameMission(draft, before));
	setVehicleMission(items);
	markPlanRead("mission");
	if (untouched && !sameMission(draft, items)) {
		setMissionItems(items);
		return true;
	}
	return false;
}

/** Replace the draft with the plan the vehicle holds (no radio transfer). */
export function adoptVehicleMission() {
	const v = $vehicleMission.get();
	if (v !== null) setMissionItems(v);
}

/** The draft is someone's work and the vehicle is known to hold something else. */
export function draftDiffersFromVehicle(
	draft: MissionItem[] = $missionItems.get(),
	vehicle: MissionItem[] | null = $vehicleMission.get(),
): boolean {
	return vehicle !== null && draft.length > 0 && !missionMatchesVehicle(draft, vehicle);
}

/** Which plan planes have been READ BACK this session: an empty panel must not imply "no mission" when nobody asked. A reconnect clears it. */
export const $planRead = atom<{ mission: boolean; fence: boolean; rally: boolean }>({
	mission: false, fence: false, rally: false,
});

export function markPlanRead(plane: "mission" | "fence" | "rally") {
	const cur = $planRead.get();
	if (!cur[plane]) $planRead.set({ ...cur, [plane]: true });
}

/** The link dropped: whatever was read predates the gap. */
export function clearPlanRead() {
	$planRead.set({ mission: false, fence: false, rally: false });
}

// Which kinds carry a position. A whitelist: read-back commands this console has no kind for (`cmd_<n>`) carry x = y = 0 and drew a marker at 0 N 0 E.
const POSITIONED_KINDS: ReadonlySet<string> = new Set([
	"takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_turns", "loiter_to_alt", "land",
]);
export function kindHasPosition(kind: MissionKind | string): boolean {
	return POSITIONED_KINDS.has(kind);
}

const KNOWN_KINDS: ReadonlySet<string> = new Set([...POSITIONED_KINDS, "rtl", "change_speed"]);
/** Whether this console can author (and so re-upload) an item of this kind. */
export function isKnownKind(kind: string): kind is MissionKind {
	return KNOWN_KINDS.has(kind);
}

export function isLoiterKind(kind: string): boolean {
	return kind === "loiter_unlim" || kind === "loiter_time" || kind === "loiter_turns"
		|| kind === "loiter_to_alt";
}

// DO_CHANGE_SPEED's speed type (MAVLink SPEED_TYPE): the two PX4 acts on.
export const SPEED_TYPE_AIRSPEED = 0;
export const SPEED_TYPE_GROUNDSPEED = 1;

/** A change_speed in words: "airspeed 12 m/s"; "speed not set" without a usable speed, empty for any other kind. */
export function speedSummary(it: MissionItem | undefined): string {
	if (!it || it.kind !== "change_speed") return "";
	const v = it.params?.speed;
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return "speed not set";
	const what = it.params?.speedType === SPEED_TYPE_GROUNDSPEED ? "groundspeed" : "airspeed";
	return `${what} ${+v.toFixed(1)} m/s`;
}

/** The speed change in effect as the aircraft sets off for item `seq`: the last change_speed among the commands directly before it. */
export function speedNote(items: MissionItem[], seq: number): string {
	const i = items.findIndex((it) => it.seq === seq);
	for (let j = i - 1; j >= 0 && !kindHasPosition(items[j].kind); j--) {
		if (items[j].kind === "change_speed") return speedSummary(items[j]);
	}
	return "";
}

/** Why the draft cannot be uploaded as it stands (gs refuses these too), or null. */
export function missionItemProblem(items: MissionItem[]): string | null {
	for (const it of items) {
		if (it.kind !== "change_speed") continue;
		const v = it.params?.speed;
		if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
			return `item ${it.seq} (change_speed): set a speed above 0 m/s`;
		}
	}
	return null;
}

/** How many EARLIER positioned items sit at the same place as item `seq` (within about a metre). */
export function stackIndex(items: MissionItem[], seq: number): number {
	const me = items.find((it) => it.seq === seq);
	if (!me || me.lat === undefined || me.lon === undefined) return 0;
	return items.filter((it) => it.seq < seq && kindHasPosition(it.kind)
		&& it.lat !== undefined && it.lon !== undefined
		&& Math.abs(it.lat - me.lat!) < 1e-5 && Math.abs(it.lon - me.lon!) < 1e-5).length;
}

/** A loiter's orbit in words: "r 75 m CCW · 3 turns". Negative radius is PX4's counter-clockwise; empty for a non-loiter. */
export function loiterSummary(it: MissionItem | undefined): string {
	if (!it || !isLoiterKind(it.kind)) return "";
	const r = it.params?.radius;
	const parts: string[] = [];
	if (typeof r === "number" && Number.isFinite(r) && r !== 0) {
		parts.push(`r ${Math.round(Math.abs(r))} m${r < 0 ? " CCW" : ""}`);
	}
	const turns = it.params?.turns, seconds = it.params?.seconds;
	if (it.kind === "loiter_turns" && typeof turns === "number" && turns > 0) {
		parts.push(`${turns} turn${turns === 1 ? "" : "s"}`);
	}
	if (it.kind === "loiter_time" && typeof seconds === "number" && seconds > 0) {
		parts.push(`${Math.round(seconds)} s`);
	}
	return parts.join(" · ");
}

const STEP_LABEL: Record<string, string> = {
	takeoff: "Take off", waypoint: "Fly to waypoint", loiter_unlim: "Loiter",
	loiter_time: "Loiter (timed)", loiter_turns: "Loiter (turns)", loiter_to_alt: "Climb in circles",
	land: "Land", rtl: "Return to launch", change_speed: "Change speed",
};

/** One row of the vehicle's mission as a watcher reads it: where PX4 is in it, and the item in words. */
export interface MissionStep {
	seq: number,
	label: string,
	detail: string,
	state: "done" | "current" | "ahead",
}

/** The VEHICLE's mission as steps, marked against PX4's current item (`MISSION_CURRENT`); a step before the current one is done. Unknown current: every step is ahead. */
export function missionSteps(vehicle: MissionItem[], current: number | null): MissionStep[] {
	return vehicle.map((it) => {
		const detail = [
			kindHasPosition(it.kind) && it.alt !== undefined ? `${Math.round(it.alt)} m` : "",
			loiterSummary(it),
			speedSummary(it),
		].filter(Boolean).join(" · ");
		const state = current === null ? "ahead"
			: it.seq < current ? "done" : it.seq === current ? "current" : "ahead";
		return { seq: it.seq, label: STEP_LABEL[it.kind] ?? String(it.kind), detail, state };
	});
}

// Resequence 0..n-1 after any structural edit: gs/PX4 expect contiguous ascending seqs.
function resequence(items: MissionItem[]): MissionItem[] {
	return items.map((it, i) => ({ ...it, seq: i }));
}

export function setMissionItems(items: MissionItem[]) {
	$missionItems.set(resequence(items));
}

export function addWaypoint(lat: number, lon: number, alt: number, kind: MissionKind = "waypoint") {
	const items = $missionItems.get();
	$missionItems.set(resequence([...items, { seq: items.length, kind, lat, lon, alt }]));
}

/** Append a speed change (DO_CHANGE_SPEED): a command, not a place, applying from where it sits in the list. */
export function addSpeedChange(speed: number, speedType: number = SPEED_TYPE_AIRSPEED) {
	const items = $missionItems.get();
	$missionItems.set(resequence([...items,
		{ seq: items.length, kind: "change_speed", params: { speedType, speed } }]));
}

export function updateItem(seq: number, patch: Partial<MissionItem>) {
	$missionItems.set($missionItems.get().map((it) => (it.seq === seq ? { ...it, ...patch } : it)));
}

export function moveItemPosition(seq: number, lat: number, lon: number) {
	updateItem(seq, { lat, lon });
}

export function removeItem(seq: number) {
	setMissionItems($missionItems.get().filter((it) => it.seq !== seq));
}

// Reorder by index (dir -1 up / +1 down); resequences so seqs follow the list.
export function reorderItem(seq: number, dir: -1 | 1) {
	const items = [...$missionItems.get()];
	const i = items.findIndex((it) => it.seq === seq);
	const j = i + dir;
	if (i < 0 || j < 0 || j >= items.length) return;
	[items[i], items[j]] = [items[j], items[i]];
	setMissionItems(items);
}

export function clearMission() {
	$missionItems.set([]);
	$missionCurrent.set(null);
	$missionReached.set(null);
	$missionProgress.set(null);
}

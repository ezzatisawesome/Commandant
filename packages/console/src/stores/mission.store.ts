import { atom } from "nanostores";

import type { MissionItem, MissionKind } from "@/types/app";

// Phase 4 mission planning. $missionItems is the EDITABLE plan the operator is
// authoring (globe clicks / the table); it is pushed to PX4 as `mission_push` and
// replaced wholesale by a `mission` reply after a `mission_pull`. $missionCurrent
// / $missionReached track live execution (MISSION_CURRENT / MISSION_ITEM_REACHED)
// so the globe can highlight where the aircraft is in the plan. $missionProgress
// drives the upload/download progress bar.
export const $missionItems = atom<MissionItem[]>([]);
export const $missionCurrent = atom<number | null>(null);     // seq PX4 is flying toward
export const $missionReached = atom<number | null>(null);     // last seq reached
export const $missionProgress = atom<
	{ phase: "upload" | "download"; seq: number; count: number } | null
>(null);

// Authoring mode: when on, a single left-click on the globe appends a waypoint
// (off by default so clicks don't fight camera pan). The MissionLayer reads this.
export const $missionEdit = atom<boolean>(false);

/** Which plan planes have been READ BACK from the vehicle this session.
 *
 *  An empty plan panel meant two different things and said neither: "the
 *  aircraft has no mission" and "nobody has asked the aircraft". On a fresh
 *  page load — or after a reconnect, when the daemon may have restarted — it is
 *  always the second, and the panel read as the first.
 *
 *  Auto-pulling on connect is the wrong fix twice over: these stores hold the
 *  operator's EDITABLE draft, so a pull would discard unsaved authoring work,
 *  and it would spend radio bandwidth on every page load and every viewer that
 *  joins. The right fix is to stop implying. A readback sets the flag; a
 *  reconnect clears it, because what the vehicle holds may have changed while
 *  nobody was listening. */
/** What the VEHICLE holds, as distinct from the draft in `$missionItems`.
 *
 *  `null` means unknown — nothing has been read back or uploaded this session.
 *
 *  These were the same thing, and conflating them is worse than it sounds.
 *  `$missionItems` is the operator's editable draft, and every add, remove or
 *  reorder runs it through `resequence`, which renumbers items 0..n-1. Mission
 *  execution state — `$missionCurrent`, `$missionReached` — arrives from PX4 as
 *  a seq into the mission the VEHICLE is flying. Apply one to the other and the
 *  globe highlights whichever draft item now happens to carry that number: the
 *  operator watches the aircraft fly toward a point it is not flying toward.
 *
 *  Keeping what the vehicle holds makes the divergence computable instead of
 *  invisible, so the UI can stop asserting rather than assert something wrong. */
export const $vehicleMission = atom<MissionItem[] | null>(null);

/** Record what the vehicle holds: a readback, or an upload that was accepted. */
export function setVehicleMission(items: MissionItem[] | null) {
	$vehicleMission.set(items === null ? null : items.map((it) => ({ ...it })));
}

/** Does the draft still describe what the vehicle is flying?
 *
 *  `false` whenever that cannot be established, including when nothing has been
 *  read back — an unverified match is not a match, and this gates whether
 *  execution state may be drawn on the draft at all. Compared on the fields
 *  that decide where the aircraft goes; a differing accept-radius is not worth
 *  disclaiming the whole plan over. */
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
		// A command has no place: a draft item converted from a waypoint still
		// carries the old lat/lon, which gs does not send and PX4 does not hold.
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

/** Are two plans the same in every field, params included? Stricter than
 *  `missionMatchesVehicle`: this decides whether a draft holds unsaved edits. */
export function sameMission(a: MissionItem[], b: MissionItem[]): boolean {
	return a.length === b.length && missionMatchesVehicle(a, b)
		&& a.every((it, i) => sameParams(it, b[i])
			&& (!kindHasPosition(it.kind) || Math.abs((it.alt ?? 0) - (b[i].alt ?? 0)) < 1e-3));
}

/** gs read the vehicle's mission on its own account (`vehicle_mission`).
 *
 *  It is recorded as what the vehicle holds. The DRAFT follows it only when the
 *  operator has nothing to lose: the draft is empty, or it is still exactly the
 *  plan the vehicle held before. Anything else is unsaved work and stays; the
 *  panel and the dock then say the vehicle holds a different plan. Returns
 *  whether the draft was replaced. */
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

// Which kinds carry a position (lat/lon). rtl is positionless; the others are
// placed on the globe. Used by the authoring layer and the table alike.
//
// A whitelist, not "everything but rtl". A plan read back from the vehicle can
// hold commands this console has no kind for (gs reports them as `cmd_<n>`, e.g.
// cmd_178 for the DO_CHANGE_SPEED of a speed sweep), and those carry x = y = 0
// on the wire: treated as positioned, each one drew a marker at 0 N 0 E and bent
// the route through it.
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

/** A change_speed in words: "airspeed 12 m/s". Empty for any other kind, and
 *  "speed not set" while the item has no usable speed. */
export function speedSummary(it: MissionItem | undefined): string {
	if (!it || it.kind !== "change_speed") return "";
	const v = it.params?.speed;
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return "speed not set";
	const what = it.params?.speedType === SPEED_TYPE_GROUNDSPEED ? "groundspeed" : "airspeed";
	return `${what} ${+v.toFixed(1)} m/s`;
}

/** The speed change that takes effect as the aircraft sets off for item `seq`:
 *  the last change_speed among the commands directly before it. A command has
 *  no place on the globe, so it is written on the item that follows it. */
export function speedNote(items: MissionItem[], seq: number): string {
	const i = items.findIndex((it) => it.seq === seq);
	for (let j = i - 1; j >= 0 && !kindHasPosition(items[j].kind); j--) {
		if (items[j].kind === "change_speed") return speedSummary(items[j]);
	}
	return "";
}

/** Why the draft cannot be uploaded as it stands, or null. gs refuses these
 *  too; saying so here names the row before the round trip. */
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

/** How many EARLIER positioned items sit at the same place as item `seq`
 *  (within about a metre). 0 for the first there, so its label does not move. */
export function stackIndex(items: MissionItem[], seq: number): number {
	const me = items.find((it) => it.seq === seq);
	if (!me || me.lat === undefined || me.lon === undefined) return 0;
	return items.filter((it) => it.seq < seq && kindHasPosition(it.kind)
		&& it.lat !== undefined && it.lon !== undefined
		&& Math.abs(it.lat - me.lat!) < 1e-5 && Math.abs(it.lon - me.lon!) < 1e-5).length;
}

/** A loiter's orbit in words, for the globe label: "r 75 m CCW · 3 turns".
 *  Empty for anything that is not a loiter. A negative radius is PX4's
 *  counter-clockwise; clockwise is the default and is not spelled out. */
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

// Resequence 0..n-1 after any structural edit so seq always matches list order —
// gs/PX4 expect contiguous ascending seqs.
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

/** Append a speed change (DO_CHANGE_SPEED): a command, not a place. It applies
 *  from where it sits in the list, so it is moved with the row arrows. */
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

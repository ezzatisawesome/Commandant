"use client";

import { useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import {
	$missionItems,
	$missionCurrent,
	$missionProgress,
	$missionEdit,
	kindHasPosition,
	isKnownKind,
	removeItem,
	reorderItem,
	updateItem,
	clearMission,
	setMissionItems,
	addSpeedChange,
	adoptVehicleMission,
	missionItemProblem,
	speedNote,
	SPEED_TYPE_AIRSPEED,
	SPEED_TYPE_GROUNDSPEED,
} from "@/mission/mission.store";
import { $fenceItems, $rallyItems,
	setFenceItems, setPlacingTarget, setRallyItems,
} from "@/geo/geo.store";
import { $aircraftStore } from "@/link/aircraft.store";
import { homeAltM } from "@/scene/altFrames";
import { fromPlan, planFilename, plannedHome, toPlan } from "@/mission/planFile";
import { $planRead, $vehicleMission, missionMatchesVehicle } from "@/mission/mission.store";
import { $linkState, $commander } from "@/link/link.store";
import { telemetryClient } from "@/link/telemetry";
import { Button } from "@/shell/button";
import { radiusParamKey } from "@/mission/grabbers";
import { $params } from "@/params/params.store";
import { TKO_LAND_REQ_PARAM, blockersForSeq, lookupFrom, missionBlockers } from "@/mission/missionCheck";
import { MissionReadiness, RowFlag } from "@/mission/MissionReadiness";
import type { MissionKind } from "@/types/app";

// loiter_turns is not offered: PX4 v1.16 refuses it on upload. A plan that already holds one still shows it (kindsFor).
const KINDS: MissionKind[] = [
	"takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_to_alt",
	"change_speed", "rtl", "land",
];
const kindsFor = (kind: MissionKind): MissionKind[] => (KINDS.includes(kind) ? KINDS : [...KINDS, kind]);

/** The speed a new change_speed starts at: FW_AIRSPD_TRIM once read, else 0 (unset), which the panel flags and refuses to upload. */
export function defaultChangeSpeed(param: (name: string) => number | undefined): number {
	const trim = param("FW_AIRSPD_TRIM");
	return typeof trim === "number" && Number.isFinite(trim) && trim > 0 ? +trim.toFixed(1) : 0;
}

// The extra params each kind shows in the table: the radius the globe's grabber edits, and a timed or counted loiter's hold.
function radiusParam(kind: MissionKind): { key: string; label: string } | null {
	const key = radiusParamKey(kind);
	if (!key) return null;
	return {
		key,
		label: key === "radius"
			? "Orbit radius, m. Negative is counter-clockwise."
			: "Accept radius, m: how close counts as reaching this waypoint.",
	};
}
function holdParam(kind: MissionKind): { key: string; label: string } | null {
	if (kind === "loiter_time") return { key: "seconds", label: "Seconds to hold" };
	if (kind === "loiter_turns") return { key: "turns", label: "Turns to fly" };
	return null;
}

/** Why Upload cannot be attempted right now (naming what the operator must change), or null when it can. */
export function uploadBlockedReason(
	opts: { live: boolean; commander: boolean | null; count: number; unknownKinds?: string[];
		itemProblem?: string | null },
): string | null {
	if (opts.count === 0) return "nothing to upload — add waypoints first";
	// An item gs would refuse (a speed change with no speed): name the row.
	if (opts.itemProblem) return opts.itemProblem;
	// gs refuses a kind it cannot pack; dropping the item instead would upload a different mission.
	if (opts.unknownKinds?.length) {
		return `this plan holds ${[...new Set(opts.unknownKinds)].join(", ")}, which this console cannot `
			+ "author — delete those rows to upload from here, or upload the plan with the tool that made it";
	}
	if (!opts.live) return "no link to the vehicle";
	// null = an older gs that never answered the claim: treat it optimistically and let the ack decide.
	if (opts.commander === false) return "another console holds command";
	return null;
}

/** Why "set current" cannot be sent, or null. PX4 reads the seq as an index into ITS mission, so on a diverged draft it would jump to a different item. */
export function setCurrentBlockedReason(
	opts: { live: boolean; vehicleKnown: boolean; matches: boolean },
): string | null {
	if (!opts.live) return "no link to the vehicle";
	if (!opts.vehicleKnown) return "the vehicle's plan is not known — Download first, so this row is known to be its item";
	if (!opts.matches) return "the draft differs from the vehicle's plan — Upload or Download first, or this would jump to a different item";
	return null;
}

// Mission planner: author a route, upload it to PX4 (gs runs the handshake), read the active one back and watch execution. The dock owns opening and closing.
export default function MissionPanel() {
	const items = useStore($missionItems);
	const current = useStore($missionCurrent);
	const progress = useStore($missionProgress);
	const edit = useStore($missionEdit);
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const live = linkState === "alive";

	const params = useStore($params);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);

	const blocked = uploadBlockedReason({
		live, commander, count: items.length,
		unknownKinds: items.filter((it) => !isKnownKind(it.kind)).map((it) => it.kind),
		itemProblem: missionItemProblem(items),
	});
	// Will PX4 fly this once uploaded? It validates at the mode change, not the upload, so check here and return structured findings.
	const planRead = useStore($planRead);
	const vehicleMission = useStore($vehicleMission);
	// Does the draft still describe what the aircraft is flying?
	const matches = missionMatchesVehicle(items, vehicleMission);
	const jumpBlocked = setCurrentBlockedReason({ live, vehicleKnown: vehicleMission !== null, matches });
	const fence = useStore($fenceItems);
	const blockers = missionBlockers(items, lookupFrom(params), fence);
	// Whether the takeoff/landing rule could be checked at all: unread is not "no rule", so the chip must not say "ready".
	const ruleKnown = lookupFrom(params)(TKO_LAND_REQ_PARAM) !== undefined;

	// .plan files (PX4 / QGroundControl's mission format), see mission/planFile.ts.
	const planRef = useRef<HTMLInputElement>(null);
	const rally = useStore($rallyItems);
	function savePlan() {
		const f = $aircraftStore.get();
		const home = plannedHome(f ? { lat: f.lat, lon: f.lon, homeAltM: homeAltM(f), relativeAlt: f.relativeAlt } : null, items);
		const q = toPlan({ mission: items, fence, rally }, home);
		const blob = new Blob([JSON.stringify(q, null, 4)], { type: "application/json" });
		const a = document.createElement("a");
		a.href = URL.createObjectURL(blob);
		a.download = planFilename();
		a.click();
		URL.revokeObjectURL(a.href);
	}
	async function openPlan(e: React.ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";                         // so the same file can be re-picked
		if (!file) return;
		const r = fromPlan(await file.text());
		if ("error" in r) {
			setStatus({ ok: false, text: `${file.name}: ${r.error}` });
			return;
		}
		setMissionItems(r.plan.mission);
		setFenceItems(r.plan.fence);
		setRallyItems(r.plan.rally);
		setStatus({ ok: true, text: `opened ${file.name}: ${r.plan.mission.length} items` +
			(r.plan.fence.length ? `, ${r.plan.fence.length} fence` : "") +
			(r.plan.rally.length ? `, ${r.plan.rally.length} rally` : "") + " (not uploaded)" });
	}

	async function upload() {
		setBusy(true);
		setStatus(null);
		try {
			const ack = await telemetryClient.pushMission(items);
			setStatus({ ok: ack.ok, text: ack.text || (ack.ok ? "uploaded" : "rejected") });
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		} finally {
			setBusy(false);
		}
	}

	// Ask gs for authority again: it holds command for the first claimer until that socket drops, which locks out a second tab or a raced reload.
	async function takeCommand() {
		setStatus(null);
		try {
			const ok = await telemetryClient.takeCommand();
			setStatus({ ok, text: ok ? "command taken" : "another console still holds command" });
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		}
	}

	return (
		<div className="flex max-h-[70vh] w-[30rem] max-w-[calc(100vw-5rem)] flex-col">
			<div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
				<span className="text-xs font-semibold text-white">
					Mission{items.length ? ` (${items.length})` : ""}
				</span>
				<div className="flex items-center gap-2">
					<Button size="sm" variant={edit ? "default" : "outline"}
						onClick={() => setPlacingTarget(edit ? null : "mission")} className="h-6 px-2 text-[10px]"
						title="Click the globe to add waypoints; drag ▲ to set altitude and the ring to set radius">
						{edit ? "Editing map" : "Edit map"}
					</Button>
					<Button size="sm" variant="outline" onClick={() => planRef.current?.click()}
						className="h-6 px-2 text-[10px]" title="Open a PX4 / QGroundControl .plan file into the draft">
						Open
					</Button>
					<Button size="sm" variant="outline" disabled={items.length === 0} onClick={savePlan}
						className="h-6 px-2 text-[10px]" title="Save the draft (mission, fence, rally) as a PX4 / QGroundControl .plan">
						Save
					</Button>
					<input ref={planRef} type="file" accept=".plan,application/json" className="hidden" onChange={openPlan} />
					<Button size="sm" variant="outline" disabled={!live || busy}
						onClick={() => telemetryClient.pullMission()} className="h-6 px-2 text-[10px]">
						Download
					</Button>
					<Button size="sm" variant="outline" disabled={blocked !== null || busy}
						onClick={upload} className="h-6 px-2 text-[10px]"
						title={blocked ?? "Upload this plan to the vehicle"}>
						{busy ? "Uploading…" : "Upload"}
					</Button>
				</div>
			</div>

			{/* Why Upload is greyed out, and what to do about it. */}
			{blocked ? (
				<div className="flex items-center justify-between gap-2 pt-2 text-[10px] text-amber-300/80">
					<span>{blocked}</span>
					{commander === false ? (
						<Button size="sm" variant="outline" onClick={takeCommand}
							className="h-5 shrink-0 px-2 text-[9px]"
							title="Ask gs to hand command authority to this console">
							Take command
						</Button>
					) : null}
				</div>
			) : null}

			{/* Readiness in two words; detail is in the tooltip, the row flag and the globe. */}
			<MissionReadiness blockers={blockers} count={items.length} ruleKnown={ruleKnown} />

			{/* Upload/download progress. */}
			{progress ? (
				<div className="pt-2">
					<div className="h-1 w-full overflow-hidden rounded bg-white/10">
						<div className="h-full bg-sky-400"
							style={{ width: `${Math.round(((progress.seq + 1) / Math.max(progress.count, 1)) * 100)}%` }} />
					</div>
					<div className="mt-0.5 text-[9px] text-white/40">
						{progress.phase} {progress.seq + 1}/{progress.count}
					</div>
				</div>
			) : null}

			{status ? (
				<div className={`pt-2 text-[10px] ${status.ok ? "text-emerald-400" : "text-red-400"}`}>
					{status.ok ? "✓" : "✗"} {status.text}
				</div>
			) : null}

			{edit ? (
				<div className="pt-2 text-[9px] leading-relaxed text-white/40">
					Click the globe to add a waypoint. Drag the marker to move it, the
					▲ above it to set altitude, and the ring to set its radius.
				</div>
			) : null}

			<div className="mt-2 overflow-auto font-mono text-[11px]">
				{/* A diverged draft is not what the aircraft will fly, so its execution highlight is dropped. */}
				{/* The vehicle's plan is UNKNOWN (nothing read back or uploaded this session): say the draft may not be what it holds. */}
				{items.length > 0 && vehicleMission === null ? (
					<div className="px-1 pb-1 text-[10px] text-white/45">
						▲ the vehicle&apos;s plan is not known — this is your draft. Download to
						see what it is flying, or Upload to make them the same.
					</div>
				) : null}
				{items.length > 0 && vehicleMission !== null && !matches ? (
					<div className="flex items-start justify-between gap-2 px-1 pb-1 text-[10px] text-amber-300">
						<span>
							▲ the vehicle holds a different plan ({vehicleMission.length} item{vehicleMission.length === 1 ? "" : "s"}) —
							the globe is showing your draft, not what it is flying. Upload to
							make them the same.
						</span>
						<Button size="sm" variant="outline" onClick={() => adoptVehicleMission()}
							className="h-5 shrink-0 px-2 text-[9px]"
							title="Replace this draft with the plan the vehicle holds. Your draft is discarded; Save it first to keep it.">
							Show vehicle&apos;s
						</Button>
					</div>
				) : null}
				{items.length === 0 ? (
					<div className="py-4 text-center text-white/30">
						{planRead.mission
							? "no mission on the vehicle — turn on “Edit map” and click the globe"
							: "not read from the vehicle yet — Download to see what it is flying, or turn on “Edit map” to author one"}
					</div>
				) : (<>
					{/* Header row: unlabelled numeric columns are a guessing game. */}
					<div className="flex items-center gap-1 border-b border-white/10 pb-1 text-[9px] uppercase tracking-wide text-white/40">
						<span className="w-4" title="Sequence — the order PX4 flies them">#</span>
						<span className="w-[7.5rem]">Type</span>
						<span className="w-14 text-right"
						title="Altitude in metres ABOVE HOME — the frame mission items upload in (GLOBAL_RELATIVE_ALT_INT), not height above sea level. The HUD's altitude tape reads MSL, so the two differ by home's elevation.">
						Alt ▲home
					</span>
						<span className="w-14 text-right" title="Orbit radius of a loiter (negative = counter-clockwise), or a waypoint's accept radius, metres">Radius</span>
						<span className="w-12 text-right" title="How long a loiter holds: seconds for loiter_time, turns for loiter_turns">Hold</span>
						<span className="flex-1" />
						<span className="w-3" title="Warnings about this item" />
						<span className="w-[5.5rem] text-right">Actions</span>
					</div>
					{items.map((it) => {
						const known = isKnownKind(it.kind);
						const radius = known ? radiusParam(it.kind) : null;
						const hold = known ? holdParam(it.kind) : null;
						// Execution state indexes the VEHICLE's mission, so it is drawn only on a matching draft.
						const isCurrent = matches && current === it.seq;
						return (
							<div key={it.seq}
								className={`flex items-center gap-1 border-b border-white/5 py-1 ${isCurrent ? "bg-yellow-400/10" : ""}`}>
								<span className="w-4 text-white/40">{it.seq}</span>
								{!known ? (
									// A command this console has no kind for, shown as text: inside the <select> it matched no option and displayed "takeoff".
									<span className="h-6 w-[7.5rem] truncate px-1 leading-6 text-white/60"
										title={`MAV_CMD ${String(it.kind).replace("cmd_", "")}: read from the vehicle, not editable here`}>
										{it.kind}
									</span>
								) : (
								<select
									value={it.kind}
									onChange={(e) => {
										const kind = e.target.value as MissionKind;
										if (kind === "change_speed") {
											// A command, not a place: none of the waypoint's numbers carry over.
											updateItem(it.seq, { kind, params: {
												speedType: SPEED_TYPE_AIRSPEED,
												speed: defaultChangeSpeed(lookupFrom(params)),
											} });
											return;
										}
										if (it.kind === "change_speed") {
											updateItem(it.seq, { kind, params: {} });
											return;
										}
										// A landing belongs at ground level: inheriting the waypoint's cruise altitude put a "landing" 50 m up and PX4 rejected the approach as too steep.
										updateItem(it.seq, kind === "land" && (it.alt ?? 0) > 0
											? { kind, alt: 0 }
											: { kind });
									}}
									className="h-6 w-[7.5rem] rounded border border-white/15 bg-transparent px-1 text-white"
								>
									{kindsFor(it.kind).map((k) => <option key={k} value={k} className="bg-black">{k}</option>)}
								</select>
								)}
								{it.kind === "change_speed" ? (
									// Speed and its type, in the space the three position columns take.
									<span className="flex w-[10.5rem] items-center gap-1">
										<input
											type="number" min={0} step={0.5}
											aria-label={`item ${it.seq} speed, m/s`}
											value={it.params?.speed ?? 0}
											onChange={(e) => updateItem(it.seq, { params: { ...it.params, speed: Number(e.target.value) } })}
											className={`h-6 w-14 rounded border bg-transparent px-1 text-right text-white ${
												(it.params?.speed ?? 0) > 0 ? "border-white/15" : "border-amber-400"}`}
											title="Speed to hold from this item on, m/s"
										/>
										<span className="text-[9px] text-white/40">m/s</span>
										<select
											aria-label={`item ${it.seq} speed type`}
											value={it.params?.speedType === SPEED_TYPE_GROUNDSPEED ? SPEED_TYPE_GROUNDSPEED : SPEED_TYPE_AIRSPEED}
											onChange={(e) => updateItem(it.seq, { params: { ...it.params, speedType: Number(e.target.value) } })}
											className="h-6 min-w-0 flex-1 rounded border border-white/15 bg-transparent px-1 text-white"
											title="What the speed is: airspeed (what the wing feels) or groundspeed"
										>
											<option value={SPEED_TYPE_AIRSPEED} className="bg-black">airspeed</option>
											<option value={SPEED_TYPE_GROUNDSPEED} className="bg-black">groundspeed</option>
										</select>
									</span>
								) : null}
								{it.kind === "change_speed" ? null : kindHasPosition(it.kind) ? (
									<input
										type="number"
										value={it.alt ?? 0}
										onChange={(e) => updateItem(it.seq, { alt: Number(e.target.value) })}
										className="h-6 w-14 rounded border border-white/15 bg-transparent px-1 text-right text-white"
										title="Altitude in metres above HOME (the upload frame) — or drag the ▲ handle on the globe"
									/>
								) : <span className="w-14" />}
								{it.kind === "change_speed" ? null : radius ? (
									<input
										type="number"
										value={it.params?.[radius.key] ?? 0}
										onChange={(e) => updateItem(it.seq, { params: { ...it.params, [radius.key]: Number(e.target.value) } })}
										className="h-6 w-14 rounded border border-white/15 bg-transparent px-1 text-right text-white"
										title={radius.label}
									/>
								) : <span className="w-14" />}
								{it.kind === "change_speed" ? null : hold ? (
									<input
										type="number"
										value={it.params?.[hold.key] ?? 0}
										onChange={(e) => updateItem(it.seq, { params: { ...it.params, [hold.key]: Number(e.target.value) } })}
										className="h-6 w-12 rounded border border-white/15 bg-transparent px-1 text-right text-white"
										title={hold.label}
									/>
								) : <span className="w-12" />}
								{/* The speed this item is flown TO at, set by the change_speed above it. */}
								<span className="min-w-0 flex-1 truncate pl-1 text-[9px] text-sky-300/80"
									title={speedNote(items, it.seq) ? `flown to at ${speedNote(items, it.seq)}` : undefined}>
									{kindHasPosition(it.kind) ? speedNote(items, it.seq).replace("airspeed", "IAS").replace("groundspeed", "GS") : ""}
								</span>
								{/* The flag puts the problem ON the item it points at. */}
								<RowFlag blockers={blockersForSeq(blockers, it.seq)} />
								<button onClick={() => reorderItem(it.seq, -1)} className="px-1 text-white/50 hover:text-white" title="up">↑</button>
								<button onClick={() => reorderItem(it.seq, 1)} className="px-1 text-white/50 hover:text-white" title="down">↓</button>
								<button onClick={() => { if (jumpBlocked === null) void telemetryClient.setCurrentMissionItem(it.seq); }}
									disabled={jumpBlocked !== null} className="px-1 text-white/50 hover:text-white disabled:opacity-30"
									title={jumpBlocked ?? `make item ${it.seq} the one the vehicle flies next`}>◎</button>
								<button onClick={() => removeItem(it.seq)} className="px-1 text-red-400/70 hover:text-red-400" title="delete">✕</button>
							</div>
						);
					})}
				</>)}
			</div>

			{items.length > 0 ? (
				<div className="flex items-center justify-between border-t border-white/10 pt-1.5">
					<span className="text-[9px] text-white/40">
						{current === null ? "not flying this plan"
							: matches ? `flying item ${current} of ${items.length - 1}`
							: `vehicle is on its item ${current} (not this draft's)`}
					</span>
					<span className="flex items-center gap-1">
						<Button size="sm" variant="ghost"
							onClick={() => addSpeedChange(defaultChangeSpeed(lookupFrom(params)))}
							className="h-6 px-2 text-[10px] text-white/70"
							title="Add a speed change (DO_CHANGE_SPEED) at the end; move it with the row arrows to the item it should take effect before">
							+ Speed change
						</Button>
						<Button size="sm" variant="ghost" onClick={() => clearMission()} className="h-6 px-2 text-[10px] text-white/50">
							Clear
						</Button>
					</span>
				</div>
			) : null}
		</div>
	);
}

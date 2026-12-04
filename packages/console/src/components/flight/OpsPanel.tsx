"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import {
	$opsDraft, $opsShared, $opsShown, $opsInSync, $opsEdit, $opsPlacing, $eyeStation, $showSightLines,
	$practice, $practiceMode, $terrain,
	setPlanFields, updateStation, removeStation, setFaults, faultName,
} from "@/stores/ops.store";
import { setPlacingTarget } from "@/stores/geo.store";
import { $missionItems } from "@/stores/mission.store";
import { $aircraftStore, $hudFrame } from "@/stores/aircraft.store";
import { $modelMeta } from "@/stores/modelMeta.store";
import { $params } from "@/stores/params.store";
import { $commander } from "@/stores/link.store";
import { telemetryClient, type PracticeRequest } from "@/services/telemetry";
import { homeAltM } from "@/lib/altFrames";
import {
	DEFAULT_SPAN_M, FAULT_KINDS, ROLES, debriefMarkdown, fromOpsFile, missionPath, opsFilename, planProblem,
	sizeWords, stationReport, tPlus, toOpsFile,
	type FaultEvent, type FaultKind, type PlannedFault, type Role, type Station,
} from "@/lib/ops";
import { SCRIPT_KINDS, SLASH_COMMANDS, formatScript, parseScript } from "@/lib/faultScript";
import { runCommand } from "@/services/faultInject";
import { IS_VIEW } from "@/lib/envs";
import { Button } from "@/components/ui/button";
import { PanelTabs } from "@/components/flight/PanelTabs";
import FaultTimeline from "@/components/flight/FaultTimeline";

// Plan the day and rehearse it. Two tabs:
//
//   Crew     where everyone stands, checked against the mission: how far each
//            pilot and observer has to see, the smallest the aircraft gets,
//            and which legs go past the VLOS limit or behind a hill. "Look"
//            stands the camera where that person will stand.
//   Run      the session: a timeline of what is due when, the fault script
//            (loaded from a file, or edited here), breaking something live,
//            and the debrief.
//
// The draft is this console's; Share makes it the plan gs holds and hands to
// every console. The read-only view sees only the shared plan.

const input = "h-6 rounded border border-white/15 bg-transparent px-1 text-white";
const small = "h-5 px-2 text-[9px]";

export default function OpsPanel() {
	return (
		<div className="flex w-[32rem] max-w-[calc(100vw-5rem)] flex-col text-white">
			<PlanHeader />
			<PanelTabs tabs={[
				{ key: "crew", label: "Crew", content: <CrewTab /> },
				{ key: "run", label: "Run", content: <RunTab /> },
			]} />
		</div>
	);
}

// --- the plan as a whole ----------------------------------------------------------

function PlanHeader() {
	const plan = useStore($opsShown);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const problem = planProblem(plan);

	function save() {
		const blob = new Blob([toOpsFile(plan)], { type: "application/json" });
		const a = document.createElement("a");
		a.href = URL.createObjectURL(blob);
		a.download = opsFilename(new Date(), plan.name);
		a.click();
		URL.revokeObjectURL(a.href);
	}
	async function open(e: React.ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		const r = fromOpsFile(await file.text());
		if ("error" in r) {
			setStatus({ ok: false, text: `${file.name}: ${r.error}` });
			return;
		}
		$opsDraft.set(r.plan);
		setStatus(null);
	}

	// One line: the name, and the plan as a file. Sharing with gs and the
	// other consoles happens on its own (ops.store autoShare).
	return (
		<div className="mb-2 flex flex-col gap-1 border-b border-white/10 pb-2 text-[11px]">
			<div className="flex items-center gap-1">
				<input value={plan.name} placeholder="Untitled operation" disabled={IS_VIEW}
					onChange={(e) => setPlanFields({ name: e.target.value })}
					className="h-6 flex-1 rounded bg-transparent px-1 text-xs font-semibold text-white placeholder:text-white/35 hover:bg-white/5 focus:bg-white/5 focus:outline-none" />
				{!IS_VIEW ? (
					<>
						<button onClick={() => fileRef.current?.click()} className="px-1 text-[10px] text-white/50 hover:text-white">Open</button>
						<button onClick={save} className="px-1 text-[10px] text-white/50 hover:text-white">Save</button>
						<input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={open} />
					</>
				) : null}
			</div>
			{problem && !IS_VIEW ? <div className="text-amber-300">▲ {problem}</div> : null}
			{status ? <div className="text-red-400">✗ {status.text}</div> : null}
		</div>
	);
}

// --- crew ---------------------------------------------------------------------------

function CrewTab() {
	const plan = useStore($opsShown);
	const edit = useStore($opsEdit);
	const placing = useStore($opsPlacing);
	const sight = useStore($showSightLines);
	const mission = useStore($missionItems);
	const meta = useStore($modelMeta);
	const terrain = useStore($terrain);
	const [nonce, setNonce] = useState(0);

	// Each station against the planned flight. Heights need home's elevation:
	// from the vehicle when it has reported one, else the ground under the
	// first item, which is where a plan's home almost always is.
	const span = meta?.loads?.half_span_m ? meta.loads.half_span_m * 2 : DEFAULT_SPAN_M;
	const reports = useMemo(() => {
		if (!terrain || mission.length === 0) return null;
		const f = $aircraftStore.get();
		const first = mission.find((it) => Number.isFinite(it.lat) && Number.isFinite(it.lon));
		const home = homeAltM(f) ?? (first ? terrain(first.lat!, first.lon!) : undefined);
		if (home === undefined || home === null) return null;
		const path = missionPath(mission, home);
		const out = new Map<string, ReturnType<typeof stationReport> & { groundKnown: boolean }>();
		for (const s of plan.stations) {
			const g = terrain(s.lat, s.lon);
			out.set(s.id, { ...stationReport(s, g ?? home, path, plan.vlosM, span, terrain), groundKnown: g !== undefined });
		}
		return out;
		// `nonce`: re-check once more terrain has streamed in.
	}, [plan, mission, terrain, span, nonce]); // eslint-disable-line react-hooks/exhaustive-deps

	return (
		<div className="flex flex-col gap-2 text-[11px]">
			{!IS_VIEW ? (
				// One way to say who someone is: pick the role, then click where
				// they stand. Each click places one; the role is fixed from then on
				// (remove and re-add to change it).
				<div className="flex flex-wrap items-center gap-1">
					<span className="text-white/40">Add</span>
					{(Object.keys(ROLES) as Role[]).map((r) => {
						const on = edit && placing.mode === "new" && placing.role === r;
						return (
							<Button key={r} size="sm" variant={on ? "default" : "outline"}
								onClick={() => {
									if (on) { setPlacingTarget(null); return; }
									$opsPlacing.set({ mode: "new", role: r });
									setPlacingTarget("ops");
								}}
								className="h-6 px-2 text-[10px]" style={{ color: on ? undefined : ROLES[r].color }}
								title={`${ROLES[r].label}: then click the ground where they will stand`}>
								+ {ROLES[r].short}
							</Button>
						);
					})}
				</div>
			) : null}
			{edit ? (
				<div className="text-fuchsia-300">
					{placing.mode === "move"
						? `click where ${plan.stations.find((s) => s.id === placing.id)?.name ?? "it"} goes`
						: `click the ground where the ${ROLES[placing.role].label.toLowerCase()} will stand`}
					<button onClick={() => setPlacingTarget(null)} className="ml-2 text-white/50 underline hover:text-white">cancel</button>
				</div>
			) : null}

			{plan.stations.length === 0 ? (
				<div className="py-3 text-center text-white/30">
					{IS_VIEW ? "no stations in the shared plan" : "no one placed yet. Place on map, then click the ground where each person will stand"}
				</div>
			) : plan.stations.map((s) => (
				<StationRow key={s.id} s={s} vlosM={plan.vlosM} report={reports?.get(s.id) ?? null} />
			))}

			<div className="flex items-center gap-3 border-t border-white/10 pt-2 text-white/50">
				<label className="flex items-center gap-1" title="How far a pilot or observer may let the aircraft go">
					VLOS limit
					<input type="number" value={plan.vlosM} min={50} max={10000} step={50} disabled={IS_VIEW}
						onChange={(e) => setPlanFields({ vlosM: Number(e.target.value) })}
						className={`${input} w-16 text-right`} />
					m
				</label>
				<label className="flex items-center gap-1.5" title="Dashed line from each pilot and observer to the aircraft: white in sight, amber past the VLOS limit, red behind terrain">
					<input type="checkbox" checked={sight} onChange={(e) => $showSightLines.set(e.target.checked)} />
					Sight lines
				</label>
				<span className="flex-1" />
				{mission.length === 0 ? <span>add a mission to check sight lines against it</span>
					: !reports ? <span>waiting for terrain</span> : (
						<Button size="sm" variant="ghost" onClick={() => setNonce((n) => n + 1)} className={`${small} text-white/50`}
							title="Terrain streams in as the globe draws it; check again once it has">Re-check</Button>
					)}
			</div>
		</div>
	);
}

function StationRow({ s, vlosM, report }: {
	s: Station; vlosM: number;
	report: (ReturnType<typeof stationReport> & { groundKnown: boolean }) | null;
}) {
	const role = ROLES[s.role];
	const eye = useStore($eyeStation);
	const looking = eye === s.id;
	const placing = useStore($opsPlacing);
	const moving = useStore($opsEdit) && placing.mode === "move" && placing.id === s.id;
	const issues: string[] = [];
	if (report && role.holdsVlos && report.beyondVlos.length) issues.push(`past ${vlosM} m at WP ${report.beyondVlos.join(", ")}`);
	if (report && report.blocked.length) issues.push(`behind terrain at WP ${report.blocked.join(", ")}`);
	return (
		<div className="border-b border-white/5 pb-1.5">
			<div className="flex items-center gap-1">
				<span className="w-9 shrink-0 font-mono text-[10px] font-semibold" style={{ color: role.color }} title={role.label}>
					{role.short}
				</span>
				<input value={s.name} disabled={IS_VIEW} onChange={(e) => updateStation(s.id, { name: e.target.value })}
					className={`${input} w-24`} />
				<label className="flex items-center gap-0.5 text-white/40" title="Eye height above the ground">
					<input type="number" value={s.eyeM} min={0} max={30} step={0.1} disabled={IS_VIEW}
						onChange={(e) => updateStation(s.id, { eyeM: Number(e.target.value) })}
						className={`${input} w-11 text-right`} />m
				</label>
				<span className="flex-1" />
				{!IS_VIEW ? (
					<Button size="sm" variant={moving ? "default" : "outline"} className={small}
						title="Then click the ground where they will stand instead. Or just drag them on the map"
						onClick={() => {
							if (moving) { setPlacingTarget(null); return; }
							$opsPlacing.set({ mode: "move", id: s.id });
							setPlacingTarget("ops");
						}}>
						Move
					</Button>
				) : null}
				<Button size="sm" variant={looking ? "default" : "outline"} onClick={() => $eyeStation.set(looking ? null : s.id)}
					className={small} title="See it from here: the camera stands where this person will, at eye height">
					{looking ? "Looking" : "Look"}
				</Button>
				{!IS_VIEW ? (
					<button onClick={() => removeStation(s.id)} className="px-1 text-red-400/70 hover:text-red-400" title="remove">✕</button>
				) : null}
			</div>
			{report ? (
				<div className="pl-4 pt-0.5 font-mono text-[10px] text-white/50">
					farthest {fmtM(report.maxRangeM)} · lowest {report.minElevDeg.toFixed(0)}° up · smallest {sizeWords(report.minArcmin)}
					{issues.length ? <div className="text-amber-300">▲ {issues.join("; ")}</div> : null}
					{report.unknownShare > 0.05 ? (
						<div className="text-white/35">terrain not loaded for {Math.round(report.unknownShare * 100)}% of the path</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

const fmtM = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

// --- the fault script ----------------------------------------------------------------

const SCRIPT_HELP = `# One fault per line: WHEN  WHAT  [expect MODE within 30s]  [-- note]
# WHEN:  at 2:00 (after arming) · at wp 3 · by hand`;

/** The faults as a text file: Load reads one, Save writes one, Edit opens the
 *  same text here. A script that does not read is refused whole, with the
 *  lines that are wrong, rather than half loaded. */
function ScriptBar() {
	const plan = useStore($opsShown);
	const [editing, setEditing] = useState(false);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const n = plan.faults.length;

	async function load(e: React.ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		const r = parseScript(await file.text());
		if (r.errors.length) {
			setStatus({ ok: false, text: `${file.name}: ${r.errors.slice(0, 3).map((x) => `line ${x.line}: ${x.message}`).join("; ")}` });
			return;
		}
		setFaults(r.faults);
		setStatus({ ok: true, text: `${file.name}: ${r.faults.length} fault${r.faults.length === 1 ? "" : "s"} loaded` });
	}
	function save() {
		const blob = new Blob([`${formatScript(plan.faults)}\n`], { type: "text/plain" });
		const a = document.createElement("a");
		a.href = URL.createObjectURL(blob);
		a.download = `${(plan.name || "faults").replace(/[^\w-]+/g, "-").toLowerCase()}.faults.txt`;
		a.click();
		URL.revokeObjectURL(a.href);
	}

	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center gap-1">
				<span className="text-white/60">Script</span>
				<span className="text-white/35">{n ? `${n} fault${n === 1 ? "" : "s"}` : "empty"}</span>
				<span className="flex-1" />
				{!IS_VIEW ? (
					<>
						<Button size="sm" variant="outline" className={small} onClick={() => fileRef.current?.click()}
							title="A text file, one fault per line">Load</Button>
						<input ref={fileRef} type="file" accept=".txt,.faults,text/plain" className="hidden" onChange={load} />
					</>
				) : null}
				<Button size="sm" variant="outline" className={small} disabled={n === 0} onClick={save}>Save</Button>
				<Button size="sm" variant={editing ? "default" : "outline"} className={small} onClick={() => setEditing(!editing)}>
					{editing ? "Done" : IS_VIEW ? "Show" : "Edit"}
				</Button>
			</div>
			{status ? <div className={status.ok ? "text-emerald-400" : "text-red-400"}>{status.ok ? "✓" : "✗"} {status.text}</div> : null}
			{editing ? <ScriptEditor /> : null}
		</div>
	);
}

function ScriptEditor() {
	const plan = useStore($opsShown);
	const [text, setText] = useState(() => formatScript(plan.faults));
	const [help, setHelp] = useState(plan.faults.length === 0);
	// The faults this text last wrote, so a plan changed elsewhere (Load, a
	// live fault, the commander's plan) rewrites the script, and typing does
	// not fight itself.
	const written = useRef(JSON.stringify(plan.faults));
	useEffect(() => {
		const now = JSON.stringify(plan.faults);
		if (now !== written.current) {
			written.current = now;
			setText(formatScript(plan.faults));
		}
	}, [plan.faults]);

	const parsed = useMemo(() => parseScript(text, plan.faults.map((f) => f.id)), [text]); // eslint-disable-line react-hooks/exhaustive-deps
	const onChange = (next: string) => {
		setText(next);
		const r = parseScript(next, plan.faults.map((f) => f.id));
		// Only a script that reads cleanly replaces the plan: half a line
		// typed is not a fault to throw at the crew.
		if (r.errors.length === 0) {
			written.current = JSON.stringify(r.faults);
			setFaults(r.faults);
		}
	};
	const append = (line: string) => onChange(text.trim() ? `${text.replace(/\n*$/, "")}\n${line}` : line);
	const lines = Math.max(5, text.split("\n").length + 1);

	return (
		<div className="flex flex-col gap-1">
			<textarea value={text} readOnly={IS_VIEW} spellCheck={false} rows={Math.min(lines, 14)} autoFocus={!IS_VIEW}
				onChange={(e) => onChange(e.target.value)}
				placeholder={IS_VIEW ? "no faults in the shared plan" : `${SCRIPT_HELP}\n\nat 2:00   gust 8 m/s from 270   expect RTL`}
				className={`w-full resize-y rounded border bg-black/60 px-2 py-1 font-mono text-[11px] leading-[1.5] text-white
					placeholder:text-white/25 ${parsed.errors.length ? "border-red-400/60" : "border-white/15"}`} />
			{parsed.errors.length ? (
				<div className="font-mono text-[10px] text-red-300">
					{parsed.errors.map((e) => <div key={e.line}>line {e.line}: {e.message}</div>)}
					<div className="text-white/40">not saved until every line reads; the plan still has the last good version</div>
				</div>
			) : null}
			{!IS_VIEW ? (
				<div>
					<button onClick={() => setHelp(!help)} className="text-[10px] text-white/50 hover:text-white">
						{help ? "▾" : "▸"} what you can write
					</button>
					{help ? (
						<div className="mt-1 flex flex-col gap-0.5 font-mono text-[10px]">
							<div className="whitespace-pre text-white/40">{SCRIPT_HELP}</div>
							{(Object.keys(SCRIPT_KINDS) as FaultKind[]).map((k) => (
								<button key={k} onClick={() => append(SCRIPT_KINDS[k].example)}
									className="flex gap-2 rounded px-1 text-left hover:bg-white/5" title="Add this line to the script">
									<span className="whitespace-pre text-white/80">{SCRIPT_KINDS[k].example}</span>
								</button>
							))}
							<div className="text-white/40">modes: RTL, LOITER, LAND, MISSION, POSCTL, ALTCTL, MANUAL · durations: 30s, 2min, 1:30</div>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

// --- running it ---------------------------------------------------------------------

const STATE_CLASS: Record<FaultEvent["state"], string> = {
	pending: "text-white/40", firing: "text-fuchsia-300", active: "text-fuchsia-300",
	cleared: "text-white/60", failed: "text-red-400", skipped: "text-white/30",
};

function RunTab() {
	const draft = useStore($opsShown);
	const shared = useStore($opsShared);
	const inSync = useStore($opsInSync);
	const mode = useStore($practiceMode);
	const s = useStore($practice);
	const params = useStore($params);
	const frame = useStore($hudFrame);
	const commander = useStore($commander);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const [copied, setCopied] = useState(false);

	async function ask(type: PracticeRequest, faultId?: string) {
		setStatus(null);
		try {
			const r = await telemetryClient.practice(type, faultId);
			setStatus(r);
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		}
	}

	// What will run: the plan gs holds, which is this draft once it has been
	// pushed (Start pushes it first, in case the last edit has not gone yet).
	const plan = IS_VIEW ? (shared ?? draft) : draft;
	async function start() {
		setStatus(null);
		try {
			if (!inSync) {
				const ack = await telemetryClient.pushOps(draft);
				if (!ack.ok) { setStatus(ack); return; }
			}
			setStatus(await telemetryClient.practice("practice_start"));
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		}
	}
	const routes = new Set(plan.faults.map((f) => FAULT_KINDS[f.kind].route));
	const kinds = new Set(plan.faults.map((f) => f.kind));
	const failureEn = params.SYS_FAILURE_EN?.value;
	const dll = params.NAV_DLL_ACT?.value;
	// Only what needs doing: a check that is fine says nothing.
	const warnings: string[] = [];
	if (!mode) warnings.push("gs was not started with --practice: nothing can be injected");
	if (routes.has("mav") && failureEn === 0) warnings.push("SYS_FAILURE_EN = 0: PX4 will refuse the GPS / airspeed faults");
	if (kinds.has("link_loss") && dll === 0) warnings.push("NAV_DLL_ACT = 0: PX4 does nothing when the link drops, so the crew must");
	if (routes.has("sim")) warnings.push("gust, cloud, cell and rail faults need the sim started with make dev");

	const running = !!s?.active;
	const t = running && s!.clockUpMs !== null && frame?.upMs !== undefined ? (frame.upMs - s!.clockUpMs) / 1000 : null;
	const events = new Map((s?.events ?? []).map((e) => [e.faultId, e]));
	const controls = !IS_VIEW && commander !== false;

	return (
		<div className="flex flex-col gap-2 text-[11px]">
			<div className="flex items-center gap-2">
				<span className="font-mono text-sm">{running ? (t === null ? "waiting for arm" : tPlus(t)) : "not running"}</span>
				<span className="flex-1" />
				{controls ? (running ? (
					<Button size="sm" variant="outline" onClick={() => ask("practice_stop")} className="h-6 px-2 text-[10px]"
						title="Clears every active fault">Stop session</Button>
				) : (
					<Button size="sm" variant="default" disabled={!mode || planProblem(plan) !== null} onClick={start}
						className="h-6 px-2 text-[10px]" title="Time triggers count from the next arm">Start session</Button>
				)) : null}
			</div>
			{status ? <div className={status.ok ? "text-emerald-400" : "text-red-400"}>{status.ok ? "✓" : "✗"} {status.text}</div> : null}

			<FaultTimeline faults={plan.faults} events={s?.events ?? []} nowS={t ?? 0} running={t !== null} />

			<ScriptBar />

			{controls ? (
				// One click breaks it now, at the defaults; `/` anywhere says more.
				<div className="flex flex-col gap-1 rounded border border-fuchsia-300/25 bg-fuchsia-400/5 p-1.5">
					<div className="flex items-center text-white/60">
						Break something now
						<span className="flex-1" />
						<span className="text-white/35">or press <kbd className="rounded border border-white/20 px-1 font-mono">/</kbd> anywhere</span>
					</div>
					<div className="flex flex-wrap gap-1">
						{SLASH_COMMANDS.filter((c) => c.kind).map((c) => (
							<Button key={c.name} size="sm" variant="outline" disabled={!mode}
								className="h-6 px-2 text-[10px]" title={`/${c.name} ${c.hint}`}
								onClick={async () => setStatus(await runCommand(`/${c.name}`))}>
								{c.label.replace(/:.*/, "")}
							</Button>
						))}
					</div>
				</div>
			) : null}

			{warnings.length ? (
				<div className="flex flex-col gap-0.5 text-amber-300/90">
					{warnings.map((w) => <div key={w}>▲ {w}</div>)}
				</div>
			) : null}

			{plan.faults.length ? (
				<div className="flex flex-col gap-1 border-t border-white/10 pt-1.5">
					{plan.faults.map((f) => (
						<EventRow key={f.id} f={f} e={events.get(f.id)} running={running} controls={controls}
							onFire={() => ask("fault_fire", f.id)} onClear={() => ask("fault_clear", f.id)} />
					))}
				</div>
			) : null}

			{s && s.modes.length ? (
				<div className="font-mono text-[10px] leading-relaxed text-white/45">
					{s.modes.slice(-12).map((m) => `${tPlus(m.atS)} ${m.mode}`).join(" → ")}
				</div>
			) : null}
			{s && s.events.some((e) => e.state !== "pending") ? (
				<div className="text-right">
					<Button size="sm" variant="outline" className={small} onClick={async () => {
						await navigator.clipboard.writeText(debriefMarkdown(plan, s));
						setCopied(true);
						setTimeout(() => setCopied(false), 1500);
					}}>{copied ? "Copied" : "Copy debrief"}</Button>
				</div>
			) : null}
		</div>
	);
}

function EventRow({ f, e, running, controls, onFire, onClear }: {
	f: PlannedFault; e: FaultEvent | undefined; running: boolean; controls: boolean;
	onFire: () => void; onClear: () => void;
}) {
	const state = e?.state ?? "pending";
	const when = f.trigger.at === "time" ? tPlus(f.trigger.s) : f.trigger.at === "waypoint" ? `at WP ${f.trigger.seq}` : "by hand";
	const v = e?.verdict;
	const live = state === "active" || state === "firing";
	return (
		<div className="border-b border-white/5 pb-1">
			<div className="flex items-center gap-2">
				<span className="w-20 shrink-0 font-mono text-white/50">{when}</span>
				<span className="flex-1 truncate">{faultName(f)}</span>
				<span className={`font-mono text-[10px] ${STATE_CLASS[state]}`}>
					{state}{e?.firedAtS !== undefined && e.firedAtS !== null && state !== "pending" ? ` ${tPlus(e.firedAtS)}` : ""}
				</span>
				{controls && running ? (live ? (
					<Button size="sm" variant="outline" onClick={onClear} className={small}>Clear</Button>
				) : (
					<Button size="sm" variant="outline" onClick={onFire} className={small}
						title="Inject it now, whatever its trigger">Fire</Button>
				)) : null}
			</div>
			<div className="pl-[5.5rem] text-[10px]">
				{v ? (
					<div className={v.state === "pass" ? "text-emerald-400" : v.state === "fail" ? "text-red-400" : "text-white/50"}>
						{v.state === "pass" ? `✓ ${v.mode} in ${v.responseS}s`
							: v.state === "fail" ? `✗ wanted ${v.mode}: ${v.text ?? ""}` : `watching for ${v.mode} within ${v.withinS}s`}
					</div>
				) : f.expect ? <div className="text-white/35">expects {f.expect.mode} within {f.expect.withinS}s</div> : null}
				{e?.fireText && state === "failed" ? <div className="text-red-400/80">{e.fireText}</div> : null}
				{f.note ? <div className="text-white/40">{f.note}</div> : null}
			</div>
		</div>
	);
}

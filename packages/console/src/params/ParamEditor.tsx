"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { $gsReachable } from "@/link/link.store";

import {
	$params, $paramProgress, $paramError, $paramsStale, upsertParam,
} from "@/params/params.store";
import { $linkState } from "@/link/link.store";
import {
	diffSnapshot, makeSnapshot, parseSnapshot, snapshotFilename,
	type ParamDiff,
} from "@/params/paramSnapshot";
import { telemetryClient } from "@/link/telemetry";
import { loadParamMeta, lookupMeta, parseParamInput, validateParam, type ParamMeta } from "@/params/paramMeta";
import { Button } from "@/shell/button";
import { $aircraftParams } from "@/params/aircraftParams.store";

const EPS = 1e-6;
const ROW_CAP = 400; // cap rendered rows; search narrows beyond this

// PX4 parameter editor: the live param table, with edits sent as param_set and confirmed by param_ack.
export default function ParamEditor() {
	const params = useStore($params);
	const progress = useStore($paramProgress);
	const paramError = useStore($paramError);
	const paramsStale = useStore($paramsStale);
	const fileRef = useRef<HTMLInputElement>(null);
	const [snapDiff, setSnapDiff] = useState<
		{ label: string; takenAt: string; diffs: ParamDiff[] } | null>(null);
	const [snapError, setSnapError] = useState<string | null>(null);
	const [defaultsNote, setDefaultsNote] = useState<string | null>(null);

	function saveSnapshot() {
		const snap = makeSnapshot($params.get(), { label: "" });
		const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = snapshotFilename(snap);
		a.click();
		URL.revokeObjectURL(url);
	}

	async function onSnapshotFile(e: React.ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";                     // so the same file can be re-picked
		if (!file) return;
		setSnapError(null);
		setSnapDiff(null);
		const parsed = parseSnapshot(await file.text());
		if ("error" in parsed) {
			setSnapError(parsed.error);
			return;
		}
		setSnapDiff({
			label: parsed.snapshot.label,
			takenAt: parsed.snapshot.takenAt,
			diffs: diffSnapshot(parsed.snapshot, $params.get()),
		});
	}
	const linkState = useStore($linkState);
	const live = linkState === "alive";

	const [query, setQuery] = useState("");
	const [edits, setEdits] = useState<Record<string, string>>({});
	const [rowStatus, setRowStatus] = useState<Record<string, { ok: boolean; text: string }>>({});
	const [defaults, setDefaults] = useState<Record<string, number>>({});
	const [meta, setMeta] = useState<Record<string, ParamMeta>>({});

	// Pull the full list (~1000 params over the radio) only when nothing is loaded, and only once gs is there:
	// asked before the socket opened (a page loaded straight to Setup → Parameters) the send threw. Refresh is explicit.
	const reachable = useStore($gsReachable);
	useEffect(() => {
		if (reachable && Object.keys($params.get()).length === 0) telemetryClient.refreshParams();
	}, [reachable]);
	useEffect(() => {
		loadParamMeta().then(setMeta).catch(() => { /* metadata is optional */ });
	}, []);
	// px4.toml's values as AircraftSim's `board upload` sends them (gs `aircraft_params`). Missing is said out
	// loud, so "no markers" cannot be mistaken for "nothing changed".
	const aircraft = useStore($aircraftParams);
	useEffect(() => {
		setDefaults(aircraft?.params ?? {});
		setDefaultsNote(aircraft?.params ? null : `the aircraft's px4.toml is unavailable (${aircraft?.reason ?? "gs has not said"}) — the ● `
			+ "differs-from-px4.toml markers are off");
	}, [aircraft]);

	const { rows, matched } = useMemo(() => {
		const all = Object.values(params).sort((a, b) => a.name.localeCompare(b.name));
		const q = query.trim().toUpperCase();
		const filtered = q ? all.filter((p) => p.name.toUpperCase().includes(q)) : all;
		return { rows: filtered.slice(0, ROW_CAP), matched: filtered.length };
	}, [params, query]);

	const total = Object.keys(params).length;

	async function commit(name: string, ptype: number) {
		const raw = edits[name];
		if (raw === undefined || !live) return;
		const value = parseParamInput(raw);
		if (!Number.isFinite(value)) {
			setRowStatus((s) => ({ ...s, [name]: { ok: false, text: "not a number" } }));
			return;
		}
		// Range and type are checked before writing, so a bad value never leaves the console.
		const invalid = validateParam(lookupMeta(meta, name), value, ptype);
		if (invalid) {
			setRowStatus((s) => ({ ...s, [name]: { ok: false, text: invalid } }));
			return;
		}
		try {
			const ack = await telemetryClient.setParam(name, value, ptype);
			setRowStatus((s) => ({ ...s, [name]: { ok: ack.ok, text: ack.text || (ack.ok ? "set" : "rejected") } }));
			if (ack.ok) {
				setEdits((e) => { const n = { ...e }; delete n[name]; return n; });
				// Reflect the confirmed value even if the echo broadcast was missed.
				const cur = $params.get()[name];
				if (cur && typeof ack.value === "number") upsertParam({ ...cur, value: ack.value });
			}
		} catch (err) {
			setRowStatus((s) => ({ ...s, [name]: { ok: false, text: err instanceof Error ? err.message : "failed" } }));
		}
	}

	return (
		// Drawn directly: the dock owns opening, closing and the frame.
		<div className="flex max-h-[calc(100dvh-14rem)] w-full flex-col">
				<div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
						<span className="text-xs font-semibold text-white">PX4 parameters</span>
						<div className="flex items-center gap-2">
							<span className="text-[10px] text-white/40">{total} loaded</span>
							<Button size="sm" variant="outline" disabled={!live}
								onClick={() => telemetryClient.refreshParams()} className="h-6 px-2 text-[10px]">
								Refresh
							</Button>
							{/* Snapshots: a download and a file picker, so they need no backend (params/paramSnapshot.ts). */}
							<Button size="sm" variant="outline" disabled={total === 0}
								onClick={saveSnapshot}
								title={total === 0 ? "Refresh the parameters first"
									: "Save these values to a JSON file"}
								className="h-6 px-2 text-[10px]">Save</Button>
							<Button size="sm" variant="outline" disabled={total === 0}
								onClick={() => fileRef.current?.click()}
								title={total === 0 ? "Refresh the parameters first"
									: "Compare a saved file against these values"}
								className="h-6 px-2 text-[10px]">Compare</Button>
							<input ref={fileRef} type="file" accept=".json,application/json"
								className="hidden" onChange={onSnapshotFile} />
						</div>
					</div>

					{/* After a link drop the values are kept but flagged stale below: gs cannot report a reboot it did not witness. */}
					{snapError ? (
						<div className="pt-2 text-[10px] text-red-400">
							✗ {snapError}
						</div>
					) : null}
					{snapDiff ? (
						<div className="border-b border-white/10 pb-2 pt-2 text-[10px]">
							<div className="flex items-center justify-between">
								<span className="text-white/70">
									vs snapshot {snapDiff.takenAt.slice(0, 19).replace("T", " ")}
									{snapDiff.label ? ` — ${snapDiff.label}` : ""}
								</span>
								<button onClick={() => setSnapDiff(null)}
									className="text-white/40 hover:text-white">close</button>
							</div>
							{snapDiff.diffs.length === 0 ? (
								<div className="pt-1 text-emerald-400">
									✓ identical — every parameter matches the file
								</div>
							) : (
								<div className="mt-1 max-h-40 overflow-auto font-mono">
									{snapDiff.diffs.map((d) => (
										<div key={d.name} className="flex gap-2 py-px">
											<span className="w-40 shrink-0 truncate text-white/80">{d.name}</span>
											{d.kind === "changed" ? (
												<span className="text-amber-300">
													{d.snapshot} → {d.vehicle}
												</span>
											) : d.kind === "only-in-snapshot" ? (
												<span className="text-sky-300/80">
													{d.snapshot} — not on this vehicle
												</span>
											) : (
												<span className="text-sky-300/80">
													{d.vehicle} — not in the file
												</span>
											)}
										</div>
									))}
								</div>
							)}
							<div className="pt-1 text-white/35">
								{snapDiff.diffs.length} difference{snapDiff.diffs.length === 1 ? "" : "s"}
								{" · "}editing is per-parameter below, as always
							</div>
						</div>
					) : null}
					{defaultsNote ? (
						<div className="pt-2 text-[10px] text-white/45">
							▲ {defaultsNote}
						</div>
					) : null}
					{paramsStale ? (
						<div className="pt-2 text-[10px] text-amber-400">
							▲ the link dropped — these values predate it and are unverified;
							refresh before trusting or editing any of them
						</div>
					) : null}
					{paramError ? (
						<div className="pt-2 text-[10px] text-amber-400">
							refresh incomplete ({paramError}) — {total} of the list loaded; retry when the link is alive
						</div>
					) : null}
					{/* Download progress while the list streams in. */}
					{progress ? (
						<div className="pt-2">
							<div className="h-1 w-full overflow-hidden rounded bg-white/10">
								<div className="h-full bg-sky-400"
									style={{ width: `${Math.round((progress.received / Math.max(progress.count, 1)) * 100)}%` }} />
							</div>
							<div className="mt-0.5 text-[9px] text-white/40">{progress.received}/{progress.count}</div>
						</div>
					) : null}

					<div className="pt-2">
						<input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="search params…"
							className="h-7 w-full rounded-md border border-white/15 bg-transparent px-2 text-xs text-white placeholder:text-white/30"
						/>
					</div>

					<div className="mt-2 overflow-auto font-mono text-[11px]">
						{rows.length === 0 ? (
							<div className="py-4 text-center text-white/30">{total ? "no match" : "loading…"}</div>
						) : (
							rows.map((p) => {
								const def = defaults[p.name];
								const changed = def !== undefined && Math.abs(def - p.value) > EPS;
								const editing = edits[p.name] !== undefined;
								const st = rowStatus[p.name];
								const md = lookupMeta(meta, p.name);
								const range = md && (md.min !== undefined || md.max !== undefined)
									? `  [${md.min ?? "–"}..${md.max ?? "–"}]` : "";
								const title = md
									? `${md.shortDesc ?? p.name}${range}${md.longDesc ? `\n\n${md.longDesc}` : ""}`
									: p.name;
								// Range check on the in-progress edit, before Set is pressed.
								const liveErr = editing
									? validateParam(md, parseParamInput(edits[p.name]), p.ptype) : null;
								return (
									<div key={p.name} className="flex items-center gap-2 border-b border-white/5 py-1">
										<span className="flex-1 truncate text-sky-300" title={title}>
											{changed ? <span className="mr-1 text-amber-400" title={`px4.toml: ${def}`}>●</span> : null}
											{p.name}
										</span>
										<input
											value={editing ? edits[p.name] : String(p.value)}
											onChange={(e) => setEdits((s) => ({ ...s, [p.name]: e.target.value }))}
											onKeyDown={(e) => { if (e.key === "Enter") commit(p.name, p.ptype); }}
											className={`h-6 w-20 rounded border bg-transparent px-1 text-right text-white ${liveErr ? "border-red-500/70" : editing ? "border-amber-400/50" : "border-white/15"}`}
											title={liveErr ?? undefined}
										/>
										<span className="w-8 shrink-0 text-[9px] text-white/40" title={md?.units ? `units: ${md.units}` : undefined}>
											{md?.units ?? ""}
										</span>
										<Button size="sm" variant="outline" disabled={!live || !editing || !!liveErr}
											onClick={() => commit(p.name, p.ptype)} className="h-6 px-2 text-[10px]">
											Set
										</Button>
										{st ? <span className={`w-10 text-[9px] ${st.ok ? "text-emerald-400" : "text-red-400"}`} title={st.text}>{st.ok ? "✓" : "✗"}</span> : <span className="w-10" />}
									</div>
								);
							})
						)}
						{/* Say when the row cap bites: real PX4 has 720 parameters, and a silent 400-row cap ended in the Ms. */}
						{matched > rows.length ? (
							<div className="border-t border-white/10 py-2 text-center text-[10px] text-amber-300/70">
								showing {rows.length} of {matched} — search to reach the rest
							</div>
						) : null}
					</div>
		</div>
	);
}

"use client";

import { useEffect, useMemo, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { $commander, $linkState } from "@/link/link.store";
import { telemetryClient } from "@/link/telemetry";
import { BOARD_OWNED_PATTERN } from "@/link/protocol.gen";
import { $presence, heldBy } from "@/link/presence.store";
import { $params } from "@/params/params.store";
import { px4TomlParams } from "@/params/airframePath";
import { IS_VIEW } from "@/shell/envs";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import { applySet, diff, restoreOf, sameValue, summary, tomlLines, type ParamChange, type SetResult } from "./paramSet";
import { surfaceModels, type SurfaceModel } from "./outputs";

// What every Setup tab shares: whether a write may go now, the board's values, the aircraft's own files, who owns
// each param, and the change set every write goes through.

/** Why nothing can be written from Setup now, or null. gs enforces all of it; this says it before a click. */
export function useWriteBlocked(): string | null {
	const link = useStore($linkState);
	const commander = useStore($commander);
	const armed = useStore($hudFrame)?.armed;
	const presence = useStore($presence);
	if (IS_VIEW) return "the read-only view: setup happens on the hub";
	if (link !== "alive") return "no link to the vehicle";
	if (commander === false) return heldBy(presence);
	if (armed !== false) return armed ? "the vehicle is armed: setup only while disarmed" : "the vehicle has not said it is disarmed";
	return null;
}

/** The board's params as plain values; asks for the table once if none is held. */
export function useBoard(): Record<string, number> {
	const params = useStore($params);
	useEffect(() => {
		if (Object.keys($params.get()).length === 0) telemetryClient.refreshParams();
	}, []);
	return useMemo(() => Object.fromEntries(Object.values(params).map((p) => [p.name, p.value])), [params]);
}

export interface AircraftFiles {
	/** px4.toml's [params] literals, or null with the reason. */
	px4: Record<string, number> | null;
	surfaces: SurfaceModel[];
	problems: string[];
	reason: string | null;
	name: string | null;
}

/** The aircraft's px4.toml and airframe.toml, read through /api/airframe (the AIRCRAFTSIM_* env). */
export function useAircraftFiles(): AircraftFiles {
	const [files, setFiles] = useState<AircraftFiles>({ px4: null, surfaces: [], problems: [], reason: "reading…", name: null });
	useEffect(() => {
		fetch("/api/airframe").then((r) => r.json()).then((j) => {
			if (!j?.available) { setFiles({ px4: null, surfaces: [], problems: [], reason: `px4.toml not configured: ${j?.reason ?? "no answer"}`, name: null }); return; }
			const kin = j.airframe?.content ? surfaceModels(j.airframe.content as string) : { surfaces: [], problems: [`airframe.toml: ${j.airframe?.reason ?? "not read"}`] };
			setFiles({ px4: px4TomlParams(j.content as string), surfaces: kin.surfaces, problems: kin.problems, reason: null, name: j.name as string });
		}).catch((e) => setFiles({ px4: null, surfaces: [], problems: [], reason: `px4.toml could not be read: ${e instanceof Error ? e.message : "failed"}`, name: null }));
	}, []);
	return files;
}

export function boardOwned(name: string): boolean {
	return BOARD_OWNED_PATTERN.test(name);
}

/** Beside a param: a calibration is the board's; anything else is the aircraft's px4.toml's, compared. */
export function Owner({ name, board, files }: { name: string; board: number | undefined; files: AircraftFiles }) {
	if (boardOwned(name)) return <span className="text-white/35" title="A calibration: the board's own, by AircraftSim's rule">board</span>;
	if (!files.px4) return <span className="text-white/35" title={files.reason ?? ""}>px4.toml not configured</span>;
	const want = files.px4[name];
	if (want === undefined) return <span className="text-amber-300" title={`${name} is not in ${files.name}'s px4.toml: the board's value is not the aircraft's stated one`}>not in px4.toml</span>;
	if (board !== undefined && sameValue(board, want)) return <span className="text-emerald-400/80" title={`matches ${files.name}'s px4.toml`}>= px4.toml</span>;
	return <span className="text-amber-300" title={`${files.name}'s px4.toml says ${want}`}>px4.toml: {want}</span>;
}

const ptypeOf = (name: string) => $params.get()[name]?.ptype;

/** The one way Setup writes: the diff first (board now -> new), written as a set and read back, then confirmed
 *  or failed by name with the values before kept to restore; vehicle-config values offered as px4.toml lines. */
export function ChangeSet({ title, wanted, files, onWritten }: {
	title: string; wanted: Record<string, number>; files: AircraftFiles; onWritten?: (r: SetResult) => void;
}) {
	const board = useBoard();
	const blocked = useWriteBlocked();
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<SetResult | null>(null);
	const [copied, setCopied] = useState(false);
	const { changes, unknown } = diff(board, wanted);

	async function write(set: ParamChange[]) {
		setBusy(true);
		setCopied(false);
		const r = await applySet(set, async (name, value) => {
			const ack = await telemetryClient.setParam(name, value, ptypeOf(name), { setup: true });
			return ack.ok ? { ok: true, value: ack.value } : { ok: false, text: ack.text || "refused" };
		});
		setResult(r);
		setBusy(false);
		onWritten?.(r);
	}

	const vehicleConfig = Object.fromEntries(Object.entries(wanted).filter(([k]) => !boardOwned(k)));
	const differsFromToml = files.px4 ? Object.entries(vehicleConfig).filter(([k, v]) => files.px4![k] === undefined || !sameValue(files.px4![k], v)) : [];
	const s = result ? summary(result) : null;
	const restore = result ? restoreOf(result) : [];

	return (
		<div className="mt-2 rounded border border-white/10 bg-white/5 p-2 text-[11px]">
			<div className="flex items-center gap-2">
				<span className="font-semibold text-white/80">{title}</span>
				<span className="flex-1" />
				<Button size="sm" className={SMALL_BTN} disabled={busy || !!blocked || changes.length === 0 || unknown.length > 0}
					title={blocked ?? (unknown.length ? "some params are not read from the board yet" : changes.length ? "" : "nothing differs from the board")}
					onClick={() => void write(changes)}>
					{busy ? "writing…" : `Write ${changes.length}`}
				</Button>
			</div>
			{blocked ? <div className={`${CAPTION} mt-1`}>Not now: {blocked}.</div> : null}
			{unknown.length ? <div className="mt-1 text-amber-300">Not read from the board yet: {unknown.join(", ")}. Refresh the parameters first.</div> : null}
			{changes.length ? (
				<table className="mt-1 w-full font-mono text-[11px]">
					<tbody>
						{changes.map((c) => (
							<tr key={c.name}>
								<td className="pr-2 text-sky-300">{c.name}</td>
								<td className="pr-1 text-right text-white/50">{c.before}</td>
								<td className="px-1 text-white/30">→</td>
								<td className="pr-2 text-white">{c.after}</td>
								<td className="text-right"><Owner name={c.name} board={c.after} files={files} /></td>
							</tr>
						))}
					</tbody>
				</table>
			) : Object.keys(wanted).length === 0
				? <div className="mt-1 text-amber-300">Nothing here has been read from the board yet: refresh the parameters (the Parameters panel on the flight page, or <span className="font-mono">param refresh</span>).</div>
				: <div className={`${CAPTION} mt-1`}>The board already holds these values.</div>}
			{s ? (
				<div className={`mt-1.5 ${s.ok ? "text-emerald-400" : "text-red-400"}`}>
					{s.ok ? "✓" : "✗"} {s.text}
					{result!.confirmed.length ? <div className="text-white/50">confirmed by the board: {result!.confirmed.map((c) => `${c.name} = ${c.after}`).join(", ")}</div> : null}
					{!s.ok && restore.length ? (
						<Button size="sm" variant="outline" className={`${SMALL_BTN} mt-1`} disabled={busy || !!blocked}
							onClick={() => void write(restore)}>Restore the {restore.length} written before it</Button>
					) : null}
				</div>
			) : null}
			{result && differsFromToml.length ? (
				<div className="mt-1.5 text-white/60">
					{differsFromToml.length} of these {differsFromToml.length === 1 ? "is" : "are"} the aircraft&apos;s configuration and {differsFromToml.length === 1 ? "differs" : "differ"} from {files.name}&apos;s px4.toml.
					Commit them there, or the next bake puts the old values back.{" "}
					<Button size="sm" variant="outline" className={SMALL_BTN}
						onClick={() => { void navigator.clipboard?.writeText(tomlLines(Object.fromEntries(differsFromToml))).then(() => setCopied(true)); }}>
						{copied ? "copied" : "Copy as px4.toml lines"}
					</Button>
				</div>
			) : null}
		</div>
	);
}

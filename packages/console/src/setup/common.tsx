"use client";

import { useEffect, useMemo, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { $commander, $gsReachable, $linkState } from "@/link/link.store";
import { telemetryClient } from "@/link/telemetry";
import { $presence, heldBy } from "@/link/presence.store";
import { $params } from "@/params/params.store";
import { $aircraftParams, boardOwnedBy, type BoardOwnedRule } from "@/params/aircraftParams.store";
import { IS_VIEW } from "@/shell/envs";
import { Button } from "@/shell/button";
import { SMALL_BTN } from "@/shell/ui";
import { ackOutcome, applySet, diff, restoreOf, sameValue, summary, tomlLines, type ParamChange, type SetResult } from "./paramSet";

// What every Setup tab shares: whether a write may go now, the board's values, the aircraft's own files, who owns
// each param, and the change set every write goes through.

/** Why nothing can be written from Setup now, in a sentence and in one word, or null. gs enforces all of it;
 *  this says it before a click. */
export function useWriteBlock(): { why: string; word: string } | null {
	const link = useStore($linkState);
	const commander = useStore($commander);
	const armed = useStore($hudFrame)?.armed;
	const presence = useStore($presence);
	if (IS_VIEW) return { why: "the read-only view: setup happens on the hub", word: "view only" };
	if (link !== "alive") return { why: "no link to the vehicle", word: "no link" };
	if (commander === false) return { why: heldBy(presence), word: "not holder" };
	if (armed !== false) return armed ? { why: "the vehicle is armed: setup only while disarmed", word: "armed" }
		: { why: "the vehicle has not said it is disarmed", word: "not disarmed" };
	return null;
}

/** Why nothing can be written from Setup now, or null. */
export function useWriteBlocked(): string | null {
	return useWriteBlock()?.why ?? null;
}

/** The board's params as plain values; asks for the table once gs is there, if none is held. (Asked before the
 *  socket opened, on a page loaded straight to Setup, the send threw and took the tab down.) */
export function useBoard(): Record<string, number> {
	const params = useStore($params);
	const reachable = useStore($gsReachable);
	useEffect(() => {
		if (reachable && Object.keys($params.get()).length === 0) telemetryClient.refreshParams();
	}, [reachable]);
	return useMemo(() => Object.fromEntries(Object.values(params).map((p) => [p.name, p.value])), [params]);
}

export interface AircraftFiles {
	/** What AircraftSim's `board upload` sends (gs `aircraft_params`), or null with the reason. */
	px4: Record<string, number> | null;
	/** AircraftSim's rule for the board's own params; null until gs has it. */
	boardOwned: BoardOwnedRule | null;
	reason: string | null;
	name: string | null;
}

/** The aircraft's flight settings from AircraftSim through gs (`aircraft_params`). */
export function useAircraftFiles(): AircraftFiles {
	const set = useStore($aircraftParams);
	return {
		px4: set?.params ?? null, boardOwned: set?.boardOwned ?? null,
		reason: set ? (set.params ? null : `px4.toml: ${set.reason ?? "not read"}`) : "gs has not said the aircraft's px4.toml yet",
		name: set?.name ?? null,
	};
}

/** The board's own param by AircraftSim's rule; false while the rule is not known. */
export function boardOwned(name: string, files: AircraftFiles): boolean {
	return files.boardOwned !== null && boardOwnedBy(name, files.boardOwned);
}

const BADGE = "w-fit justify-self-start whitespace-nowrap rounded px-1 py-px text-[9px] font-medium";

/** Beside a param, as a small badge: a calibration is the board's; anything else is compared with the aircraft's
 *  px4.toml (the full story is in the badge's title). */
export function Owner({ name, board, files }: { name: string; board: number | undefined; files: AircraftFiles }) {
	if (boardOwned(name, files)) return <span className={`${BADGE} bg-white/5 text-white/40`} title="The board's own (AircraftSim's rule): not in px4.toml">board</span>;
	if (!files.px4) return <span className={`${BADGE} bg-white/5 text-white/35`} title={files.reason ?? ""}>no px4.toml</span>;
	const want = files.px4[name];
	if (want === undefined) return <span className={`${BADGE} bg-amber-400/10 text-amber-300`} title={`${name} is not in ${files.name}'s px4.toml`}>not in px4.toml</span>;
	if (board !== undefined && sameValue(board, want)) return <span className={`${BADGE} bg-emerald-400/10 text-emerald-400/90`} title={`matches ${files.name}'s px4.toml`}>px4.toml ✓</span>;
	return <span className={`${BADGE} bg-amber-400/10 text-amber-300`} title={`${files.name}'s px4.toml says ${want}`}>px4.toml {want}</span>;
}

/** A section heading, on the page background: no box around it. */
export function Heading({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
	return (
		<div className="mb-1.5 mt-5 flex items-center gap-2 first:mt-0">
			<span className="text-[10px] font-semibold uppercase tracking-wide text-white/45">{children}</span>
			<span className="flex-1" />
			{right}
		</div>
	);
}

const ptypeOf = (name: string) => $params.get()[name]?.ptype;

/** Write a set through gs, each value confirmed only by the board's read-back (paramSet.ts applySet). */
export function writeSet(set: ParamChange[]): Promise<SetResult> {
	return applySet(set, async (name, value) => ackOutcome(await telemetryClient.setParam(name, value, ptypeOf(name))));
}

/** The one way Setup writes: the diff first (board now -> new), written as a set and read back, then confirmed
 *  or failed by name with the values before kept to restore; vehicle-config values offered as px4.toml lines. */
export function ChangeSet({ title, wanted, files, onWritten, prominent }: {
	title: string; wanted: Record<string, number>; files: AircraftFiles; onWritten?: (r: SetResult) => void;
	/** The last step of a wizard: the write is the step, big, and why it cannot go is said, not left to a tooltip. */
	prominent?: boolean;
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
		const r = await writeSet(set);
		setResult(r);
		setBusy(false);
		onWritten?.(r);
	}

	const vehicleConfig = Object.fromEntries(Object.entries(wanted).filter(([k]) => !boardOwned(k, files)));
	const differsFromToml = files.px4 ? Object.entries(vehicleConfig).filter(([k, v]) => files.px4![k] === undefined || !sameValue(files.px4![k], v)) : [];
	const s = result ? summary(result) : null;
	const restore = result ? restoreOf(result) : [];

	const why = blocked ?? (unknown.length ? "some values are not read from the board yet" : changes.length ? "" : "the board already holds these values");
	const canWrite = !busy && !blocked && changes.length > 0 && unknown.length === 0;
	return (
		<div className="mt-3 border-t border-white/10 pt-2 text-[11px]">
			{prominent ? (
				<div data-changeset-step className="mb-2 flex items-center gap-4 rounded-md bg-white/[0.04] px-4 py-3">
					<div className="min-w-0 flex-1">
						<div className={`text-[18px] font-semibold ${s?.ok ? "text-emerald-400" : "text-white"}`}>
							{s?.ok ? `✓ ${title} written and read back` : `Write ${title.toLowerCase()} to the board`}
						</div>
						<div className={`text-[12px] ${s && !s.ok ? "text-red-400" : "text-amber-300"}`}>
							{s && !s.ok ? `✗ ${s.text}` : s?.ok ? "" : busy ? "" : !canWrite ? `Not written: ${why || "nothing to write"}` : "Not written yet"}
						</div>
					</div>
					{s?.ok ? null : (
						<Button size="sm" disabled={!canWrite} onClick={() => void write(changes)}>
							{busy ? "writing…" : `Write ${changes.length}`}
						</Button>
					)}
				</div>
			) : null}
			<div className="flex items-center gap-2">
				<span className="text-white/70">{changes.length ? `${changes.length} change${changes.length === 1 ? "" : "s"} to ${title.toLowerCase()}` : title}</span>
				{changes.length === 0 && unknown.length === 0 && Object.keys(wanted).length ? <span className="text-white/35">· saved on the board</span> : null}
				{unknown.length || Object.keys(wanted).length === 0 ? <span className="text-amber-300" title={unknown.join(", ")}>· not read from the board yet</span> : null}
				<span className="flex-1" />
				<Button size="sm" className={SMALL_BTN} disabled={busy || !!blocked || changes.length === 0 || unknown.length > 0}
					title={why} onClick={() => void write(changes)}>
					{busy ? "writing…" : "Write"}
				</Button>
			</div>
			{changes.length ? (
				<table className="mt-1 font-mono text-[11px]">
					<tbody>
						{changes.map((c) => (
							<tr key={c.name}>
								<td className="pr-3 text-sky-300">{c.name}</td>
								<td className="pr-1 text-right text-white/45">{c.before}</td>
								<td className="px-1 text-white/30">→</td>
								<td className="pr-3 text-white">{c.after}</td>
								<td><Owner name={c.name} board={c.after} files={files} /></td>
							</tr>
						))}
					</tbody>
				</table>
			) : null}
			{s ? (
				<div className={`mt-1 ${s.ok ? "text-emerald-400" : "text-red-400"}`}>
					{s.ok ? "✓ written and read back" : `✗ ${s.text}`}
					{!s.ok && restore.length ? (
						<Button size="sm" variant="outline" className={`${SMALL_BTN} ml-2`} disabled={busy || !!blocked}
							onClick={() => void write(restore)}>Undo the {restore.length} written</Button>
					) : null}
				</div>
			) : null}
			{result && differsFromToml.length ? (
				<div className="mt-1 flex items-center gap-2 text-white/50">
					<span title={`Commit these to ${files.name}'s px4.toml, or the next bake puts the old values back.`}>≠ px4.toml ({differsFromToml.length})</span>
					<Button size="sm" variant="outline" className={SMALL_BTN}
						onClick={() => { void navigator.clipboard?.writeText(tomlLines(Object.fromEntries(differsFromToml))).then(() => setCopied(true)); }}>
						{copied ? "copied" : "Copy px4.toml lines"}
					</Button>
				</div>
			) : null}
		</div>
	);
}

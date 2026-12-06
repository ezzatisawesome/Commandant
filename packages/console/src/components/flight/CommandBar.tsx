"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";
import { computed } from "nanostores";

import { $hudFrame } from "@/stores/aircraft.store";
import { $linkState, $commander } from "@/stores/link.store";
import { $cmdLogs, $localLines, $promptConfirm } from "@/stores/console.store";
import { CONFIRM_TTL_MS, cancelConfirm, submit } from "@/services/consoleSession";
import { Button } from "@/components/ui/button";
import { $missionItems, $vehicleMission, missionMatchesVehicle } from "@/stores/mission.store";
import { $vehicleFence } from "@/stores/geo.store";
import { $params } from "@/stores/params.store";
import { lookupFrom, missionBlockers } from "@/lib/missionCheck";

// The mode buttons, as typed at the console's prompt (gs/protocol.py MODE_WORDS).
const MODES = ["hold", "mission", "posctl", "manual"];

// Arm/disarm, takeoff/land/RTL and mode set. Every button types its command into the console's one path
// (services/consoleSession.ts submit): the same parse, the same confirmation word (ARM, DISARM, a stick mode's
// name), one MAV_CMD in flight at a time, and the same line in the command log as the prompt.
// A derived store, so the panel re-renders on arm/disarm rather than on every frame.
const $armed = computed($hudFrame, (f) => f?.armed ?? false);

/** What became of the last command this bar sent: gs's final answer, or why the console did not send it. */
function useOutcome(id: string | null, refusedAt: number | null): { ok: boolean | null; text: string } | null {
	const logs = useStore($cmdLogs);
	const local = useStore($localLines);
	if (id) {
		const end = [...logs].reverse().find((c) => c.cmd === id && (c.phase === "final" || c.phase === "refused"));
		if (!end) return logs.some((c) => c.cmd === id) ? { ok: null, text: "sent; waiting for PX4" } : { ok: null, text: "sending…" };
		return { ok: end.phase === "final" && end.ok === true, text: end.text || (end.ok ? "accepted" : "refused") };
	}
	if (refusedAt !== null) {
		const said = local.filter((l) => l.t >= refusedAt).pop();
		if (said) return { ok: said.kind === "fail" ? false : true, text: said.text };
	}
	return null;
}

export function CommandBar() {
	const armed = useStore($armed);
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const missionItems = useStore($missionItems);
	const params = useStore($params);
	const confirm = useStore($promptConfirm);
	const [lastId, setLastId] = useState<string | null>(null);
	const [refusedAt, setRefusedAt] = useState<number | null>(null);
	const [word, setWord] = useState("");
	const [takeoffAlt, setTakeoffAlt] = useState(30);
	const status = useOutcome(lastId, refusedAt);
	const busy = status?.ok === null;

	function send(text: string) {
		const t = Date.now();
		const id = submit(text);
		setLastId(id);
		setRefusedAt(id ? null : t);
		setWord("");
	}

	// `false` means another GCS holds command; null/true is treated as in control.
	const notCommander = commander === false;
	// The MISSION warning checks the plan and fence the vehicle holds, not the draft: that is what the button flies.
	const vehicleMission = useStore($vehicleMission);
	const vehicleFence = useStore($vehicleFence);
	const missionBlocked = vehicleMission === null
		? []
		: missionBlockers(vehicleMission, lookupFrom(params), vehicleFence ?? []);
	const missionUnknown = vehicleMission === null;
	// Edited since the vehicle took it: MISSION will fly the older one.
	const draftDiverged = vehicleMission !== null
		&& !missionMatchesVehicle(missionItems, vehicleMission);
	const live = linkState === "alive" && !notCommander;

	return (
		<div className="mt-2 border-t border-white/10 pt-2">
			<div className="mb-1 flex items-center justify-between">
				<span className="text-[10px] uppercase tracking-wide text-white/40">Command</span>
			</div>

			{confirm ? (
				// The console's confirmation, asked here too: the word is typed, never a second click.
				<div role="alert" className="mb-1 rounded border border-red-500/40 bg-red-500/10 p-1.5 text-[10px] text-white/80">
					<div><span className="font-semibold text-red-300">{confirm.title}.</span> {confirm.why}</div>
					<div className="mt-1 flex items-center gap-1">
						<input autoFocus value={word} onChange={(e) => setWord(e.target.value)} aria-label={`Type ${confirm.word} to confirm`}
							onKeyDown={(e) => { if (e.key === "Enter") send(word); if (e.key === "Escape") cancelConfirm(); }}
							placeholder={`type ${confirm.word}`}
							className="h-6 min-w-0 flex-1 rounded border border-white/20 bg-transparent px-1.5 font-mono text-white" />
						<Button size="sm" variant="destructive" className="h-6 px-2 text-[10px]" disabled={word !== confirm.word} onClick={() => send(word)}>Send</Button>
						<Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => cancelConfirm()}>Cancel</Button>
					</div>
					<div className="mt-0.5 text-white/40">Lapses after {CONFIRM_TTL_MS / 1000} s; nothing has been sent.</div>
				</div>
			) : null}

			<Button
				variant={armed ? "destructive" : "default"}
				size="sm"
				disabled={!live || busy}
				onClick={() => send(armed ? "disarm" : "arm")}
				className="w-full"
			>
				{armed ? "Disarm" : "Arm"}
			</Button>

			{/* Nav verbs. Takeoff carries the altitude from the inline field. */}
			<div className="mt-1 flex items-center gap-1">
				<Button
					variant="outline"
					size="sm"
					disabled={!live || busy}
					onClick={() => send(`takeoff ${takeoffAlt}`)}
					className="flex-1 px-0 text-[10px]"
					title={`Auto takeoff to ${takeoffAlt} m`}
				>
					Takeoff
				</Button>
				<input
					type="number"
					value={takeoffAlt}
					min={5}
					max={500}
					onChange={(e) => setTakeoffAlt(Number(e.target.value) || 0)}
					className="h-8 w-12 rounded-md border border-white/15 bg-transparent px-1 text-right font-mono text-[10px] text-white"
					title="Takeoff altitude (m)"
				/>
				<span className="text-[10px] text-white/40">m</span>
			</div>
			<div className="mt-1 grid grid-cols-2 gap-1">
				<Button variant="outline" size="sm" disabled={!live || busy}
					onClick={() => send("land")} className="px-0 text-[10px]" title="Auto land">
					Land
				</Button>
				<Button variant="outline" size="sm" disabled={!live || busy}
					onClick={() => send("rtl")} className="px-0 text-[10px]" title="Return to launch">
					RTL
				</Button>
			</div>

			{/* Mode set. */}
			<div className="mt-1 grid grid-cols-4 gap-1">
				{MODES.map((word) => {
					const m = { label: word.toUpperCase() };
					// Only MISSION depends on the plan being flyable.
					let warn: string | null = null;
					if (m.label === "MISSION") {
						if (missionUnknown) {
							warn = "The vehicle's mission is not known — nothing has been "
								+ "read back or uploaded this session, so whether PX4 will "
								+ "accept MISSION cannot be checked. Download it in the "
								+ "mission panel.";
						} else if (missionBlocked.length > 0) {
							warn = missionBlocked.map((b) => b.detail).join("\n\n");
						} else if (draftDiverged) {
							warn = "This flies the plan the VEHICLE holds, which is not the "
								+ "draft on screen — you have edited since it was uploaded. "
								+ "Upload again to fly what you are looking at.";
						}
					}
					return (
						<Button
							key={m.label}
							variant="outline"
							size="sm"
							disabled={!live || busy}
							onClick={() => send(`mode ${word}`)}
							className={`px-0 text-[10px] ${warn ? "border-amber-400/60 text-amber-300" : ""}`}
							title={warn ?? `Set mode ${m.label}`}
						>
							{m.label}{warn ? " ▲" : ""}
						</Button>
					);
				})}
			</div>

			<div className="mt-1 text-[9px] text-white/30">Double-click the globe to fly there</div>

			{status ? (
				<div
					className={`mt-1 truncate text-[10px] ${status.ok === null ? "text-white/50" : status.ok ? "text-emerald-400" : "text-red-400"}`}
					title={status.text}
				>
					{status.ok === null ? "…" : status.ok ? "✓" : "✗"} {status.text}
				</div>
			) : null}
		</div>
	);
}

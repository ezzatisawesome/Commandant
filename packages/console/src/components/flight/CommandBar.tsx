"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";
import { computed } from "nanostores";

import { $hudFrame } from "@/stores/aircraft.store";
import { $linkState, $commander } from "@/stores/link.store";
import { telemetryClient } from "@/services/telemetry";
import type { CommandName } from "@/types/app";
import { Button } from "@/components/ui/button";
import { $missionItems, $vehicleMission, missionMatchesVehicle } from "@/stores/mission.store";
import { $vehicleFence } from "@/stores/geo.store";
import { $params } from "@/stores/params.store";
import { lookupFrom, missionBlockers } from "@/lib/missionCheck";
import { PX4_MODES } from "@/lib/px4Modes";

// PX4 custom_mode main/sub pairs, mirroring the decode in gs/bridge.py. `sub` only matters for AUTO (4).
// The table is lib/px4Modes.ts, shared with the /console page's `mode` verb.
const MODES: Array<{ label: string; main: number; sub: number }> = ["hold", "mission", "posctl", "manual"]
	.map((k) => ({ label: k.toUpperCase(), main: PX4_MODES[k].main, sub: PX4_MODES[k].sub }));

// Arm/disarm, takeoff/land/RTL and mode set over the WS command channel, disabled unless the link is alive.
// A derived store, so the panel re-renders on arm/disarm rather than on every frame.
const $armed = computed($hudFrame, (f) => f?.armed ?? false);

export function CommandBar() {
	const armed = useStore($armed);
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const missionItems = useStore($missionItems);
	const params = useStore($params);
	const [busy, setBusy] = useState(false);
	const [claiming, setClaiming] = useState(false);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const [takeoffAlt, setTakeoffAlt] = useState(30);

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

	// Re-bid for authority: gs grants it to the first claimer until that socket drops, and the console claims only on open.
	async function takeCommand() {
		setClaiming(true);
		setStatus(null);
		try {
			const ok = await telemetryClient.takeCommand();
			setStatus({ ok, text: ok ? "command taken" : "another GCS still holds command" });
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		} finally {
			setClaiming(false);
		}
	}

	async function run(name: CommandName, args: Record<string, unknown> = {}) {
		setBusy(true);
		setStatus(null);
		try {
			const ack = await telemetryClient.sendCommand(name, args);
			setStatus({ ok: ack.ok, text: ack.text || (ack.ok ? "accepted" : "rejected") });
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="mt-2 border-t border-white/10 pt-2">
			<div className="mb-1 flex items-center justify-between">
				<span className="text-[10px] uppercase tracking-wide text-white/40">Command</span>
				{/* Authority badge: only shown once gs confirms the claim outcome. */}
				{commander === true ? (
					<span className="text-[9px] font-semibold text-emerald-400" title="This console holds command authority">
						● IN CONTROL
					</span>
				) : commander === false ? (
					// This badge latches (gs answers a claim once and releases silently), so the button re-asks.
					<span className="flex items-center gap-1.5">
						<span className="text-[9px] font-semibold text-amber-400" title="Another GCS holds command authority; commands are disabled. It may also have since disconnected — ask again.">
							● ANOTHER GCS IN CONTROL
						</span>
						<button
							onClick={takeCommand}
							disabled={claiming}
							className="rounded border border-amber-400/40 px-1 text-[9px] font-semibold text-amber-300 hover:bg-amber-400/10 disabled:opacity-40"
							title="Ask gs to hand command authority to this console"
						>
							{claiming ? "…" : "Take"}
						</button>
					</span>
				) : null}
			</div>

			<Button
				variant={armed ? "destructive" : "default"}
				size="sm"
				disabled={!live || busy}
				onClick={() => run(armed ? "disarm" : "arm", { force: false })}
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
					onClick={() => run("takeoff", { alt: takeoffAlt })}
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
					onClick={() => run("land")} className="px-0 text-[10px]" title="Auto land">
					Land
				</Button>
				<Button variant="outline" size="sm" disabled={!live || busy}
					onClick={() => run("rtl")} className="px-0 text-[10px]" title="Return to launch">
					RTL
				</Button>
			</div>

			{/* Mode set. */}
			<div className="mt-1 grid grid-cols-4 gap-1">
				{MODES.map((m) => {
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
							onClick={() => run("set_mode", { main: m.main, sub: m.sub })}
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
					className={`mt-1 truncate text-[10px] ${status.ok ? "text-emerald-400" : "text-red-400"}`}
					title={status.text}
				>
					{status.ok ? "✓" : "✗"} {status.text}
				</div>
			) : null}
		</div>
	);
}

"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import {
	$fenceItems,
	$rallyItems,
	$geoEdit,
	$geoPlaceKind,
	fenceItemsForPush,
	fenceGeometryProblem,
	isCircleKind,
	updateFenceItem,
	removeFenceItem,
	removeRallyItem,
	updateRallyItem,
	clearFence,
	clearRally,
	$vehicleFence,
	fenceMatchesVehicle,
	setPlacingTarget,
} from "@/geo/geo.store";
import { $linkState, $commander } from "@/link/link.store";
import { telemetryClient } from "@/link/telemetry";
import { $presence, heldBy } from "@/link/presence.store";
import { Button } from "@/shell/button";
import { uploadBlockedReason } from "@/mission/MissionPanel";
import type { FenceKind } from "@/types/app";
import { $planRead } from "@/mission/mission.store";

// What a globe click places while "Edit map" is on.
const PLACE_KINDS: Array<{ value: FenceKind | "rally"; label: string }> = [
	{ value: "fence_inclusion", label: "incl poly" },
	{ value: "fence_exclusion", label: "excl poly" },
	{ value: "fence_circle_inclusion", label: "incl circle" },
	{ value: "fence_circle_exclusion", label: "excl circle" },
	{ value: "rally", label: "rally" },
];

// Author geofences and rally points and upload/download them (they share the mission handshake in gs, keyed by mission_type). Mirrors MissionPanel.
export default function GeoPanel() {
	const fence = useStore($fenceItems);
	const rally = useStore($rallyItems);
	const edit = useStore($geoEdit);
	const placeKind = useStore($geoPlaceKind);
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const presence = useStore($presence);
	const live = linkState === "alive";

	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
	const [busy, setBusy] = useState(false);

	async function run(kind: "fence" | "rally", action: () => Promise<{ ok: boolean; text: string }>) {
		setBusy(true);
		setStatus(null);
		try {
			const ack = await action();
			setStatus({ ok: ack.ok, text: `${kind}: ${ack.text || (ack.ok ? "uploaded" : "rejected")}` });
		} catch (err) {
			setStatus({ ok: false, text: `${kind}: ${err instanceof Error ? err.message : "failed"}` });
		} finally {
			setBusy(false);
		}
	}

	// Ask gs to hand authority to this console (it holds command for the first claimer until that socket drops).
	async function takeCommand() {
		setStatus(null);
		try {
			const ok = await telemetryClient.takeCommand();
			setStatus({ ok, text: ok ? "command taken" : "another console still holds command" });
		} catch (err) {
			setStatus({ ok: false, text: err instanceof Error ? err.message : "failed" });
		}
	}

	const count = fence.length + rally.length;
	// Fence and rally upload separately but are gated identically: authority and link first, then the geometry gs would refuse.
	const planRead = useStore($planRead);
	// The globe draws the DRAFT, but PX4 and the proximity readout use what the vehicle enforces, so flag when they differ.
	const vehicleFence = useStore($vehicleFence);
	const fenceDiverged = vehicleFence !== null && !fenceMatchesVehicle(fence, vehicleFence);
	const fenceBlocked = uploadBlockedReason({ live, commander, count: fence.length })
		?? fenceGeometryProblem(fence);
	const rallyBlocked = uploadBlockedReason({ live, commander, count: rally.length });

	return (
		<div className="flex max-h-[70vh] w-[30rem] max-w-[calc(100vw-5rem)] flex-col">
			<div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
				<span className="text-xs font-semibold text-white">
					Geofence &amp; rally{count ? ` (${count})` : ""}
				</span>
				<Button size="sm" variant={edit ? "default" : "outline"}
					onClick={() => setPlacingTarget(edit ? null : "fence")} className="h-6 px-2 text-[10px]"
					title="Click the globe to place the selected kind; drag corners, edge midpoints and the circle rim to adjust">
					{edit ? "Editing map" : "Edit map"}
				</Button>
			</div>

			{/* Place-kind selector (what a globe click drops). */}
			{edit ? (
				<div className="flex flex-wrap gap-1 border-b border-white/10 py-2">
					{PLACE_KINDS.map((k) => (
						<Button key={k.value} size="sm" variant={placeKind === k.value ? "default" : "outline"}
							onClick={() => $geoPlaceKind.set(k.value)} className="h-6 px-2 text-[10px]">
							{k.label}
						</Button>
					))}
				</div>
			) : null}

			{edit ? (
				<div className="pt-2 text-[9px] leading-relaxed text-white/40">
					Drag a numbered corner to move it, a faint midpoint to bend that
					edge, a circle’s rim handle to resize it, and a rally point’s ▲ to
					set its altitude.
				</div>
			) : null}

			{/* One shared explanation for a greyed-out Upload: authority is the usual cause. */}
			{commander === false ? (
				<div className="flex items-center justify-between gap-2 pt-2 text-[10px] text-amber-300/80">
					<span>{heldBy(presence)}</span>
					<Button size="sm" variant="outline" onClick={takeCommand}
						className="h-5 shrink-0 px-2 text-[9px]">
						Take command
					</Button>
				</div>
			) : null}

			{fenceDiverged ? (
				<div className="pt-2 text-[10px] text-amber-300">
					▲ edited since the vehicle took it — the outline on the globe is your
					draft, not the boundary being enforced. Upload to make them the same.
				</div>
			) : null}
			{status ? (
				<div className={`pt-2 text-[10px] ${status.ok ? "text-emerald-400" : "text-red-400"}`}>
					{status.ok ? "✓" : "✗"} {status.text}
				</div>
			) : null}

			<div className="overflow-auto py-2 font-mono text-[11px]">
				{/* FENCE */}
				<div className="mb-1 flex items-center justify-between">
					<span className="text-[10px] uppercase tracking-wide text-white/40">Fence ({fence.length})</span>
					<div className="flex gap-1">
						<Button size="sm" variant="outline" disabled={!live || busy}
							onClick={() => telemetryClient.pullFence()} className="h-5 px-2 text-[9px]">Download</Button>
						<Button size="sm" variant="outline" disabled={fenceBlocked !== null || busy}
							onClick={() => run("fence", () => telemetryClient.pushFence(fenceItemsForPush()))}
							title={fenceBlocked ?? "Upload this geofence to the vehicle"}
							className="h-5 px-2 text-[9px]">Upload</Button>
					</div>
				</div>
				{fence.length === 0 ? (
					<div className="py-2 text-center text-white/30">
						{planRead.fence
							? "no fence on the vehicle — edit map & place vertices/circles"
							: "not read from the vehicle yet — Download to see its fence"}
					</div>
				) : fence.map((it) => (
					<div key={it.seq} className="flex items-center gap-1 border-b border-white/5 py-1">
						<span className="w-4 text-white/40">{it.seq}</span>
						<span className={`flex-1 truncate ${it.kind.includes("exclusion") ? "text-red-300" : "text-lime-300"}`}>
							{it.kind.replace("fence_", "")}
						</span>
						{isCircleKind(it.kind) ? (
							<input type="number" value={it.params?.radius ?? 100}
								onChange={(e) => updateFenceItem(it.seq, { params: { ...it.params, radius: Number(e.target.value) } })}
								className="h-6 w-14 rounded border border-white/15 bg-transparent px-1 text-right text-white"
								title="radius (m) — or drag the rim handle on the globe" />
						) : <span className="w-14 text-right text-white/30">{it.lat.toFixed(4)}</span>}
						<button onClick={() => removeFenceItem(it.seq)} className="px-1 text-red-400/70 hover:text-red-400" title="delete">✕</button>
					</div>
				))}
				{fence.length > 0 ? (
					<div className="pt-1 text-right">
						<Button size="sm" variant="ghost" onClick={() => clearFence()} className="h-5 px-2 text-[9px] text-white/50">Clear fence</Button>
					</div>
				) : null}

				{/* RALLY */}
				<div className="mb-1 mt-3 flex items-center justify-between">
					<span className="text-[10px] uppercase tracking-wide text-white/40">Rally ({rally.length})</span>
					<div className="flex gap-1">
						<Button size="sm" variant="outline" disabled={!live || busy}
							onClick={() => telemetryClient.pullRally()} className="h-5 px-2 text-[9px]">Download</Button>
						<Button size="sm" variant="outline" disabled={rallyBlocked !== null || busy}
							onClick={() => run("rally", () => telemetryClient.pushRally(rally))}
							title={rallyBlocked ?? "Upload these rally points to the vehicle"}
							className="h-5 px-2 text-[9px]">Upload</Button>
					</div>
				</div>
				{rally.length === 0 ? (
					<div className="py-2 text-center text-white/30">
						{planRead.rally ? "no rally points on the vehicle"
							: "not read from the vehicle yet — Download to see them"}
					</div>
				) : rally.map((it) => (
					<div key={it.seq} className="flex items-center gap-1 border-b border-white/5 py-1">
						<span className="w-4 text-cyan-300/70">R{it.seq}</span>
						<span className="flex-1 truncate text-cyan-300">{it.lat.toFixed(4)}, {it.lon.toFixed(4)}</span>
						<input type="number" value={it.alt ?? 0}
							onChange={(e) => updateRallyItem(it.seq, { alt: Number(e.target.value) })}
							className="h-6 w-14 rounded border border-white/15 bg-transparent px-1 text-right text-white"
							title="alt (m) — or drag the ▲ handle on the globe" />
						<button onClick={() => removeRallyItem(it.seq)} className="px-1 text-red-400/70 hover:text-red-400" title="delete">✕</button>
					</div>
				))}
				{rally.length > 0 ? (
					<div className="pt-1 text-right">
						<Button size="sm" variant="ghost" onClick={() => clearRally()} className="h-5 px-2 text-[9px] text-white/50">Clear rally</Button>
					</div>
				) : null}
			</div>
		</div>
	);
}

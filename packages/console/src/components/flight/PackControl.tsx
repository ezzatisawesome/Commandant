"use client";

import { useState, type ReactNode } from "react";
import { useStore } from "@nanostores/react";

import { $linkState, $commander } from "@/stores/link.store";
import { telemetryClient } from "@/services/telemetry";
import { pushStatus } from "@/stores/statustext.store";
import {
	PACK_ACTIONS, PACK_OFF_CONFIRM, packCommandBlocked, packResultText, type PackAction, type PackTile,
} from "@/lib/packs";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";

// A pack tile that opens its commands: on, off (confirmed first, since it removes power) and clear faults.
// Cockpit only: the strip renders a bare tile in the view build.

export function PackControl({ tile, children }: { tile: PackTile; children: ReactNode }) {
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const [open, setOpen] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState<PackAction | null>(null);
	const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

	// No extra refusal for "on" while armed: turning a pack back on after a lockout is the recovery.
	// PX4 refuses "off" itself while armed, flying or under load, and the ack says which.
	const blocked = packCommandBlocked(linkState, commander, tile.node);

	async function send(action: PackAction) {
		if (tile.node === null) return;
		setConfirming(false);
		setBusy(action);
		setStatus(null);
		try {
			const ack = await telemetryClient.commandPack(tile.node, action);
			const text = packResultText(tile.pack, action, ack.text || (ack.ok ? "accepted" : "rejected"));
			setStatus({ ok: ack.ok, text });
			// Logged so a switched pack can be found later; severity says whether it took (6 = info, 4 = warning).
			pushStatus(ack.ok ? 6 : 4, text);
		} catch (err) {
			const text = packResultText(tile.pack, action, err instanceof Error ? err.message : "failed");
			setStatus({ ok: false, text });
			pushStatus(4, text);
		} finally {
			setBusy(null);
		}
	}

	return (
		<Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setConfirming(false); }}>
			<PopoverAnchor asChild>
				{/* The tile itself is the trigger: the strip has no room for buttons beside each pack. */}
				<div
					role="button" tabIndex={0}
					onClick={() => setOpen(true)}
					onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(true); } }}
					className="flex flex-1 basis-0 cursor-pointer rounded hover:bg-white/5"
				>
					{children}
				</div>
			</PopoverAnchor>
			<PopoverContent
				side="top"
				className="w-64 border-white/15 bg-black/90 p-2 text-[10px] text-white backdrop-blur"
			>
				<div className="mb-1 flex items-baseline gap-2">
					<span className="uppercase tracking-wide text-white/50">
						{tile.label}{tile.node !== null ? ` (node ${tile.node})` : ""}
					</span>
					<span className="flex-1" />
					<span className={`font-mono ${tile.tone}`}>{tile.value}</span>
				</div>

				{confirming ? (
					<div className="rounded border border-red-500/40 bg-red-500/10 p-1.5">
						<div className="pb-1.5 text-red-200">{PACK_OFF_CONFIRM}</div>
						<div className="flex items-center gap-1">
							<button
								onClick={() => send("off")}
								disabled={blocked !== null || busy !== null}
								className="h-6 rounded border border-red-500/50 px-2 text-red-300 hover:bg-red-500/20 disabled:opacity-30"
							>
								Turn {tile.label} off
							</button>
							<button
								onClick={() => setConfirming(false)}
								className="h-6 rounded border border-white/15 px-2 text-white/70 hover:bg-white/10"
							>
								Cancel
							</button>
						</div>
					</div>
				) : (
					<div className="flex items-center gap-1">
						{PACK_ACTIONS.map(({ action, label, title }) => (
							<button
								key={action}
								onClick={() => (action === "off" ? setConfirming(true) : send(action))}
								disabled={blocked !== null || busy !== null}
								className="h-6 flex-1 rounded border border-white/15 px-2 text-white/80 hover:bg-white/10 disabled:opacity-30"
								title={blocked ?? title}
							>
								{busy === action ? "…" : label}
							</button>
						))}
					</div>
				)}
				{blocked ? (
					<div className="pt-1 text-[9px] text-amber-300/80">{blocked}</div>
				) : busy ? (
					<div className="pt-1 text-[9px] text-white/50">waiting for the pack (up to 6 s)</div>
				) : null}

				{/* What the pack (or PX4) said, not what we asked for. */}
				{status ? (
					<div className={`mt-1 text-[10px] leading-snug ${status.ok ? "text-emerald-400" : "text-red-400"}`}>
						{status.ok ? "✓" : "✗"} {status.text}
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
}

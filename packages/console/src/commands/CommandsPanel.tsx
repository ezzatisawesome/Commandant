"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $linkState, $commander } from "@/link/link.store";
import { telemetryClient } from "@/link/telemetry";
import { pushStatus } from "@/log/log.store";
import { IS_VIEW } from "@/shell/envs";
import { CommandBar } from "@/commands/CommandBar";
import { MESSAGE_IDS, STREAM_CHOICES } from "@/link/protocol.gen";
import { $presence, heldBy } from "@/link/presence.store";

// The command surface: arm/disarm, mode changes, takeoff and RTL, plus stream rates.

// The rates offered here (gs/protocol.py STREAM_CHOICES).
const STREAMS = STREAM_CHOICES.map((label) => ({ id: MESSAGE_IDS[label], label }));

export default function CommandsPanel() {
	const linkState = useStore($linkState);
	const commander = useStore($commander);
	const presence = useStore($presence);
	const [streamId, setStreamId] = useState(STREAMS[0].id);
	const [streamHz, setStreamHz] = useState(10);
	const [streamBusy, setStreamBusy] = useState(false);
	const [streamStatus, setStreamStatus] = useState<{ ok: boolean; text: string } | null>(null);

	// A rate change is a command and can be refused, so the reason the button is dead is named. `null` (an
	// older gs that never answered) is treated optimistically.
	const streamBlocked = linkState !== "alive" ? "no link to the vehicle"
		: commander === false ? heldBy(presence)
		: null;

	async function applyStream() {
		const label = STREAMS.find((s) => s.id === streamId)?.label ?? `msg ${streamId}`;
		const asked = streamHz > 0 ? `${streamHz} Hz` : "off";
		setStreamBusy(true);
		setStreamStatus(null);
		try {
			const ack = await telemetryClient.setStream(streamId, streamHz);
			const text = ack.text || (ack.ok ? "accepted" : "rejected");
			setStreamStatus({ ok: ack.ok, text });
			// Logged so a rate change can be found later; severity says whether it took (6 = info, 4 = warning).
			pushStatus(ack.ok ? 6 : 4, `stream ${label} → ${asked}: ${text}`);
		} catch (err) {
			const text = err instanceof Error ? err.message : "failed";
			setStreamStatus({ ok: false, text });
			pushStatus(4, `stream ${label} → ${asked}: ${text}`);
		} finally {
			setStreamBusy(false);
		}
	}

	return (
		<div className="w-64 text-xs text-white">
			<div className="mb-2 flex items-center justify-between text-[10px] uppercase tracking-wide text-white/50">
				<span>Commands</span>
				{IS_VIEW ? null : (
					<a href="/console" className="normal-case tracking-normal text-sky-300 hover:text-sky-200"
						title="The terminal page: type commands, run scripts, see every command and its answer">Open the console</a>
				)}
			</div>

			{IS_VIEW ? (
				<div className="text-[10px] text-white/40">
					Read-only view. Commanding happens on the ground-station hub.
				</div>
			) : (
				<>
					<CommandBar />

					{/* Stream rates decide what the strip and the HUD can show. */}
					<div className="mt-3 border-t border-white/10 pt-2 text-[10px]">
						<div className="mb-1 uppercase tracking-wide text-white/40">Stream control</div>
						<div className="flex items-center gap-1">
							<select
								value={streamId}
								onChange={(e) => setStreamId(Number(e.target.value))}
								className="h-6 min-w-0 flex-1 rounded border border-white/15 bg-black/60 px-1 text-[10px] text-white"
							>
								{STREAMS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
							</select>
							<input
								type="number" value={streamHz} min={0} max={100}
								onChange={(e) => setStreamHz(Number(e.target.value) || 0)}
								className="h-6 w-12 rounded border border-white/15 bg-transparent px-1 text-right text-[10px] text-white"
								title="Rate (Hz); 0 disables"
							/>
							<button
								onClick={applyStream}
								disabled={streamBlocked !== null || streamBusy}
								className="h-6 rounded border border-white/15 px-2 text-[10px] text-white/80 hover:bg-white/10 disabled:opacity-30"
								title={streamBlocked ?? "Ask PX4 for this rate; the result is reported below and in the log"}
							>
								{streamBusy ? "…" : "Apply"}
							</button>
						</div>
						{streamBlocked ? (
							<div className="pt-1 text-[9px] text-amber-300/80">{streamBlocked}</div>
						) : null}

						{/* What the autopilot said, not what we asked for. */}
						{streamStatus ? (
							<div
								className={`mt-1 truncate text-[10px] ${streamStatus.ok ? "text-emerald-400" : "text-red-400"}`}
								title={streamStatus.text}
							>
								{streamStatus.ok ? "✓" : "✗"} {streamStatus.text}
							</div>
						) : null}
					</div>
				</>
			)}
		</div>
	);
}

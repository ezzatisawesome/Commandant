"use client";

import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/stores/aircraft.store";
import { $practice, $practiceMode } from "@/stores/ops.store";
import { tPlus } from "@/lib/ops";

// Not dismissible: in practice the instruments are live but some of what they show may have been planted.
export default function PracticeBanner() {
	const on = useStore($practiceMode);
	const s = useStore($practice);
	// T+ runs off the frame's monotonic clock, so every console shows the time gs judges by.
	const frame = useStore($hudFrame);
	if (!on) return null;

	const active = s?.events.filter((e) => e.state === "active" || e.state === "firing").length ?? 0;
	const t = s?.active && s.clockUpMs !== null && frame?.upMs !== undefined
		? (frame.upMs - s.clockUpMs) / 1000 : null;

	return (
		<div className="pointer-events-none fixed left-0 right-0 top-0 z-[70]
			border-b border-fuchsia-400/50 bg-fuchsia-500/20 py-1 text-center
			text-[11px] font-semibold uppercase tracking-widest text-fuchsia-200
			backdrop-blur">
			practice — simulated vehicle, faults may be injected
			{s?.active ? (
				<span className="ml-3 font-mono normal-case tracking-normal">
					{t === null ? "session running, clock starts at arm" : tPlus(t)}
					{active ? ` · ${active} fault${active > 1 ? "s" : ""} active` : ""}
				</span>
			) : null}
		</div>
	);
}

"use client";

import { useStore } from "@nanostores/react";

import { $replay } from "@/stores/replay.store";

// Loud and not dismissible: a replay drives every instrument with real numbers from a flight that is over.
export default function ReplayBanner() {
	const replaying = useStore($replay);
	if (!replaying) return null;

	return (
		<div className="pointer-events-none fixed left-0 right-0 top-0 z-[70]
			border-b border-amber-400/50 bg-amber-500/20 py-1 text-center
			text-[11px] font-semibold uppercase tracking-widest text-amber-200
			backdrop-blur">
			replay — recorded flight, not live
		</div>
	);
}

"use client";

import { computed } from "nanostores";
import { useStore } from "@nanostores/react";

import { $aircraftStore, isNum } from "@/stores/aircraft.store";
import { $gsReachable, $linkState } from "@/stores/link.store";
import envs, { IS_VIEW } from "@/lib/envs";

/** What to say when there is nothing to fly, or null when there is.
 *
 *  Two different empty screens looked identical: a globe from orbit, a strip of
 *  dashes and the word "connecting". One means the daemon is not running (or
 *  the page is pointed at the wrong host) and the fix is on this machine; the
 *  other means gs is fine and the vehicle is not talking, and the fix is the
 *  cable, the radio or the simulator. Pure, so the wording is testable. */
export function emptyStateText(
	reachable: boolean, linkState: string, hasVehicleFrame: boolean, endpoint: string, view: boolean,
): { title: string; detail: string } | null {
	if (!reachable) {
		// Once a vehicle has been on screen, the strip's red link dot and the
		// frozen-data badge carry a dropped socket; a card over the last known
		// scene would hide what the operator is trying to read.
		if (hasVehicleFrame) return null;
		return view
			? { title: "No connection to the relay", detail: `Retrying ${endpoint}` }
			: { title: "No ground station", detail: `Nothing is answering at ${endpoint}. Start gs; this page keeps retrying.` };
	}
	if (linkState === "connecting") {
		return view
			? { title: "No flight right now", detail: "Connected. Waiting for the ground station to publish." }
			: { title: "No vehicle", detail: "gs is up and listening for MAVLink. Nothing has been heard yet." };
	}
	return null;
}

// Whether a vehicle has ever been placed on the globe this session. A computed
// boolean, so its subscribers hear about the change and not about every frame.
const $hasPosition = computed($aircraftStore, (f) => f !== null && isNum(f.lat) && isNum(f.lon));

export default function LinkEmptyState() {
	const reachable = useStore($gsReachable);
	const linkState = useStore($linkState);
	const hasFrame = useStore($hasPosition);
	const text = emptyStateText(reachable, linkState, hasFrame, envs.MAVLINK_WS_ENDPOINT, IS_VIEW);
	if (!text) return null;
	return (
		<div role="status" className="pointer-events-none fixed left-1/2 top-[38%] z-30 w-[min(26rem,calc(100vw-2rem))]
			-translate-x-1/2 rounded-md border border-white/15 bg-black/70 px-4 py-3 text-center backdrop-blur">
			<div className="text-[13px] font-semibold uppercase tracking-wide text-white/90">{text.title}</div>
			<div className="pt-1 text-[12px] leading-snug text-white/60">{text.detail}</div>
		</div>
	);
}

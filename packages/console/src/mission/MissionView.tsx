"use client";

import { useStore } from "@nanostores/react";

import { $missionCurrent, $vehicleMission, missionSteps } from "@/mission/mission.store";

// The mission as the vehicle holds it and where PX4 is in it, with nothing to press: the hosted
// (view) build's mission panel, which has no authoring. It reads $vehicleMission, never the draft,
// because PX4's current item is a seq into the vehicle's plan.
export default function MissionView() {
	const vehicle = useStore($vehicleMission);
	const current = useStore($missionCurrent);

	if (vehicle === null) {
		return <div className="w-[22rem] text-[10px] text-white/50">The vehicle&apos;s mission has not been read yet.</div>;
	}
	if (vehicle.length === 0) {
		return <div className="w-[22rem] text-[10px] text-white/50">The vehicle holds no mission.</div>;
	}
	const steps = missionSteps(vehicle, current);
	const now = steps.find((s) => s.state === "current");
	return (
		<div className="flex max-h-[70vh] w-[22rem] max-w-[calc(100vw-5rem)] flex-col">
			<div className="border-b border-white/10 pb-2">
				<div className="text-xs font-semibold text-white">Mission ({steps.length} steps)</div>
				<div className="pt-0.5 text-[10px] text-yellow-300">
					{now ? `Step ${now.seq + 1} of ${steps.length}: ${now.label}` : "not flying this mission"}
				</div>
			</div>
			<div className="overflow-y-auto pt-1 text-[10px]">
				{steps.map((s) => (
					<div key={s.seq} title={`PX4 mission item ${s.seq}`}
						className={`flex items-center gap-2 border-b border-white/5 py-1 ${
							s.state === "current" ? "bg-yellow-400/15 text-yellow-200"
								: s.state === "done" ? "text-white/35" : "text-white/80"}`}>
						<span className="w-5 text-right">{s.seq + 1}</span>
						<span className="w-4">{s.state === "done" ? "✓" : s.state === "current" ? "▶" : ""}</span>
						<span className="flex-1">{s.label}</span>
						<span className="text-white/50">{s.detail}</span>
					</div>
				))}
			</div>
		</div>
	);
}

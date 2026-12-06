"use client";

import { useState } from "react";

import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { ConfirmBox } from "@/commands/ConfirmBox";
import { useTypedCommand } from "@/commands/outcome";
import { BAR, CAPTION, PANE, TITLE } from "@/shell/ui";
import { useAircraftFiles, useWriteBlocked } from "./common";
import { SensorsTab } from "./SensorsTab";
import { RadioTab } from "./RadioTab";
import { FlightModesTab } from "./FlightModesTab";
import { ActuatorsTab } from "./ActuatorsTab";
import { PowerTab } from "./PowerTab";

const TABS = [["sensors", "Sensors"], ["radio", "Radio"], ["modes", "Flight modes"], ["actuators", "Actuators"], ["power", "Power"]] as const;
type Tab = (typeof TABS)[number][0];

// The Setup page, inside the shell like Flight and Console. Every write here is the command holder's, only while
// disarmed (gs refuses it otherwise), shown as a diff first and read back from the board after.
export default function SetupApp() {
	const [tab, setTab] = useState<Tab>("sensors");
	const files = useAircraftFiles();
	const blocked = useWriteBlocked();
	// A confirmation word asked by any tab's button is answered here, once.
	const { send, status } = useTypedCommand();

	return (
		<div className="fixed inset-x-0 bottom-[var(--strip-h,0px)] top-[calc(var(--bar-h,56px)+0.5rem)] flex flex-col gap-2 overflow-hidden bg-neutral-950 px-3 pb-3 text-white">
			<section aria-label="Setup" className={`${PANE} flex-1`}>
				<div className={BAR}>
					<span className={TITLE}>Setup</span>
					<div className="flex rounded-md border border-white/15 text-[11px]" role="tablist">
						{TABS.map(([k, label]) => (
							<button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
								className={`px-2 py-0.5 ${tab === k ? "bg-white/15 text-white" : "text-white/55 hover:text-white"}`}>{label}</button>
						))}
					</div>
					<span className="flex-1" />
					<span className={CAPTION}>{files.name ? `aircraft ${files.name}` : files.reason}</span>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto p-3">
					{blocked ? <div className="mb-2 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">Read-only now: {blocked}.</div> : null}
					<ConfirmBox onSend={send} />
					{status ? <div className={`mb-2 text-[11px] ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
					<ErrorBoundary name={tab}>
						{tab === "sensors" ? <SensorsTab /> : tab === "radio" ? <RadioTab files={files} /> : tab === "modes" ? <FlightModesTab files={files} />
							: tab === "actuators" ? <ActuatorsTab files={files} /> : <PowerTab />}
					</ErrorBoundary>
				</div>
			</section>
		</div>
	);
}

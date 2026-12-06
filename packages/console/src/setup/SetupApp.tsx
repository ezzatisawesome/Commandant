"use client";

import { useEffect, useState } from "react";

import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { saira } from "@/shell/fonts";
import { ConfirmBox } from "@/commands/ConfirmBox";
import { useTypedCommand } from "@/commands/outcome";
import { useAircraftFiles, useWriteBlocked } from "./common";
import { SensorsTab } from "./SensorsTab";
import { RadioTab } from "./RadioTab";
import { FlightModesTab } from "./FlightModesTab";
import { ActuatorsTab } from "./ActuatorsTab";
import { PowerTab } from "./PowerTab";
import { FirmwareTab } from "./FirmwareTab";
import dynamic from "next/dynamic";

// The full parameter list and the airframe view: big, so loaded only when their tab opens.
const ParamEditor = dynamic(() => import("@/params/ParamEditor"), { ssr: false });
const AirframeConfig = dynamic(() => import("@/params/AirframeConfig"), { ssr: false });

const TABS = [["sensors", "Sensors"], ["radio", "Radio"], ["modes", "Flight modes"], ["actuators", "Actuators"], ["power", "Power"], ["firmware", "Firmware"], ["params", "Parameters"], ["airframe", "Airframe"]] as const;
type Tab = (typeof TABS)[number][0];

// The Setup page: sections straight on the page, no box around them. Every write here is the command holder's,
// only while disarmed (gs refuses it otherwise), shown as a diff first and read back from the board after.
export default function SetupApp() {
	const [tab, setTab] = useState<Tab>("sensors");
	// `/setup?tab=radio` opens that tab (the Flight dock's Radio panel links its Calibrate here).
	useEffect(() => {
		const want = new URLSearchParams(window.location.search).get("tab");
		const hit = TABS.find(([k]) => k === want);
		if (hit) setTab(hit[0]);
	}, []);
	const files = useAircraftFiles();
	const blocked = useWriteBlocked();
	// A confirmation word asked by any tab's button is answered here, once.
	const { send, status } = useTypedCommand();

	return (
		<div className="fixed inset-x-0 bottom-[var(--strip-h,0px)] top-[calc(var(--bar-h,56px)+0.5rem)] overflow-y-auto bg-neutral-950 text-white">
			<div className="mx-auto max-w-4xl px-4 pb-8 pt-2">
				<div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 border-b border-white/10 pb-2" role="tablist">
					{TABS.map(([k, label]) => (
						<button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
							className={`${saira.className} text-[15px] font-semibold uppercase tracking-wider ${tab === k ? "text-white" : "text-white/40 hover:text-white/75"}`}>{label}</button>
					))}
				</div>
				{blocked ? <div className="mt-2 text-[11px] text-amber-300/90">Read-only: {blocked}</div> : null}
				<div className="mt-2"><ConfirmBox onSend={send} /></div>
				{status ? <div className={`mb-2 text-[11px] ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
				<div className="mt-3">
					<ErrorBoundary name={tab}>
						{tab === "sensors" ? <SensorsTab /> : tab === "radio" ? <RadioTab files={files} /> : tab === "modes" ? <FlightModesTab files={files} />
							: tab === "actuators" ? <ActuatorsTab files={files} /> : tab === "power" ? <PowerTab /> : tab === "firmware" ? <FirmwareTab />
							: tab === "params" ? <ParamEditor /> : <AirframeConfig />}
					</ErrorBoundary>
				</div>
			</div>
		</div>
	);
}

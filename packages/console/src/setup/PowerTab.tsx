"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { $commander, $linkState } from "@/link/link.store";
import { useTypedCommand } from "@/commands/outcome";
import { MPPT_ALGORITHMS, MPPT_VMAX_PARAM } from "@/link/protocol.gen";
import { $presence, heldBy } from "@/link/presence.store";
import { Button } from "@/shell/button";
import { IS_VIEW } from "@/shell/envs";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import type { TelemetryFrame } from "@/types/app";
import { useBoard } from "./common";
import { mpptPrecheck } from "./mppt";

const SLOTS = [1, 2, 3, 4] as const;
const FAULTS: [number, string][] = [[1, "over-voltage"], [2, "under-voltage"], [4, "over-current"], [8, "over-temperature"]];

function val(f: TelemetryFrame | null, slot: number, k: string): number | undefined {
	return (f as Record<string, number | undefined> | null)?.[`mppt${slot}${k}`];
}

// The solar MPPTs gs was told about (--mppts), each with what it reports and the settings PX4 relays to it
// (MAV_CMD_USER_1, gs mppt.py). Every setting goes through the one command path: an output off asks OFF, a
// setpoint asks SET, and each is done only when the MPPT reports back the value sent. PX4 is the authority on
// ranges (UAVCAN_MPPT_VMAX); this page says so first where it can.
export function PowerTab() {
	const f = useStore($hudFrame);
	const link = useStore($linkState);
	const commander = useStore($commander);
	const board = useBoard();
	const presence = useStore($presence);
	const vmax = board[MPPT_VMAX_PARAM];
	const present = SLOTS.filter((s) => val(f, s, "Node") !== undefined);
	const blocked = IS_VIEW ? "the read-only view" : link !== "alive" ? "no link to the vehicle" : commander === false ? heldBy(presence) : null;

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<div className={CAPTION}>
				Battery packs are switched from their tiles on the telemetry strip (on, off, clear faults; off is refused armed by PX4).
				{" "}{MPPT_VMAX_PARAM}: {vmax === undefined ? "not read" : `${vmax} V`}.
			</div>
			{present.length === 0 ? <div className={CAPTION}>No MPPT in the frame: gs shows the MPPTs it is started with (--mppts 124,125).</div> : null}
			{present.map((slot) => <Mppt key={slot} slot={slot} f={f} vmax={vmax} blocked={blocked} armed={f?.armed} />)}
		</div>
	);
}

function Mppt({ slot, f, vmax, blocked, armed }: { slot: number; f: TelemetryFrame | null; vmax: number | undefined; blocked: string | null; armed: boolean | undefined }) {
	const node = val(f, slot, "Node") as number;
	const { send, status } = useTypedCommand();
	const [draft, setDraft] = useState<Record<string, string>>({});
	const faults = val(f, slot, "Faults") ?? 0;
	const age = f?.ages?.[`mppt${slot}`];
	const n = (k: string, unit: string, dp = 1) => { const v = val(f, slot, k); return v === undefined || v === null ? "—" : `${v.toFixed(dp)} ${unit}`; };

	function set(field: string, value: number) {
		send(`mppt ${node} ${field} ${value}`);
	}

	const setpoint = (field: "vout_set" | "cvt_set", label: string) => {
		const raw = draft[field] ?? "";
		const v = Number(raw);
		const why = raw === "" ? null : mpptPrecheck(field, v, vmax);
		return (
			<div className="flex items-center gap-1.5">
				<span className="w-16">{label}</span>
				<input value={raw} onChange={(e) => setDraft((d) => ({ ...d, [field]: e.target.value }))} placeholder="V"
					className="h-6 w-16 rounded border border-white/15 bg-transparent px-1 text-right font-mono text-[11px]" />
				<Button size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked || raw === "" || !!why}
					title={why ?? blocked ?? `asks SET, then PX4 relays it; done when the MPPT reports ${raw} back`} onClick={() => set(field, v)}>Set</Button>
				{why ? <span className="text-amber-300">{why}</span> : null}
			</div>
		);
	};

	return (
		<section className="rounded border border-white/10 p-2">
			<div className="flex flex-wrap items-center gap-3">
				<span className="font-semibold">MPPT {slot} · node {node}</span>
				{typeof age === "number" && age > 5000 ? <span className="text-red-400">silent {Math.round(age / 1000)} s</span> : null}
				<span>array {n("InV", "V")} {n("InA", "A", 2)} {n("InW", "W", 0)}</span>
				<span>bus {n("OutV", "V")} {n("OutA", "A", 2)} {n("OutW", "W", 0)}</span>
				<span>{n("TempC", "°C", 0)}</span>
				<span className={faults ? "text-red-400" : "text-emerald-400/80"}>{faults ? FAULTS.filter(([b]) => faults & b).map(([, w]) => w).join(", ") : "no faults"}</span>
			</div>
			<div className="mt-2 grid gap-1.5 sm:grid-cols-2">
				<div className="flex items-center gap-1.5">
					<span className="w-16">output</span>
					<Button size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked} onClick={() => set("output", 1)}
						title="PX4 turns it on only after a vout_set at or below its cap">On</Button>
					<Button size="sm" variant="destructive" className={SMALL_BTN} disabled={!!blocked || armed !== false}
						title={armed !== false ? "only while disarmed (gs refuses it armed)" : "asks OFF: removes its charge from the bus"} onClick={() => set("output", 0)}>Off</Button>
				</div>
				<div className="flex items-center gap-1.5">
					<span className="w-16">dcdc_en</span>
					<Button size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked} onClick={() => set("dcdc_en", 1)} title="always charge">1 always</Button>
					<Button size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked} onClick={() => set("dcdc_en", 0)} title="charge only while armed">0 armed only</Button>
				</div>
				{setpoint("vout_set", "vout_set")}
				{setpoint("cvt_set", "cvt_set")}
				<div className="flex items-center gap-1.5 sm:col-span-2">
					<span className="w-16">algorithm</span>
					{Object.entries(MPPT_ALGORITHMS).map(([v, name]) => (
						<Button key={v} size="sm" variant="outline" className={SMALL_BTN} disabled={!!blocked} title={`${name}; applies at the next output-on`}
							onClick={() => set("algorithm", Number(v))}>{v}: {name}</Button>
					))}
				</div>
			</div>
			<div className={`${CAPTION} mt-1`}>The MPPT does not report its setpoints, so a setting is shown against nothing; it is done only when the MPPT reports the value sent.</div>
			{status ? <div className={`mt-1 ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
		</section>
	);
}

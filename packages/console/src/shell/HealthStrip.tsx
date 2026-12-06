"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { $linkState } from "@/link/link.store";
import { $params, $paramProgress, $paramsStale } from "@/params/params.store";
import { $missionItems, $vehicleMission, missionMatchesVehicle } from "@/mission/mission.store";
import { GROUP_STALE_MS, distanceM, groupAgeMs, isNum } from "@/scene/flightGeometry";
import { heartbeatStaleMs } from "@/shell/strip";
import { LANDED_LABEL, preflightChecks, preflightVerdict } from "@/shell/preflight";

// GPS fix-type labels (GPS_RAW_INT.fix_type).
const GPS_FIX = ["NO GPS", "NO FIX", "2D", "3D", "DGPS", "RTK→", "RTK"];

function Chip({ label, ok, warn, text, title }: {
	label: string; ok?: boolean; warn?: boolean; text: string; title?: string;
}) {
	// `ok` is green, else `warn` is amber, else red.
	const color = ok ? "text-emerald-400 border-emerald-400/30"
		: warn ? "text-amber-400 border-amber-400/30"
		: "text-red-400 border-red-400/30";
	return (
		<div title={title}
			className={`flex items-center gap-1 rounded border px-1.5 py-0.5 ${color}`}>
			<span className="text-[9px] uppercase tracking-wide text-white/40">{label}</span>
			<span className="font-mono text-[10px]">{text}</span>
		</div>
	);
}

// The "is it safe to fly" chips (EKF, GPS, failsafe, battery), pinned to the strip so they never need a click.
export function HealthStrip() {
	const f = useStore($hudFrame);
	const linkState = useStore($linkState);

	// A chip whose stream stopped must not read healthy: after a vehicle reboot the frame is fresh but these are not.
	const cold = (group: string): boolean => {
		const age = groupAgeMs(f?.ages, group);
		return isNum(age) && age > GROUP_STALE_MS;
	};
	const ekfCold = cold("ekf");
	const gpsCold = cold("gps");
	const healthCold = cold("health");

	const ekfKnown = f?.ekfOk !== undefined && !ekfCold;
	const fix = gpsCold ? undefined : f?.gpsFix;
	const sats = gpsCold ? undefined : f?.gpsSats;
	const fsActive = f?.failsafe === true;
	const hbStale = heartbeatStaleMs(linkState, f?.dataAgeMs) !== undefined;
	// A stale battery warning is still shown (it is latched), but marked stale.
	const batt = f?.batteryWarning ?? null;
	const staleTitle = (secs: number) =>
		`this stream stopped ${secs.toFixed(0)} s ago — the autopilot is not `
		+ `reporting it, so this is not a current reading`;

	return (
		<div className="flex flex-wrap items-center gap-1">
			<Chip
				label="EKF"
				ok={f?.ekfOk === true && !ekfCold}
				warn={!ekfKnown}
				text={ekfCold ? "stale" : ekfKnown ? (f?.ekfOk ? "OK" : "BAD") : "—"}
				title={ekfCold ? staleTitle(groupAgeMs(f?.ages, "ekf")! / 1000) : undefined}
			/>
			<Chip
				label="GPS"
				ok={typeof fix === "number" && fix >= 3}
				warn={typeof fix !== "number" || (fix >= 2 && fix < 3)}
				text={gpsCold ? "stale"
					: typeof fix !== "number" ? "—"
					: `${GPS_FIX[fix] ?? fix}${typeof sats === "number" ? ` ${sats}` : ""}`}
				title={gpsCold ? staleTitle(groupAgeMs(f?.ages, "gps")! / 1000) : undefined}
			/>
			{/* Failsafe rides the heartbeat: on a stale link "clear" is not current, and an active one stays red. */}
			<Chip label="FS" ok={f?.failsafe === false && !hbStale} warn={f?.failsafe === undefined || (hbStale && !fsActive)}
				text={f?.failsafe === undefined ? "—" : fsActive ? (hbStale ? "ACTIVE (stale)" : "ACTIVE") : hbStale ? "stale" : "clear"}
				title={hbStale ? "no heartbeat from the vehicle: this is the last failsafe state heard, not the current one" : undefined} />
			{f?.landedState ? (
				// PX4's own answer to "is it flying", not one guessed from altitude.
				<Chip label="STATE" ok={!cold("landed")} warn
					text={cold("landed") ? "stale" : LANDED_LABEL[f.landedState]}
					title={cold("landed") ? staleTitle(groupAgeMs(f?.ages, "landed")! / 1000)
						: "PX4's landed state (EXTENDED_SYS_STATE)"} />
			) : null}
			<HomeChip />
			{batt ? (
				<Chip label="BATT" ok={false} text={healthCold ? `${batt} (stale)` : batt}
					title={healthCold
						? staleTitle(groupAgeMs(f?.ages, "health")! / 1000)
						: undefined} />
			) : null}
			{f?.armed ? null : <PreArm />}
		</div>
	);
}

// Where RTL goes and how far that is; red when PX4 has no home.
function HomeChip() {
	const f = useStore($hudFrame);
	if (!f) return null;
	const home = isNum(f.homeLat) && isNum(f.homeLon);
	const here = isNum(f.lat) && isNum(f.lon);
	const d = home && here ? distanceM(f.lat!, f.lon!, f.homeLat!, f.homeLon!) : null;
	const text = !home ? "none"
		: d === null ? "set"
		: d < 1000 ? `${d.toFixed(0)} m` : `${(d / 1000).toFixed(1)} km`;
	return (
		<Chip label="HOME" ok={home} text={text}
			title={home
				? `RTL returns to ${f.homeLat!.toFixed(6)}, ${f.homeLon!.toFixed(6)}`
					+ (isNum(f.homeAlt) ? ` (${f.homeAlt!.toFixed(0)} m MSL)` : "")
				: "PX4 has not set a home position: RTL has nowhere to return to"} />
	);
}

// Pre-arm go/no-go (shell/preflight.ts), shown only while disarmed. Advisory: PX4's arming checks decide.
function PreArm() {
	const [open, setOpen] = useState(false);
	const frame = useStore($hudFrame);
	const linkState = useStore($linkState);
	const params = useStore($params);
	const progress = useStore($paramProgress);
	const paramsStale = useStore($paramsStale);
	const items = useStore($missionItems);
	const vehicle = useStore($vehicleMission);
	const checks = preflightChecks({
		frame, linkState,
		paramCount: Object.keys(params).length,
		paramsReading: progress !== null,
		paramsStale,
		missionItems: items.length,
		missionOnVehicle: missionMatchesVehicle(items, vehicle),
	});
	const v = preflightVerdict(checks);
	const mark = { go: "●", nogo: "▲", unknown: "○" } as const;
	const tone = { go: "text-emerald-400", nogo: "text-red-400", unknown: "text-amber-300" } as const;
	return (
		<div className="relative">
			<button onClick={() => setOpen((o) => !o)}
				title={checks.map((c) => `${mark[c.state]} ${c.label}: ${c.detail}`).join("\n")}>
				<Chip label="PRE-ARM" ok={v.state === "go"} warn={v.state === "unknown"} text={v.summary} />
			</button>
			{open ? (
				<ul className="absolute bottom-full left-0 z-20 mb-1 w-72 space-y-0.5 rounded border
					border-white/15 bg-black/90 p-2 text-[10px] leading-snug backdrop-blur">
					{checks.map((c) => (
						<li key={c.key} className="flex gap-1.5">
							<span aria-hidden className={tone[c.state]}>{mark[c.state]}</span>
							<span className="w-16 shrink-0 text-white/60">{c.label}</span>
							<span className="text-white/80">{c.detail}</span>
						</li>
					))}
					<li className="pt-1 text-white/35">Advisory: PX4&apos;s own checks decide whether it arms.</li>
				</ul>
			) : null}
		</div>
	);
}

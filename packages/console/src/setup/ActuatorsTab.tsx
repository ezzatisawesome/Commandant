"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { useTypedCommand } from "@/commands/outcome";
import { $hudFrame } from "@/link/aircraft.store";
import { ACTUATOR_TEST_MAX_S } from "@/link/protocol.gen";
import { $aircraftParams } from "@/params/aircraftParams.store";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import { funcName, outputRows, testPwm, type OutputRow } from "./outputs";
import { useBoard, useWriteBlocked, type AircraftFiles } from "./common";
import { SurfaceViewer } from "./SurfaceViewer";
import { channelDeg, effect, surfacesNow, type SurfaceNow } from "./surfaces";

// The board's outputs, read from its params, each testable (MAV_CMD_ACTUATOR_TEST through the one command path:
// disarmed only, a motor only after PROPOFF is typed), and the aircraft drawn with each surface at the angle its
// output's pulse makes through AircraftSim's surface map (setup/surfaces.ts), each labelled with where that map came
// from. A surface without a map, or without a pulse, is drawn neutral and says why. The mapping itself is shown, not
// edited: it is AircraftSim's (px4.toml's outputs, airframe.toml's [[controls.surface]]).
export function ActuatorsTab({ files }: { files: AircraftFiles }) {
	const board = useBoard();
	const blocked = useWriteBlocked();
	const rows = outputRows(board);
	const { send, status } = useTypedCommand();
	const [value, setValue] = useState<Record<string, number>>({});
	const [testing, setTesting] = useState<{ row: OutputRow; pwm: number | null; until: number } | null>(null);
	const controls = useStore($aircraftParams)?.controls ?? null;
	const frame = useStore($hudFrame) as Record<string, unknown> | null;
	const now = controls ? surfacesNow(controls, rows, frame, testing ? { output: testing.row.output, pwm: testing.pwm } : null) : null;

	useEffect(() => {
		if (!testing) return;
		const t = setTimeout(() => setTesting(null), Math.max(0, testing.until - Date.now()));
		return () => clearTimeout(t);
	}, [testing]);

	function test(row: OutputRow) {
		const v = value[row.output] ?? 0;
		const sent = send(`actuator ${row.kind} ${row.n} ${v} ${ACTUATOR_TEST_MAX_S}`);
		if (sent) setTesting({ row, pwm: testPwm(row, v), until: Date.now() + ACTUATOR_TEST_MAX_S * 1000 });
	}

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<section>
				<SurfaceViewer deg={now ? channelDeg(now) : NO_MODEL} />
				{testing ? <div className="mt-1 text-[11px] text-sky-300">Testing {testing.row.output}: {testing.pwm ?? "?"} µs</div> : null}
				{now ? <SurfaceList now={now} /> : (
					<div className={`${CAPTION} mt-1`}>No surface model: {files.reason ?? "AircraftSim stated no [[controls.surface]] for this aircraft"}. Surfaces are drawn neutral.</div>
				)}
			</section>

			{rows.length === 0 ? <div className={CAPTION}>Connect the board to see and test its outputs.</div> : (
			<section title={`Which output drives what is ${files.name ?? "the aircraft"}'s px4.toml ([[actuators]]): change it there`}>
				<div className="grid grid-cols-[3.5rem_5rem_7rem_8rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-[11px]">
					<span className="text-white/40">output</span><span className="text-white/40">function</span><span className="text-white/40">surface</span>
					<span className="text-white/40" title="PWM min / disarmed / max">PWM</span><span className="text-white/40">test</span>
					{rows.map((r) => {
						const v = value[r.output] ?? 0;
						return [
							<span key={`a${r.output}`} className="font-mono">{r.output}</span>,
							<span key={`b${r.output}`}>{funcName(r)}</span>,
							<span key={`c${r.output}`} className="truncate">{r.surface ?? (r.kind === "motor" ? "motor" : "—")}</span>,
							<span key={`d${r.output}`} className="font-mono text-white/60">{r.min ?? "?"}/{r.disarmed ?? "?"}/{r.max ?? "?"}</span>,
							r.kind === "other" || r.n === null ? <span key={`e${r.output}`} className={CAPTION}>—</span> : (
								<span key={`e${r.output}`} className="flex items-center gap-1.5">
									<input type="range" min={r.kind === "motor" ? 0 : -1} max={1} step={0.05} value={v}
										onChange={(e) => setValue((x) => ({ ...x, [r.output]: Number(e.target.value) }))} className="w-28" />
									<span className="w-10 font-mono">{v.toFixed(2)}</span>
									<span className="w-14 font-mono text-white/50">{testPwm(r, v) ?? "?"} µs</span>
									<Button size="sm" variant={r.kind === "motor" ? "destructive" : "outline"} className={SMALL_BTN} disabled={!!blocked}
										title={blocked ?? `hold ${r.output} at ${v} for ${ACTUATOR_TEST_MAX_S} s`} onClick={() => test(r)}>
										Test
									</Button>
								</span>
							),
						];
					})}
				</div>
				{board.COM_MOT_TEST_EN === 0 ? <div className="mt-1 text-amber-300" title="COM_MOT_TEST_EN = 0">PX4 has actuator testing off: it will refuse a test.</div> : null}
				{status ? <div className={`mt-1 ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
			</section>
			)}
		</div>
	);
}

/** Without AircraftSim's surface maps no angle is drawn: a guess would show a deflection the aircraft may not make. */
const NO_MODEL: Record<string, number | null> = { aileron: null, elevator: null, rudder: null };

const BADGE = "rounded px-1 py-px text-[9px] font-medium";

/** Each surface: its output, pulse and deflection now, and where its map came from ("estimate" until measured). */
function SurfaceList({ now }: { now: SurfaceNow[] }) {
	return (
		<div className="mt-2 grid grid-cols-[4.5rem_4.5rem_4rem_4rem_8rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-[11px]" data-testid="surface-list">
			<span className="text-white/40">surface</span><span className="text-white/40">kind</span><span className="text-white/40">output</span>
			<span className="text-white/40">pulse</span><span className="text-white/40" title="aero standard: pitch + TE down, roll + right aileron TE down, yaw + TE left">deflection</span>
			<span className="text-white/40">map</span>
			{now.map(({ surface: s, us, from, deg, why }) => [
				<span key={`a${s.name}`} className="font-medium">{s.name}</span>,
				<span key={`b${s.name}`} className="text-white/60">{s.kind === "all_moving" ? "all-moving" : "hinged"}</span>,
				<span key={`c${s.name}`} className="font-mono" title={s.output ? `${s.output.minUs}-${s.output.maxUs} µs, disarmed ${s.output.disarmedUs}${s.output.reversed ? ", reversed" : ""}` : undefined}>
					{s.output?.output ?? "—"}{s.output?.reversed ? <span className="text-white/40"> rev</span> : null}
				</span>,
				<span key={`d${s.name}`} className="font-mono text-white/60" title={why ?? (from === "test" ? "the actuator test's pulse" : "the board's live pulse")}>{us === null ? "—" : `${us} µs`}</span>,
				<span key={`e${s.name}`} className="font-mono" title={why ?? s.convention ?? undefined}>{deg === null ? "neutral" : `${deg >= 0 ? "+" : ""}${deg.toFixed(1)}°`}{deg ? <span className="text-white/40"> {effect(s.axis, deg)}</span> : null}</span>,
				<span key={`f${s.name}`} className="flex min-w-0 items-center gap-1.5" title={`${s.pwmUs.map((p, i) => `${p} µs ${s.deflectionDeg[i]}°`).join(", ")} — ${s.source}`}>
					<span className={`${BADGE} ${s.measured ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}`}>{s.measured ? "measured" : "estimate"}</span>
					<span className="truncate text-white/50">{s.source}</span>
				</span>,
			])}
		</div>
	);
}

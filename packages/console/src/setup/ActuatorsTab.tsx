"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { $hudFrame } from "@/link/aircraft.store";
import { useTypedCommand } from "@/commands/outcome";
import { ACTUATOR_TEST_MAX_S } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import { deflectionAt, framePwm, funcName, outputRows, testPwm, type OutputRow, type SurfaceModel } from "./outputs";
import { useBoard, useWriteBlocked, type AircraftFiles } from "./common";
import { SurfaceViewer } from "./SurfaceViewer";

/** The glb's surface channel a model surface or an output's surface drives. */
function channelOf(name: string): "aileron" | "elevator" | "rudder" | null {
	return name.includes("aileron") ? "aileron" : name.includes("elevator") ? "elevator" : name.includes("rudder") ? "rudder" : null;
}

// The board's outputs, read from its params, each testable (MAV_CMD_ACTUATOR_TEST through the one command path:
// disarmed only, a motor only after PROPOFF is typed), and the aircraft drawn with each surface where the
// airframe's measured kinematics put it: at the tested output's commanded PWM, otherwise at the PWM gs reports in
// flight. The mapping itself is shown, not edited: it is AircraftSim's px4.toml's.
export function ActuatorsTab({ files }: { files: AircraftFiles }) {
	const board = useBoard();
	const f = useStore($hudFrame);
	const blocked = useWriteBlocked();
	const rows = outputRows(board);
	const { send, status } = useTypedCommand();
	const [value, setValue] = useState<Record<string, number>>({});
	const [testing, setTesting] = useState<{ row: OutputRow; pwm: number | null; until: number } | null>(null);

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

	// Each surface's angle: the model the airframe states, at the PWM being tested or flown; never a guess.
	const byOutput = new Map(files.surfaces.map((s) => [s.output, s]));
	const deg: Record<string, number | null> = { aileron: null, elevator: null, rudder: null };
	const pwmNow: Record<string, number | null> = {};
	for (const s of files.surfaces) {
		const ch = channelOf(s.name);
		if (!ch) continue;
		const pwm = testing?.row.output === s.output ? testing.pwm : framePwm(f?.[ch]);
		pwmNow[s.output] = pwm;
		deg[ch] = pwm === null ? null : deflectionAt(s, pwm);
	}
	const noModel = files.surfaces.length === 0;

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<div className="rounded border border-sky-400/30 bg-sky-400/10 p-2 text-[11px] text-sky-100">
				Which output drives what is the aircraft&apos;s configuration, owned by AircraftSim&apos;s px4.toml
				({files.name ?? "not configured here"}: [[actuators]], &quot;@wiring&quot;). This page shows and tests it; change it there.
			</div>

			<section>
				<SurfaceViewer deg={deg} />
				{noModel ? (
					<div className="mt-1 text-amber-300">
						No kinematic model in airframe.toml ([[controls.surface]]): the surfaces are drawn neutral, and each output&apos;s PWM is shown instead of an angle.
						{files.reason ? ` (${files.reason})` : ""}
					</div>
				) : null}
				{files.problems.map((p) => <div key={p} className="text-amber-300">{p}</div>)}
				{testing ? <div className={`${CAPTION} mt-1`}>Testing {testing.row.output}: {testing.pwm ?? "?"} µs commanded.</div> : null}
			</section>

			<section>
				<div className="grid grid-cols-[3.5rem_5rem_7rem_8rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1 text-[11px]">
					<span className="text-white/50">output</span><span className="text-white/50">function</span><span className="text-white/50">surface</span>
					<span className="text-white/50">PWM min/dis/max</span><span className="text-white/50">test</span>
					{rows.map((r) => {
						const model: SurfaceModel | undefined = byOutput.get(r.output);
						const v = value[r.output] ?? 0;
						const pwm = pwmNow[r.output];
						return [
							<span key={`a${r.output}`} className="font-mono">{r.output}</span>,
							<span key={`b${r.output}`}>{funcName(r)}</span>,
							<span key={`c${r.output}`} className="truncate">{r.surface ?? (r.kind === "motor" ? "motor" : "—")}
								{model && pwm !== null && pwm !== undefined ? <span className="text-sky-300"> {deflectionAt(model, pwm).toFixed(1)}°</span> : null}</span>,
							<span key={`d${r.output}`} className="font-mono text-white/60">{r.min ?? "?"}/{r.disarmed ?? "?"}/{r.max ?? "?"}</span>,
							r.kind === "other" || r.n === null ? <span key={`e${r.output}`} className={CAPTION}>not testable here</span> : (
								<span key={`e${r.output}`} className="flex items-center gap-1.5">
									<input type="range" min={r.kind === "motor" ? 0 : -1} max={1} step={0.05} value={v}
										onChange={(e) => setValue((x) => ({ ...x, [r.output]: Number(e.target.value) }))} className="w-28" />
									<span className="w-10 font-mono">{v.toFixed(2)}</span>
									<span className="w-14 font-mono text-white/50">{testPwm(r, v) ?? "?"} µs</span>
									<Button size="sm" variant={r.kind === "motor" ? "destructive" : "outline"} className={SMALL_BTN} disabled={!!blocked}
										title={blocked ?? `hold ${r.output} at ${v} for ${ACTUATOR_TEST_MAX_S} s`} onClick={() => test(r)}>
										Test {ACTUATOR_TEST_MAX_S} s
									</Button>
								</span>
							),
						];
					})}
				</div>
				{rows.length === 0 ? <div className={CAPTION}>No output functions read from the board yet (PWM_*_FUNCn).</div> : null}
				<div className={`${CAPTION} mt-1`}>
					PX4 actuator testing: {board.COM_MOT_TEST_EN === undefined ? "COM_MOT_TEST_EN not read" : board.COM_MOT_TEST_EN ? "enabled" : "DISABLED (COM_MOT_TEST_EN = 0): PX4 will refuse"}.
					{blocked ? ` Tests only when: ${blocked}.` : ""}
				</div>
				{status ? <div className={`mt-1 ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
			</section>
		</div>
	);
}

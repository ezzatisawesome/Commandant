"use client";

import { useEffect, useState } from "react";

import { useTypedCommand } from "@/commands/outcome";
import { ACTUATOR_TEST_MAX_S } from "@/link/protocol.gen";
import { Button } from "@/shell/button";
import { CAPTION, SMALL_BTN } from "@/shell/ui";
import { funcName, outputRows, testPwm, type OutputRow } from "./outputs";
import { useBoard, useWriteBlocked, type AircraftFiles } from "./common";
import { SurfaceViewer } from "./SurfaceViewer";

/** No surface is drawn at an angle until AircraftSim states the servo kinematics (PWM to deflection): a guess
 *  would show a deflection the aircraft may not make. */
const NEUTRAL: Record<string, number | null> = { aileron: null, elevator: null, rudder: null };

// The board's outputs, read from its params, each testable (MAV_CMD_ACTUATOR_TEST through the one command path:
// disarmed only, a motor only after PROPOFF is typed), and the aircraft drawn with its surfaces neutral: no surface
// model yet (AircraftSim will own the servo kinematics). The mapping itself is shown, not edited: it is
// AircraftSim's px4.toml's.
export function ActuatorsTab({ files }: { files: AircraftFiles }) {
	const board = useBoard();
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

	return (
		<div className="flex flex-col gap-3 text-[12px]">
			<section>
				<SurfaceViewer deg={NEUTRAL} />
				<div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
					<span className="rounded bg-white/5 px-1 py-px text-[9px] text-white/45"
						title={`Which output drives what is ${files.name ?? "the aircraft"}'s px4.toml ([[actuators]], "@wiring"): change it there`}>wiring from px4.toml</span>
					<span className="text-white/50">No surface model yet: surfaces drawn neutral.</span>
					{testing ? <span className="text-sky-300">Testing {testing.row.output}: {testing.pwm ?? "?"} µs</span> : null}
				</div>
			</section>

			<section>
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
				{rows.length === 0 ? <div className={CAPTION}>No output functions read from the board yet (PWM_*_FUNCn).</div> : null}
				{board.COM_MOT_TEST_EN === 0 ? <div className="mt-1 text-amber-300" title="COM_MOT_TEST_EN = 0">PX4 has actuator testing off: it will refuse a test.</div> : null}
				{status ? <div className={`mt-1 ${status.ok === false ? "text-red-400" : status.ok ? "text-emerald-400" : "text-white/50"}`}>{status.text}</div> : null}
			</section>
		</div>
	);
}

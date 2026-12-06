"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { Check } from "lucide-react";

import { $linkState } from "@/link/link.store";
import { $preflight } from "@/link/preflight.store";
import { telemetryClient } from "@/link/telemetry";
import { pushStatus } from "@/log/log.store";
import { Button } from "@/shell/button";
import { SMALL_BTN } from "@/shell/ui";
import { useWriteBlocked } from "./common";
import { $firmware, flashPhase, type FirmwareImage } from "./firmware.store";

// Flash the board from here (gs flash.py, which runs Commandant's router/flash.sh): what the board runs, the images
// in gs's declared folder, what will happen, and one Flash that asks for a typed word. Commander only, while known
// disarmed (gs refuses otherwise). The script's words stream in as it runs; the link drops while the board is
// flashed and the tab says so until the board is back.

const when = (ms: number) => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function FirmwareTab() {
	const fw = useStore($firmware);
	const link = useStore($linkState);
	const pf = useStore($preflight);
	const blocked = useWriteBlocked();
	const [pick, setPick] = useState<string | null>(null);
	const [asking, setAsking] = useState(false);
	const [word, setWord] = useState("");
	const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
	const log = useRef<HTMLDivElement | null>(null);

	useEffect(() => { void telemetryClient.listFirmware().catch(() => { /* not connected: the shell says so */ }); }, []);
	useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [fw?.lines.length]);

	// What the board runs, as gs read it (AUTOPILOT_VERSION; asked again after every reboot).
	const fwCheck = pf?.checks.find((c) => c.key === "firmware");
	const runs = fwCheck?.state === "go" ? fwCheck.text : null;
	const images = fw?.images ?? [];
	const chosen: FirmwareImage | undefined = images.find((i) => i.name === pick) ?? images.find((i) => i.valid);
	const phase = flashPhase(fw, link === "alive");
	const busy = phase === "flashing";
	const why = fw?.reason ?? blocked ?? (busy ? "a flash is running" : !chosen ? "no image to flash" : null);

	async function flash() {
		if (!chosen) return;
		setAsking(false);
		setWord("");
		setSaid(null);
		try {
			const r = await telemetryClient.flash(chosen.name);
			if (!r.ok) setSaid({ ok: false, text: r.text });
			else pushStatus(6, `Flashing ${chosen.name}${chosen.commit ? ` (${chosen.commit})` : ""}`);
		} catch (e) {
			setSaid({ ok: false, text: e instanceof Error ? e.message : "no answer" });
		}
	}

	return (
		<div className="text-[12px]">
			<div className="flex items-baseline gap-3">
				<span className="w-28 text-white/50">On the board</span>
				<span className="font-mono text-[13px] text-white">{runs ?? (link === "alive" ? "…" : "not known (no link)")}</span>
			</div>

			{fw?.reason ? (
				<div className="mt-4 text-amber-300">Flashing from here is off: {fw.reason}</div>
			) : !fw ? (
				<div className="mt-4 text-white/40">Asking gs…</div>
			) : (
				<>
					<div className="mt-4 text-[10px] font-semibold uppercase tracking-wide text-white/45">Image</div>
					{images.length === 0 ? <div className="mt-1 text-white/45">No .px4 image in {fw.dir}.</div> : (
						<ul className="mt-1 divide-y divide-white/5">
							{images.map((i) => (
								<li key={i.name}>
									<label className={`flex cursor-pointer items-baseline gap-3 py-1.5 ${i.valid ? "" : "cursor-not-allowed opacity-40"}`}>
										<input type="radio" name="image" disabled={!i.valid || busy} checked={chosen?.name === i.name}
											onChange={() => setPick(i.name)} className="accent-sky-400" />
										<span className="min-w-0 flex-1 truncate font-mono text-white">{i.name}</span>
										<span className="font-mono text-white/70">{i.commit ?? "no commit"}</span>
										{runs && i.commit === runs ? <span className="text-[10px] text-emerald-400/80">on the board</span> : null}
										<span className="w-28 text-right text-white/40">{when(i.modifiedMs)}</span>
									</label>
								</li>
							))}
						</ul>
					)}

					{chosen && !busy ? (
						<div className="mt-3 text-white/60">
							Stops the router, writes <span className="font-mono text-white">{chosen.commit ?? chosen.name}</span> to
							the board, starts the router again and waits for the board to come back. The link is down for about a minute.
						</div>
					) : null}

					<div className="mt-3 flex items-center gap-2">
						{asking ? (
							<>
								<input autoFocus value={word} onChange={(e) => setWord(e.target.value)} placeholder="type FLASH" aria-label="Type FLASH to confirm"
									onKeyDown={(e) => { if (e.key === "Enter" && word === "FLASH") void flash(); if (e.key === "Escape") { setAsking(false); setWord(""); } }}
									className="h-7 w-32 rounded border border-white/20 bg-transparent px-2 font-mono text-white" />
								<Button size="sm" variant="destructive" className="h-7 px-3 text-[11px]" disabled={word !== "FLASH"} onClick={() => void flash()}>Flash</Button>
								<Button size="sm" variant="outline" className="h-7 px-3 text-[11px]" onClick={() => { setAsking(false); setWord(""); }}>Cancel</Button>
							</>
						) : (
							<Button size="sm" className="h-7 px-5 text-[12px]" disabled={!!why} title={why ?? "Type FLASH to confirm"}
								onClick={() => setAsking(true)}>Flash</Button>
						)}
						{why && !asking && !busy ? <span className="text-white/40">{why}</span> : null}
					</div>
					{said ? <div className={`mt-1 ${said.ok ? "text-emerald-400" : "text-red-400"}`}>{said.text}</div> : null}

					<Progress phase={phase} name={fw.running?.name ?? null} result={fw.result} runs={runs} />
					{fw.lines.length ? (
						<div ref={log} className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap rounded bg-black/40 px-2 py-1.5 font-mono text-[11px] leading-snug text-white/65">
							{fw.lines.join("\n")}
						</div>
					) : null}
				</>
			)}
		</div>
	);
}

function Progress({ phase, name, result, runs }: {
	phase: ReturnType<typeof flashPhase>; name: string | null; result: { ok: boolean; text: string; commit: string | null } | null; runs: string | null;
}) {
	if (phase === "idle") return null;
	if (phase === "flashing") {
		return (
			<div className="mt-4">
				<div className="text-[14px] font-semibold text-sky-300">Flashing {name}…</div>
				<div className="text-white/55">The link is down while the board is flashed; it comes back with the board.</div>
			</div>
		);
	}
	if (phase === "failed") {
		return (
			<div className="mt-4">
				<div className="text-[14px] font-semibold text-red-400">✗ Not flashed</div>
				<div className="text-red-300/90">{result?.text}</div>
			</div>
		);
	}
	const back = phase === "done";
	const same = back && result?.commit && runs === result.commit;
	return (
		<div className="mt-4">
			<div className="flex items-center gap-1.5 text-[14px] font-semibold text-emerald-400"><Check className="h-4 w-4" />{result?.text}</div>
			<div className={back ? (same || !runs ? "text-white/55" : "text-amber-300") : "text-amber-300"}>
				{!back ? "Waiting for the board to come back on the link…"
					: same ? `The board is back and runs ${runs}.`
					: runs ? `The board is back but says it runs ${runs}.` : "The board is back; asking which firmware it runs…"}
			</div>
		</div>
	);
}

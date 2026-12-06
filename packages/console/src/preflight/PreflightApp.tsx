"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useStore } from "@nanostores/react";

import { $commander, $gsReachable } from "@/link/link.store";
import { $preflight, MARK, armChoice, type CheckAction, type PreflightCheck } from "@/link/preflight.store";
import { telemetryClient } from "@/link/telemetry";
import { pushStatus } from "@/log/log.store";
import { $params } from "@/params/params.store";
import { Button } from "@/shell/button";
import { SMALL_BTN } from "@/shell/ui";

// The Preflight page: gs's list (gs/preflight.py), one line per check, the fix under each that is not go, and one
// button. Arm is enabled only when every required check is ✓, and gs holds the arm to the same list. When only
// checks an operator may knowingly fly past block (a bench pack set, a rig's params), the button becomes
// "Arm anyway", which names each one and asks for a typed word; gs refuses it if the list changed since.

const TONE = { go: "text-emerald-400", nogo: "text-red-400", wait: "text-amber-300", off: "text-white/30" } as const;

type Sent = { ok: boolean | null; text: string } | null;

export default function PreflightApp() {
	const p = useStore($preflight);
	const commander = useStore($commander);
	const reachable = useStore($gsReachable);
	// The calibration and px4.toml checks need the board's params: asked for once gs is there, if none are held.
	useEffect(() => {
		if (reachable && Object.keys($params.get()).length === 0) telemetryClient.refreshParams();
	}, [reachable]);
	const [asking, setAsking] = useState<null | "arm" | "anyway">(null);
	const [word, setWord] = useState("");
	const [sent, setSent] = useState<Sent>(null);
	const choice = armChoice(p);

	async function arm(override: string[] | null) {
		setAsking(null);
		setWord("");
		setSent({ ok: null, text: "arming…" });
		try {
			const ack = await telemetryClient.sendCommand("arm", override ? { preflight: true, override } : { preflight: true });
			const text = ack.ok ? "armed" : ack.text || "refused";
			setSent({ ok: ack.ok, text });
			pushStatus(ack.ok ? 6 : 4, `Arm from Preflight${override ? ` past ${override.join(", ")}` : ""}: ${text}`);
		} catch (e) {
			setSent({ ok: false, text: e instanceof Error ? e.message : "no answer" });
		}
	}

	const want = asking === "anyway" ? "ANYWAY" : "ARM";
	const headline = !p ? { text: "Waiting for gs…", tone: "text-white/50" }
		: p.armed ? { text: "Armed", tone: "text-amber-300" }
		: choice.kind === "arm" ? { text: "Ready to arm", tone: "text-emerald-400" }
		: { text: `Not ready · ${p.blocking.length}`, tone: "text-red-400" };

	return (
		<div className="fixed inset-x-0 bottom-[var(--strip-h,0px)] top-[calc(var(--bar-h,56px)+0.5rem)] overflow-y-auto bg-neutral-950 text-white">
			<div className="mx-auto max-w-3xl px-4 pb-8 pt-3">
				<div className="flex flex-wrap items-center gap-3 border-b border-white/10 pb-3">
					<span className={`text-lg font-semibold ${headline.tone}`}>{headline.text}</span>
					<span className="flex-1" />
					{p?.armed ? null : choice.kind === "anyway" ? (
						<Button size="sm" variant="outline" className="h-8 border-amber-400/50 px-4 text-[12px] text-amber-200"
							disabled={commander === false || asking !== null} onClick={() => setAsking("anyway")}>Arm anyway…</Button>
					) : (
						<Button size="sm" className="h-8 bg-emerald-600 px-6 text-[13px] font-semibold text-white hover:bg-emerald-500 disabled:bg-white/10 disabled:text-white/40"
							disabled={choice.kind !== "arm" || asking !== null}
							title={choice.kind === "arm" ? "Type ARM to confirm" : "Every required check must be ✓"}
							onClick={() => setAsking("arm")}>Arm</Button>
					)}
				</div>

				{asking ? (
					<div role="alert" className={`mt-3 rounded border p-2 text-[12px] ${asking === "anyway" ? "border-amber-400/50 bg-amber-400/10" : "border-emerald-500/40 bg-emerald-500/10"}`}>
						{asking === "anyway" ? (
							<div className="mb-1.5 text-amber-100">
								Arm past {choice.past.length === 1 ? "this check" : `these ${choice.past.length} checks`}:{" "}
								<b>{choice.past.map((c) => c.label).join(", ")}</b>. PX4 still runs its own checks.
							</div>
						) : <div className="mb-1.5 text-white/80">Every check is ✓. The motor can spin once armed.</div>}
						<div className="flex items-center gap-2">
							<input autoFocus value={word} onChange={(e) => setWord(e.target.value)} placeholder={`type ${want}`}
								aria-label={`Type ${want} to confirm`}
								onKeyDown={(e) => {
									if (e.key === "Enter" && word === want) void arm(asking === "anyway" ? choice.past.map((c) => c.key) : null);
									if (e.key === "Escape") { setAsking(null); setWord(""); }
								}}
								className="h-7 w-36 rounded border border-white/20 bg-transparent px-2 font-mono text-white" />
							<Button size="sm" className="h-7 px-3 text-[11px]" disabled={word !== want}
								onClick={() => void arm(asking === "anyway" ? choice.past.map((c) => c.key) : null)}>Arm</Button>
							<Button size="sm" variant="outline" className="h-7 px-3 text-[11px]" onClick={() => { setAsking(null); setWord(""); }}>Cancel</Button>
						</div>
					</div>
				) : null}
				{sent ? <div className={`mt-2 text-[12px] ${sent.ok === false ? "text-red-400" : sent.ok ? "text-emerald-400" : "text-white/50"}`}>{sent.text}</div> : null}

				<ul className="mt-2 divide-y divide-white/5">
					{(p?.checks ?? []).map((c) => <Row key={c.key} c={c} />)}
				</ul>
				{p && p.checks.length <= 2 && p.checks[0]?.state !== "go" ? (
					<div className="mt-3 text-[12px] text-white/45">The rest is checked once the link is back.</div>
				) : null}
				<div className="mt-4 text-[11px] text-white/35">
					Calibrations and radio: <Link href="/setup" className="text-sky-300 hover:underline">Setup</Link>.
					Mission and geofence: <Link href="/flight" className="text-sky-300 hover:underline">Flight</Link>.
				</div>
			</div>
		</div>
	);
}

function Row({ c }: { c: PreflightCheck }) {
	const [busy, setBusy] = useState<string | null>(null);
	const [said, setSaid] = useState<Sent>(null);
	async function run(a: CheckAction) {
		setBusy(a.label);
		setSaid(null);
		try {
			const ack = await telemetryClient.commandPack(a.args.node, a.args.action);
			setSaid({ ok: ack.ok, text: ack.text || (ack.ok ? "accepted" : "refused") });
			pushStatus(ack.ok ? 6 : 4, ack.text || a.label);
		} catch (e) {
			setSaid({ ok: false, text: e instanceof Error ? e.message : "no answer" });
		} finally {
			setBusy(null);
		}
	}
	const open = c.state === "nogo" || c.state === "wait";
	return (
		<li className="grid grid-cols-[1.25rem_7rem_minmax(0,1fr)] items-baseline gap-x-2 py-2 text-[13px] max-sm:grid-cols-[1.25rem_5.5rem_minmax(0,1fr)]">
			<span aria-label={c.state} className={`text-center font-semibold ${TONE[c.state]}`}>{MARK[c.state]}</span>
			<span className={c.state === "off" ? "text-white/40" : "text-white/80"}>{c.label}</span>
			<span className={`[overflow-wrap:anywhere] ${c.state === "off" ? "text-white/35" : open ? TONE[c.state] : "text-white/60"}`}>
				{c.text}
				{c.required ? null : <span className="ml-1.5 text-[10px] text-white/30">not required</span>}
			</span>
			{open && (c.fix || c.do?.length) ? (
				<div className="col-start-3 mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-white/75">
					{c.fix ? <span>{c.fix}</span> : null}
					{c.do?.map((a) => (
						<Button key={a.label} size="sm" className={SMALL_BTN} disabled={busy !== null} onClick={() => void run(a)}>
							{busy === a.label ? "…" : a.label}
						</Button>
					))}
					{said ? <span className={said.ok ? "text-emerald-400" : "text-red-400"}>{said.text}</span> : null}
				</div>
			) : null}
		</li>
	);
}

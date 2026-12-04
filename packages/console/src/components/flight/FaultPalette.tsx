"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { $practiceMode } from "@/stores/ops.store";
import { $commander } from "@/stores/link.store";
import { matchCommands, parseSlash } from "@/lib/faultScript";
import { runCommand, type CommandResult } from "@/services/faultInject";
import { IS_VIEW } from "@/lib/envs";

// Break something live: press `/` anywhere on the flight page. The list shows
// every fault; typing narrows it, Tab or a click fills the name in, and Enter
// fires it -- at its defaults, or with whatever was typed after the name.
//
// Easy to type under pressure: any start of a name or a plain word finds it
// (/gu, /wind, /gps, /radio), the details it takes are shown greyed as you
// go, and what a line will do is said before Enter, not after.
export default function FaultPalette() {
	const practice = useStore($practiceMode);
	const commander = useStore($commander);
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("/");
	const [pick, setPick] = useState(0);
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<CommandResult | null>(null);
	const input = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (IS_VIEW) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "/" || open || e.metaKey || e.ctrlKey || e.altKey) return;
			const t = e.target as HTMLElement | null;
			if (t?.closest("input, textarea, select, [contenteditable=true]")) return;
			e.preventDefault();
			setText("/");
			setPick(0);
			setResult(null);
			setOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);
	useEffect(() => { if (open) input.current?.focus(); }, [open]);
	// The last result stays a few seconds after the bar closes, then goes.
	useEffect(() => {
		if (open || !result) return;
		const t = setTimeout(() => setResult(null), 5000);
		return () => clearTimeout(t);
	}, [open, result]);

	if (IS_VIEW) return null;

	const [first = "", ...rest] = text.replace(/^\//, "").split(" ");
	const typingName = rest.length === 0;
	const matches = matchCommands(first);
	const chosen = matches[Math.min(pick, matches.length - 1)];
	// The command as it will run: the highlighted name, then what was typed.
	const full = chosen ? `/${chosen.name}${rest.length ? ` ${rest.join(" ")}` : ""}` : text;
	const preview = chosen ? parseSlash(full, () => "preview") : null;

	const complete = () => {
		if (!chosen) return;
		setText(`/${chosen.name} ${rest.join(" ")}`.replace(/\s+$/, " "));
		setPick(0);
	};
	const run = async (line = full) => {
		if (busy) return;
		setBusy(true);
		const r = await runCommand(line);
		setBusy(false);
		setResult(r);
		if (r.ok) setOpen(false);
	};

	const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") { e.preventDefault(); setOpen(false); return; }
		if (e.key === "Enter") { e.preventDefault(); void run(); return; }
		if (e.key === "Tab") { e.preventDefault(); complete(); return; }
		if (typingName && e.key === "ArrowDown") { e.preventDefault(); setPick((p) => (p + 1) % Math.max(matches.length, 1)); }
		if (typingName && e.key === "ArrowUp") { e.preventDefault(); setPick((p) => (p - 1 + matches.length) % Math.max(matches.length, 1)); }
		// Backspace past the slash closes, as in a chat box.
		if (e.key === "Backspace" && text === "/") { e.preventDefault(); setOpen(false); }
	};

	// What the greyed hint after the cursor says.
	const ghost = !chosen ? ""
		: typingName ? (chosen.name.startsWith(first.toLowerCase()) ? chosen.name.slice(first.length) : "")
			+ (chosen.hint ? `  ${chosen.hint}` : "")
			: rest.join(" ").trim() === "" ? chosen.hint : "";

	return (
		<>
			{open ? (
				<div className="fixed inset-x-0 bottom-[22%] z-[70] flex justify-center px-4"
					onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
					<div className="w-[34rem] max-w-full overflow-hidden rounded-lg border border-fuchsia-300/40 bg-black/85
						text-[12px] text-white shadow-2xl backdrop-blur">
						{typingName ? (
							<ul className="max-h-72 overflow-y-auto py-1">
								{matches.length === 0 ? (
									<li className="px-3 py-1.5 text-white/40">no fault called “{first}”</li>
								) : matches.map((c, i) => (
									<li key={c.name}>
										<button onMouseEnter={() => setPick(i)}
											onClick={() => { setText(`/${c.name} `); setPick(0); input.current?.focus(); }}
											className={`flex w-full items-baseline gap-3 px-3 py-1 text-left ${c === chosen ? "bg-fuchsia-400/15" : ""}`}>
											<span className="w-32 shrink-0 font-mono text-fuchsia-200">/{c.name}</span>
											<span className="flex-1 text-white/80">{c.label}</span>
											<span className="font-mono text-[10px] text-white/30">{c.hint}</span>
										</button>
									</li>
								))}
							</ul>
						) : null}
						<div className="relative border-t border-white/10 font-mono">
							{/* The ghost hint sits exactly behind the typed text. */}
							<div aria-hidden className="pointer-events-none absolute inset-0 whitespace-pre px-3 py-2">
								<span className="invisible">{text}</span><span className="text-white/30">{ghost}</span>
							</div>
							<input ref={input} value={text} spellCheck={false} autoComplete="off"
								onChange={(e) => { setText(e.target.value.startsWith("/") ? e.target.value : `/${e.target.value}`); setPick(0); setResult(null); }}
								onKeyDown={onKeyDown}
								className="relative w-full bg-transparent px-3 py-2 text-white outline-none" />
						</div>
						<div className="flex items-center gap-2 border-t border-white/10 px-3 py-1 text-[10px]">
							{result && !result.ok ? <span className="text-red-300">✗ {result.text}</span>
								: preview?.do === "error" ? <span className="text-amber-300">{preview.message}</span>
									: preview?.do === "inject" ? <span className="text-white/60">Enter fires: {preview.command.label.toLowerCase()}{preview.fault ? `, ${describeLine(preview.fault)}` : ""}</span>
										: preview?.do === "clear" || preview?.do === "stop" || preview?.do === "take"
											? <span className="text-white/60">Enter: {preview.command.label.toLowerCase()}</span>
											: null}
							<span className="flex-1" />
							<span className="text-white/30">↑↓ · Tab fills in · Esc</span>
							{!practice ? <span className="text-amber-300" title="Start gs with --practice">gs not in practice mode</span>
								: commander === false ? <span className="text-amber-300">another console has command: /take</span> : null}
							{busy ? <span className="text-white/50">sending…</span> : null}
						</div>
					</div>
				</div>
			) : null}
			{!open && result ? (
				<div className={`fixed bottom-[22%] left-1/2 z-[70] -translate-x-1/2 rounded-md border bg-black/80 px-3 py-1.5
					text-[11px] backdrop-blur ${result.ok ? "border-fuchsia-300/40 text-fuchsia-100" : "border-red-400/50 text-red-300"}`}>
					{result.ok ? "⚡" : "✗"} {result.text}
					{result.ok ? <span className="ml-2 text-white/40">/clear undoes it</span> : null}
				</div>
			) : null}
		</>
	);
}

function describeLine(f: import("@/lib/ops").PlannedFault): string {
	const p = f.params;
	switch (f.kind) {
		case "gust": return `${p.speedMps} m/s from ${p.fromDeg}°, held ${p.holdS}s`;
		case "cloud": return `sun down to ${p.irradianceWm2} W/m²${Number(p.durationS) ? ` for ${p.durationS}s` : ""}`;
		case "cell_sag": return `cell ${p.cell} down ${p.dropV} V${Number(p.durationS) ? ` for ${p.durationS}s` : ""}`;
		case "rail_fault": return `${p.rail}${Number(p.durationS) ? ` for ${p.durationS}s` : " until cleared"}`;
		default: return Number(p.durationS) ? `for ${p.durationS}s` : "until cleared";
	}
}

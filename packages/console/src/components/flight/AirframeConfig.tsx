"use client";

import { useEffect, useState } from "react";


type Airframe =
	| { available: true; name: string; path: string; content: string }
	| { available: false; reason: string };

// One line of px4.toml: comments dimmed, `NAME = value` picked out so the envelope is scannable.
function ConfigLine({ line }: { line: string }) {
	const t = line.replace(/\s+$/, "");
	const trimmed = t.trim();
	if (trimmed.startsWith("#")) return <div className="text-white/35">{t || " "}</div>;
	if (trimmed.startsWith("[")) return <div className="text-amber-200/80">{t}</div>;
	const m = t.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)([^#]*?)(\s*#.*)?$/);
	if (m) {
		return (
			<div>
				<span>{m[1]}</span>
				<span className="text-sky-300">{m[2]}</span>
				<span className="text-white/40">{m[3]}</span>
				<span className="text-emerald-300">{m[4]}</span>
				{m[5] ? <span className="text-white/35">{m[5]}</span> : null}
			</div>
		);
	}
	return <div className="text-white/80">{t || " "}</div>;
}

// The aircraft's PX4 configuration as AircraftSim states it (config/aircraft/<name>/px4.toml), fetched live from /api/airframe.
// Read-only here: the file is AircraftSim's, and what PX4 boots with is baked from it.
export default function AirframeConfig() {
	const [data, setData] = useState<Airframe | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (data) return;
		fetch("/api/airframe")
			.then(async (r) => {
				if (!r.ok) throw new Error(r.statusText);
				return (await r.json()) as Airframe;
			})
			.then(setData)
			.catch((e) => setError(e.message as string));
	}, [data]);

	const shown = data?.available ? data : null;
	const problem = error ?? (data && !data.available ? data.reason : null);
	return (
		// Drawn directly: the dock owns opening, closing and the frame.
		<div className="flex max-h-[70vh] w-[30rem] max-w-[calc(100vw-5rem)] flex-col">
					<div className="flex items-center justify-between border-b border-white/10 pb-2">
						<span className="text-xs font-semibold text-white">
							PX4 config · {shown?.name ?? "—"}
						</span>
						<span className="text-[10px] uppercase tracking-wide text-white/40">
							AircraftSim px4.toml
						</span>
					</div>
					<div className="overflow-auto py-2 font-mono text-[11px] leading-relaxed">
						{problem ? (
							<div className="text-amber-400">{problem}</div>
						) : shown ? (
							shown.content.split("\n").map((line, i) => <ConfigLine key={i} line={line} />)
						) : (
							<div className="text-white/40">loading…</div>
						)}
					</div>
					{shown && (
						<div className="truncate border-t border-white/10 pt-1.5 text-[10px] text-white/30">
							{shown.path}
						</div>
					)}
		</div>
	);
}

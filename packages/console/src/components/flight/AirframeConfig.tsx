"use client";

import { useEffect, useState } from "react";


type Airframe = { name: string; path: string; content: string };

// One line of the PX4 airframe init script: comments dimmed, `param set-default NAME VALUE` picked out so the envelope is scannable.
function ConfigLine({ line }: { line: string }) {
	const t = line.replace(/\s+$/, "");
	const trimmed = t.trim();
	if (trimmed.startsWith("#") || trimmed.startsWith(".") || trimmed.startsWith("PX4_")) {
		return <div className="text-white/35">{t || " "}</div>;
	}
	const m = t.match(/^(\s*param set-default\s+)(\S+)(\s+)(.*)$/);
	if (m) {
		return (
			<div>
				<span className="text-white/40">{m[1]}</span>
				<span className="text-sky-300">{m[2]}</span>
				<span>{m[3]}</span>
				<span className="text-emerald-300">{m[4]}</span>
			</div>
		);
	}
	return <div className="text-white/80">{t || " "}</div>;
}

// The PX4 airframe config, fetched live from /api/airframe (the committed source of truth), so this is what gets installed into PX4.
export default function AirframeConfig() {
	const [data, setData] = useState<Airframe | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (data) return;
		fetch("/api/airframe")
			.then(async (r) => {
				const j = await r.json();
				if (!r.ok) throw new Error(j.error || r.statusText);
				return j as Airframe;
			})
			.then(setData)
			.catch((e) => setError(e.message as string));
	}, [data]);

	return (
		// Drawn directly: the dock owns opening, closing and the frame.
		<div className="flex max-h-[70vh] w-[30rem] max-w-[calc(100vw-5rem)] flex-col">
					<div className="flex items-center justify-between border-b border-white/10 pb-2">
						<span className="text-xs font-semibold text-white">
							PX4 airframe · {data?.name ?? "1100_jsbsim_rev6"}
						</span>
						<span className="text-[10px] uppercase tracking-wide text-white/40">
							source of truth
						</span>
					</div>
					<div className="overflow-auto py-2 font-mono text-[11px] leading-relaxed">
						{error ? (
							<div className="text-red-400">{error}</div>
						) : data ? (
							data.content.split("\n").map((line, i) => <ConfigLine key={i} line={line} />)
						) : (
							<div className="text-white/40">loading…</div>
						)}
					</div>
					{data && (
						<div className="truncate border-t border-white/10 pt-1.5 text-[10px] text-white/30">
							{data.path}
						</div>
					)}
		</div>
	);
}

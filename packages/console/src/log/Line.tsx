"use client";

import { memo } from "react";

import { MARK, clock, type ConsoleLine, type WhoTone } from "@/commands/lines";
import { LEVEL_TONE, levelOf } from "@/log/level";

// One log or command line: time · who · mark · text · meta. A click opens its detail.

const KIND_TONE = { sent: "text-white", ok: "text-emerald-400", wait: "text-sky-300", retry: "text-amber-400", fail: "text-red-400", fault: "text-fuchsia-400" } as const;
const WHO_TONE: Record<WhoTone, string> = { px4: "text-sky-300", script: "text-yellow-400", fault: "text-fuchsia-400", you: "text-sky-400", gs: "text-white/45", other: "text-white/70" };

export function lineTone(l: ConsoleLine): string {
	if (l.kind === "px4") return LEVEL_TONE[levelOf(l)];
	// A failure gs calls worth knowing (an MPPT readback), or a command this console declined to send, is amber.
	if (l.kind === "fail" && l.level === "warning") return LEVEL_TONE.warning;
	return KIND_TONE[l.kind];
}

export const Line = memo(function Line({ line, open, onToggle }: { line: ConsoleLine; open: boolean; onToggle: (key: string) => void }) {
	const tone = lineTone(line);
	return (
		<div>
			<button type="button" onClick={() => onToggle(line.key)} aria-expanded={open}
				className="grid w-full cursor-pointer grid-cols-[5.5rem_6rem_1rem_minmax(0,1fr)_auto] gap-2.5 rounded px-3 py-0.5 text-left
					hover:bg-white/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400
					max-sm:grid-cols-[5rem_3.5rem_0.75rem_minmax(0,1fr)] max-sm:gap-1.5 max-sm:px-2 max-sm:text-[11px]">
				<span className="text-white/30">{clock(line.t)}</span>
				<span className={`truncate ${WHO_TONE[line.tone]}`} title={line.who}>{line.who}</span>
				<span className={tone}>{MARK[line.kind]}</span>
				{line.fix ? (
					// gs explained PX4's words (gs explain.py): the plain sentence bold, the fix, PX4's own words small.
					<span className={`[overflow-wrap:anywhere] ${tone}`}>
						<span className="font-semibold">{line.text}</span>
						<span className="block text-white/80">{line.fix}</span>
						<span className="block text-[10px] text-white/35">{line.orig}</span>
					</span>
				) : <span className={`[overflow-wrap:anywhere] ${tone} ${line.kind === "sent" ? "font-medium" : ""}`}>{line.text}</span>}
				<span className="text-white/30 max-sm:hidden">
					{(line.repeat ?? 1) > 1 ? <span className="mr-1.5 text-white/60" title="The same message, collapsed: gs's event log has each one">×{line.repeat}</span> : null}
					{line.meta}
				</span>
			</button>
			{open && line.detail ? (
				<div className="mx-3 mb-1.5 mt-0.5 whitespace-pre-wrap rounded bg-white/5 px-2.5 py-2 text-white/60 [overflow-wrap:anywhere] sm:ml-[14rem]">
					{line.detail}
				</div>
			) : null}
		</div>
	);
});


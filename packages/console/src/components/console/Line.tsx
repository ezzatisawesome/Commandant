"use client";

import { memo } from "react";

import { MARK, clock, type ConsoleLine, type WhoTone } from "@/lib/console/lines";

// One log or command line: time · who · mark · text · meta. A click opens its detail.

const KIND_TONE = { sent: "text-white", ok: "text-emerald-400", wait: "text-sky-300", retry: "text-amber-400", fail: "text-red-400", fault: "text-fuchsia-400" } as const;
const WHO_TONE: Record<WhoTone, string> = { px4: "text-sky-300", script: "text-yellow-400", fault: "text-fuchsia-400", you: "text-sky-400", gs: "text-white/45", other: "text-white/70" };

export function lineTone(l: ConsoleLine): string {
	if (l.kind === "px4") {
		const sev = l.sev ?? 6;
		return sev <= 3 ? "text-red-400" : sev === 4 ? "text-amber-400" : "text-white/70";
	}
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
				<span className={`[overflow-wrap:anywhere] ${tone} ${line.kind === "sent" ? "font-medium" : ""}`}>{line.text}</span>
				<span className="text-white/30 max-sm:hidden">{line.meta}</span>
			</button>
			{open && line.detail ? (
				<div className="mx-3 mb-1.5 mt-0.5 whitespace-pre-wrap rounded bg-white/5 px-2.5 py-2 text-white/60 [overflow-wrap:anywhere] sm:ml-[14rem]">
					{line.detail}
				</div>
			) : null}
		</div>
	);
});

// The console page's panes, in the flight page's panel language (the dock's: translucent black, white/10 hairlines).
export const PANE = "flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-white/10 bg-black/70 backdrop-blur";
export const BAR = "flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-1.5";
export const TITLE = "text-[10px] font-semibold uppercase tracking-wide text-white/60";
export const CAPTION = "text-[11px] text-white/45";
export const SMALL_BTN = "h-6 px-2 text-[10px]";

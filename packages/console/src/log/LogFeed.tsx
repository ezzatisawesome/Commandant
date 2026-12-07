"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { $statusTexts } from "@/log/log.store";
import { levelOf, type Level } from "@/log/level";
import { logFeedBox, logFeedFit, LOG_FEED_LEFT, LOG_FEED_TOP } from "@/scene/hudGeometry";

// The live autopilot feed, top-left: the last STATUSTEXT lines, coloured by severity, pointer-events-none.

// Also bounded by space (scene/hudGeometry.ts logFeedBox): sixteen lines is 320 px and drew over the airspeed tape on a 760 px window.
const TAIL = 16;

// gs's level (log/level.ts), not the bare severity: red only for what needs action now.
const LEVEL_CLASS: Record<Level, string> = {
	error: "text-red-400", warning: "text-amber-300", info: "text-emerald-400", quiet: "text-emerald-400/60",
};

const hhmmss = (t: number) => new Date(t).toLocaleTimeString([], { hour12: false });

export function LogFeed() {
	const entries = useStore($statusTexts);
	// A window listener, not a ResizeObserver: the feed is positioned against the window.
	const [vp, setVp] = useState<{ w: number; h: number } | null>(null);
	useEffect(() => {
		const read = () => setVp({ w: window.innerWidth, h: window.innerHeight });
		read();
		window.addEventListener("resize", read);
		return () => window.removeEventListener("resize", read);
	}, []);

	const recent = entries.slice(-TAIL);
	const box = vp ? logFeedBox(vp.w, vp.h) : null;
	// Slice from the end, so the newest line always survives.
	const shown = box ? recent.slice(-logFeedFit(recent.map((e) => e.text), box)) : [];
	if (shown.length === 0) return null;

	return (
		<div
			aria-live="polite"
			style={{
				left: box ? box.x0 : LOG_FEED_LEFT,
				top: box ? box.y0 : LOG_FEED_TOP,
				// A hard stop as well as the fit: a glyph outside the mono face can be wider than estimated.
				maxWidth: box ? box.x1 - box.x0 : undefined,
				maxHeight: box ? box.y1 - box.y0 : undefined,
			}}
			className="pointer-events-none fixed z-40 overflow-hidden
				font-mono text-[12px] font-semibold leading-relaxed tracking-tight"
		>
			{shown.map((e, i) => (
				<div
					key={e.id}
					// Oldest lines fade, shallowly enough that the oldest of sixteen stays readable.
					style={{ opacity: 0.55 + (0.45 * (i + 1)) / shown.length }}
					className="flex gap-1.5 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]"
				>
					<span className="shrink-0 text-emerald-400/60">{hhmmss(e.t)}</span>
					<span className={`${LEVEL_CLASS[levelOf(e)]} break-words`}>{e.text}{(e.repeat ?? 1) > 1 ? ` ×${e.repeat}` : ""}</span>
				</div>
			))}
		</div>
	);
}

export default LogFeed;

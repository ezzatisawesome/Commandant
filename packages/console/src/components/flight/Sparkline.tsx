"use client";

import { memo } from "react";

// Inline SVG sparkline, auto-scaled. Memoized: its history updates at 4 Hz, not on every HUD frame.
export const Sparkline = memo(function Sparkline({
	values,
	width = 60,
	height = 16,
	className = "text-emerald-400/80",
}: {
	values: Array<number | undefined>;
	width?: number;
	height?: number;
	className?: string;
}) {
	const pts = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));

	if (pts.length < 2) {
		// An empty box, so the layout does not jump.
		return <svg width={width} height={height} className={className} aria-hidden />;
	}

	let min = Infinity, max = -Infinity;
	for (const v of pts) { if (v < min) min = v; if (v > max) max = v; }
	const range = max - min || 1; // avoid /0 on a flat series
	const pad = 1; // keep the stroke off the top/bottom edges
	const usable = height - pad * 2;
	const step = width / (pts.length - 1);

	const points = pts
		.map((v, i) => {
			const x = i * step;
			const y = pad + usable - ((v - min) / range) * usable;
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(" ");

	return (
		<svg
			width={width}
			height={height}
			viewBox={`0 0 ${width} ${height}`}
			className={className}
			aria-hidden
		>
			<polyline
				points={points}
				fill="none"
				stroke="currentColor"
				strokeWidth={1}
				strokeLinejoin="round"
				strokeLinecap="round"
			/>
		</svg>
	);
});

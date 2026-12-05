"use client";

import { memo } from "react";

import { MARK, clock, type ConsoleLine, type WhoTone } from "@/lib/console/lines";
import styles from "./console.module.css";

// One log or command line: time · who · mark · text · meta. A click opens its detail.

const KIND_COLOR = { sent: "#f2f2f2", ok: "#22b573", wait: "#12b5d4", retry: "#f5a524", fail: "#ff6b6f", fault: "#d63af0" } as const;
const TONE_COLOR: Record<WhoTone, string> = { px4: "#12b5d4", script: "#e6b400", fault: "#d63af0", you: "#0091ff", gs: "#8a8a8a", other: "#b5b5b5" };

export function lineColor(l: ConsoleLine): string {
	if (l.kind === "px4") {
		const sev = l.sev ?? 6;
		return sev <= 3 ? "#ff6b6f" : sev === 4 ? "#f5a524" : "#b5b5b5";
	}
	return KIND_COLOR[l.kind];
}

export const Line = memo(function Line({ line, open, onToggle }: { line: ConsoleLine; open: boolean; onToggle: (key: string) => void }) {
	const color = lineColor(line);
	return (
		<div>
			<button type="button" className={styles.line} onClick={() => onToggle(line.key)} aria-expanded={open}>
				<span style={{ color: "#5c5c5c" }}>{clock(line.t)}</span>
				<span className={styles.who} style={{ color: TONE_COLOR[line.tone] }} title={line.who}>{line.who}</span>
				<span style={{ color }}>{MARK[line.kind]}</span>
				<span className={styles.lineText} style={{ color, fontWeight: line.kind === "sent" ? 500 : undefined }}>{line.text}</span>
				<span className={styles.lineMeta} style={{ color: "#5c5c5c" }}>{line.meta}</span>
			</button>
			{open && line.detail ? <div className={styles.detail}>{line.detail}</div> : null}
		</div>
	);
});

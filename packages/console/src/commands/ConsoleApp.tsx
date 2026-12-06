"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";

import { telemetryClient } from "@/link/telemetry";
import { $gsReachable } from "@/link/link.store";
import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { ConsoleCommands } from "@/commands/ConsoleCommands";
import { LogsPanel } from "@/log/LogsPanel";

// The terminal page, full width between the shell's bar and its telemetry strip: Logs over Commands, with a
// divider dragged to share the height. The bar, the strip, the claim and the connection are the shell's (shell/Shell.tsx).

/** Commands' share of the height: the default, the bounds a drag is held to, and where a viewer's choice is kept. */
const SPLIT_DEFAULT = 0.45;
const SPLIT_BOUNDS: [number, number] = [0.15, 0.85];
const SPLIT_KEY = "cmdt:console:split";

function clampSplit(f: number): number {
	return Math.min(SPLIT_BOUNDS[1], Math.max(SPLIT_BOUNDS[0], f));
}

function loadSplit(): number {
	try {
		const v = Number(localStorage.getItem(SPLIT_KEY));
		return v > 0 ? clampSplit(v) : SPLIT_DEFAULT;
	} catch { return SPLIT_DEFAULT; }
}

function saveSplit(f: number): void {
	try { localStorage.setItem(SPLIT_KEY, String(f)); } catch { /* a private window keeps the default */ }
}

export default function ConsoleApp() {
	const reachable = useStore($gsReachable);
	const [endpoint, setEndpoint] = useState<string | null>(null);
	const [split, setSplit] = useState(SPLIT_DEFAULT);
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => setSplit(loadSplit()), []);

	function setAndKeep(f: number) {
		const v = clampSplit(f);
		setSplit(v); saveSplit(v);
	}

	/** Drag the divider: Commands' share is the distance from the pointer to the bottom of the page. */
	function onDrag(e: React.PointerEvent<HTMLDivElement>) {
		const el = box.current;
		if (!el) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		const move = (ev: PointerEvent) => {
			const r = el.getBoundingClientRect();
			setAndKeep((r.bottom - ev.clientY) / r.height);
		};
		const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	}

	// What link gs was told to open, asked once per connection (a question for a person, never polled).
	useEffect(() => {
		if (!reachable) { setEndpoint(null); return; }
		telemetryClient.status().then((s) => setEndpoint(s.endpoint ?? null), () => setEndpoint(null));
	}, [reachable]);

	return (
		<div ref={box} className="fixed inset-x-0 bottom-[var(--strip-h,0px)] top-[calc(var(--bar-h,56px)+0.5rem)] flex flex-col overflow-hidden bg-neutral-950 px-3 pb-3 text-white">
			<ErrorBoundary name="Logs"><LogsPanel endpoint={endpoint} /></ErrorBoundary>
			{/* The divider: drag it, or focus it and use the arrow keys; a double-click puts it back. */}
			<div role="separator" aria-orientation="horizontal" aria-label="Resize Logs and Commands" tabIndex={0}
				aria-valuenow={Math.round(split * 100)} aria-valuemin={SPLIT_BOUNDS[0] * 100} aria-valuemax={SPLIT_BOUNDS[1] * 100}
				onPointerDown={onDrag}
				onDoubleClick={() => setAndKeep(SPLIT_DEFAULT)}
				onKeyDown={(e) => {
					if (e.key === "ArrowUp") { e.preventDefault(); setAndKeep(split + 0.05); }
					if (e.key === "ArrowDown") { e.preventDefault(); setAndKeep(split - 0.05); }
				}}
				title="Drag to resize · double-click to reset"
				className="group flex h-3 shrink-0 cursor-row-resize touch-none items-center justify-center focus:outline-none">
				<span className="h-0.5 w-12 rounded-full bg-white/15 group-hover:bg-sky-400/70 group-focus-visible:bg-sky-400/70" />
			</div>
			<div className="shrink-0" style={{ height: `${split * 100}%` }}>
				<ErrorBoundary name="Commands"><ConsoleCommands /></ErrorBoundary>
			</div>
		</div>
	);
}

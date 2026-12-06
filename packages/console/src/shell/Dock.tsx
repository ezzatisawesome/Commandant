"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { atom } from "nanostores";
import { useStore } from "@nanostores/react";

import { $globeAuthoring, shouldDismissOnOutsideClick } from "@/mission/authoring.store";

// The dock: a slim icon column on the right edge with at most one panel open, so the globe keeps the viewport.
// A panel closes on the next click, Escape or another icon, except while its map-edit mode is on.

export interface DockItem {
	key: string;
	label: string;
	icon: ReactNode;
	panel: ReactNode;
	/** An amber dot on the icon with this sentence as its tooltip; it never opens the panel. */
	notice?: string | null;
}

/** The open panel's key: one store, so something outside the rail (the strip's PRE-ARM chip) can open one. */
export const $dockOpen = atom<string | null>(null);

/** Which panel is open after clicking `clicked`: a new icon replaces the open panel, the open one closes. */
export function nextOpen(current: string | null, clicked: string): string | null {
	return current === clicked ? null : clicked;
}

export function Dock({ items }: { items: DockItem[] }) {
	const open = useStore($dockOpen);
	const setOpen = (next: string | null | ((o: string | null) => string | null)) =>
		$dockOpen.set(typeof next === "function" ? next($dockOpen.get()) : next);
	const wrap = useRef<HTMLDivElement>(null);
	const authoring = useStore($globeAuthoring);

	// Escape closes, and so does a click outside, except while authoring on the globe, when that click is work.
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(null); };
		const onDown = (e: PointerEvent) => {
			if (wrap.current?.contains(e.target as Node)) return;
			if (shouldDismissOnOutsideClick(authoring)) setOpen(null);
		};
		window.addEventListener("keydown", onKey);
		// `true`: Cesium stops propagation on the canvas, so listen on the way down.
		window.addEventListener("pointerdown", onDown, true);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("pointerdown", onDown, true);
		};
	}, [open, authoring]);

	const active = items.find((i) => i.key === open) ?? null;

	// The panel is absolute, out of flow: in the flex row it changed the centred group's height and every click jumped the icons.
	return (
		<div ref={wrap} className="cmd-inset-right fixed right-3 top-1/2 z-50 -translate-y-1/2">
			{active ? (
				<div
					role="dialog"
					aria-label={active.label}
					// Capped clear of the strip and the heading tape, in `dvh` so a phone's toolbars cannot hide its bottom rows.
					className="cmd-scroll absolute right-full top-1/2 mr-2 max-h-[calc(100dvh-13rem)]
						w-max max-w-[calc(100vw-4.5rem)] -translate-y-1/2 overflow-y-auto rounded-md
						border border-white/10 bg-black/70 p-3 backdrop-blur"
				>
					{active.panel}
				</div>
			) : null}

			{/* 36 px suits a mouse; a thumb needs 44, so the rail widens below `sm`. */}
			<div className="flex w-11 flex-col gap-1 rounded-md border border-white/10 bg-black/50 p-1
				backdrop-blur sm:w-9">
				{items.map((i) => (
					<button
						key={i.key}
						title={i.notice ? `${i.label}: ${i.notice}` : i.label}
						aria-label={i.notice ? `${i.label}: ${i.notice}` : i.label}
						aria-pressed={open === i.key}
						onClick={() => setOpen((o) => nextOpen(o, i.key))}
						className={`relative flex h-9 w-9 items-center justify-center rounded sm:h-7 sm:w-7 ${
							open === i.key
								? "bg-white/15 text-white"
								: "text-white/45 hover:bg-white/10 hover:text-white"
						}`}
					>
						{i.icon}
						{i.notice ? (
							<span data-dock-notice={i.key}
								className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-400" />
						) : null}
					</button>
				))}
			</div>
		</div>
	);
}

export default Dock;

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "@nanostores/react";

import { $globeAuthoring, shouldDismissOnOutsideClick } from "@/stores/authoring.store";

// The dock: a slim column of icons on the right edge, with at most one panel
// open at a time.
//
// It replaces a rail that stacked seven always-open panels down the right side
// of the screen. That rail cost roughly a quarter of the viewport permanently,
// and the viewport is the instrument — the 3D world is what the operator is
// actually reading. Everything that is not needed continuously is now one click
// away and closes on the next click, on Escape, or when another is opened — the
// exception being the two authoring panels while their map-edit mode is on,
// since there every globe click is work being done through the open panel.
//
// Rules this enforces structurally rather than by convention:
//
//  1. One panel at a time. Two open panels is a rail again.
//  2. Nothing is pinned to the left edge. The globe's horizon and the bottom
//     telemetry strip own that space.
//  3. The dock is narrow enough (36 px) to read as a gutter, not a sidebar.

export interface DockItem {
	key: string;
	label: string;
	icon: ReactNode;
	panel: ReactNode;
	/** Something behind this icon wants a look: an amber dot on it, with this
	 *  sentence as its tooltip. It never opens the panel or takes focus. */
	notice?: string | null;
}

/** Which panel is open after clicking `clicked`, given `current`.
 *
 *  Pulled out as a pure function so rule 1 is testable without mounting Cesium:
 *  clicking a new icon replaces the open panel rather than adding to it, and
 *  clicking the open one closes it. */
export function nextOpen(current: string | null, clicked: string): string | null {
	return current === clicked ? null : clicked;
}

export function Dock({ items }: { items: DockItem[] }) {
	const [open, setOpen] = useState<string | null>(null);
	const wrap = useRef<HTMLDivElement>(null);
	// While the operator is authoring on the globe, a click on the globe is work,
	// not a dismissal — see the store.
	const authoring = useStore($globeAuthoring);

	// Escape closes, and so does a click outside — except while the operator is
	// authoring on the globe, when that click IS the panel being used. A panel
	// that needs an explicit close button is a panel that stays open by accident.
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

	// The rail is the only thing in flow, and it is what gets centred. The panel
	// is taken OUT of flow (absolute, hung off the rail's inboard edge), because
	// while it shared the flex row the group's height changed when a panel
	// opened — and `-translate-y-1/2` centres whatever height the group happens
	// to have, so every click jumped the icons vertically. A control that moves
	// when you press it is a control you cannot press twice, which is exactly
	// what closing a panel requires. Now the icon stays under the cursor.
	return (
		<div ref={wrap} className="cmd-inset-right fixed right-3 top-1/2 z-50 -translate-y-1/2">
			{active ? (
				<div
					role="dialog"
					aria-label={active.label}
					// Opens inboard, centred on the rail independently of its own
					// height, and capped so it cannot reach the telemetry strip along
					// the bottom edge or the heading tape across the top.
					// `dvh` rather than `vh`, so the cap follows a mobile browser's own
					// toolbars instead of assuming they are hidden — otherwise a panel
					// on a phone is capped to a height taller than the screen and its
					// bottom rows are simply unreachable. `cmd-scroll` gives the
					// overflow to this element rather than to the document, which is
					// what stops a flick inside a panel rubber-banding the whole page.
					className="cmd-scroll absolute right-full top-1/2 mr-2 max-h-[calc(100dvh-13rem)]
						w-max max-w-[calc(100vw-4.5rem)] -translate-y-1/2 overflow-y-auto rounded-md
						border border-white/10 bg-black/70 p-3 backdrop-blur"
				>
					{active.panel}
				</div>
			) : null}

			{/* 36 px is a gutter you aim a mouse at. A thumb needs 44, so the rail
			    widens below `sm` — on a phone the dock is the only way into any
			    panel, and a missed icon there opens the wrong one. */}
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

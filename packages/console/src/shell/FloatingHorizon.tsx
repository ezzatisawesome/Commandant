"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { usePathname } from "next/navigation";

import { $hudFrame } from "@/link/aircraft.store";
import { $linkState } from "@/link/link.store";
import { groupAgeMs } from "@/scene/flightGeometry";
import { ballAttitude, BALL_LABEL_DROP } from "@/scene/hudGeometry";
import { AttitudeBall, BALL_R } from "@/scene/Hud";
import { RcMini, RC_MINI_W } from "@/setup/RcLive";

// The attitude ball, floating over the pages that have no HUD (Setup, Console): the Flight page's own instrument
// and its one rule for when attitude can be trusted (hudGeometry ballAttitude). Dragged by its body; where it was
// left is kept per browser.

const PAD = 8;
const BALL_W = 2 * (BALL_R + PAD);
const W = BALL_W + RC_MINI_W + PAD;     // the pilot's controls to the ball's left, dragged as one
const H = 2 * BALL_R + BALL_LABEL_DROP + 2 * PAD;
const POS_KEY = "cmdt:horizon:pos";

function loadPos(): { x: number; y: number } | null {
	try {
		const p = JSON.parse(localStorage.getItem(POS_KEY) ?? "null");
		return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
	} catch { return null; }
}

/** Keep the box on screen: a window made smaller since must not strand it off the edge. */
function onScreen(p: { x: number; y: number }): { x: number; y: number } {
	return {
		x: Math.min(Math.max(p.x, 0), Math.max(0, window.innerWidth - W)),
		y: Math.min(Math.max(p.y, 0), Math.max(0, window.innerHeight - H)),
	};
}

export function FloatingHorizon() {
	const path = usePathname();
	const f = useStore($hudFrame);
	const linkState = useStore($linkState);
	const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
	const grab = useRef<{ dx: number; dy: number } | null>(null);

	// Top right below the bar by default, as on the Flight page.
	useEffect(() => {
		setPos(onScreen(loadPos() ?? { x: window.innerWidth - W - 16, y: 96 }));
	}, []);

	if (path?.startsWith("/flight") || !pos) return null;
	const { rollDeg, pitchDeg } = ballAttitude(f, linkState, groupAgeMs(f?.ages, "attitude"));

	function down(e: React.PointerEvent<HTMLDivElement>) {
		if (!pos) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		grab.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
	}
	function move(e: React.PointerEvent<HTMLDivElement>) {
		if (!grab.current) return;
		setPos(onScreen({ x: e.clientX - grab.current.dx, y: e.clientY - grab.current.dy }));
	}
	function up() {
		grab.current = null;
		try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch { /* the position is a convenience */ }
	}

	return (
		<div data-floating-horizon
			style={{ left: pos.x, top: pos.y, width: W, height: H }}
			onPointerDown={down} onPointerMove={move} onPointerUp={up}
			title="Attitude · drag to move"
			className="fixed z-[55] flex cursor-grab touch-none select-none items-start gap-2 active:cursor-grabbing">
			<div style={{ paddingTop: PAD }}><RcMini /></div>
			<svg width={BALL_W} height={H} className="block overflow-visible">
				<AttitudeBall cx={BALL_W / 2} cy={BALL_R + PAD} rollDeg={rollDeg} pitchDeg={pitchDeg} />
			</svg>
		</div>
	);
}

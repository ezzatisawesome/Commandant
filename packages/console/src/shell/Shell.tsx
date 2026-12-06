"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useStore } from "@nanostores/react";
import { Shield } from "lucide-react";
import { Saira_Condensed } from "next/font/google";

import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { IS_VIEW } from "@/shell/envs";
import { telemetryClient } from "@/link/telemetry";
import { startConsoleSession, takeCommand } from "@/commands/consoleSession";
import { $commander, $gsReachable, $linkState } from "@/link/link.store";
import { TelemetryStrip } from "@/shell/TelemetryStrip";
import Alerts from "@/log/Alerts";
import TokenPrompt from "@/link/TokenPrompt";
import ReplayBanner from "@/link/ReplayBanner";
import PracticeBanner from "@/ops/PracticeBanner";
import type { LinkState } from "@/types/app";

const saira = Saira_Condensed({ subsets: ["latin"], weight: ["600"] });

// The chrome every page shares: ONE connection to gs, opened here and nowhere else, so moving between Flight,
// Console and Setup keeps the socket, the claim and the logs. Pages draw only their own content.

const PAGES: ReadonlyArray<{ href: string; label: string; cockpitOnly?: true }> = [
	{ href: "/flight", label: "Flight" },
	{ href: "/console", label: "Console", cockpitOnly: true },
	{ href: "/setup", label: "Setup", cockpitOnly: true },
];

const LINK: Record<LinkState, { dot: string; word: string }> = {
	connecting: { dot: "bg-amber-400 animate-pulse", word: "connecting" },
	alive: { dot: "bg-emerald-400", word: "link" },
	stale: { dot: "bg-amber-400", word: "stale" },
	lost: { dot: "bg-red-500", word: "link lost" },
};

function Claim() {
	const commander = useStore($commander);
	const reachable = useStore($gsReachable);
	const [asking, setAsking] = useState(false);
	if (IS_VIEW) {
		return (
			<span className="rounded border border-sky-400/40 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-sky-300"
				title="Read-only view of a live flight. Commanding happens only on the ground-station hub.">watching</span>
		);
	}
	if (commander === true) {
		return <span className="text-[10px] font-semibold text-emerald-400" title="This console holds command authority">● in command</span>;
	}
	return (
		<span className="flex items-center gap-1.5">
			{commander === false ? <span className="text-[10px] font-semibold text-amber-300">another console commands</span> : null}
		<button
			disabled={!reachable || asking}
			onClick={() => { setAsking(true); void takeCommand().finally(() => setAsking(false)); }}
			className="rounded border border-amber-400/40 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 hover:bg-amber-400/10 disabled:opacity-40"
			title={commander === false ? "Another console holds command: ask gs to hand it to this one" : "Ask gs for command authority"}
		>
			{asking ? "…" : "Take command"}
		</button>
		</span>
	);
}

/** Publish an element's height (or bottom edge) as a CSS variable, for pages that lay out around the chrome. */
function useCssSize(el: HTMLElement | null, name: string, bottomEdge = false) {
	useEffect(() => {
		if (!el) return;
		const set = () => document.documentElement.style.setProperty(name,
			`${bottomEdge ? Math.ceil(el.getBoundingClientRect().bottom) : el.offsetHeight}px`);
		const ro = new ResizeObserver(set);
		ro.observe(el);
		set();
		return () => ro.disconnect();
	}, [el, name, bottomEdge]);
}

function TopBar() {
	const path = usePathname();
	const link = LINK[useStore($linkState)];
	const [el, setEl] = useState<HTMLDivElement | null>(null);
	// Pages that are not the globe start below the bar, which wraps to two lines on a phone.
	useCssSize(el, "--bar-h", true);
	return (
		<div ref={setEl} className="cmd-inset-top cmd-inset-left cmd-inset-right pointer-events-none fixed left-4 right-4 top-4 z-50 flex flex-wrap items-center gap-x-3 gap-y-1">
			<span className="flex items-center gap-2">
				<Shield className="h-[22px] w-[22px] text-white" />
				<span className={`${saira.className} text-lg font-semibold uppercase tracking-wide text-white`}>Commandant</span>
			</span>
			<span className="flex items-center gap-1.5 text-[10px] text-white/60">
				<span className={`h-2 w-2 rounded-full ${link.dot}`} />{link.word}
			</span>
			<span className="pointer-events-auto"><Claim /></span>
			{/* The pages, as plain words on the right: the one you're on is white. */}
			<nav className="pointer-events-auto ml-auto flex items-center gap-4 text-xs font-medium">
				{PAGES.filter((p) => !(IS_VIEW && p.cockpitOnly)).map((p) => {
					const here = path?.startsWith(p.href);
					return (
						<Link key={p.href} href={p.href} aria-current={here ? "page" : undefined}
							className={here ? "text-white" : "text-white/45 hover:text-white/80"}>
							{p.label}
						</Link>
					);
				})}
			</nav>
		</div>
	);
}

export default function Shell() {
	useEffect(() => {
		// The session first: it sets this console's name, which rides on the claim sent when the socket opens.
		const stopSession = IS_VIEW ? () => {} : startConsoleSession();
		telemetryClient.connect();
		return () => { stopSession(); telemetryClient.disconnect(); };
	}, []);

	// Pages that are not the globe lay out between the bar and the strip: the strip's height, as a CSS variable.
	const [strip, setStrip] = useState<HTMLElement | null>(null);
	useEffect(() => setStrip(document.querySelector<HTMLElement>("[data-telemetry-strip]")), []);
	useCssSize(strip, "--strip-h");

	return (
		<>
			<TopBar />
			<ErrorBoundary name="Telemetry strip"><TelemetryStrip /></ErrorBoundary>
			{/* Autopilot warnings and failsafes, in front of everything. */}
			<ErrorBoundary name="Alerts"><Alerts /></ErrorBoundary>
			{/* Only renders when gs has refused a claim for want of its token. */}
			<ErrorBoundary name="TokenPrompt"><TokenPrompt /></ErrorBoundary>
			{/* Only renders while gs is serving a recorded flight. */}
			<ErrorBoundary name="ReplayBanner"><ReplayBanner /></ErrorBoundary>
			{/* Only renders while gs runs with --practice. */}
			<ErrorBoundary name="PracticeBanner"><PracticeBanner /></ErrorBoundary>
		</>
	);
}

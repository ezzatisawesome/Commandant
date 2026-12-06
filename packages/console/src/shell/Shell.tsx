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
import { setName, startConsoleSession, takeCommand } from "@/commands/consoleSession";
import { $clientName, $commander, $gsReachable, $linkState } from "@/link/link.store";
import { $presence, ago, holderLine, holderOf, who } from "@/link/presence.store";
import { Popover, PopoverContent, PopoverTrigger } from "@/shell/popover";
import { Button } from "@/shell/button";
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
	{ href: "/preflight", label: "Preflight", cockpitOnly: true },
	{ href: "/console", label: "Console", cockpitOnly: true },
	{ href: "/setup", label: "Setup", cockpitOnly: true },
];

const LINK: Record<LinkState, { dot: string; word: string }> = {
	connecting: { dot: "bg-amber-400 animate-pulse", word: "connecting" },
	alive: { dot: "bg-emerald-400", word: "link" },
	stale: { dot: "bg-amber-400", word: "stale" },
	lost: { dot: "bg-red-500", word: "link lost" },
};

/** Re-render every `ms`: "12 min" must move on its own. */
function useNow(ms: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
	return now;
}

const POP = "w-[26rem] border-white/15 bg-black/90 p-3 text-[11px] text-white backdrop-blur";

// Who holds command, named as gs records it (link/presence.store.ts), and the one way to take it: a click, then a
// confirmation that names who it is taken from. The holder's name opens the list of who is connected.
function Claim() {
	const commander = useStore($commander);
	const reachable = useStore($gsReachable);
	const presence = useStore($presence);
	const now = useNow(15_000);
	const [asking, setAsking] = useState(false);
	const [confirm, setConfirm] = useState(false);
	if (IS_VIEW) {
		return (
			<span className="rounded border border-sky-400/40 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-sky-300"
				title="Read-only view of a live flight. Commanding happens only on the ground-station hub.">watching</span>
		);
	}
	const holder = holderOf(presence, now);
	const mine = commander === true || holder?.you === true;
	const take = () => { setConfirm(false); setAsking(true); void takeCommand().finally(() => setAsking(false)); };
	const from = holder && !holder.you ? who({ name: holder.name, addr: holder.addr }) : null;

	return (
		<span className="flex items-center gap-2 text-[10px]">
			<Popover>
				<PopoverTrigger asChild>
					<button type="button" className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-white/10" title="Who is connected">
						<span className={`h-1.5 w-1.5 rounded-full ${mine ? "bg-emerald-400" : holder ? "bg-amber-400" : "bg-white/30"}`} />
						<span className="text-white/50">Command:</span>
						<span className={`font-semibold ${mine ? "text-emerald-400" : holder ? "text-amber-300" : "text-white/60"}`}>
							{mine ? "You" : holder ? holderLine(holder) : presence ? "nobody" : commander === false ? "another console" : "…"}
						</span>
					</button>
				</PopoverTrigger>
				<PopoverContent align="start" className={POP}>
					<Connected now={now} />
				</PopoverContent>
			</Popover>
			{mine ? null : (
				<Popover open={confirm} onOpenChange={setConfirm}>
					<PopoverTrigger asChild>
						<button type="button" disabled={!reachable || asking}
							onClick={(e) => { if (!from) { e.preventDefault(); take(); } }}
							className="rounded border border-amber-400/40 px-1.5 py-0.5 font-semibold text-amber-300 hover:bg-amber-400/10 disabled:opacity-40">
							{asking ? "…" : "Take command"}
						</button>
					</PopoverTrigger>
					<PopoverContent align="start" className={POP}>
						<div className="text-[12px] text-white">Take command from <b>{from}</b>?</div>
						<div className="mt-0.5 text-white/45">They are told you took it.</div>
						<div className="mt-2 flex justify-end gap-2">
							<Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => setConfirm(false)}>Cancel</Button>
							<Button size="sm" className="h-6 px-2 text-[10px]" onClick={take}>Take command</Button>
						</div>
					</PopoverContent>
				</Popover>
			)}
		</span>
	);
}

/** Everyone connected to gs: name, address, commanding or watching; this console's own name can be changed. */
function Connected({ now }: { now: number }) {
	const presence = useStore($presence);
	const name = useStore($clientName);
	const [draft, setDraft] = useState<string | null>(null);
	if (!presence) return <div className="text-white/45">gs has not said who is connected.</div>;
	return (
		<div>
			<div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-white/50">Connected · {presence.clients.length}</div>
			<ul className="flex flex-col gap-1">
				{presence.clients.map((c) => {
					const me = c.id === presence.you;
					return (
						<li key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
							<span className="truncate">
								{me && draft !== null ? (
									<input autoFocus value={draft} maxLength={40} onChange={(e) => setDraft(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && draft.trim()) { setName(draft); setDraft(null); }
											if (e.key === "Escape") setDraft(null);
										}}
										className="h-5 w-40 rounded border border-white/20 bg-transparent px-1 text-white" />
								) : (
									<>
										<span className="text-white">{c.name ?? "unnamed"}</span>
										{me ? <button type="button" className="ml-1 text-white/40 hover:text-white" onClick={() => setDraft(name)} title="Rename this console">(you · rename)</button> : null}
										<span className="ml-1.5 font-mono text-white/40">{c.addr}</span>
									</>
								)}
							</span>
							<span className={c.commanding ? "text-emerald-400" : "text-white/40"}>
								{c.commanding ? `commanding · ${presence.commander?.since ? ago(now - presence.commander.since) : ""}` : "watching"}
							</span>
						</li>
					);
				})}
			</ul>
		</div>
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

"use client";

import { useCallback, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "@nanostores/react";

import { $commandLines, $promptConfirm, $run, readHistory } from "@/commands/console.store";
import { $commander, $clientName, $gsReachable } from "@/link/link.store";
import { $presence, heldBy } from "@/link/presence.store";
import { $params } from "@/params/params.store";
import { CONFIRM_TTL_MS, cancelConfirm, setName, submit } from "@/commands/consoleSession";
import { complete, describeAction } from "@/commands/parse";
import { IS_VIEW } from "@/shell/envs";
import { useStickToBottom } from "@/log/stick";
import { Line } from "@/log/Line";
import { BAR, CAPTION, PANE, TITLE } from "@/shell/ui";
import { ScriptsPanel } from "@/commands/ScriptsPanel";

const RED_WORDS = new Set(["FORCE", "DISARM", "SEND", "OFF", "PROPOFF", "MANUAL", "ALTCTL", "POSCTL", "ACRO", "STABILIZED"]);

// The bottom panel: every command from every console and script, PX4's answer to each, and the command line.
export function ConsoleCommands() {
	const lines = useStore($commandLines);
	const confirm = useStore($promptConfirm);
	const run = useStore($run);
	const commander = useStore($commander);
	const presence = useStore($presence);
	const reachable = useStore($gsReachable);
	const name = useStore($clientName);
	const params = useStore($params);
	const [draft, setDraft] = useState("");
	const [open, setOpen] = useState<string | null>(null);
	const [hist, setHist] = useState<{ list: string[]; at: number } | null>(null);
	const [naming, setNaming] = useState(false);
	const [scriptsOpen, setScriptsOpen] = useState(false);
	const list = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	const optId = (i: number) => `${listId}-opt-${i}`;
	const toggle = useCallback((k: string) => setOpen((o) => (o === k ? null : k)), []);
	// Keyed on the newest line, not the count: once the list is capped the count stops changing.
	useStickToBottom(list, `${lines[lines.length - 1]?.key ?? ""}|${confirm?.at ?? ""}|${run?.confirm?.line ?? ""}`);

	const paramNames = useMemo(() => Object.keys(params).sort(), [params]);
	const lastWord = draft.split(/\s+/).pop() ?? "";
	const hint = useMemo(() => {
		if (!lastWord || confirm || run?.state === "confirm") return null;
		const c = complete(draft, paramNames);
		if (c.options.length === 0 || c.options.length > 40) return null;
		if (c.options.length === 1 && c.options[0].toUpperCase() === lastWord.toUpperCase()) return null;
		return c.options;
	}, [draft, lastWord, paramNames, confirm, run?.state]);

	const scriptConfirm = run?.state === "confirm" ? run.confirm : null;
	const confirming = confirm ?? scriptConfirm;
	// The hosted view build never commands: it says so whatever gs is doing.
	const readOnly = IS_VIEW || (reachable && commander === false);

	function onKey(e: KeyboardEvent<HTMLInputElement>) {
		if (e.key === "Enter") {
			e.preventDefault();
			if (naming) { setName(draft); setNaming(false); setDraft(""); return; }
			submit(draft);
			setDraft("");
			setHist(null);
		} else if (e.key === "Escape") {
			e.preventDefault();
			if (naming) { setNaming(false); setDraft(""); return; }
			cancelConfirm();
			setDraft("");
		} else if (e.key === "Tab") {
			if (naming || confirming) return;
			e.preventDefault();
			setDraft(complete(draft, paramNames).text);
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			// No history while a confirmation waits: ↑ Enter must never answer it.
			if (naming || confirming) return;
			const h = hist ?? { list: readHistory(), at: -1 };
			if (h.list.length === 0) return;
			e.preventDefault();
			let at = h.at < 0 ? h.list.length : h.at;
			at = e.key === "ArrowUp" ? Math.max(0, at - 1) : at + 1;
			if (at >= h.list.length) { setHist({ ...h, at: -1 }); setDraft(""); return; }
			setHist({ ...h, at });
			setDraft(h.list[at]);
		}
	}

	const label = naming ? "name" : confirming ? "confirm" : readOnly ? "read-only" : (name || "you");
	const labelTone = confirming ? "text-red-400" : readOnly || naming ? "text-white/45" : "text-sky-400";
	const placeholder = naming ? "what other consoles call this one (Enter saves, Esc cancels)"
		: confirming ? `type ${confirming.word} and press Enter · Esc cancels`
		: IS_VIEW ? "read-only view: commanding happens on the hub · help, ? dry runs and param get still work"
		: readOnly ? `read-only: ${heldBy(presence)} · help, ? dry runs and param get still work`
		: "type a command · run <script> · fault <…> · ↑ history · Tab completes";
	const scriptWaiting = run?.state === "running" || run?.state === "confirm";

	return (
		<section aria-label="Commands" className={`${PANE} relative h-[45%] min-h-[260px] overflow-visible`}>
			<div className={BAR}>
				<span className={TITLE}>Commands</span>
				<span className={`${CAPTION} flex-1`}>Yours, other consoles’ and scripts’, with PX4’s answer</span>
				<button type="button" aria-expanded={scriptsOpen} onClick={() => setScriptsOpen((o) => !o)}
					className={`rounded border border-white/15 px-2 py-0.5 text-[11px] ${scriptsOpen ? "bg-white/15 text-white" : "text-white/60 hover:text-white"}`}>
					Scripts{run ? ` · ${run.name}` : ""}{scriptWaiting ? " ●" : ""} {scriptsOpen ? "▴" : "▾"}
				</button>
			</div>
			{scriptsOpen ? <ScriptsPanel /> : null}
			<div ref={list} className="min-h-0 flex-1 overflow-y-auto py-2 font-mono text-[12px] leading-[18px]">
				{lines.length === 0 && !confirming ? (
					<div className={`${CAPTION} my-6 text-center`}>{reachable ? "No commands yet. Type help for the verbs." : "gs isn't connected: commands will show here once it is."}</div>
				) : lines.map((l) => <Line key={l.key} line={l} open={open === l.key} onToggle={toggle} />)}
				{confirm ? (
					<div role="alert" className={`mx-3 mb-1 mt-2 rounded px-3 py-2.5 font-sans text-[12px] text-white/80 sm:ml-[14rem] ${RED_WORDS.has(confirm.word) ? "bg-red-500/15" : "bg-yellow-400/10"}`}>
						<span className={`font-semibold ${RED_WORDS.has(confirm.word) ? "text-red-400" : "text-yellow-400"}`}>{confirm.title}.</span>{" "}
						<span className="font-mono text-white/60">{describeAction(confirm.action)}.</span>{" "}
						{confirm.why} Type <b>{confirm.word}</b> and press Enter within {CONFIRM_TTL_MS / 1000} s. Esc cancels; nothing has been sent.
					</div>
				) : scriptConfirm && run ? (
					<div role="alert" className="mx-3 mb-1 mt-2 rounded bg-yellow-400/10 px-3 py-2.5 font-sans text-[12px] text-white/80 sm:ml-[14rem]">
						<span className="font-semibold text-yellow-400">Script run {run.run} waits at line {scriptConfirm.line}: {scriptConfirm.code}.</span>{" "}
						{scriptConfirm.why} A script never sends it on its own. Type <b>{scriptConfirm.word}</b> below to send it, or Abort.
					</div>
				) : null}
			</div>
			{hint ? (
				<div id={listId} role="listbox" aria-label="Completions"
					className="absolute bottom-[52px] left-8 right-8 z-10 max-h-60 overflow-y-auto rounded-md border border-white/10 bg-neutral-950 p-1 font-mono text-[12px] sm:left-36 sm:right-auto sm:min-w-[22rem]">
					<div className="px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-white/45">Tab to complete</div>
					{hint.slice(0, 8).map((o, i) => (
						<div key={o} id={optId(i)} role="option" aria-selected={i === 0}
							className={`flex justify-between gap-6 rounded px-2 py-1 ${i === 0 ? "bg-sky-400/20" : ""}`}>
							<span>{o}</span>
							{params[o] ? <span className="text-white/45">{params[o].value}</span> : null}
						</div>
					))}
					{hint.length > 8 ? <div className="px-2 py-1 text-white/45">+{hint.length - 8} more</div> : null}
				</div>
			) : null}
			{/* A div, not a label: a label's first labelable child is the naming button, so a click anywhere on
			    the row would press it and replace the draft with the name. */}
			<div className="mx-2 mb-2 flex items-center gap-2.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 font-mono text-[13px]">
				<button type="button" disabled={IS_VIEW} onClick={() => { setNaming(true); setDraft(name); input.current?.focus(); }}
					className={`rounded ${labelTone}`} title="What other consoles call this one: click to change">{label}</button>
				<span className="text-white/30">›</span>
				<input ref={input} aria-label="Command" placeholder={placeholder} value={draft}
					className="min-w-0 flex-1 bg-transparent text-white caret-sky-400 outline-none placeholder:text-white/30"
					role="combobox" aria-autocomplete="list" aria-expanded={hint !== null}
					aria-controls={hint ? listId : undefined} aria-activedescendant={hint ? optId(0) : undefined}
					spellCheck={false} autoComplete="off" autoCapitalize="off"
					onChange={(e) => { setDraft(e.target.value); setHist(null); }} onKeyDown={onKey} />
				<span className={`${CAPTION} font-sans max-sm:hidden`}>Enter sends</span>
			</div>
		</section>
	);
}

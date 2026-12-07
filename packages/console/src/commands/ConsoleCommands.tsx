"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "@nanostores/react";

import { $commandLines, $promptConfirm, $run, readHistory } from "@/commands/console.store";
import { $commander, $clientName, $gsReachable } from "@/link/link.store";
import { $presence, heldBy } from "@/link/presence.store";
import { $params } from "@/params/params.store";
import { CONFIRM_TTL_MS, cancelConfirm, setName, submit, suggestContext } from "@/commands/consoleSession";
import { describeAction } from "@/commands/parse";
import { complete, pick, suggest, type Choice } from "@/commands/suggest";
import { IS_VIEW } from "@/shell/envs";
import { useStickToBottom } from "@/log/stick";
import { Line } from "@/log/Line";
import { BAR, CAPTION, PANE, TITLE } from "@/shell/ui";
import { ScriptsPanel } from "@/commands/ScriptsPanel";

/** How many suggestions show before the list scrolls. */
const SHOWN = 12;

// The bottom panel: every command from every console and script, PX4's answer to each, and the command line.
export function ConsoleCommands() {
	const lines = useStore($commandLines);
	const confirm = useStore($promptConfirm);
	const run = useStore($run);
	const commander = useStore($commander);
	const presence = useStore($presence);
	const reachable = useStore($gsReachable);
	const name = useStore($clientName);
	useStore($params);    // a new table re-renders the suggestions' current values
	const [draft, setDraft] = useState("");
	const [sel, setSel] = useState(-1);          // the highlighted suggestion; -1: none picked by ↑/↓ yet
	const [closed, setClosed] = useState(false); // Esc closed the list (until the next keystroke)
	const [, setTick] = useState(0);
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

	const scriptConfirm = run?.state === "confirm" ? run.confirm : null;
	const confirming = confirm ?? scriptConfirm;
	// The hosted view build never commands: it says so whatever gs is doing.
	const readOnly = IS_VIEW || (reachable && commander === false);

	// The dropdown: the next word's choices, from the same tables the parser reads (suggest.ts).
	const sug = !naming && draft.trim() ? suggest(draft, suggestContext()) : null;
	const listOpen = sug !== null && sug.choices.length > 0 && !closed;
	// While it is open, the devices' readings beside each choice refresh once a second.
	useEffect(() => {
		if (!listOpen) return;
		const t = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(t);
	}, [listOpen]);
	const edit = (text: string) => { setDraft(text); setHist(null); setSel(-1); setClosed(false); };
	const take = (c: Choice) => { if (sug && c.insert !== null) edit(pick(draft, sug, c)); input.current?.focus(); };

	function onKey(e: KeyboardEvent<HTMLInputElement>) {
		const choices = listOpen ? sug!.choices : [];
		if (e.key === "Enter") {
			e.preventDefault();
			if (naming) { setName(draft); setNaming(false); setDraft(""); return; }
			// A suggestion picked with ↑/↓ goes into the line; otherwise Enter sends what is typed.
			if (sel >= 0 && choices[sel]?.insert != null) { take(choices[sel]); return; }
			submit(draft);
			edit("");
		} else if (e.key === "Escape") {
			e.preventDefault();
			if (naming) { setNaming(false); setDraft(""); return; }
			if (listOpen) { setClosed(true); setSel(-1); return; }
			cancelConfirm();
			edit("");
		} else if (e.key === "Tab") {
			if (naming) return;
			e.preventDefault();
			if (sel >= 0 && choices[sel]) { take(choices[sel]); return; }
			const c = complete(draft, suggestContext());
			if (c.text !== draft) { edit(c.text); return; }
			const first = choices.find((x) => x.insert !== null);
			if (first) take(first);
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			if (naming) return;
			if (listOpen) {
				e.preventDefault();
				const n = choices.length;
				setSel((i) => (e.key === "ArrowDown" ? (i + 1) % n : i <= 0 ? n - 1 : i - 1));
				return;
			}
			// No history while a confirmation waits: ↑ Enter must never answer it.
			if (confirming) return;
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
	const labelTone = confirming ? (confirming.level === "word" ? "text-red-400" : "text-amber-300") : readOnly || naming ? "text-white/45" : "text-sky-400";
	const placeholder = naming ? "what other consoles call this one (Enter saves, Esc cancels)"
		: confirming ? (confirming.level === "word" ? `type ${confirming.word} and press Enter · Esc cancels` : "Enter confirms · Esc cancels · or type another command")
		: IS_VIEW ? "read-only view: commanding happens on the hub · help, ? dry runs and param get still work"
		: readOnly ? `read-only: ${heldBy(presence)} · help, ? dry runs and param get still work`
		: "type a command: mppt a on · packs · mode loiter · help  (↑ history · Tab completes)";
	const scriptWaiting = run?.state === "running" || run?.state === "confirm";

	return (
		<section aria-label="Commands" className={`${PANE} relative h-full min-h-0 overflow-visible`}>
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
			</div>
			<div className="relative mx-2 mb-2">
				{listOpen && sug ? (
					<div id={listId} role="listbox" aria-label="Suggestions"
						className="absolute bottom-full left-0 right-0 z-10 mb-1 max-h-[22rem] overflow-y-auto rounded-md border border-white/15 bg-neutral-950/95 p-1 font-mono text-[12px] shadow-lg sm:right-auto sm:min-w-[34rem]">
						{sug.choices.slice(0, sel >= SHOWN ? sug.choices.length : SHOWN).map((c, i) => (
							<div key={`${c.label}-${i}`} id={optId(i)} role="option" aria-selected={i === sel}
								onMouseDown={(e) => { e.preventDefault(); take(c); }}
								className={`grid cursor-pointer grid-cols-[minmax(9rem,auto)_1fr_auto] items-baseline gap-x-4 rounded px-2 py-1 ${i === sel ? "bg-sky-400/25" : "hover:bg-white/5"} ${c.long ? "opacity-60" : ""}`}>
								<span className={c.insert === null ? "italic text-white/55" : "text-sky-300"}>{c.label}</span>
								<span className="truncate font-sans text-white/60">{c.what}{c.long ? " · long form" : ""}</span>
								<span className="text-right text-white/45">{c.now ?? ""}</span>
							</div>
						))}
						{sug.choices.length > SHOWN && sel < SHOWN ? <div className="px-2 py-1 font-sans text-white/40">+{sug.choices.length - SHOWN} more: keep typing</div> : null}
						<div className="mt-1 border-t border-white/10 px-2 pt-1 font-sans text-[10px] text-white/40">
							{sug.footer ? <span className="mr-3 text-white/55">{sug.footer}</span> : null}↑↓ pick · Tab takes it · Esc closes
						</div>
					</div>
				) : null}
				{confirm ? <ConfirmRow strict={confirm.level === "word"} word={confirm.word} title={confirm.title} detail={describeAction(confirm.action)} why={confirm.why} typing={draft.trim() !== ""} />
					: scriptConfirm && run ? <ConfirmRow strict={scriptConfirm.level === "word"} word={scriptConfirm.word} title={`Script run ${run.run}, line ${scriptConfirm.line}: ${scriptConfirm.code}`}
						detail={scriptConfirm.title} why={`${scriptConfirm.why} A script never sends it on its own.`} typing={draft.trim() !== ""} script /> : null}
				{/* A div, not a label: a label's first labelable child is the naming button, so a click anywhere on
				    the row would press it and replace the draft with the name. */}
				<div className={`flex items-center gap-2.5 rounded-md border px-3 py-2 font-mono text-[13px] ${confirming ? (confirming.level === "word" ? "border-red-500/60 bg-red-500/10" : "border-amber-400/50 bg-amber-400/5") : "border-white/10 bg-white/5"}`}>
					<button type="button" disabled={IS_VIEW} onClick={() => { setNaming(true); setDraft(name); input.current?.focus(); }}
						className={`rounded ${labelTone}`} title="What other consoles call this one: click to change">{label}</button>
					<span className="text-white/30">›</span>
					<div className="relative min-w-0 flex-1">
						{sug?.ghost && !closed ? (
							<div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre text-white/30">
								<span className="invisible">{draft}</span>{sug.ghost}
							</div>
						) : null}
						<input ref={input} aria-label="Command" placeholder={placeholder} value={draft}
							className="relative w-full bg-transparent text-white caret-sky-400 outline-none placeholder:text-white/30"
							role="combobox" aria-autocomplete="list" aria-expanded={listOpen}
							aria-controls={listOpen ? listId : undefined} aria-activedescendant={listOpen && sel >= 0 ? optId(sel) : undefined}
							spellCheck={false} autoComplete="off" autoCapitalize="off"
							onChange={(e) => edit(e.target.value)} onKeyDown={onKey} />
					</div>
					<span className={`${CAPTION} font-sans max-sm:hidden`}>{confirming && !draft.trim() ? (confirming.level === "word" ? `type ${confirming.word}` : "Enter confirms") : "Enter sends"}</span>
				</div>
			</div>
		</section>
	);
}

// The pending confirmation, right above the input. `enter`: one line, Enter on an empty prompt confirms. `word`: big,
// and only the word typed sends it. Typing anything else cancels it when sent (consoleSession.submit), and says so.
function ConfirmRow({ strict, word, title, detail, why, typing, script }: {
	strict: boolean; word: string; title: string; detail: string; why: string; typing: boolean; script?: true;
}) {
	if (!strict) {
		return (
			<div role="alert" className="mb-1 flex flex-wrap items-baseline gap-x-2 rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 font-sans text-[12px] text-white/85">
				<span className="font-semibold text-amber-300">{title}</span>
				<span className="font-mono text-[11px] text-white/50">{detail}</span>
				<span className="ml-auto whitespace-nowrap">
					{typing ? <span className="text-amber-200">Enter now cancels it and runs what you typed</span>
						: <><Key>Enter</Key> confirm · <Key>Esc</Key> {script ? "abort the script" : "cancel"}</>}
				</span>
			</div>
		);
	}
	return (
		<div role="alert" className="mb-1 rounded-md border-2 border-red-500/70 bg-red-500/15 px-4 py-3 font-sans text-white/85">
			<div className="text-[15px] font-semibold text-red-300">{title}</div>
			<div className="mt-0.5 text-[12px] text-white/70">{why} <span className="font-mono text-[11px] text-white/45">{detail}</span></div>
			<div className="mt-2 flex flex-wrap items-center gap-2 text-[13px]">
				Type <span className="rounded bg-red-500/30 px-2 py-0.5 font-mono text-[16px] font-bold tracking-wider text-white">{word}</span> and press <Key>Enter</Key> to send it
				<span className="text-white/50">· <Key>Esc</Key> {script ? "aborts the script" : "cancels"} · lapses after {CONFIRM_TTL_MS / 1000} s · nothing has been sent{typing ? " · anything else typed cancels it" : ""}</span>
			</div>
		</div>
	);
}

function Key({ children }: { children: string }) {
	return <kbd className="rounded border border-white/25 bg-white/10 px-1 font-mono text-[11px] text-white">{children}</kbd>;
}

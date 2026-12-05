"use client";

import { useCallback, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "@nanostores/react";

import { $commandLines, $promptConfirm, $run, readHistory } from "@/stores/console.store";
import { $commander, $clientName, $gsReachable } from "@/stores/link.store";
import { $params } from "@/stores/params.store";
import { CONFIRM_TTL_MS, cancelConfirm, setName, submit } from "@/services/consoleSession";
import { complete, describeAction } from "@/lib/console/parse";
import { IS_VIEW } from "@/lib/envs";
import { Line } from "./Line";
import { useStickToBottom } from "./stick";
import styles from "./console.module.css";

const RED_WORDS = new Set(["FORCE", "DISARM", "SEND", "MANUAL", "ALTCTL", "POSCTL", "ACRO", "STABILIZED"]);

// The bottom panel: every command from every console and script, PX4's answer to each, and the command line.
export function ConsoleCommands() {
	const lines = useStore($commandLines);
	const confirm = useStore($promptConfirm);
	const run = useStore($run);
	const commander = useStore($commander);
	const reachable = useStore($gsReachable);
	const name = useStore($clientName);
	const params = useStore($params);
	const [draft, setDraft] = useState("");
	const [open, setOpen] = useState<string | null>(null);
	const [hist, setHist] = useState<{ list: string[]; at: number } | null>(null);
	const [naming, setNaming] = useState(false);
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
	const labelColor = confirming ? "#ff6b6f" : readOnly || naming ? "#8a8a8a" : "#0091ff";
	const placeholder = naming ? "what other consoles call this one (Enter saves, Esc cancels)"
		: confirming ? `type ${confirming.word} and press Enter · Esc cancels`
		: IS_VIEW ? "read-only view: commanding happens on the hub · help, ? dry runs and param get still work"
		: readOnly ? "read-only: another console has command · help, ? dry runs and param get still work"
		: "type a command · run <script> · fault <…> · ↑ history · Tab completes";

	return (
		<section aria-label="Commands" className={`${styles.pane} ${styles.cmdPane}`}>
			<div className={styles.bar}>
				<span className={styles.title} style={{ flex: 1 }}>Commands</span>
				<span className={styles.caption}>Yours, other consoles’ and scripts’, with PX4’s answer</span>
			</div>
			<div ref={list} className={styles.cmdList}>
				{lines.length === 0 && !confirming ? (
					<div className={styles.empty} style={{ margin: "24px auto" }}>
						<div className={styles.emptyText}>{reachable ? "No commands yet. Type help for the verbs." : "gs isn't connected: commands will show here once it is."}</div>
					</div>
				) : lines.map((l) => <Line key={l.key} line={l} open={open === l.key} onToggle={toggle} />)}
				{confirm ? (
					<div className={`${styles.confirmRow} ${RED_WORDS.has(confirm.word) ? styles.confirmRed : ""}`} role="alert">
						<span style={{ color: RED_WORDS.has(confirm.word) ? "#ff6b6f" : "#e6b400", fontWeight: 600 }}>{confirm.title}.</span>{" "}
						<span className={styles.mono} style={{ color: "#b5b5b5" }}>{describeAction(confirm.action)}.</span>{" "}
						{confirm.why} Type <b>{confirm.word}</b> and press Enter within {CONFIRM_TTL_MS / 1000} s. Esc cancels; nothing has been sent.
					</div>
				) : scriptConfirm && run ? (
					<div className={styles.confirmRow} role="alert">
						<span style={{ color: "#e6b400", fontWeight: 600 }}>Script run {run.run} waits at line {scriptConfirm.line}: {scriptConfirm.code}.</span>{" "}
						{scriptConfirm.why} A script never sends it on its own. Type <b>{scriptConfirm.word}</b> below to send it, or Abort.
					</div>
				) : null}
			</div>
			{hint ? (
				<div id={listId} className={styles.hint} role="listbox" aria-label="Completions">
					<div className={styles.eyebrow} style={{ padding: "6px 8px" }}>Tab to complete</div>
					{hint.slice(0, 8).map((o, i) => (
						<div key={o} id={optId(i)} role="option" aria-selected={i === 0} className={`${styles.hintRow} ${i === 0 ? styles.hintOn : ""}`}>
							<span>{o}</span>
							{params[o] ? <span style={{ color: "#8a8a8a" }}>{params[o].value}</span> : null}
						</div>
					))}
					{hint.length > 8 ? <div className={styles.hintRow} style={{ color: "#8a8a8a" }}>+{hint.length - 8} more</div> : null}
				</div>
			) : null}
			{/* A div, not a label: a label's first labelable child is the naming button, so a click anywhere on
			    the row would press it and replace the draft with the name. */}
			<div className={styles.prompt}>
				<button type="button" className={styles.nameBtn} disabled={IS_VIEW} onClick={() => { setNaming(true); setDraft(name); input.current?.focus(); }}
					style={{ color: labelColor }} title="What other consoles call this one: click to change">{label}</button>
				<span style={{ color: "#5c5c5c" }}>›</span>
				<input ref={input} className={styles.input} aria-label="Command" placeholder={placeholder} value={draft}
					role="combobox" aria-autocomplete="list" aria-expanded={hint !== null}
					aria-controls={hint ? listId : undefined} aria-activedescendant={hint ? optId(0) : undefined}
					spellCheck={false} autoComplete="off" autoCapitalize="off"
					onChange={(e) => { setDraft(e.target.value); setHist(null); }} onKeyDown={onKey} />
				<span className={styles.caption}>Enter sends</span>
			</div>
		</section>
	);
}

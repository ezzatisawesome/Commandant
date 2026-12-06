"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $promptConfirm } from "@/commands/console.store";
import { CONFIRM_TTL_MS, cancelConfirm } from "@/commands/consoleSession";
import { Button } from "@/shell/button";

// The console's confirmation, asked wherever a button sent the command (the flight page's command bar, the
// Setup page): the word is typed, never a second click, and it lapses as it does at the prompt. `onSend` sends
// the typed word down the same path the command took.
export function ConfirmBox({ onSend }: { onSend: (word: string) => void }) {
	const confirm = useStore($promptConfirm);
	const [word, setWord] = useState("");
	if (!confirm) return null;
	const send = () => { onSend(word); setWord(""); };
	return (
		<div role="alert" className="mb-1 rounded border border-red-500/40 bg-red-500/10 p-1.5 text-[10px] text-white/80">
			<div><span className="font-semibold text-red-300">{confirm.title}.</span> {confirm.why}</div>
			<div className="mt-1 flex items-center gap-1">
				<input autoFocus value={word} onChange={(e) => setWord(e.target.value)} aria-label={`Type ${confirm.word} to confirm`}
					onKeyDown={(e) => { if (e.key === "Enter") send(); if (e.key === "Escape") cancelConfirm(); }}
					placeholder={`type ${confirm.word}`}
					className="h-6 min-w-0 flex-1 rounded border border-white/20 bg-transparent px-1.5 font-mono text-white" />
				<Button size="sm" variant="destructive" className="h-6 px-2 text-[10px]" disabled={word !== confirm.word} onClick={send}>Send</Button>
				<Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => cancelConfirm()}>Cancel</Button>
			</div>
			<div className="mt-0.5 text-white/40">Lapses after {CONFIRM_TTL_MS / 1000} s; nothing has been sent.</div>
		</div>
	);
}

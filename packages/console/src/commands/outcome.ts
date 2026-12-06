"use client";

import { useState } from "react";
import { useStore } from "@nanostores/react";

import { $cmdLogs, $localLines } from "@/commands/console.store";
import { submit } from "@/commands/consoleSession";

// A button that sends a command types it into the one command path (consoleSession.submit) and shows what became
// of it: gs's final answer, "waiting", or why the console did not send it. The flight page's command bar and the
// Setup page both use this.

export type Outcome = { ok: boolean | null; text: string } | null;

/** What became of the last command this bar sent: gs's final answer, or why the console did not send it. */
export function useOutcome(id: string | null, refusedAt: number | null): { ok: boolean | null; text: string } | null {
	const logs = useStore($cmdLogs);
	const local = useStore($localLines);
	if (id) {
		const end = [...logs].reverse().find((c) => c.cmd === id && (c.phase === "final" || c.phase === "refused"));
		if (!end) return logs.some((c) => c.cmd === id) ? { ok: null, text: "sent; waiting for PX4" } : { ok: null, text: "sending…" };
		return { ok: end.phase === "final" && end.ok === true, text: end.text || (end.ok ? "accepted" : "refused") };
	}
	if (refusedAt !== null) {
		const said = local.filter((l) => l.t >= refusedAt).pop();
		if (said) return { ok: said.kind === "fail" ? false : true, text: said.text };
	}
	return null;
}


/** Send typed text through the one path; `status` follows it to its answer. */
export function useTypedCommand(): { status: Outcome; id: string | null; send: (text: string) => string | null } {
	const [id, setId] = useState<string | null>(null);
	const [refusedAt, setRefusedAt] = useState<number | null>(null);
	const status = useOutcome(id, refusedAt);
	return {
		status, id,
		send: (text: string) => {
			const t = Date.now();
			const sent = submit(text);
			setId(sent);
			setRefusedAt(sent ? null : t);
			return sent;
		},
	};
}

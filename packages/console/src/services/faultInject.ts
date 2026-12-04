import { telemetryClient } from "@/services/telemetry";
import { $opsDraft, $practice } from "@/stores/ops.store";
import { FAULT_KINDS } from "@/lib/ops";
import { describeFault, parseSlash } from "@/lib/faultScript";

export interface CommandResult { ok: boolean; text: string }

/**
 * Run a slash command (`/gust 12 from 90`, `/clear`, `/stop`): the one path
 * for the command bar and the Run tab's buttons. A live fault also goes into
 * this console's draft, as a by-hand line, so the plan here says what gs is
 * running -- and the script shows what was thrown, ready to throw again.
 */
export async function runCommand(typed: string): Promise<CommandResult> {
	const a = parseSlash(typed);
	try {
		if (a.do === "error") return { ok: false, text: a.message };
		if (a.do === "stop") return await telemetryClient.practice("practice_stop");
		if (a.do === "take") {
			const ok = await telemetryClient.takeCommand();
			return { ok, text: ok ? "this console has command" : "another console still holds command" };
		}
		if (a.do === "clear") {
			const active = ($practice.get()?.events ?? []).filter((e) => e.state === "firing" || e.state === "active");
			if (active.length === 0) return { ok: true, text: "nothing active to clear" };
			const rs = await Promise.all(active.map((e) => telemetryClient.practice("fault_clear", e.faultId)));
			const bad = rs.find((r) => !r.ok);
			return bad ?? { ok: true, text: `cleared ${active.length} fault${active.length > 1 ? "s" : ""}` };
		}
		const r = await telemetryClient.injectFault(a.fault);
		if (!r.ok) {
			return r.text === "not commander"
				? { ok: false, text: "another console holds command: /take to take it, then try again" } : r;
		}
		const d = $opsDraft.get();
		$opsDraft.set({ ...d, faults: [...d.faults, a.fault] });
		return { ok: true, text: `${FAULT_KINDS[a.fault.kind].label}: ${describeFault(a.fault).replace(/^by hand · /, "")}` };
	} catch (err) {
		return { ok: false, text: err instanceof Error ? err.message : "failed" };
	}
}

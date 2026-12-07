// What the /console page prints: one line model for the Logs and Commands panels, built from gs's messages.
// Pure, so who-said-what and each mark is pinned by test.

import type { FaultEvent, OpsPlan, PracticeState } from "@/ops/ops";
import { FAULT_KINDS } from "@/ops/ops";
import { describeFault } from "@/ops/faultScript";
import { MAV_RESULT_NAMES as MAV_RESULT } from "@/link/protocol.gen";
import { mavCmdLabel } from "@/commands/parse";
import { FINAL_TIMEOUT_MS } from "@/commands/runner";
import { levelOf, type Level } from "@/log/level";

/** sent ›, ok ✓, wait …(interim), retry ↻, fail ✗, px4 · (autopilot text), fault ◆. */
export type LineKind = "sent" | "ok" | "wait" | "retry" | "fail" | "px4" | "fault";
/** How gs names a console that gave no name: its host:port. */
const ADDRESS = /^\[?[0-9a-f.:]+\]?:\d+$/i;

export type WhoTone = "px4" | "script" | "fault" | "you" | "gs" | "other";

export interface ConsoleLine {
	key: string;
	t: number;
	who: string;
	tone: WhoTone;
	kind: LineKind;
	/** MAV_SEVERITY for a `px4` line. */
	sev?: number;
	text: string;
	meta: string;
	detail: string;
	/** A Logs filter group beyond its kind: a graded verdict counts as a fault line. */
	graded?: boolean;
	/** The sentence as it was said, when `text` is a shortened form (a pack's whole "what, now, do"). The feed
	 *  and the alerts show this. */
	said?: string;
	/** gs's fix for a PX4 message it explained (gs explain.py): `text` is then the plain sentence and `orig`
	 *  PX4's own words, shown small. */
	fix?: string;
	orig?: string;
	/** How loud it is (gs loudness.py; log/level.ts reads it): absent, the severity decides. */
	level?: Level;
	/** The n-th time the same message came within gs's repeat window: shown as one line, "×n". */
	repeat?: number;
	/** The key repeats share (gs loudness.same_key). */
	same?: string;
	/** Why gs shows it at another level than PX4's severity says. */
	levelWhy?: string;
}

export const MARK: Record<LineKind, string> = { sent: "›", ok: "✓", wait: "…", retry: "↻", fail: "✗", px4: "·", fault: "◆" };

/** One cmd_log message (docs/ws-contract.md). `cmd` is the request's id (`id` on a gs before the rename). */
export interface CmdLog {
	type?: "cmd_log";
	cmd: string;
	phase: "sent" | "resent" | "interim" | "final" | "refused" | string;
	t?: number;
	by?: string | null;
	via?: string | null;
	asked?: string | null;
	mavCmd?: number;
	params?: number[];
	name?: string;
	value?: number;
	try?: number;
	ok?: boolean;
	result?: number;
	text?: string;
	/** gs's level for a final that failed but is worth knowing rather than a refusal (an MPPT readback). */
	level?: Level;
}

/** Normalise a wire cmd_log (or a cmd_history item); null if it carries no request id. */
export function readCmdLog(raw: Record<string, unknown>): CmdLog | null {
	const cmd = typeof raw.cmd === "string" ? raw.cmd : typeof raw.id === "string" ? raw.id : null;
	if (!cmd || typeof raw.phase !== "string") return null;
	return { ...(raw as unknown as CmdLog), cmd };
}

export const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** HH:MM:SS.mmm, local time. */
export function clock(t: number): string {
	const d = new Date(t);
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

const short = (id: string) => `#${id.replace(/-/g, "").slice(0, 4)}`;

function latency(ms: number): string {
	return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/** `script <name> run <n> line <k>` -> "script <n>". */
export function scriptWho(via: string | null | undefined): string | null {
	const m = /^script \S+ run (\d+)/.exec(via ?? "");
	return m ? `script ${m[1]}` : null;
}

export interface CmdContext {
	/** Ids this console sent, with the text typed for each. */
	mine: Record<string, string>;
}

function params(p?: number[]): string {
	if (!p || p.length === 0) return "";
	return p.map((x, i) => `p${i + 1}=${x}`).join(" ");
}

/** A cmd_log's identity: request id, phase and time (a resend adds its try). Stable when the list is trimmed. */
export function cmdLogKey(m: CmdLog): string {
	return `c:${m.cmd}:${m.phase}:${m.t ?? 0}${m.phase === "resent" ? `:${m.try ?? ""}` : ""}`;
}

/** The Commands panel: one line per cmd_log phase, in arrival order. */
export function commandLines(logs: CmdLog[], ctx: CmdContext): ConsoleLine[] {
	const sent = new Map<string, CmdLog>();
	const out: ConsoleLine[] = [];
	const seen = new Map<string, number>();
	logs.forEach((m) => {
		const t = m.t ?? 0;
		// Keyed by what the line is, not where it sits: trimming the oldest line must not remount the rest.
		const base = cmdLogKey(m);
		const dup = seen.get(base) ?? 0;
		seen.set(base, dup + 1);
		const key = dup ? `${base}#${dup}` : base;
		const first = sent.get(m.cmd);
		const typed = ctx.mine[m.cmd];
		const meta = short(m.cmd);
		const what = typed ?? first?.asked ?? m.asked ?? (m.name !== undefined ? `param set ${m.name} ${m.value}` : "command");
		const wire = m.mavCmd !== undefined ? `${mavCmdLabel(m.mavCmd)} ${params(m.params)}`
			: m.name !== undefined ? `PARAM_SET ${m.name} = ${m.value}` : "";
		if (m.phase === "sent" || m.phase === "refused") {
			if (m.phase === "sent") sent.set(m.cmd, m);
			const script = scriptWho(m.via);
			// This console's own: its name, or "you" where gs could only give its address.
			const who = script ?? (typed !== undefined ? (m.by && !ADDRESS.test(m.by) ? m.by : "you") : (m.by || "?"));
			const tone: WhoTone = script ? "script" : typed !== undefined ? "you" : "other";
			const detail = [
				`cmd ${m.cmd}${wire ? ` · ${wire}` : ""}`,
				`asked: ${m.asked ?? "?"} · by ${m.by ?? "?"}${m.via ? ` · via ${m.via}` : ""}`,
			];
			if (m.phase === "sent") {
				out.push({ key, t, who, tone, kind: "sent", text: what, meta: script && m.via ? `${m.via.replace(/^script \S+ run \d+ /, "")} · ${meta}` : meta, detail: detail.join("\n") });
			} else {
				out.push({ key, t, who: "gs", tone: "gs", kind: "fail", text: `Refused  ${what}: ${m.text ?? "refused"}`, meta: `not sent · ${meta}`,
					detail: [...detail, `gs refused it before sending: nothing reached the aircraft`].join("\n") });
			}
			return;
		}
		const since = first?.t !== undefined && m.t !== undefined ? m.t - first.t : null;
		const result = m.result !== undefined ? `result ${m.result}${MAV_RESULT[m.result] ? ` (${MAV_RESULT[m.result]})` : ""}` : "";
		const by = first ? `\nsent by ${first.by ?? "?"}${first.via ? ` via ${first.via}` : ""}` : "";
		if (m.phase === "resent") {
			out.push({ key, t, who: "gs", tone: "gs", kind: "retry", text: `no answer, resent (try ${m.try ?? "?"})`, meta,
				detail: `gs resends a command PX4 has not answered${by}` });
		} else if (m.phase === "interim") {
			out.push({ key, t, who: "PX4", tone: "px4", kind: "wait", text: m.text || "in progress", meta: `interim · ${meta}`,
				detail: `${result}${result ? " · " : ""}not done yet; the final verdict follows${by}` });
		} else if (m.phase === "final") {
			const ok = m.ok === true;
			const local = m.result === undefined || m.result < 0;
			out.push({
				...(m.level ? { level: m.level } : {}),
				key, t, who: local ? "gs" : "PX4", tone: local ? "gs" : "px4", kind: ok ? "ok" : "fail",
				text: ok ? (m.text || "accepted") : `${m.text || "failed"}  ${what}`,
				meta: `${since !== null ? `${latency(since)} · ` : ""}${meta}`,
				detail: `final · ok:${ok}${result ? ` · ${result}` : ""}${m.text ? ` · "${m.text}"` : ""}${by}`,
			});
		}
	});
	return out;
}

/** How long after its `sent` a command with no `final` still counts as in flight: gs gives up and sends
 *  its own final within FINAL_TIMEOUT_MS, so past this the final was lost (a reconnect, a rolled ring). */
export const SENT_EXPIRY_MS = FINAL_TIMEOUT_MS + 10000;

/** MAV_CMDs with a `sent` and no `final`/`refused` yet, and sent less than SENT_EXPIRY_MS before `now`. */
export function inFlight(logs: CmdLog[], now = Date.now()): Map<number, string> {
	const open = new Map<string, number>();
	for (const m of logs) {
		if (m.phase === "sent" && m.mavCmd !== undefined) {
			if (m.t === undefined || now - m.t < SENT_EXPIRY_MS) open.set(m.cmd, m.mavCmd);
		} else if (m.phase === "final" || m.phase === "refused") open.delete(m.cmd);
	}
	const out = new Map<number, string>();
	for (const [cmd, mav] of open) out.set(mav, cmd);
	return out;
}

const SEV = ["emergency", "alert", "critical", "error", "warning", "notice", "info", "debug"];

/** A statustext as gs sends it (docs/ws-contract.md): `why` and `fix` when gs explained PX4's words, `checks` the
 *  failing checks PX4 listed before a health refusal. */
export interface StatusTextMessage {
	severity: number; text: string; t?: number; source?: string; pack?: number; what?: string; now?: string; do?: string;
	why?: string; fix?: string; checks?: string[];
	level?: Level; repeat?: number; same?: string; levelWhy?: string;
}

/** A statustext as a Logs line: gs's notices begin `gs:`, practice's `practice:`; a pack's event is gs's. */
export function statusLine(key: string, m: StatusTextMessage): ConsoleLine {
	const l: ConsoleLine = { ...statusLineOf(key, m), said: m.text };
	if (m.level) l.level = m.level;
	if (m.repeat !== undefined) l.repeat = m.repeat;
	if (m.same) l.same = m.same;
	if (m.levelWhy) {
		l.levelWhy = m.levelWhy;
		l.detail = `${l.detail}\nShown as ${m.level}: ${m.levelWhy}`;
	}
	return l;
}

function statusLineOf(key: string, m: StatusTextMessage): ConsoleLine {
	const t = m.t ?? Date.now();
	const sevName = SEV[m.severity] ?? String(m.severity);
	const base = `STATUSTEXT sev ${m.severity} (${sevName.toUpperCase()})`;
	if (m.source === "pack") {
		return { key, t, who: m.pack !== undefined ? `pack ${m.pack}` : "pack", tone: "gs", kind: "px4", sev: m.severity, text: m.what ?? m.text, meta: sevName,
			detail: [base, m.now ? `Now: ${m.now}` : "", m.do ? `Do: ${m.do}` : ""].filter(Boolean).join("\n") };
	}
	if (/^gs:/.test(m.text)) {
		return { key, t, who: "gs", tone: "gs", kind: "px4", sev: m.severity, text: m.text.replace(/^gs:\s*/, ""), meta: sevName, detail: `${base} · a ground-station notice` };
	}
	if (/^practice:/.test(m.text)) {
		return { key, t, who: "practice", tone: "fault", kind: "fault", sev: m.severity, text: m.text.replace(/^practice:\s*/, ""), meta: sevName, detail: `${base} · said to the commander only` };
	}
	if (m.why) {
		const checks = m.checks?.length ? `\nPX4 listed: ${m.checks.join(" · ")}` : "";
		return { key, t, who: "PX4", tone: "px4", kind: "px4", sev: m.severity, text: m.why, fix: m.fix, orig: m.text, meta: sevName,
			detail: `${base} · from the autopilot\nPX4 said: ${m.text}${checks}` };
	}
	return { key, t, who: "PX4", tone: "px4", kind: "px4", sev: m.severity, text: m.text, meta: sevName, detail: `${base} · from the autopilot` };
}

function faultText(e: FaultEvent, plan: OpsPlan | null): string {
	const f = plan?.faults.find((x) => x.id === e.faultId);
	if (!f) return e.faultId;
	return `${f.label || FAULT_KINDS[f.kind].label}: ${describeFault(f).replace(/^by hand · |^[^·]+ · /, "")}`;
}

/** What changed between two `practice` messages, as Logs lines: fired, cleared, failed, and each grade. */
export function practiceLines(prev: PracticeState | null, next: PracticeState, plan: OpsPlan | null, now: number): ConsoleLine[] {
	const out: ConsoleLine[] = [];
	const before = new Map((prev?.events ?? []).map((e) => [e.faultId, e]));
	for (const e of next.events) {
		const p = before.get(e.faultId);
		const name = faultText(e, plan);
		const k = (s: string) => `p:${e.faultId}:${s}:${now}`;
		const live = (s?: string) => s === "firing" || s === "active";
		if (live(e.state) && !live(p?.state)) {
			out.push({ key: k("fire"), t: now, who: "practice", tone: "fault", kind: "fault", text: `Fired  ${name}`,
				meta: e.firedAtS != null ? `at ${Math.round(e.firedAtS)} s` : (e.how ?? ""),
				detail: [`fault ${e.faultId} · ${e.how ?? "fired"}`, e.fireText ?? "", e.verdict ? `expect: ${e.verdict.mode} within ${e.verdict.withinS} s` : "expect: none"].filter(Boolean).join("\n") });
		}
		if (e.state === "cleared" && p?.state !== "cleared") {
			out.push({ key: k("clear"), t: now, who: "practice", tone: "fault", kind: "fault", text: `Cleared  ${name}`, meta: e.clearedHow ?? "",
				detail: [`fault ${e.faultId} cleared${e.clearedHow ? ` (${e.clearedHow})` : ""}`, e.clearText ?? ""].filter(Boolean).join("\n") });
		}
		if (e.state === "failed" && p?.state !== "failed") {
			out.push({ key: k("failed"), t: now, who: "practice", tone: "fault", kind: "fail", text: `Did not inject  ${name}`, meta: "not graded",
				detail: e.fireText ?? "the fault could not be injected, so it is not graded", graded: true });
		}
		const v = e.verdict;
		if (v && (v.state === "pass" || v.state === "fail") && p?.verdict?.state !== v.state) {
			out.push(v.state === "pass"
				? { key: k("pass"), t: now, who: "gs", tone: "gs", kind: "ok", graded: true,
					text: `Expectation met: ${v.mode}${v.responseS != null ? ` after ${v.responseS.toFixed(1)} s` : ""} (limit ${v.withinS} s)`, meta: "graded",
					detail: v.text ?? `${name}\ngraded against the mode PX4 reports` }
				: { key: k("fail"), t: now, who: "gs", tone: "gs", kind: "fail", graded: true,
					text: `Expectation missed: no ${v.mode} within ${v.withinS} s`, meta: "graded",
					detail: v.text ?? `${name}\ngraded against the mode PX4 reports` });
		}
	}
	return out;
}

export type LogKind = "px4" | "warn" | "faults" | "gs";

/** The kinds of line the Logs pane can show, each picked on its own. "All" is not a kind: it picks every one. */
export const LOG_KINDS: [LogKind, string][] = [["px4", "PX4 text"], ["warn", "Warnings"], ["faults", "Faults"], ["gs", "gs"]];
export const ALL_KINDS: readonly LogKind[] = LOG_KINDS.map(([k]) => k);

export function passesFilter(l: ConsoleLine, f: LogKind): boolean {
	switch (f) {
		case "px4": return l.kind === "px4" && l.tone === "px4";
		// Amber and red, whoever said it, and every command that did not go through.
		case "warn": return (l.kind === "px4" && isLoud(l)) || l.kind === "fail";
		// Only what is red after gs's classification (log/level.ts), and the practice faults and their verdicts.
		case "faults": return (l.kind === "px4" && levelOf(l) === "error") || l.kind === "fault" || l.graded === true;
		case "gs": return l.tone === "gs";
	}
}

function isLoud(l: ConsoleLine): boolean {
	const v = levelOf(l);
	return v === "error" || v === "warning";
}

/** Every kind picked is "All": every line, including the ones no kind names (this console's notes). Otherwise a
 *  line shows if it is ANY picked kind; none picked shows nothing. */
export function passesKinds(l: ConsoleLine, picked: ReadonlySet<LogKind>): boolean {
	if (ALL_KINDS.every((k) => picked.has(k))) return true;
	for (const k of picked) if (passesFilter(l, k)) return true;
	return false;
}

/** A click on a kind's name: picked becomes unpicked and back. The last one picked stays picked (an empty pane
 *  reads as a broken log). */
export function toggleKind(picked: ReadonlySet<LogKind>, k: LogKind): Set<LogKind> {
	const next = new Set(picked);
	if (next.has(k)) { if (next.size > 1) next.delete(k); } else next.add(k);
	return next;
}

/** The picked kinds as stored, read back strictly: anything unreadable or empty is All. */
export function readKinds(raw: string | null): Set<LogKind> {
	try {
		const v: unknown = raw ? JSON.parse(raw) : null;
		const ks = Array.isArray(v) ? v.filter((x): x is LogKind => (ALL_KINDS as readonly string[]).includes(x)) : [];
		return new Set(ks.length ? ks : ALL_KINDS);
	} catch {
		return new Set(ALL_KINDS);
	}
}

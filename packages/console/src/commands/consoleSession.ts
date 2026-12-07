// The /console page's session: hears gs (through the one telemetry client), runs the prompt and the script
// runner, and keeps commands/console.store.ts. Every message it sends is built by commands/parse.ts toWire.

import { v4 as uuidv4 } from "uuid";

import { telemetryClient } from "@/link/telemetry";
import { IS_VIEW } from "@/shell/envs";
import { $aircraftStore } from "@/link/aircraft.store";
import { $commander, $commandLost, $clientName, $gsReachable } from "@/link/link.store";
import { defaultDeviceName } from "@/link/presence.store";
import { $tokenRequired } from "@/link/token.store";
import { $params, $paramProgress } from "@/params/params.store";
import { $opsDraft, $opsShared, $practice } from "@/ops/ops.store";
import type { PracticeState } from "@/ops/ops";
import {
	dangerOf, describeAction, helpLines, isConfirmWord, mavCmdOf, parseCommand, toWire, tracksCmdLog,
	type Action, type CommandAction, type ParseContext,
} from "@/commands/parse";
import { helpfulError, type SuggestContext } from "@/commands/suggest";
import { limitHeld, runBatch, type StepOutcome } from "@/commands/batch";
import { packsOn, statusLines } from "@/commands/status";
import { mpptVmax } from "@/commands/words";
import { inFlight, practiceLines, readCmdLog, type CmdLog, type WhoTone } from "@/commands/lines";
import { addLog } from "@/log/log.store";
import { CONFIRM_TTL_MS, FINAL_TIMEOUT_MS, ScriptRunner, type RunSnapshot, type RunnerTransport } from "@/commands/runner";
import {
	$cmdLogs, $promptConfirm, $run, type PromptConfirm, $scripts, $scriptsError, addCmdLog, addLocal, addSessionLine,
	cmdSocketOpened, loadPastRuns, markMine, nextRunNo, pushHistory, recordRun, setCmdHistory,
} from "@/commands/console.store";

type Outcome = { ok: boolean; text: string };

const MISSION_PULL_TIMEOUT_MS = 30000;
/** How long a prompt confirmation waits for its word before it lapses (the vehicle may have changed); a
 *  script line's confirmation lapses after the same time (runner.ts). */
export { CONFIRM_TTL_MS };
const PARAM_REFRESH_TIMEOUT_MS = 120000;

// --- the vehicle, as the parser and the runner need it ---------------------------

export function vehicleContext(): ParseContext {
	const f = $aircraftStore.get();
	const params: Record<string, { value: number; ptype: number }> = {};
	for (const [k, p] of Object.entries($params.get())) params[k] = { value: p.value, ptype: p.ptype };
	// Unknown stays undefined (not false): dangerOf asks for DISARM unless a frame says disarmed.
	return {
		armed: typeof f?.armed === "boolean" ? f.armed : undefined, landedState: f?.landedState ?? null, alt: f?.alt ?? null, params,
		mppts: f?.mpptNodes ?? null, packs: f?.packNodes ?? null, packsOn: packsOn(f as Record<string, unknown> | null),
	};
}

/** The vehicle plus what the dropdown shows beside each choice: the frame and gs's command log. */
export function suggestContext(): SuggestContext {
	return { ...vehicleContext(), frame: $aircraftStore.get() as Record<string, unknown> | null, logs: $cmdLogs.get() };
}

// --- this console's name ----------------------------------------------------------

const NAME_KEY = "cmdt:console:name";
/** This console's name: the one stored, or a default made once from the device and browser and kept. */
export function readName(): string {
	try {
		const stored = globalThis.localStorage?.getItem(NAME_KEY);
		if (stored) return stored;
		const made = defaultDeviceName(globalThis.navigator?.userAgent ?? "", uuidv4());
		globalThis.localStorage?.setItem(NAME_KEY, made);
		return made;
	} catch {
		return "";
	}
}
/** Rename this console: stored, and re-claimed (plain) so gs labels its next commands with it. */
export function setName(name: string) {
	const n = name.trim().slice(0, 40);
	$clientName.set(n);
	try { globalThis.localStorage?.setItem(NAME_KEY, n); } catch { /* this session only */ }
	telemetryClient.hello();
	if ($gsReachable.get() && $commander.get() === true) void telemetryClient.claimIfFree().catch(() => {});
}

// --- doing an action ----------------------------------------------------------------

/** One `mission` message (a pull's answer), or null after the timeout. */
function nextMission(ms: number): Promise<{ count?: number; items?: unknown[] } | null> {
	return new Promise((resolve) => {
		const off = telemetryClient.onMessage((m) => {
			if (m.type === "mission") { off(); clearTimeout(timer); resolve(m as { count?: number; items?: unknown[] }); }
		});
		const timer = setTimeout(() => { off(); resolve(null); }, ms);
	});
}

/** A param refresh's end: progress seen and then gone. */
function paramRefreshDone(ms: number): Promise<Outcome> {
	return new Promise((resolve) => {
		let seen = $paramProgress.get() !== null;
		const off = $paramProgress.listen((p) => {
			if (p) { seen = true; return; }
			if (seen) { off(); clearTimeout(timer); resolve({ ok: true, text: `${Object.keys($params.get()).length} parameters read` }); }
		});
		const timer = setTimeout(() => { off(); resolve({ ok: false, text: `the table did not finish in ${ms / 1000} s` }); }, ms);
	});
}

/** Send or do one action. Tracked commands resolve with the requester's ack; their lines come from cmd_log. */
export async function execute(action: Action, id: string, via: string | null): Promise<Outcome> {
	switch (action.kind) {
		case "param_get": {
			const p = $params.get()[action.name];
			return p ? { ok: true, text: `${action.name} = ${p.value}` }
				: { ok: false, text: `${action.name} is not in the cached table (param refresh reads it)` };
		}
		case "help":
			return { ok: true, text: helpLines(action.topic).join("\n") };
		case "status": {
			const f = $aircraftStore.get();
			return { ok: true, text: statusLines(action.what, action.nodes, {
				frame: f as Record<string, unknown> | null, mppts: f?.mpptNodes, packs: f?.packNodes, logs: $cmdLogs.get(),
			}).join("\n") };
		}
		case "param_refresh": {
			telemetryClient.refreshParams();
			return paramRefreshDone(PARAM_REFRESH_TIMEOUT_MS);
		}
		case "mission_pull": {
			const wait = nextMission(MISSION_PULL_TIMEOUT_MS);
			telemetryClient.pullMission();
			const m = await wait;
			return m ? { ok: true, text: `mission: ${m.count ?? m.items?.length ?? 0} items` } : { ok: false, text: "no mission came back in 30 s" };
		}
		case "fault_clear": {
			const active = ($practice.get()?.events ?? []).filter((e) => e.state === "firing" || e.state === "active");
			if (active.length === 0) return { ok: true, text: "nothing active to clear" };
			const rs = await Promise.all(active.map((e) => telemetryClient.practice("fault_clear", e.faultId)));
			return rs.find((r) => !r.ok) ?? { ok: true, text: `cleared ${active.length} fault${active.length > 1 ? "s" : ""}` };
		}
		case "run":
		case "wait":
		case "wait_mode":
		case "wait_alt":
			return { ok: false, text: "not something to send" };
	}
	const msg = toWire(action, id, via);
	if (!msg) return { ok: false, text: "nothing to send" };
	const r = await telemetryClient.sendWire(msg);
	if (action.kind === "fault" && r.ok) {
		// As the fault palette does: a live fault joins the draft plan as a by-hand line.
		const d = $opsDraft.get();
		$opsDraft.set({ ...d, faults: [...d.faults, action.fault] });
	}
	return { ok: r.ok, text: r.text || (r.ok ? "accepted" : "refused") };
}

// --- one command per MAV_CMD in flight ------------------------------------------------

/** This console's own commands, id -> MAV_CMD, from the moment they are sent until their final, refusal,
 *  rejection or timeout. gs's `sent` cmd_log comes later (or never, on an older gs), so cmd_log alone
 *  would let a second command with the same MAV_CMD go out in that gap. */
const sentHere = new Map<string, number>();

/** MAV_CMD -> the request id holding it: this console's sends merged with every console's cmd_log. */
export function inFlightNow(): Map<number, string> {
	const out = inFlight($cmdLogs.get());
	for (const [id, mav] of sentHere) if (!out.has(mav)) out.set(mav, id);
	return out;
}

/** Do an action and print it: tracked commands print from cmd_log; the rest print here, as `who`. */
async function perform(action: Action, text: string, who: string, tone: WhoTone, via: string | null, id = uuidv4()): Promise<Outcome> {
	const tracked = tracksCmdLog(action);
	const t0 = Date.now();
	const mav = mavCmdOf(action);
	if (mav !== null) sentHere.set(id, mav);
	try {
		return await performInner(action, text, who, tone, via, id, tracked, t0);
	} finally {
		// Settled without gs having logged a `sent` (rejected, timed out, an older gs): nothing is in flight.
		// With a `sent`, the entry stays until its final/refused cmd_log (startConsoleSession) clears it, or
		// FINAL_TIMEOUT_MS passes with none (the runner's own limit), so a lost final cannot block it for good.
		if (!$cmdLogs.get().some((c) => c.cmd === id && c.phase === "sent")) sentHere.delete(id);
		else if (sentHere.has(id)) setTimeout(() => sentHere.delete(id), FINAL_TIMEOUT_MS);
	}
}

/** One command of a batch, sent as its own request and waited on to its final cmd_log (every console sees it as
 *  an ordinary command line). */
async function sendStep(action: CommandAction, label: string, who: string, tone: WhoTone, via: string | null): Promise<StepOutcome> {
	const mav = mavCmdOf(action);
	if (mav !== null) {
		const busy = inFlightNow().get(mav);
		if (busy) return { ok: false, text: `MAV_CMD ${mav} is still waiting for its answer (#${busy.slice(0, 4)}); not sent` };
	}
	const id = uuidv4();
	if (!via) markMine(id, label);
	const fin = finalOf(id);
	const ack = await perform(action, label, who, tone, via, id);
	if (!$cmdLogs.get().some((c) => c.cmd === id)) { fin.cancel(); return ack; }   // never sent, or an older gs
	const f = await fin.done;
	return f ? { ok: f.ok === true && f.phase === "final", text: f.text ?? f.phase, result: f.result ?? null }
		: { ok: false, text: `no final answer in ${FINAL_TIMEOUT_MS / 1000} s` };
}

/** The final (or refused) cmd_log of request `id`, or null after FINAL_TIMEOUT_MS. */
function finalOf(id: string): { done: Promise<CmdLog | null>; cancel: () => void } {
	let cancel = () => {};
	const done = new Promise<CmdLog | null>((resolve) => {
		const find = () => $cmdLogs.get().find((c) => c.cmd === id && (c.phase === "final" || c.phase === "refused"));
		const stop = () => { off(); clearTimeout(timer); };
		const off = $cmdLogs.listen(() => { const f = find(); if (f) { stop(); resolve(f); } });
		const timer = setTimeout(() => { stop(); resolve(null); }, FINAL_TIMEOUT_MS);
		cancel = () => { stop(); resolve(null); };
	});
	return { done, cancel };
}

async function performInner(action: Action, text: string, who: string, tone: WhoTone, via: string | null, id: string, tracked: boolean, t0: number): Promise<Outcome> {
	if (action.kind === "batch") {
		addLocal({ who, tone, kind: "sent", text, meta: via ? via.replace(/^script \S+ run \d+ /, "") : `${action.items.length} step${action.items.length > 1 ? "s" : ""}`, detail: describeAction(action) });
		const r = await runBatch(action.items, {
			send: (a, label) => sendStep(a, label, who, tone, via),
			vmax: () => mpptVmax($params.get()),
			limitHeld: (node) => limitHeld($cmdLogs.get(), node, mpptVmax($params.get())),
		});
		addLocal({ who: "console", tone: "gs", kind: r.ok ? "ok" : "fail", text: r.text, meta: `${Date.now() - t0} ms`, detail: describeAction(action) });
		return r;
	}
	if (action.kind === "status") {
		const r = await execute(action, id, via);
		for (const line of r.text.split("\n")) addLocal({ who: "status", tone: "gs", kind: "px4", text: line, meta: "", detail: "from what gs has; nothing sent" });
		return r;
	}
	if (!tracked && action.kind !== "help" && action.kind !== "param_get") {
		addLocal({ who, tone, kind: action.kind === "fault" ? "fault" : "sent", text, meta: via ? via.replace(/^script \S+ run \d+ /, "") : "", detail: describeAction(action) });
	}
	let r: Outcome;
	try {
		r = await execute(action, id, via);
	} catch (err) {
		r = { ok: false, text: `not sent: ${err instanceof Error ? err.message : "failed"}` };
		if (tracked && !$cmdLogs.get().some((c) => c.cmd === id)) {
			addLocal({ who, tone, kind: "fail", text: `${text}: ${r.text}`, meta: "not sent", detail: describeAction(action) });
			return r;
		}
	}
	if (tracked) {
		// An older gs sends no cmd_log: say the answer here instead of nothing.
		if (!$cmdLogs.get().some((c) => c.cmd === id)) {
			addLocal({ who, tone, kind: "sent", text, meta: `#${id.slice(0, 4)}`, detail: describeAction(action), t: t0 });
			addLocal({ who: "gs", tone: "gs", kind: r.ok ? "ok" : "fail", text: r.text, meta: `${Date.now() - t0} ms · ack (no cmd_log)`, detail: "gs sent no cmd_log for this command; this is its ack" });
		}
		return r;
	}
	if (action.kind === "help") {
		for (const line of r.text.split("\n")) addLocal({ who: "help", tone: "gs", kind: "px4", text: line, meta: "", detail: "the console's own grammar; nothing is sent" });
		return r;
	}
	const answerWho = action.kind === "mission_pull" || action.kind === "mission_set" ? "PX4" : action.kind === "param_get" ? "params" : "gs";
	addLocal({
		who: answerWho, tone: answerWho === "PX4" ? "px4" : "gs", kind: r.ok ? "ok" : "fail", text: r.text,
		meta: action.kind === "param_get" ? "cached" : `${Date.now() - t0} ms`, detail: describeAction(action),
	});
	return r;
}

// --- the prompt ---------------------------------------------------------------------

function myWho(): string {
	return $clientName.get() || "you";
}

/** Send it now, one per MAV_CMD in flight: the request id, or null when it was not sent (said in the log). */
function sendNow(action: Action, text: string): string | null {
	const mav = mavCmdOf(action);
	if (mav !== null) {
		const busy = inFlightNow().get(mav);
		if (busy) {
			addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: `${text}: MAV_CMD ${mav} is still waiting for its answer (#${busy.slice(0, 4)}); nothing sent`, meta: "not sent", detail: "One command per MAV_CMD number is in flight at a time." });
			return null;
		}
	}
	if (action.kind !== "help" && action.kind !== "param_get" && action.kind !== "status") addSessionLine(text);
	const id = uuidv4();
	const target = action.kind === "command" ? action.target : undefined;
	if (tracksCmdLog(action)) markMine(id, target ? `${text} · ${target}` : text);
	void perform(action, text, myWho(), "you", null, id);
	return id;
}

let confirmTimer: ReturnType<typeof setTimeout> | null = null;

/** Ask for a dangerous command's word; the question lapses after CONFIRM_TTL_MS. */
function askConfirm(pc: Omit<PromptConfirm, "at">) {
	if (confirmTimer) clearTimeout(confirmTimer);
	const asked: PromptConfirm = { ...pc, at: Date.now() };
	$promptConfirm.set(asked);
	confirmTimer = setTimeout(() => {
		confirmTimer = null;
		if ($promptConfirm.get() !== asked) return;
		$promptConfirm.set(null);
		addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: `Confirmation expired after ${CONFIRM_TTL_MS / 1000} s: ${asked.text} not sent`, meta: "expired",
			detail: "The vehicle may have changed since it was asked. Type the command again to be asked again." });
	}, CONFIRM_TTL_MS);
}

function clearConfirm() {
	if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
	$promptConfirm.set(null);
}

/** Enter at the prompt, and every command button: the one path a command takes from this console (parse, the
 *  confirmation word, one MAV_CMD in flight, the log). The id of what was sent, or null: nothing was sent yet
 *  (a confirmation is now asked: $promptConfirm), or it was refused here, with the reason in the log. */
export function submit(typed: string): string | null {
	const text = typed.trim();
	const pc = $promptConfirm.get();
	if (pc) {
		const answers = text === pc.word || (pc.level === "enter" && text === "");
		if (!answers && text === "") return null;     // a typed word is asked: an empty Enter waits for it
		clearConfirm();
		if (!answers) {
			// Anything else typed is the next command: the pending one is dropped and this one runs as usual.
			addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: `Cancelled the pending ${pc.text}: nothing sent`, meta: "cancelled", detail: `"${text}" was typed instead of confirming it.` });
		} else {
			if (Date.now() - pc.at >= CONFIRM_TTL_MS) {
				addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: `Confirmation expired after ${CONFIRM_TTL_MS / 1000} s: ${pc.text} not sent`, meta: "expired", detail: "Type the command again to be asked again." });
				return null;
			}
			// Decided again against the vehicle as it is NOW: if what it needs changed, ask again rather than send.
			const now = dangerOf(pc.action, vehicleContext());
			if (now && (now.word !== pc.word || now.title !== pc.title || now.level !== pc.level)) {
				addLocal({ who: "console", tone: "gs", kind: "fail", text: `The vehicle changed while asking: ${pc.text} now needs ${now.level === "word" ? `${now.word} typed` : "Enter"} (${now.title}); not sent`, meta: "ask again", detail: now.why });
				askConfirm({ ...now, text: pc.text, action: pc.action });
				return null;
			}
			return sendNow(pc.action, pc.text);
		}
	}
	const run = $run.get();
	const scriptWaits = run?.state === "confirm" && run.confirm ? run.confirm : null;
	if (scriptWaits && run) {
		if (text === scriptWaits.word || (scriptWaits.level === "enter" && text === "")) {
			// The runner re-checks the question's age and the vehicle; a lapse or a changed question it says itself.
			runner().confirmWord(scriptWaits.word);
			return null;
		}
		if (!text) return null;
	}
	if (!text) return null;
	const p = parseCommand(text, vehicleContext());
	if (p.ok && !isConfirmWord(text)) pushHistory(text);
	if (scriptWaits && run) {
		if (!p.ok || p.dry || isConfirmWord(text)) {
			addLocal({ who: "console", tone: "gs", kind: "fail", text: `Script run ${run.run} still waits at line ${scriptWaits.line}: type ${scriptWaits.word}, Abort, or type another command to abort it${p.ok ? "" : ` (${p.error})`}`, meta: "not sent", detail: "" });
			return null;
		}
		// A real command typed instead of the word (rtl, disarm, mode loiter): the person is taking over.
		// The waiting script aborts (its runner line says so in Commands), then the command is handled as usual.
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `"${p.text}" typed while script run ${run.run} waited at line ${scriptWaits.line}: the script is aborted`, meta: "script aborted", detail: `line ${scriptWaits.line} (${scriptWaits.code}) was never sent` });
		runner().abort(`"${p.text}" typed at the prompt instead of ${scriptWaits.word}`);
	}
	if (!p.ok) {
		// A typo or a parse refusal is the operator's to fix: amber in the command list, never an alert (log/level.ts).
		addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: helpfulError(text, p.error, suggestContext()), meta: "not sent", detail: `"${text}" was parsed in the console; nothing went to the aircraft.` });
		return null;
	}
	if (p.dry) {
		const wire = toWire(p.action, "<id>", null);
		addLocal({ who: myWho(), tone: "you", kind: "sent", text: `? ${p.text}  →  would send ${describeAction(p.action)}`, meta: "dry run · nothing sent",
			detail: `${wire ? JSON.stringify(wire, null, 1) : "nothing goes to gs: the console does this itself"}${p.confirm ? `\nneeds ${p.confirm.level === "word" ? `${p.confirm.word} typed` : "Enter to confirm"}: ${p.confirm.why}` : ""}` });
		return null;
	}
	const local = p.action.kind === "help" || p.action.kind === "param_get" || p.action.kind === "status";
	if (!local && IS_VIEW) {
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `read-only view: "${p.text}" not sent; commanding happens on the hub`, meta: "not sent", detail: "This build only watches." });
		return null;
	}
	if (!local && $commander.get() === false) {
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `read-only: another console has command; Take command to send "${p.text}"`, meta: "not sent", detail: "gs takes commands only from the console holding command." });
		return null;
	}
	if (p.action.kind === "run") { void startScript(p.action.script, true); return null; }
	if (p.confirm) {
		askConfirm({ ...p.confirm, text: p.text, action: p.action });
		return null;
	}
	return sendNow(p.action, p.text);
}

export function cancelConfirm() {
	const pc = $promptConfirm.get();
	if (pc) {
		clearConfirm();
		addLocal({ who: "console", tone: "gs", kind: "fail", level: "warning", text: `Cancelled  ${pc.text}`, meta: "not sent", detail: "Esc at the confirmation: nothing was sent." });
		return;
	}
	const run = $run.get();
	if (run?.state === "confirm") runner().abort("cancelled at the confirmation (Esc)");
}

/** The Take command button: a refusal prints its reason in the Commands panel. */
export async function takeCommand(): Promise<boolean> {
	try {
		const r = await telemetryClient.takeCommandReply();
		if (!r.ok) {
			addLocal({ who: "gs", tone: "gs", kind: "fail", text: $tokenRequired.get() ? `Take command refused: command needs the hub token (${r.text})` : `Take command refused: ${r.text || "refused"}`,
				meta: "authority", detail: "gs answered the claim with ok:false" });
		}
		return r.ok;
	} catch (err) {
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `Take command failed: ${err instanceof Error ? err.message : "failed"}`, meta: "authority", detail: "the claim got no answer from gs" });
		return false;
	}
}

// --- scripts --------------------------------------------------------------------------

let theRunner: ScriptRunner | null = null;
let lastState: RunSnapshot["state"] | null = null;

const transport: RunnerTransport = {
	execute: (action, id, via) => {
		const who = `script ${$run.get()?.run ?? ""}`.trim();
		return perform(action, describeLine(via), who, "script", via, id);
	},
	context: vehicleContext,
	mode: () => $aircraftStore.get()?.mode ?? null,
	altAboveHome: () => {
		const r = $aircraftStore.get()?.relativeAlt;
		return typeof r === "number" && Number.isFinite(r) ? r : null;
	},
	inFlightMavCmds: () => new Set(inFlightNow().keys()),
	newId: () => uuidv4(),
	setTimer: (fn, ms) => setTimeout(fn, ms),
	clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
	clock: () => Date.now(),
};

/** The script line a `via` names, for the local line's text. */
function describeLine(via: string): string {
	const s = $run.get();
	const n = Number(/line (\d+)$/.exec(via)?.[1]);
	return s?.lines.find((l) => l.n === n)?.code ?? via;
}

export function runner(): ScriptRunner {
	if (!theRunner) {
		theRunner = new ScriptRunner(transport, (s) => {
			const was = lastState;
			lastState = s.state;
			$run.set(s);
			const ended = s.state === "done" || s.state === "stopped" || s.state === "aborted";
			if (ended && was !== s.state && (was === "running" || was === "confirm" || was === "paused")) {
				recordRun({ name: s.name, run: s.run, outcome: s.state as "done" | "stopped" | "aborted", note: s.note, at: Date.now() });
				addLocal({
					who: `script ${s.run}`, tone: "script", kind: s.state === "done" ? "ok" : "fail",
					text: s.state === "done" ? `${s.name} run ${s.run} finished` : `${s.name} run ${s.run} ${s.state}: ${s.note ?? ""}`,
					meta: `run ${s.run}`, detail: s.note ?? "every line got its final answer",
				});
			}
		});
	}
	return theRunner;
}

export async function refreshScripts() {
	try {
		const r = await telemetryClient.listScripts();
		if (r.ok) { $scripts.set(r.items ?? []); $scriptsError.set(null); } else $scriptsError.set(r.text || "refused");
	} catch (err) {
		$scriptsError.set(err instanceof Error ? err.message : "failed");
	}
}

/** Load a script (and run it, from `run <name>`). */
export async function startScript(name: string, andRun = false): Promise<boolean> {
	const cur = $run.get();
	if (cur && (cur.state === "running" || cur.state === "confirm" || cur.state === "paused")) {
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `${cur.name} run ${cur.run} is still going: abort it first`, meta: "", detail: "" });
		return false;
	}
	try {
		const r = await telemetryClient.getScript(name);
		if (!r.ok) {
			addLocal({ who: "gs", tone: "gs", kind: "fail", text: `${name}: ${r.text}`, meta: "script", detail: "script_get refused" });
			return false;
		}
		runner().load(name, r.body ?? "", nextRunNo(name));
		if (andRun) {
			addLocal({ who: myWho(), tone: "you", kind: "sent", text: `run ${name}`, meta: `run ${$run.get()?.run}`, detail: "Each line waits for PX4's final answer before the next." });
			runner().run();
		}
		return true;
	} catch (err) {
		addLocal({ who: "console", tone: "gs", kind: "fail", text: `${name}: ${err instanceof Error ? err.message : "failed"}`, meta: "", detail: "" });
		return false;
	}
}

/** Write this session's typed commands as a new script. */
export async function saveSession(name: string, lines: string[]): Promise<Outcome> {
	const n = name.endsWith(".cmd") ? name : `${name}.cmd`;
	if (!/^[A-Za-z0-9_.-]+\.cmd$/.test(n)) return { ok: false, text: "a name is letters, digits, _ . - and ends .cmd" };
	const text = `# saved from the console ${new Date().toISOString()}\n${lines.join("\n")}\n`;
	try {
		const r = await telemetryClient.saveScript(n, text);
		addLocal({ who: "gs", tone: "gs", kind: r.ok ? "ok" : "fail", text: r.text || (r.ok ? `saved ${n}` : "refused"), meta: "script", detail: `${lines.length} lines` });
		return r;
	} catch (err) {
		return { ok: false, text: err instanceof Error ? err.message : "failed" };
	}
}

// --- the session ------------------------------------------------------------------------

/** Listen to gs for the shell's lifetime (shell/Shell.tsx owns the connection). Returns the teardown. */
export function startConsoleSession(): () => void {
	$clientName.set(readName());
	loadPastRuns();
	let practicePrev: PracticeState | null = $practice.get();
	const offMsg = telemetryClient.onMessage((m) => {
		switch (m.type) {
			case "cmd_log": {
				const c = readCmdLog(m);
				if (c) {
					if (c.phase === "final" || c.phase === "refused") sentHere.delete(c.cmd);
					addCmdLog(c);
					runner().onCmdLog(c);
				}
				break;
			}
			case "cmd_history": {
				const items = Array.isArray(m.items) ? (m.items as Record<string, unknown>[]).map(readCmdLog).filter((x): x is CmdLog => x !== null) : [];
				setCmdHistory(items);
				for (const c of items) if (c.phase === "final" || c.phase === "refused") sentHere.delete(c.cmd);
				break;
			}
			case "practice": {
				const next = m as unknown as PracticeState;
				for (const l of practiceLines(practicePrev, next, $opsShared.get(), Date.now())) addLog(l);
				practicePrev = next;
				break;
			}
			case "commander":
				// The $commander listener below has already aborted a run with this text as the reason
				// (telemetry.ts sets it first); this repeats it for a run that began without command.
				// The line in the log is telemetry.ts's.
				if (m.held !== true) runner().onCommander(false, typeof m.text === "string" && m.text ? m.text : "another console took command");
				break;
			case "scripts":
				if (m.id === undefined && Array.isArray(m.items)) $scripts.set(m.items as { name: string }[]);
				break;
		}
	});
	// Any way of not holding command aborts a run: another console took it (`commander`), a refusal named
	// "not commander", or authority unknown again (null: the link closed). The reason was set just before.
	const offCmd = $commander.listen((held) => {
		if (held !== true) runner().onCommander(false, $commandLost.get() ?? "lost command");
	});
	const offFrame = $aircraftStore.listen(() => runner().onTelemetry());
	const offUp = $gsReachable.listen((up) => {
		if (up) { cmdSocketOpened(); void refreshScripts(); }
		else runner().abort("lost the link to gs");
	});
	cmdSocketOpened();
	return () => {
		offMsg(); offCmd(); offFrame(); offUp();
		clearConfirm();
		runner().abort("the page closed");
	};
}

// Runs a `.cmd` script one line at a time. Pure: the socket, the clock and the vehicle's state come in through
// a transport, so the tests drive it with a fake one.
//
// The rules (docs/ws-contract.md, "The console"):
//  - each line waits for that command's `final` cmd_log (or its wait condition) before the next;
//  - it stops on the first ok:false, refusal, timeout or bad line;
//  - it aborts when this console loses command (`commander` held:false);
//  - it never sends a command while one with the same MAV_CMD number is still in flight;
//  - a dangerous line (arm, force, a stick mode, pack off, cmd, disarm while armed) waits for a person to type its word;
//    the question lapses after CONFIRM_TTL_MS (the run stops), and every send re-decides the danger against the
//    vehicle as it is then: a word typed for a different question does not cover it;
//  - every send is tagged `via: "script <name> run <n> line <k>"`.

import { dangerOf, mavCmdOf, parseCommand, tracksCmdLog, type Action, type Confirm, type ParseContext } from "@/commands/parse";
import { splitScript, type ScriptLine } from "@/commands/script";

export interface CmdLogEvent {
	cmd: string;
	phase: string;
	ok?: boolean;
	text?: string;
}

export interface RunnerTransport {
	/** Send (or do) an action. For a cmd_log-tracked action the verdict is the `final` cmd_log; the promise's
	 *  answer is only a fallback. A rejection means it never left. */
	execute(action: Action, id: string, via: string): Promise<{ ok: boolean; text: string }>;
	/** The vehicle as it is now, for the danger checks and `goto`'s altitude. */
	context(): ParseContext;
	/** The frame's mode string ("AUTO.LOITER"), or null. */
	mode(): string | null;
	/** Altitude above home, m, or null. */
	altAboveHome(): number | null;
	/** MAV_CMD numbers with a command sent and no final yet, from any console. */
	inFlightMavCmds(): Set<number>;
	newId(): string;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(h: unknown): void;
	/** Wall clock, ms (a backgrounded tab delays timers: a confirmation's age is checked against this too). */
	clock?(): number;
}

export type LineState = "pending" | "running" | "done" | "failed" | "confirm";
export type RunState = "idle" | "running" | "paused" | "confirm" | "done" | "stopped" | "aborted";

export interface RunSnapshot {
	name: string;
	run: number;
	state: RunState;
	lines: ScriptLine[];
	lineStates: Record<number, LineState>;
	/** Line number being run (or waiting), or null. */
	current: number | null;
	confirm: (Confirm & { line: number; code: string }) | null;
	/** Why it stopped or aborted; what it is waiting for while running. */
	note: string | null;
}

/** How long a tracked command may go without a `final` (gs's own retries and IN_PROGRESS wait fit inside). */
export const FINAL_TIMEOUT_MS = 30000;
/** After the requester's own ack, how long to wait for the `final` cmd_log before taking the ack (an older gs). */
export const ACK_FALLBACK_MS = 3000;
/** How long a line waits for another command with its MAV_CMD to finish. */
export const BUSY_TIMEOUT_MS = 30000;
/** How long a confirmation (the prompt's or a script line's) waits for its word before it lapses. */
export const CONFIRM_TTL_MS = 30000;

export class ScriptRunner {
	private name = "";
	private runNo = 0;
	private lines: ScriptLine[] = [];
	private lineStates: Record<number, LineState> = {};
	private state: RunState = "idle";
	private idx = 0;               // index into lines of the next / current line
	private stepping = false;
	/** The line whose word was typed, and the question it answered: it covers that question only. */
	private confirmed: { line: number; word: string; title: string } | null = null;
	private confirm: RunSnapshot["confirm"] = null;
	private confirmAt: number | null = null;
	private note: string | null = null;
	private timers: unknown[] = [];
	private awaiting: { id: string; line: number } | null = null;
	private waitCheck: (() => boolean) | null = null;
	private busyFor: { line: ScriptLine; mav: number } | null = null;
	private token = 0;             // bumps on every line, so a late callback from an old line does nothing

	constructor(private t: RunnerTransport, private onChange: (s: RunSnapshot) => void = () => {}) {}

	load(name: string, text: string, runNo: number) {
		this.reset();
		this.name = name;
		this.runNo = runNo;
		this.lines = splitScript(text);
		this.lineStates = {};
		for (const l of this.lines) if (!l.comment) this.lineStates[l.n] = "pending";
		this.state = "idle";
		this.emit();
	}

	snapshot(): RunSnapshot {
		const cur = this.lines[this.idx];
		return {
			name: this.name, run: this.runNo, state: this.state, lines: this.lines,
			lineStates: { ...this.lineStates },
			current: this.isLive() && cur ? cur.n : null,
			confirm: this.confirm, note: this.note,
		};
	}

	/** Run to the end (or the first failure). */
	run() {
		if (!this.canStart()) return;
		this.stepping = false;
		this.state = "running";
		this.note = null;
		this.emit();
		this.advance();
	}

	/** Run one line, then pause. */
	step() {
		if (!this.canStart()) return;
		this.stepping = true;
		this.state = "running";
		this.note = null;
		this.emit();
		this.advance();
	}

	/** The word typed at the prompt for a waiting dangerous line: true if it matched and the line went. */
	confirmWord(word: string): boolean {
		if (this.state !== "confirm" || !this.confirm) return false;
		if (this.confirmAt !== null && this.t.clock && this.t.clock() - this.confirmAt >= CONFIRM_TTL_MS) {
			this.lapse();
			return false;
		}
		if (word.trim() !== this.confirm.word) return false;
		const c = this.confirm;
		this.confirmed = { line: c.line, word: c.word, title: c.title };
		this.confirm = null;
		this.confirmAt = null;
		this.clearTimers();
		this.state = "running";
		this.emit();
		this.advance();     // re-parses the line and re-decides its danger against the vehicle now
		return true;
	}

	abort(reason = "aborted by hand") {
		if (!this.isLive() && this.state !== "paused") return;
		this.end("aborted", reason);
	}

	/** A cmd_log from gs (any console's): settles the line waiting on it, or frees a busy MAV_CMD. */
	onCmdLog(m: CmdLogEvent) {
		if (this.awaiting && m.cmd === this.awaiting.id) {
			if (m.phase === "final" || m.phase === "refused") {
				this.finishLine(m.ok === true && m.phase === "final", m.text ?? m.phase);
			}
			return;
		}
		if (this.busyFor) this.retryBusy();
	}

	/** A telemetry frame arrived: re-check a waiting `wait`. */
	onTelemetry() {
		if (this.waitCheck && this.state === "running" && this.waitCheck()) {
			this.waitCheck = null;
			this.finishLine(true, "condition met");
		}
		if (this.busyFor) this.retryBusy();
	}

	/** gs moved command authority: losing it aborts the run. */
	onCommander(held: boolean, text?: string) {
		if (!held && (this.isLive() || this.state === "paused")) {
			this.end("aborted", `command authority lost${text ? `: ${text}` : ""}`);
		}
	}

	// ---------------------------------------------------------------------

	private canStart(): boolean {
		if (this.lines.length === 0) return false;
		if (this.state === "idle" || this.state === "paused") return true;
		return false;
	}

	private isLive(): boolean {
		return this.state === "running" || this.state === "confirm";
	}

	private via(n: number): string {
		return `script ${this.name} run ${this.runNo} line ${n}`;
	}

	private advance() {
		if (this.state !== "running") return;
		while (this.idx < this.lines.length && this.lines[this.idx].comment) this.idx++;
		if (this.idx >= this.lines.length) {
			this.end("done", null);
			return;
		}
		const line = this.lines[this.idx];
		const ctx: ParseContext = { ...this.t.context(), inScript: true };
		const p = parseCommand(line.code, ctx);
		if (!p.ok) { this.lineStates[line.n] = "running"; this.finishLine(false, p.error); return; }
		if (p.dry) { this.lineStates[line.n] = "running"; this.finishLine(false, "a script line cannot be a dry run (?)"); return; }
		const danger = dangerOf(p.action, ctx);
		const ok = this.confirmed;
		if (danger && !(ok && ok.line === line.n && ok.word === danger.word && ok.title === danger.title)) {
			const changed = ok !== null && ok.line === line.n;
			this.confirmed = null;
			this.ask(line, danger, changed ? `the vehicle changed: line ${line.n} now needs ${danger.word} (${danger.title})` : null);
			return;
		}
		this.lineStates[line.n] = "running";
		this.emit();
		this.dispatch(p.action, line);
	}

	/** Wait for a person to type the line's word; the question lapses after CONFIRM_TTL_MS. */
	private ask(line: ScriptLine, danger: Confirm, note: string | null) {
		const token = ++this.token;
		this.clearTimers();
		this.state = "confirm";
		this.lineStates[line.n] = "confirm";
		this.confirm = { ...danger, line: line.n, code: line.code };
		this.confirmAt = this.t.clock ? this.t.clock() : null;
		this.note = note;
		this.later(token, () => this.lapse(), CONFIRM_TTL_MS);
		this.emit();
	}

	private lapse() {
		const c = this.confirm;
		if (this.state !== "confirm" || !c) return;
		this.end("stopped", `line ${c.line} (${c.code}): confirmation (${c.word}) expired after ${CONFIRM_TTL_MS / 1000} s; nothing sent`);
	}

	private dispatch(action: Action, line: ScriptLine) {
		const token = ++this.token;
		const mav = mavCmdOf(action);
		if (mav !== null && this.t.inFlightMavCmds().has(mav)) {
			this.busyFor = { line, mav };
			this.note = `line ${line.n} waits: MAV_CMD ${mav} is still in flight`;
			this.emit();
			this.later(token, () => {
				if (this.busyFor) { this.busyFor = null; this.finishLine(false, `MAV_CMD ${mav} stayed in flight for ${BUSY_TIMEOUT_MS / 1000} s`); }
			}, BUSY_TIMEOUT_MS);
			return;
		}
		this.busyFor = null;
		this.note = null;
		switch (action.kind) {
			case "wait": {
				this.note = `waiting ${action.s}s`;
				this.emit();
				this.later(token, () => this.finishLine(true, `waited ${action.s}s`), action.s * 1000);
				return;
			}
			case "wait_mode":
			case "wait_alt": {
				const check = action.kind === "wait_mode"
					? () => this.t.mode() === action.mode
					: () => {
						const a = this.t.altAboveHome();
						return a !== null && (action.op === ">" ? a > action.m : a < action.m);
					};
				if (check()) { this.finishLine(true, "already so"); return; }
				this.waitCheck = check;
				this.note = action.kind === "wait_mode" ? `waiting for ${action.mode}` : `waiting for alt ${action.op} ${action.m} m`;
				this.emit();
				this.later(token, () => { this.waitCheck = null; this.finishLine(false, `timeout after ${action.timeoutS}s`); }, action.timeoutS * 1000);
				return;
			}
		}
		const id = this.t.newId();
		const tracked = tracksCmdLog(action);
		if (tracked) {
			this.awaiting = { id, line: line.n };
			this.later(token, () => this.finishLine(false, `no final answer in ${FINAL_TIMEOUT_MS / 1000} s`), FINAL_TIMEOUT_MS);
		}
		let sent: Promise<{ ok: boolean; text: string }>;
		try {
			sent = this.t.execute(action, id, this.via(line.n));
		} catch (err) {
			sent = Promise.reject(err);
		}
		sent.then((r) => {
			if (token !== this.token) return;
			if (!tracked) { this.finishLine(r.ok, r.text); return; }
			// The requester's ack: the cmd_log `final` is the verdict, but an older gs sends none.
			this.later(token, () => this.finishLine(r.ok, r.text), ACK_FALLBACK_MS);
		}, (err: unknown) => {
			if (token !== this.token) return;
			this.finishLine(false, err instanceof Error ? err.message : "not sent");
		});
	}

	private retryBusy() {
		const b = this.busyFor;
		if (!b || this.state !== "running") return;
		if (this.t.inFlightMavCmds().has(b.mav)) return;
		this.busyFor = null;
		this.clearTimers();
		this.token++;
		// Re-run the line from the top: re-parsed and its danger re-decided against the vehicle NOW (a `disarm`
		// parsed while disarmed must ask for DISARM if an arm completed meanwhile).
		this.note = null;
		this.advance();
	}

	private later(token: number, fn: () => void, ms: number) {
		this.timers.push(this.t.setTimer(() => { if (token === this.token) fn(); }, ms));
	}

	private clearTimers() {
		for (const h of this.timers) this.t.clearTimer(h);
		this.timers = [];
	}

	private finishLine(ok: boolean, text: string) {
		if (!this.isLive()) return;
		const line = this.lines[this.idx];
		this.token++;
		this.clearTimers();
		this.awaiting = null;
		this.waitCheck = null;
		this.busyFor = null;
		this.confirmed = null;
		this.lineStates[line.n] = ok ? "done" : "failed";
		if (!ok) { this.end("stopped", `line ${line.n} (${line.code}): ${text}`); return; }
		this.idx++;
		if (this.stepping) {
			while (this.idx < this.lines.length && this.lines[this.idx].comment) this.idx++;
			if (this.idx >= this.lines.length) { this.end("done", null); return; }
			this.state = "paused";
			this.note = null;
			this.emit();
			return;
		}
		this.emit();
		this.advance();
	}

	private end(state: "done" | "stopped" | "aborted", note: string | null) {
		this.token++;
		this.clearTimers();
		this.awaiting = null;
		this.waitCheck = null;
		this.busyFor = null;
		if (this.confirm) {
			if (this.lineStates[this.confirm.line] === "confirm") this.lineStates[this.confirm.line] = "pending";
			this.confirm = null;
		}
		this.confirmAt = null;
		const cur = this.lines[this.idx];
		if (state === "aborted" && cur && this.lineStates[cur.n] === "running") this.lineStates[cur.n] = "failed";
		this.state = state;
		this.note = note;
		this.emit();
	}

	private reset() {
		this.token++;
		this.clearTimers();
		this.idx = 0;
		this.stepping = false;
		this.confirmed = null;
		this.confirm = null;
		this.confirmAt = null;
		this.note = null;
		this.awaiting = null;
		this.waitCheck = null;
		this.busyFor = null;
	}

	private emit() {
		this.onChange(this.snapshot());
	}
}

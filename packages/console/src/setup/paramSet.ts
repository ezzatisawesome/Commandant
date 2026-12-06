// Every Setup write is a SET of parameters, shown as a diff first (board now -> new), written one by one through
// gs (which reports each write only when the board's PARAM_VALUE echo matches: services/telemetry.ts setParam),
// and judged as a set: all confirmed, or which failed, with the values read before kept so the set can be put
// back. Pure: the write itself is passed in.

export interface ParamChange { name: string; before: number | undefined; after: number }

export type WriteOutcome = { ok: true; value: number } | { ok: false; text: string };

export interface SetResult {
	confirmed: ParamChange[];
	failed: (ParamChange & { why: string })[];
	/** Not attempted: the set stopped at the first failure, so the board holds a known prefix. */
	skipped: ParamChange[];
}

/** The changes a set of wanted values makes to the board: unchanged values are not written. A param the board
 *  has not reported is refused rather than written blind (its type, its range and its value are unknown). */
export function diff(board: Record<string, number | undefined>, wanted: Record<string, number>): { changes: ParamChange[]; unknown: string[] } {
	const changes: ParamChange[] = [];
	const unknown: string[] = [];
	for (const [name, after] of Object.entries(wanted)) {
		const before = board[name];
		if (before === undefined) { unknown.push(name); continue; }
		if (!sameValue(before, after)) changes.push({ name, before, after });
	}
	return { changes, unknown };
}

/** Equal as the board stores it: two integers exactly (an int32 param; as float32 a device id above 2^24 would
 *  "match" its neighbour), anything else as a float32. */
export function sameValue(a: number, b: number): boolean {
	if (Number.isInteger(a) && Number.isInteger(b)) return a === b;
	return Math.fround(a) === Math.fround(b);
}

/** A param_ack as a write's outcome: the board's echoed value, never the value sent. An ok with no echo is not
 *  a confirmation. */
export function ackOutcome(ack: { ok: boolean; value: number | null; text?: string }): WriteOutcome {
	if (!ack.ok) return { ok: false, text: ack.text || "refused" };
	if (typeof ack.value !== "number") return { ok: false, text: "gs reported no value read back from the board" };
	return { ok: true, value: ack.value };
}

/** Write each change in order; stop at the first failure. A confirmation whose value is not the one asked for
 *  is a failure too: never a silent success. */
export async function applySet(changes: ParamChange[], write: (name: string, value: number) => Promise<WriteOutcome>): Promise<SetResult> {
	const out: SetResult = { confirmed: [], failed: [], skipped: [] };
	for (let i = 0; i < changes.length; i++) {
		const c = changes[i];
		let r: WriteOutcome;
		try {
			r = await write(c.name, c.after);
		} catch (err) {
			r = { ok: false, text: err instanceof Error ? err.message : "no answer" };
		}
		if (r.ok && sameValue(r.value, c.after)) {
			out.confirmed.push(c);
			continue;
		}
		out.failed.push({ ...c, why: r.ok ? `the board kept ${r.value}, not ${c.after}` : r.text });
		out.skipped = changes.slice(i + 1);
		break;
	}
	return out;
}

/** The set that puts back what a partial write changed. */
export function restoreOf(r: SetResult): ParamChange[] {
	return r.confirmed.filter((c) => c.before !== undefined)
		.map((c) => ({ name: c.name, before: c.after, after: c.before as number }));
}

export function summary(r: SetResult): { ok: boolean; text: string } {
	if (r.failed.length === 0) return { ok: true, text: `${r.confirmed.length} parameter${r.confirmed.length === 1 ? "" : "s"} written and read back` };
	const f = r.failed[0];
	return { ok: false, text: `${f.name} failed (${f.why}); ${r.confirmed.length} written before it, ${r.skipped.length} not attempted` };
}

/** px4.toml lines for these values, to commit to the aircraft's file in AircraftSim. */
export function tomlLines(values: Record<string, number>): string {
	const w = Math.max(0, ...Object.keys(values).map((k) => k.length));
	return Object.entries(values).sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k.padEnd(w)} = ${Number.isInteger(v) ? v : String(v)}`).join("\n");
}

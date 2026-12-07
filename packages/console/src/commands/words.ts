// The command line's words: the one table the parser (parse.ts), the suggestions (suggest.ts) and `help` read, so
// what the dropdown offers is what the parser takes. Also the device names: `mppt a` is the first MPPT gs was told
// about (--mppts, frame `mpptNodes`), `pack 5` is the pack with unit 5 (CAN node 44, gs packs.unit_of), and
// `packs` / `mppts` are every one gs was told about (--packs: frame `packNodes`).

import { MPPT_ALGORITHMS, MPPT_FIELDS, MPPT_VMAX_PARAM } from "@/link/protocol.gen";

/** A choice at one place in a command. */
export interface Word {
	word: string;
	/** What follows it, as shown in help and the ghost text ("<V>", "track|cv|po"). */
	arg?: string;
	what: string;
	/** An old long form: still taken, listed after the short ones. */
	long?: true;
}

/** `mppt a` .. `mppt d`: the slot letters, in the order gs was told (--mppts). */
export const MPPT_LETTERS = ["a", "b", "c", "d"] as const;

/** What `mppt <who>` takes next. */
export const MPPT_VERBS: Word[] = [
	{ word: "on", what: "output on (sends the limit first when PX4 needs one)" },
	{ word: "off", what: "output off: its charge leaves the bus" },
	{ word: "mode", arg: "track|cv|po", what: "MPPT algorithm" },
	{ word: "limit", arg: "<V>", what: "output voltage cap (vout_set)" },
	{ word: "charge", arg: "always|armed", what: "charge while disarmed too, or only armed (dcdc_en)" },
	{ word: "status", what: "what gs has for it" },
	{ word: "output", arg: "on|off", what: "output on/off, nothing else sent", long: true },
	{ word: "vout_set", arg: "<V>", what: "output voltage cap", long: true },
	{ word: "cvt_set", arg: "<V>", what: "constant-voltage test setpoint", long: true },
	{ word: "dcdc_en", arg: "1|0", what: "1 charges while disarmed too", long: true },
	{ word: "algorithm", arg: "3|2|0", what: "3 adaptive, 2 constant voltage, 0 perturb and observe", long: true },
];

/** `mppt a mode <word>` -> the algorithm number gs sends (protocol MPPT_ALGORITHMS). */
export const MPPT_MODES: Record<string, { value: number; what: string }> = {
	track: { value: 3, what: `track the panel's best point (${MPPT_ALGORITHMS[3]}, 3)` },
	cv: { value: 2, what: `hold cvt_set on the panel (${MPPT_ALGORITHMS[2]}, 2)` },
	po: { value: 0, what: `${MPPT_ALGORITHMS[0]} (0)` },
};

/** `mppt a charge <word>` -> dcdc_en. */
export const CHARGE_WORDS: Record<string, { value: number; what: string }> = {
	always: { value: 1, what: "charge while disarmed too (dcdc_en 1)" },
	armed: { value: 0, what: "charge only while armed (dcdc_en 0)" },
};

/** What `pack <n>` / `packs` takes next. */
export const PACK_VERBS: Word[] = [
	{ word: "on", what: "close its switches: it powers the bus" },
	{ word: "off", what: "open its switches: its power leaves the bus" },
	{ word: "clear", what: "clear its latched faults" },
	{ word: "status", what: "what its BMS last said" },
];

/** `mode <word>`, as offered (every PX4 name still parses: parse.ts px4Mode). Sticks: a person flies it. */
export const MODE_CHOICES: { word: string; what: string; sticks?: true }[] = [
	{ word: "mission", what: "fly the plan the vehicle holds" },
	{ word: "loiter", what: "circle where it is (hold)" },
	{ word: "rtl", what: "return to launch" },
	{ word: "land", what: "auto land" },
	{ word: "takeoff", what: "auto takeoff" },
	{ word: "manual", what: "the sticks fly the surfaces directly", sticks: true },
	{ word: "assisted", what: "the sticks ask for bank and climb rate, PX4 holds height and caps the throttle (altctl: the switch's middle)", sticks: true },
	{ word: "altctl", what: "the sticks fly it, PX4 holds height", sticks: true },
	{ word: "stabilized", what: "the sticks fly it, PX4 levels the wings", sticks: true },
	{ word: "acro", what: "the sticks fly rates", sticks: true },
	{ word: "offboard", what: "a companion computer flies it" },
];

// --- devices -------------------------------------------------------------------------

export const PACK_NODE_FIRST = 40;
export const PACK_NODE_LAST = 51;
/** gs packs.unit_of: a pack's unit number is its CAN node id less 39. */
export const packUnit = (node: number) => node - 39;
export const packNode = (unit: number) => unit + 39;

export interface Device { node: number; label: string }

export function mpptLabel(node: number, mppts: readonly number[] | null | undefined): string {
	const slot = mppts?.indexOf(node) ?? -1;
	return slot >= 0 ? `MPPT ${MPPT_LETTERS[slot].toUpperCase()} (node ${node})` : `MPPT node ${node}`;
}

export function packLabel(node: number): string {
	return `pack ${packUnit(node)} (node ${node})`;
}

/** `mppt <word>`: a slot letter, `all`, or a DroneCAN node id. A reason string when it is none of them. */
export function resolveMppts(word: string, mppts: readonly number[] | null | undefined): Device[] | string {
	const w = word.toLowerCase();
	const declared = mppts ?? [];
	if (w === "all" || w === "mppts") {
		if (declared.length === 0) return "gs was not told any MPPTs (start it with --mppts), so `mppts` means none; give a node id";
		return declared.map((n) => ({ node: n, label: mpptLabel(n, declared) }));
	}
	const slot = (MPPT_LETTERS as readonly string[]).indexOf(w);
	if (slot >= 0) {
		if (slot >= declared.length) {
			return declared.length === 0
				? `gs was not told any MPPTs (--mppts), so "${word}" names none; give its node id`
				: `gs knows ${declared.length} MPPT${declared.length > 1 ? "s" : ""} (${declared.map((_, i) => MPPT_LETTERS[i]).join(", ")}); there is no MPPT ${w.toUpperCase()}`;
		}
		return [{ node: declared[slot], label: mpptLabel(declared[slot], declared) }];
	}
	if (/^\d+$/.test(w)) {
		const n = Number(w);
		if (n < 1 || n > 127) return `an MPPT node id is 1..127 (got ${n})`;
		return [{ node: n, label: mpptLabel(n, declared) }];
	}
	return `"${word}" is not an MPPT: ${declared.length ? declared.map((_, i) => MPPT_LETTERS[i]).join(", ") + ", all, or a node id" : "give its node id (gs was told none)"}`;
}

/** `pack <word>`: a unit number 1..12, a CAN node id 40..51, or `all`. A reason string when it is none of them. */
export function resolvePacks(word: string, packs: readonly number[] | null | undefined): Device[] | string {
	const w = word.toLowerCase();
	if (w === "all" || w === "packs") {
		if (!packs || packs.length === 0) return "gs was not told the packs (start it with --packs), so `packs` means none; name one, e.g. pack 4";
		return packs.map((n) => ({ node: n, label: packLabel(n) }));
	}
	if (!/^\d+$/.test(w)) return `"${word}" is not a pack: its unit number 1..12 (pack 4), or its node id`;
	const n = Number(w);
	const node = n >= 1 && n <= PACK_NODE_LAST - 39 ? packNode(n) : n;
	if (node < PACK_NODE_FIRST || node > PACK_NODE_LAST) return `a pack is unit 1..12 or node ${PACK_NODE_FIRST}..${PACK_NODE_LAST} (got ${n})`;
	return [{ node, label: packLabel(node) }];
}

/** PX4's cap on an MPPT's vout_set / cvt_set, from the board's parameter table, or null when not read. */
export function mpptVmax(params: Record<string, { value: number }> | undefined): number | null {
	const v = params?.[MPPT_VMAX_PARAM]?.value;
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The MPPT_FIELDS key a short or long word sets. */
export type MpptField = keyof typeof MPPT_FIELDS;

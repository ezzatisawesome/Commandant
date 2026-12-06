// Param snapshots: save the vehicle's parameter set to a JSON file, load one back and see what differs.
// A file, not a server, so it needs no backend and answers "what changed since the configuration that flew?".

import type { ParamEntry } from "@/params/params.store";

/** The on-disk shape, versioned so an old file stays readable. */
export interface ParamSnapshot {
	kind: "commandant.params";
	version: 1;
	/** Wall-clock ISO 8601. */
	takenAt: string;
	/** The operator's own note. */
	label: string;
	/** The locked MAVLink sysid/compid, when known. */
	vehicle?: [number, number] | null;
	/** Name to value. Types are not stored: PX4 owns them. */
	params: Record<string, number>;
}

export const SNAPSHOT_KIND = "commandant.params";

export function makeSnapshot(
	params: Record<string, ParamEntry>,
	opts: { label?: string; vehicle?: [number, number] | null; now?: Date } = {},
): ParamSnapshot {
	const out: Record<string, number> = {};
	for (const name of Object.keys(params).sort()) out[name] = params[name].value;
	return {
		kind: SNAPSHOT_KIND,
		version: 1,
		takenAt: (opts.now ?? new Date()).toISOString(),
		label: opts.label ?? "",
		vehicle: opts.vehicle ?? null,
		params: out,
	};
}

/** Parse a snapshot file, or return why it is not one; never a partial snapshot. */
export function parseSnapshot(text: string): { snapshot: ParamSnapshot } | { error: string } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { error: "not JSON — is this the right file?" };
	}
	if (!raw || typeof raw !== "object") return { error: "not an object" };
	const o = raw as Record<string, unknown>;
	if (o.kind !== SNAPSHOT_KIND) {
		return { error: `not a Commandant param snapshot (kind: ${String(o.kind ?? "absent")})` };
	}
	if (o.version !== 1) {
		return { error: `snapshot version ${String(o.version)} — this build reads version 1` };
	}
	if (!o.params || typeof o.params !== "object") return { error: "no params in the file" };
	const params: Record<string, number> = {};
	for (const [k, v] of Object.entries(o.params as Record<string, unknown>)) {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			return { error: `parameter ${k} is not a finite number` };
		}
		params[k] = v;
	}
	return {
		snapshot: {
			kind: SNAPSHOT_KIND, version: 1,
			takenAt: typeof o.takenAt === "string" ? o.takenAt : "",
			label: typeof o.label === "string" ? o.label : "",
			vehicle: Array.isArray(o.vehicle) && o.vehicle.length === 2
				? [Number(o.vehicle[0]), Number(o.vehicle[1])] : null,
			params,
		},
	};
}

export type DiffKind = "changed" | "only-in-snapshot" | "only-on-vehicle";

export interface ParamDiff {
	name: string;
	kind: DiffKind;
	/** The value in the snapshot, when it has one. */
	snapshot?: number;
	/** The value on the vehicle now, when it has one. */
	vehicle?: number;
}

/** What differs between a snapshot and the live table. One-sided params are reported (usually a firmware
 *  change), and values compare with a tolerance because they round-trip through a MAVLink float32. */
export function diffSnapshot(
	snapshot: ParamSnapshot,
	live: Record<string, ParamEntry>,
	eps = 1e-6,
): ParamDiff[] {
	const out: ParamDiff[] = [];
	const names = new Set([...Object.keys(snapshot.params), ...Object.keys(live)]);
	for (const name of [...names].sort()) {
		const s = snapshot.params[name];
		const v = live[name]?.value;
		if (s === undefined) {
			out.push({ name, kind: "only-on-vehicle", vehicle: v });
		} else if (v === undefined) {
			out.push({ name, kind: "only-in-snapshot", snapshot: s });
		} else if (Math.abs(s - v) > Math.max(eps, Math.abs(s) * eps)) {
			out.push({ name, kind: "changed", snapshot: s, vehicle: v });
		}
	}
	return out;
}

/** A filename that sorts chronologically and says what it is. */
export function snapshotFilename(snap: ParamSnapshot): string {
	const stamp = (snap.takenAt || new Date().toISOString())
		.replace(/[:.]/g, "-").replace(/Z$/, "");
	const label = snap.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `commandant-params-${stamp}${label ? `-${label}` : ""}.json`;
}

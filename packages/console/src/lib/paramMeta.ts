// PX4 parameter metadata (units, range, help), which MAVLink does not carry: a copy of the firmware
// build's parameters.json at public/px4-params.json, matched to live params by name.

export interface ParamMeta {
	name: string;
	shortDesc?: string;
	longDesc?: string;
	min?: number;
	max?: number;
	units?: string;
	type?: string;      // "Int32" | "Float" | …
	default?: number;
	group?: string;
}

let cache: Record<string, ParamMeta> | null = null;
let loading: Promise<Record<string, ParamMeta>> | null = null;

// Load and index the metadata once; resolves to {} if the asset is missing, so the editor degrades to value-only.
export function loadParamMeta(): Promise<Record<string, ParamMeta>> {
	if (cache) return Promise.resolve(cache);
	if (loading) return loading;
	loading = fetch("/px4-params.json")
		.then((r) => (r.ok ? r.json() : { parameters: [] }))
		.then((j: { parameters?: ParamMeta[] }) => {
			const out: Record<string, ParamMeta> = {};
			for (const p of j.parameters ?? []) {
				if (p?.name) out[p.name] = p;
			}
			cache = out;
			return out;
		})
		.catch(() => {
			cache = {};
			return cache;
		});
	return loading;
}

// Exact name first, then upper-cased: PX4 core params are upper-case, some vendor params are not.
export function lookupMeta(meta: Record<string, ParamMeta>, name: string): ParamMeta | undefined {
	return meta[name] ?? meta[name.toUpperCase()];
}

// MAV_PARAM_TYPE 1..8 are the integer kinds (UINT8..UINT64/INT64); 9/10 are float.
export function isIntegerPtype(ptype: number | undefined): boolean {
	return typeof ptype === "number" && ptype >= 1 && ptype <= 8;
}

// Parse what the operator typed. An empty/blank field is NOT zero — `Number("")`
// is 0, which once let a cleared input write 0 to the vehicle.
export function parseParamInput(raw: string): number {
	const t = raw.trim();
	return t === "" ? NaN : Number(t);
}

// An error string if the value breaks the metadata's range or type, else null. The wire `ptype` decides integer-ness.
export function validateParam(meta: ParamMeta | undefined, value: number, ptype?: number): string | null {
	if (!Number.isFinite(value)) return "not a number";
	const intByType = meta?.type === "Int32" || meta?.type === "Int16" || meta?.type === "Int8";
	if ((isIntegerPtype(ptype) || intByType) && !Number.isInteger(value)) {
		return "must be an integer";
	}
	if (!meta) return null;
	if (meta.min !== undefined && value < meta.min) return `below min (${meta.min})`;
	if (meta.max !== undefined && value > meta.max) return `above max (${meta.max})`;
	return null;
}

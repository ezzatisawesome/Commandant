import path from "node:path";

// Where the PX4 airframe config lives, as candidates: a single path broke silently twice (monorepo move, a renamed directory), so the response says which were tried.
export const AIRFRAME_FILE = "1100_jsbsim_rev6";

export function airframeCandidates(
	cwd: string = process.cwd(),
	override: string | undefined = process.env.AIRFRAME_CONFIG_PATH,
): string[] {
	if (override) return [override];
	const dirs = ["artifacts", "rev6-artifacts"];
	// The server can be started from packages/console or from the repo root.
	const roots = [
		path.resolve(cwd, "..", "..", ".."),
		path.resolve(cwd, ".."),
		path.resolve(cwd),
	];
	const out: string[] = [];
	for (const root of roots) {
		for (const dir of dirs) {
			out.push(path.join(root, "AircraftSim", "px4", dir, AIRFRAME_FILE));
		}
	}
	return out;
}

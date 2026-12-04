import { readFile } from "node:fs/promises";
import path from "node:path";

import { NextResponse } from "next/server";

import { airframeCandidates } from "@/lib/airframePath";

// The PX4 airframe config from the sibling AircraftSim repo's committed artifacts (override: AIRFRAME_CONFIG_PATH).
// Read per request, from several candidates; the response says which were tried.
export const dynamic = "force-dynamic";

export async function GET() {
	const tried = airframeCandidates();
	for (const file of tried) {
		try {
			const content = await readFile(file, "utf8");
			return NextResponse.json({
				available: true, name: path.basename(file), path: file, content,
			});
		} catch {
			// try the next candidate
		}
	}
	// 200, not 404: the field hub has no AircraftSim checkout, and a failed request on every page load trains everyone to ignore the error log.
	return NextResponse.json({ available: false, tried });
}

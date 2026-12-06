import { readFile } from "node:fs/promises";

import { NextResponse } from "next/server";

import { aircraftConfigPath } from "@/params/airframePath";

// The aircraft's PX4 configuration from AircraftSim (config/aircraft/<name>/px4.toml), at the path the
// env declares (params/airframePath.ts). Read per request, so an edit there shows on the next open.
export const dynamic = "force-dynamic";

export async function GET() {
	const where = aircraftConfigPath();
	// 200, not 404: the field hub has no AircraftSim checkout, and a failed request on every page load trains everyone to ignore the error log.
	if (!where.ok) return NextResponse.json({ available: false, reason: where.reason });
	try {
		const content = await readFile(where.path, "utf8");
		const airframe = await readFile(where.airframePath, "utf8").then(
			(text) => ({ path: where.airframePath, content: text }),
			(e: NodeJS.ErrnoException) => ({ path: where.airframePath, reason: e.code ?? "unreadable" }));
		return NextResponse.json({ available: true, name: where.name, path: where.path, content, airframe });
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code ?? "unreadable";
		return NextResponse.json({ available: false, reason: `${where.path}: ${code}` });
	}
}

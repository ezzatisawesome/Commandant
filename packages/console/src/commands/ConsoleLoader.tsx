"use client";

import dynamic from "next/dynamic";

// The live page imports the telemetry client, which imports Cesium (a script external that only loads on the
// client), so it is client-only.
const ConsoleApp = dynamic(() => import("@/commands/ConsoleApp"), { ssr: false });

export default function ConsoleLoader() {
	return <ConsoleApp />;
}

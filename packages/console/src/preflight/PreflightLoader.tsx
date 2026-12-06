"use client";

import dynamic from "next/dynamic";

// Client-only: the page sends through the telemetry client, which imports Cesium.
const PreflightApp = dynamic(() => import("./PreflightApp"), { ssr: false });

export default function PreflightLoader() {
	return <PreflightApp />;
}

"use client";

import dynamic from "next/dynamic";

// Client-only: the page reads the telemetry client and draws the model with Cesium (a script external).
const SetupApp = dynamic(() => import("./SetupApp"), { ssr: false });

export default function SetupLoader() {
	return <SetupApp />;
}

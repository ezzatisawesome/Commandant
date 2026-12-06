"use client";

import dynamic from "next/dynamic";

// Flight, Console and Setup share one shell (shell/Shell.tsx): the connection to gs, the top bar, the
// telemetry strip, alerts and banners. Client-only: the telemetry client imports Cesium.
const Shell = dynamic(() => import("@/shell/Shell"), { ssr: false });

export default function GcsLayout({ children }: { children: React.ReactNode }) {
	return (
		<>
			<Shell />
			{children}
		</>
	);
}

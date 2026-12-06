"use client";

import dynamic from "next/dynamic";

import styles from "./console.module.css";

// The live page imports the telemetry client, which imports Cesium (a script external that only loads on the
// client), so it is client-only; the black page and the wordmark show while it loads.
const ConsoleApp = dynamic(() => import("./ConsoleApp"), {
	ssr: false,
	loading: () => (
		<div className={styles.root}>
		</div>
	),
});

export default function ConsoleLoader() {
	return <ConsoleApp />;
}

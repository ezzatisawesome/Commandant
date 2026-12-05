"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { startConsoleSession } from "@/services/consoleSession";
import { telemetryClient } from "@/services/telemetry";
import { $gsReachable } from "@/stores/link.store";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import TokenPrompt from "@/components/flight/TokenPrompt";
import { Brand } from "./Brand";
import { ConsoleCommands } from "./ConsoleCommands";
import { LogsPanel } from "./LogsPanel";
import { ScriptsPanel } from "./ScriptsPanel";
import styles from "./console.module.css";

// Wordmark on the black page, Scripts below it; to the right, Logs over Commands, their tops aligned with Scripts.
export default function ConsoleApp() {
	const reachable = useStore($gsReachable);
	const [endpoint, setEndpoint] = useState<string | null>(null);

	useEffect(() => startConsoleSession(), []);

	// What link gs was told to open, asked once per connection (a question for a person, never polled).
	useEffect(() => {
		if (!reachable) { setEndpoint(null); return; }
		telemetryClient.status().then((s) => setEndpoint(s.endpoint ?? null), () => setEndpoint(null));
	}, [reachable]);

	return (
		<div className={styles.root}>
			{/* Shown only when gs refused the claim for want of the hub's token. */}
			<TokenPrompt />
			<div className={styles.left}>
				<Brand />
				<ErrorBoundary name="Scripts"><ScriptsPanel /></ErrorBoundary>
			</div>
			<div className={styles.right}>
				<ErrorBoundary name="Logs"><LogsPanel endpoint={endpoint} /></ErrorBoundary>
				<ErrorBoundary name="Commands"><ConsoleCommands /></ErrorBoundary>
			</div>
		</div>
	);
}

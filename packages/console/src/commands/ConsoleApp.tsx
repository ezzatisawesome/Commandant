"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { telemetryClient } from "@/link/telemetry";
import { $gsReachable } from "@/link/link.store";
import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { ConsoleCommands } from "@/commands/ConsoleCommands";
import { LogsPanel } from "@/log/LogsPanel";

// The terminal page, full width between the shell's bar and its telemetry strip: Logs over Commands. The bar,
// the strip, the claim and the connection are the shell's (shell/Shell.tsx).
export default function ConsoleApp() {
	const reachable = useStore($gsReachable);
	const [endpoint, setEndpoint] = useState<string | null>(null);

	// What link gs was told to open, asked once per connection (a question for a person, never polled).
	useEffect(() => {
		if (!reachable) { setEndpoint(null); return; }
		telemetryClient.status().then((s) => setEndpoint(s.endpoint ?? null), () => setEndpoint(null));
	}, [reachable]);

	return (
		<div className="fixed inset-x-0 bottom-[var(--strip-h,0px)] top-[calc(var(--bar-h,56px)+0.5rem)] flex flex-col gap-2 overflow-hidden bg-neutral-950 px-3 pb-3 text-white">
			<ErrorBoundary name="Logs"><LogsPanel endpoint={endpoint} /></ErrorBoundary>
			<ErrorBoundary name="Commands"><ConsoleCommands /></ErrorBoundary>
		</div>
	);
}

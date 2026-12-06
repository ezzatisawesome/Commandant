import type { Metadata } from "next";

import ConsoleLoader from "@/components/console/ConsoleLoader";

// The terminal page: the logs, every command with its answer, and scripts (docs/ws-contract.md, "The console").
// It draws inside the shell (app/(gcs)/layout.tsx) like the flight page, in the flight page's type and panels.
export const metadata: Metadata = { title: "Console · Commandant" };

export default function ConsolePage() {
	return <ConsoleLoader />;
}

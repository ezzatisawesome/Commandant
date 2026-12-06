import type { Metadata } from "next";

import PreflightLoader from "@/preflight/PreflightLoader";

// Go / no-go before arming: every check gs holds as one line, the fix under each that fails, and the one Arm.
export const metadata: Metadata = { title: "Preflight · Commandant" };

export default function PreflightPage() {
	return <PreflightLoader />;
}

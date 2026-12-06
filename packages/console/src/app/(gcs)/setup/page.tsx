import type { Metadata } from "next";

import SetupLoader from "@/setup/SetupLoader";

// Sensors, the radio, flight modes, the actuators and the MPPTs: the board set up from the ground, inside the shell.
export const metadata: Metadata = { title: "Setup · Commandant" };

export default function SetupPage() {
	return <SetupLoader />;
}

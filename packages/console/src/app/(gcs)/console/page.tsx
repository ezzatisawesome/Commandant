import type { Metadata } from "next";
import { Chivo_Mono, Inter_Tight, Saira_Condensed, Space_Grotesk } from "next/font/google";

import ConsoleLoader from "@/components/console/ConsoleLoader";

// The terminal page: scripts, the logs, and every command with its answer (docs/ws-contract.md, "The console").
// Its own WS client, separate from /flight. Type follows Guppi: Space Grotesk titles, Inter Tight words, Chivo Mono lines.

const space = Space_Grotesk({ subsets: ["latin"], weight: ["500", "600"], variable: "--font-space-grotesk" });
const inter = Inter_Tight({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-inter-tight" });
const chivo = Chivo_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-chivo-mono" });
const saira = Saira_Condensed({ subsets: ["latin"], weight: ["600"], variable: "--font-saira" });

export const metadata: Metadata = { title: "Console · Commandant" };

export default function ConsolePage() {
	return (
		<div className={`${space.variable} ${inter.variable} ${chivo.variable} ${saira.variable}`}>
			<ConsoleLoader />
		</div>
	);
}

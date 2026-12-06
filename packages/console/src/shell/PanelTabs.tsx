"use client";

import { useState, type ReactNode } from "react";

// Tabs inside one dock panel, so related panels (mission and geofence, parameters and airframe) share one icon.

export interface PanelTab {
	key: string;
	label: string;
	content: ReactNode;
}

export function PanelTabs({ tabs }: { tabs: PanelTab[] }) {
	const [active, setActive] = useState(tabs[0]?.key);
	const current = tabs.find((t) => t.key === active) ?? tabs[0];

	return (
		<div className="flex flex-col">
			<div role="tablist" className="mb-2 flex gap-1 border-b border-white/10 pb-2">
				{tabs.map((t) => (
					<button
						key={t.key}
						role="tab"
						aria-selected={t.key === current?.key}
						onClick={() => setActive(t.key)}
						className={`rounded px-2 py-1 text-[10px] uppercase tracking-wide ${
							t.key === current?.key
								? "bg-white/15 text-white"
								: "text-white/45 hover:bg-white/10 hover:text-white"
						}`}
					>
						{t.label}
					</button>
				))}
			</div>
			<div role="tabpanel">{current?.content}</div>
		</div>
	);
}

export default PanelTabs;

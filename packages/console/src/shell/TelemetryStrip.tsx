"use client";

import { memo, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { Plus, X, ChevronLeft, ChevronRight, Rows3, Pencil, Search } from "lucide-react";

import { $hudFrame, $historyStore } from "@/link/aircraft.store";
import { $linkExpected, $linkState } from "@/link/link.store";
import { $derived } from "@/shell/derived.store";
import {
	$visibleFields, $extraRows, $chartedFields, FIELD_BY_KEY, DERIVED_BY_KEY,
	CHANNEL_GROUPS, isDerivedKey, allFieldOptions, setCell, addCell, addRow,
	removeRow, moveCell, toggleCharted,
} from "@/shell/displayConfig.store";
import type { LinkState, TelemetryFrame } from "@/types/app";
import type { ClearanceBand } from "@/scene/flightGeometry";
import { GROUP_STALE_MS, groupAgeMs, isNum } from "@/scene/flightGeometry";
import {
	NO_VALUE, STALE_DATA_MS, cellHoverText, cellMinRem, fmtNum as fmt, heartbeatStaleMs, isClipped, netAmpsView, batteryTone, sameCellView,
} from "@/shell/strip";
import { batterySourceView, packTiles } from "@/packs/packs";
import { itemSim, itemSourced, sourceText } from "@/shell/sources";
import { IS_VIEW } from "@/shell/envs";
import { Sparkline } from "@/shell/Sparkline";
import { HealthStrip } from "@/shell/HealthStrip";
import { ControlBar } from "@/shell/ControlBar";
import { PackControl } from "@/packs/PackControl";

// The telemetry strip: a grid on the globe's bottom edge, edited in place behind an explicit
// edit mode so a normal click never rearranges it. Raw and derived values share one catalog.

const LINK_DOT: Record<LinkState, { className: string; title: string }> = {
	connecting: { className: "bg-amber-400 animate-pulse", title: "Connecting…" },
	alive: { className: "bg-emerald-400", title: "MAVLink alive" },
	stale: { className: "bg-amber-400", title: "Link stale — no recent telemetry" },
	lost: { className: "bg-red-500", title: "Link lost" },
};

const CLEARANCE_TEXT: Record<ClearanceBand, string> = {
	critical: "text-red-400", low: "text-amber-400",
	ok: "text-emerald-400", unknown: "text-white/40",
};

const M_TO_FT = 3.28084;


function compass(deg: number): string {
	const pts = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
		"S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
	return pts[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
}

interface CellView {
	label: string; value: string; unit?: string; tone: string; title?: string;
	control?: number;
	/** Narrowest this cell may be squeezed, rem (shell/strip.ts cellMinRem). */
	minRem?: number;
	/** Age of this field's MAVLink stream; set only past GROUP_STALE_MS, when the cell is struck through. */
	staleMs?: number;
	/** A model made it (the simulator feed's manifest says "sim"): a small SIM mark by the label. */
	sim?: boolean;
}

const Cell = memo(function Cell({
	view, editing, onEdit, spark,
}: {
	view: CellView; editing: boolean; onEdit: (el: HTMLElement) => void;
	spark?: Array<number | undefined>;
}) {
	// Clipping is measured on hover, not on render: measuring every cell every frame costs more than the redraw.
	const labelRef = useRef<HTMLSpanElement>(null);
	const valueRef = useRef<HTMLSpanElement>(null);
	const selfRef = useRef<HTMLButtonElement>(null);
	// Bubble position in viewport coordinates (null hides it): `fixed`, because the scrolling row clips an `absolute` child.
	const [reveal, setReveal] = useState<{ cx: number; top: number } | null>(null);

	function measure() {
		if (!isClipped(labelRef.current) && !isClipped(valueRef.current)) {
			setReveal(null);
			return;
		}
		const r = selfRef.current?.getBoundingClientRect();
		if (r) setReveal({ cx: r.left + r.width / 2, top: r.top });
	}

	return (
		<button
			ref={selfRef}
			type="button"
			onClick={editing ? (e) => onEdit(e.currentTarget) : undefined}
			// Not `disabled` when idle: a disabled button fires no hover, so the title and reveal would never show.
			tabIndex={editing ? 0 : -1}
			onMouseEnter={editing ? undefined : measure}
			onFocus={editing ? undefined : measure}
			onMouseLeave={() => setReveal(null)}
			onBlur={() => setReveal(null)}
			title={editing ? "Click to change or remove this field" : cellHoverText(view)}
			// Even split, labels on one top line, and a width floor: with no floor a cell is about 40 px on a
			// phone (two-character labels), so the row scrolls instead. Not a `sm:` rule: channel count binds, not width.
			style={{ minWidth: `${view.minRem ?? cellMinRem("")}rem` }}
			className={`relative flex flex-1 basis-0 flex-col items-start justify-start
				px-2 text-left
				${editing ? "cursor-pointer rounded ring-1 ring-inset ring-sky-400/40 hover:bg-sky-400/10" : "cursor-default"}`}
		>
			{/* The reveal: only when something is actually clipped, since this row is hovered constantly. */}
			{reveal ? (
				<div
					style={{ left: reveal.cx, bottom: `calc(100dvh - ${reveal.top}px + 6px)` }}
					className="pointer-events-none fixed z-[70] -translate-x-1/2 whitespace-nowrap
						rounded border border-white/20 bg-black/95 px-2 py-1 shadow-lg shadow-black/50">
					<div className="text-[9px] uppercase tracking-wide text-white/50">{view.label}</div>
					<div className="font-mono text-[12px] text-white/90">
						{view.value}{view.unit ? ` ${view.unit}` : ""}
					</div>
					{view.title ? (
						<div className="max-w-[18rem] whitespace-normal pt-0.5 text-[10px] leading-snug text-white/50">
							{view.title}
						</div>
					) : null}
				</div>
			) : null}

			<span ref={labelRef}
				className="w-full truncate text-[9px] uppercase leading-none tracking-wide text-white/55">
				{view.label}
				{view.sim ? (
					<span data-sim-mark className="ml-1 rounded-sm bg-sky-400/15 px-0.5 text-[7px] font-semibold
						tracking-normal text-sky-300/80">SIM</span>
				) : null}
			</span>
			<div className="flex w-full items-baseline gap-1 leading-none">
				{/* A cold cell keeps its last value, struck through and dimmed so it cannot pass for live. */}
				{/* An empty cell is dimmed so the readings that are arriving stand out. */}
				<span ref={valueRef} className={`truncate font-mono text-[13px] tabular-nums ${
					isNum(view.staleMs) ? "text-white/35 line-through decoration-white/30"
						: view.value === NO_VALUE ? "text-white/30" : view.tone
				}`}>{view.value}</span>
				{view.unit ? <span className="shrink-0 text-[9px] text-white/40">{view.unit}</span> : null}
			</div>
			{/* The bar goes under the number: beside it, a 60 px bar in a 58 px cell made the elevator read "-…" in flight. */}
			{view.control !== undefined ? <ControlBar value={view.control} width={44} height={10} /> : null}
			{spark ? <Sparkline values={spark} width={44} height={10} /> : null}
		</button>
	);
}, (a, b) =>
	// `onEdit` is not compared: it is a fresh closure every render, and comparing it made the memo a
	// no-op. Measured on a live flight: all 22 cells re-rendered every 10 Hz tick (236 renders/s).
	a.editing === b.editing && a.spark === b.spark && sameCellView(a.view, b.view));

const NO_EDIT = () => {};

const Divider = () => <div className="mx-0.5 mt-0.5 h-7 w-px shrink-0 bg-white/10" />;

/** The link column, reserved on every row so the channels line up under it. */
const LINK_GUTTER = "w-[5.5rem] px-2 sm:w-[7.5rem] sm:px-3";

/** The edit column at the right end, reserved on every row in and out of edit mode, so entering it moves nothing. */
const EDIT_GUTTER = "w-14";

/** The floating channel picker's width, px, and its gap from the cell it was opened on. */
const PICKER_W = 384;
const PICKER_GAP = 8;

/** Where the picker floats: above the cell it was opened on, centred on it, kept on screen. */
function pickerPlace(at: DOMRect): { left: number; bottom: number; width: number; maxHeight: number } {
	const vw = window.innerWidth, vh = window.innerHeight;
	const width = Math.min(PICKER_W, vw - 24);
	const left = Math.min(Math.max(at.left + at.width / 2 - width / 2, 12), vw - width - 12);
	return { left, width, bottom: vh - at.top + PICKER_GAP, maxHeight: Math.min(vh * 0.6, at.top - 2 * PICKER_GAP) };
}

export function TelemetryStrip() {
	const f = useStore($hudFrame);
	const history = useStore($historyStore);
	const linkState = useStore($linkState);
	const linkExpected = useStore($linkExpected);
	const d = useStore($derived);
	const row0 = useStore($visibleFields);
	const extra = useStore($extraRows);
	const charted = useStore($chartedFields);

	const [editing, setEditing] = useState(false);
	// Which cell the picker is open for: [row, index], or index -1 to append.
	const [picking, setPicking] = useState<[number, number] | null>(null);
	// The element the picker was opened on: it floats above it.
	const [anchor, setAnchor] = useState<DOMRect | null>(null);
	const [query, setQuery] = useState("");
	function openPicker(r: number, i: number, el: HTMLElement) {
		setQuery(""); setAnchor(el.getBoundingClientRect()); setPicking([r, i]);
	}

	const rows = useMemo(() => [row0, ...extra], [row0, extra]);
	const chartedSet = useMemo(() => new Set(charted), [charted]);
	const seriesByKey = useMemo(() => {
		const out: Partial<Record<keyof TelemetryFrame, Array<number | undefined>>> = {};
		for (const key of charted) {
			const k = key as keyof TelemetryFrame;
			out[k] = history.map((fr) => fr[k] as number | undefined);
		}
		return out;
	}, [history, charted]);

	// One tile per battery pack gs has heard, always shown (packs/packs.ts); in the cockpit, each opens its commands.
	const packs = packTiles(f);

	// A drop gs expected (the board was told to reboot): plain, not red. It goes red if it outlasts the reboot.
	const dot = linkExpected && linkState !== "alive" && linkState !== "connecting"
		? { className: "bg-sky-400 animate-pulse", title: `Link down: the vehicle is restarting (${linkExpected}), as it was told to` }
		: LINK_DOT[linkState];
	const age = f?.dataAgeMs;
	const frozen = isNum(age) && age > STALE_DATA_MS;

	/** Render one key: nothing when this run has no source for it (shell/sources.ts), else marked SIM when a model made it. */
	function viewFor(key: string): CellView | null {
		if (!itemSourced(key, f)) return null;
		const view = rawViewFor(key);
		if (!view || !itemSim(key, f)) return view;
		const from = sourceText(key, f);
		return { ...view, sim: true, title: [view.title, from].filter(Boolean).join("; ") };
	}

	/** Render one key, whether it is a raw MAVLink field or a derived value. */
	function rawViewFor(key: string): CellView | null {
		if (isDerivedKey(key)) {
			const meta = DERIVED_BY_KEY[key];
			switch (key) {
				case "aglFt":
					return {
						label: meta.label, unit: d.aglM === null ? undefined : meta.unit,
						value: d.aglM === null ? "—" : (d.aglM * M_TO_FT).toFixed(0),
						tone: CLEARANCE_TEXT[d.clearance],
						title: d.terrainM !== null
							? `terrain ${d.terrainM.toFixed(0)} m MSL · ${d.aglM?.toFixed(0) ?? "—"} m AGL`
							: "waiting for terrain tiles under the aircraft",
					};
				case "wind": {
					// WIND_COV stops when EKF2 loses its estimate, so a cold wind is shown as cold, not as current.
					const windAge = d.wind?.ageMs;
					const windCold = isNum(windAge) && windAge > GROUP_STALE_MS;
					return {
						label: meta.label, unit: d.wind && !windCold ? meta.unit : undefined,
						value: d.wind === null ? "—"
							: windCold ? `${d.wind.speedMps.toFixed(1)} cold`
							// Direction first: "5.6 W m/s" read as watts.
							: `${compass(d.wind.fromDeg)} ${d.wind.speedMps.toFixed(1)}`,
						tone: windCold ? "text-amber-400" : "text-white",
						title: d.wind === null ? "no EKF2 wind estimate yet"
							: windCold
								? `WIND_COV stopped ${(windAge! / 1000).toFixed(0)} s ago — `
									+ `last estimate was ${d.wind.speedMps.toFixed(1)} m/s `
									+ `from ${d.wind.fromDeg.toFixed(0)}°`
								: `from ${d.wind.fromDeg.toFixed(0)}°`,
					};
				}
				case "drift":
					return {
						label: meta.label,
						value: d.wind === null ? "—"
							: `${d.wind.driftDeg > 0 ? "+" : ""}${d.wind.driftDeg.toFixed(0)}°`,
						tone: d.wind && Math.abs(d.wind.driftDeg) > 20 ? "text-amber-400" : "text-white",
						title: "track minus heading; positive = pushed right of the nose",
					};
				case "sunEl":
					return {
						label: meta.label,
						value: d.sun === null ? "—" : d.sun.elevationDeg < 0 ? "night"
							: `${d.sun.elevationDeg.toFixed(0)}° ${compass(d.sun.azimuthDeg)}`,
						tone: d.sun && d.sun.elevationDeg < 0 ? "text-sky-300/60" : "text-white",
						title: d.sun ? `azimuth ${d.sun.azimuthDeg.toFixed(0)}°` : "needs the sim clock",
					};
				case "wingBend": {
					const w = d.wingLoad;
					return {
						label: meta.label, unit: w ? meta.unit : undefined,
						value: w ? w.rootBendingNm.toFixed(0) : "—",
						tone: w ? "text-white" : "text-white/40",
						title: w ? `one half-wing at ${w.n.toFixed(2)} g: bending ${w.rootBendingNm.toFixed(0)} N·m, `
								+ `shear ${w.rootShearN.toFixed(0)} N, from lift alone (the wing's weight, `
								+ `which relieves it, is not subtracted)`
							: "needs PX4's IMU (load factor) and the model's wing loading",
					};
				}
				case "loadEnv": {
					const pct = d.wingLoad?.envelopePct ?? null;
					return {
						label: meta.label, unit: pct === null ? undefined : meta.unit,
						value: pct === null ? "—" : pct.toFixed(0),
						tone: pct === null ? "text-white/40" : pct >= 90 ? "text-red-400"
							: pct >= 75 ? "text-amber-400" : "text-emerald-400",
						title: "the load factor as a share of the most the wing can make at this "
							+ "airspeed before it stalls, (V / Vstall)²: 100 % is the stall line",
					};
				}
				case "targetDist":
					return {
						label: meta.label, unit: d.targetDistM === null ? undefined : meta.unit,
						value: d.targetDistM === null ? "—" : d.targetDistM.toFixed(0),
						// A fixed-wing loiter setpoint is the orbit centre, so a distance near the radius is correct.
						tone: d.targetDistM === null ? "text-white/40"
							: d.targetDistM > 3000 ? "text-amber-400" : "text-white",
						title: "Distance to the commanded setpoint (orange path). "
							+ "For a loiter this should be about the orbit radius; "
							+ "kilometres means the setpoint is being mis-decoded.",
					};
				case "fenceDist":
					return {
						label: meta.label, unit: d.fence ? meta.unit : undefined,
						value: d.fence === null ? "—"
							: `${d.fence.violated ? "OUT " : ""}${d.fence.distanceM.toFixed(0)}`,
						tone: !d.fence ? "text-white/40" : d.fence.violated ? "text-red-400"
							: d.fence.distanceM < 100 ? "text-amber-400" : "text-emerald-400",
						// A dash means the vehicle's fence is unknown, not absent. The draft is never used: PX4 enforces what it holds.
						title: d.fence
							? `${d.fence.kind}${d.fence.violated ? " — BREACHED" : ""}`
							: "the vehicle's fence is not known — Download it in the geofence panel",
					};
			}
		}
		const def = FIELD_BY_KEY[key];
		if (!def) return null;
		const raw = f ? f[def.key] : undefined;
		const age = def.group ? groupAgeMs(f?.ages, def.group) : null;
		// Mode and armed ride the heartbeat, so they are as old as the link.
		const staleMs = def.key === "mode" || def.key === "armed"
			? (raw === undefined ? undefined : heartbeatStaleMs(linkState, f?.dataAgeMs))
			: isNum(age) && age > GROUP_STALE_MS ? age : undefined;
		const stale = (v: CellView): CellView => (staleMs === undefined ? v : {
			...v, staleMs,
			title: `${def.label}: this stream stopped ${(staleMs / 1000).toFixed(0)} s ago — `
				+ `the value shown is the last one received, not a live reading`,
		});
		if (def.kind === "text") {
			const minRem = cellMinRem(def.key);
			if (def.key === "armed") {
				// Armed is shown by form as well as colour (a filled block), readable without colour vision.
				return stale({
					label: def.label, minRem,
					value: raw === undefined ? "—" : raw ? "ARMED" : "DISARMED",
					tone: raw ? "rounded-sm bg-amber-400 px-1 font-semibold text-black"
						: "text-white/80",
				});
			}
			return stale({
				label: def.label, minRem,
				value: (raw as string | undefined) ?? "—",
				tone: def.key === "mode" ? "font-semibold text-white" : "text-white",
			});
		}
		if (def.kind === "control") {
			return stale({
				label: def.label, value: fmt(raw, def.digits ?? 0), unit: def.unit,
				tone: "text-white", control: isNum(raw) ? raw : undefined,
			});
		}
		if (def.key === "current") {
			// Signed, and said in words on hover: + is into the pack.
			return stale({
				label: def.label, unit: def.unit, tone: "text-white",
				...netAmpsView(raw, def.digits ?? 1),
			});
		}
		if (def.key === "batteryRemaining") {
			// gs names which battery this is (batterySource): PX4's instance 0 must not read as the aircraft's packs.
			const src = batterySourceView(f?.batterySource);
			return stale({
				label: src.label ?? def.label,
				value: fmt(raw, def.digits ?? 0), unit: def.unit,
				tone: batteryTone(f?.batteryWarning),
				title: [src.title, f?.batteryWarning ? `battery ${f.batteryWarning}` : ""]
					.filter(Boolean).join("; ") || undefined,
			});
		}
		return stale({
			label: def.label, value: fmt(raw, def.digits ?? 1), unit: def.unit,
			tone: "text-white",
		});
	}

	// The picker lists dotted channel ids (bus.voltage), since a bare label does not say which subsystem it is.
	const matches = useMemo(() => {
		const q = query.trim().toLowerCase();
		const all = allFieldOptions();
		return q
			? all.filter((o) => o.channel.toLowerCase().includes(q)
				|| o.label.toLowerCase().includes(q))
			: all;
	}, [query]);
	const groupsShown = useMemo(
		() => CHANNEL_GROUPS.filter((g) => matches.some((o) => o.group === g.ns)),
		[matches],
	);

	return (
		// Below the dock (z-50) except while the picker is open: on a phone it ran under the dock rail and taps opened panels.
		<div data-telemetry-strip className={`pointer-events-none fixed inset-x-0 bottom-0 flex flex-col items-stretch
			${picking ? "z-[60]" : "z-40"}`}>
			{/* Field picker, opened by clicking a cell in edit mode: it floats above that cell, over the globe. */}
			{picking && anchor ? (
				<div className="pointer-events-auto fixed inset-0 z-[59]" aria-hidden
					onClick={() => setPicking(null)} />
			) : null}
			{picking && anchor ? (
				<div style={pickerPlace(anchor)}
					onKeyDown={(e) => { if (e.key === "Escape") setPicking(null); }}
					className="pointer-events-auto fixed z-[61] flex flex-col overflow-hidden rounded-md
					border border-white/15 bg-black/90 text-[11px] shadow-xl shadow-black/60 backdrop-blur">
					<div className="flex items-center justify-between px-2 pt-2">
						<span className="uppercase tracking-wide text-white/50">
							{picking[1] < 0 ? "Add channel" : "Change channel"}
						</span>
						<button onClick={() => setPicking(null)} className="text-white/40 hover:text-white">
							<X className="h-3.5 w-3.5" />
						</button>
					</div>

					<div className="flex items-center gap-1.5 px-2 py-2">
						<Search className="h-3.5 w-3.5 shrink-0 text-white/30" />
						<input
							autoFocus
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="Filter channels — bus.voltage, nav, wind…"
							className="w-full bg-transparent font-mono text-[11px] text-white/90
								placeholder:text-white/25 focus:outline-none"
						/>
					</div>

					<div className="cmd-scroll flex-1 overflow-y-auto border-t border-white/10">
						{groupsShown.map((g) => (
							<div key={g.ns}>
								<div className="sticky top-0 bg-black/90 px-2 py-1 text-[9px] uppercase
									tracking-wide text-white/30">
									{g.ns} — {g.title}
								</div>
								{matches.filter((o) => o.group === g.ns).map((o) => {
									const current = picking[1] >= 0
										&& rows[picking[0]]?.[picking[1]] === o.key;
									return (
										<button
											key={o.key}
											onClick={() => {
												const [r, i] = picking;
												if (i < 0) addCell(r, o.key); else setCell(r, i, o.key);
												setPicking(null); setQuery("");
											}}
											// `py-2` below `sm`: a 22 px row is not a thumb target, and a wrong pick is silent.
											className={`flex w-full items-baseline gap-2 px-2 py-2 text-left
												hover:bg-sky-400/10 sm:py-1 ${current ? "bg-white/5" : ""}`}
										>
											<span className={`font-mono ${current ? "text-sky-300" : "text-white/85"}`}>
												{o.channel}
											</span>
											<span className="truncate text-white/40">{o.label}</span>
											<span className="flex-1" />
											{o.unit ? (
												<span className="shrink-0 font-mono text-[9px] text-white/30">{o.unit}</span>
											) : null}
										</button>
									);
								})}
							</div>
						))}
						{matches.length === 0 ? (
							<div className="px-2 py-3 text-white/35">No channel matches “{query}”.</div>
						) : null}
					</div>

					{picking[1] >= 0 ? (
						<div className="flex items-center gap-1 border-t border-white/10 p-2">
							<button
								onClick={() => { moveCell(picking[0], picking[1], -1); setPicking(null); }}
								className="rounded border border-white/10 px-1.5 py-1 text-white/70 hover:bg-white/10"
								title="Move left"
							>
								<ChevronLeft className="h-3.5 w-3.5" />
							</button>
							<button
								onClick={() => { moveCell(picking[0], picking[1], 1); setPicking(null); }}
								className="rounded border border-white/10 px-1.5 py-1 text-white/70 hover:bg-white/10"
								title="Move right"
							>
								<ChevronRight className="h-3.5 w-3.5" />
							</button>
							{(() => {
								const key = rows[picking[0]]?.[picking[1]];
								const def = key ? FIELD_BY_KEY[key] : undefined;
								return def?.kind === "num" ? (
									<button
										onClick={() => { toggleCharted(key!); setPicking(null); }}
										className={`rounded border border-white/10 px-1.5 py-1 hover:bg-white/10
											${chartedSet.has(key!) ? "text-sky-400" : "text-white/60"}`}
										title="Toggle sparkline"
									>
										chart
									</button>
								) : null;
							})()}
							<span className="flex-1" />
							<button
								onClick={() => { setCell(picking[0], picking[1], ""); setPicking(null); }}
								className="rounded border border-red-500/30 px-1.5 py-1 text-red-400 hover:bg-red-500/10"
								title="Remove this field"
							>
								Remove
							</button>
						</div>
					) : null}
				</div>
			) : null}

			{/* Full-bleed instrument row; only the top edge is drawn. */}
			<div className="pointer-events-auto cmd-inset-bottom flex w-full flex-col
				border-t border-white/10 bg-black/70 backdrop-blur">

				{/* Pinned header: health must never cost a click, and neither it nor the edit button can be pushed off by the grid. */}
				<div className="flex items-center gap-2 px-3 py-1">
					<HealthStrip />
					<span className="flex-1" />
					<button
						onClick={() => addRow()}
						tabIndex={editing ? 0 : -1} aria-hidden={!editing}
						className={`rounded border border-white/15 px-1.5 py-1 text-[10px] text-white/70 hover:bg-white/10
							${editing ? "" : "invisible"}`}
						title="Add a row"
					>
						<Rows3 className="h-3.5 w-3.5" />
					</button>
					<button
						onClick={() => { setEditing((e) => !e); setPicking(null); }}
						className={`flex h-[24px] w-12 items-center justify-center rounded border text-[10px]
							${editing ? "border-sky-400/50 bg-sky-400/10 text-sky-300"
								: "border-white/15 text-white/50 hover:bg-white/10"}`}
						title={editing ? "Done editing" : "Edit the strip: click any field to change it"}
					>
						{editing ? "Done" : <Pencil className="h-3.5 w-3.5" />}
					</button>
				</div>

				{rows.map((row, r) => (
					<div key={r}
						// The same layout in and out of edit mode: the rings are inset so they add no width. A crowded row scrolls sideways.
						className="cmd-scroll-x flex items-start overflow-x-auto border-t border-white/10 py-1.5">
						{/* Link status leads row 0 in a fixed-width gutter every row reserves, so the channels line up. */}
						{/* `sticky` so it cannot be scrolled away. No fill: a second bg-black/70 stacked into a black block. */}
						<div className={`sticky left-0 z-10 flex shrink-0 self-stretch items-start gap-2
							${LINK_GUTTER}`}
							title={r === 0 ? dot.title : undefined} aria-hidden={r > 0}>
							{r === 0 ? (
								<>
									{/* `mt-0.5` puts the dot on the label's line. */}
									<span className={`mt-0.5 h-2 w-2 shrink-0 rounded-full ${dot.className}`} />
									<div className="flex min-w-0 flex-col leading-none">
										<span className="text-[9px] uppercase tracking-wide text-white/45">Link</span>
										{/* `truncate`: in the 88 px phone column "stale 11518s" wrapped to three lines and pushed the bottom row off screen. */}
										{frozen ? (
											<span className="truncate font-mono text-[11px] font-semibold text-red-400"
												title={`No new vehicle data for ${Math.round((age as number) / 1000)} s`}>
												stale {Math.round((age as number) / 1000)}s
											</span>
										) : (
											<span className="truncate font-mono text-[11px] text-white/80">{linkState}</span>
										)}
									</div>
								</>
							) : null}
						</div>
						<Divider />

						{row.map((key, i) => {
							const view = viewFor(key);
							if (!view) return null;
							const def = FIELD_BY_KEY[key];
							return (
								<Cell
									key={`${r}:${i}:${key}`}
									view={view}
									editing={editing}
									onEdit={(el) => openPicker(r, i, el)}
									spark={def?.kind === "num" && chartedSet.has(key)
										? seriesByKey[def.key] : undefined}
								/>
							);
						})}

						{/* An empty row would collapse to nothing and become unclickable. */}
						{row.length === 0 ? <span className="h-7 flex-1" /> : null}

						<div className={`sticky right-0 z-10 flex shrink-0 items-center justify-end gap-1 self-stretch pr-2
							${EDIT_GUTTER}`}>
							{editing ? (
								<>
									<button
										onClick={(e) => openPicker(r, -1, e.currentTarget)}
										className="rounded border border-dashed border-white/25 bg-black/60 p-1 text-white/60 hover:bg-white/10"
										title="Add a field to this row"
									>
										<Plus className="h-3.5 w-3.5" />
									</button>
									{r > 0 ? (
										<button
											onClick={() => removeRow(r)}
											className="rounded border border-red-500/30 bg-black/60 p-1 text-red-400 hover:bg-red-500/10"
											title="Remove this row"
										>
											<X className="h-3.5 w-3.5" />
										</button>
									) : null}
								</>
							) : null}
						</div>
					</div>
				))}

				{packs.length ? (
					<div data-pack-tiles className="cmd-scroll-x flex items-start overflow-x-auto
						border-t border-white/10 py-1.5">
						<div className={`sticky left-0 z-10 shrink-0 self-stretch ${LINK_GUTTER}`} aria-hidden />
						<Divider />
						{/* A tile opens its pack's commands, except in the read-only view, which never shows a control. */}
						{packs.map((p) => IS_VIEW ? (
							<Cell key={p.pack} view={p} editing={false} onEdit={NO_EDIT} />
						) : (
							<PackControl key={p.pack} tile={p}>
								<Cell view={p} editing={false} onEdit={NO_EDIT} />
							</PackControl>
						))}
						<span className="flex-1" />
						<div className={`shrink-0 ${EDIT_GUTTER}`} aria-hidden />
					</div>
				) : null}
			</div>
		</div>
	);
}

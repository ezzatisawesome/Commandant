"use client";

import { memo, useMemo, useRef, useState } from "react";
import { useStore } from "@nanostores/react";
import { Plus, X, ChevronLeft, ChevronRight, Rows3, Pencil, Search } from "lucide-react";

import { $hudFrame, $historyStore, isNum } from "@/stores/aircraft.store";
import { $linkState } from "@/stores/link.store";
import { $derived } from "@/stores/derived.store";
import {
	$visibleFields, $extraRows, $chartedFields, FIELD_BY_KEY, DERIVED_BY_KEY,
	CHANNEL_GROUPS, isDerivedKey, allFieldOptions, setCell, addCell, addRow,
	removeRow, moveCell, toggleCharted,
} from "@/stores/displayConfig.store";
import type { LinkState, TelemetryFrame } from "@/types/app";
import type { ClearanceBand } from "@/lib/flightGeometry";
import { GROUP_STALE_MS, groupAgeMs } from "@/lib/flightGeometry";
import {
	NO_VALUE, STALE_DATA_MS, cellHoverText, cellMinRem, fmtNum as fmt, heartbeatStaleMs, isClipped, netAmpsView, batteryTone, sameCellView,
} from "@/lib/strip";
import { batterySourceView, packTiles } from "@/lib/packs";
import { Sparkline } from "./Sparkline";
import { HealthStrip } from "./HealthStrip";
import { ControlBar } from "./ControlBar";

// The telemetry strip: an EDITABLE grid overlaid on the bottom edge of the globe.
//
// Why the bottom edge rather than a side rail: the globe is the instrument, and a
// side panel competes with it for the widest part of the screen. A band along the
// bottom costs a dimension the map barely uses, keeps the aircraft centred, and
// reads left-to-right like an instrument row.
//
// Why editable in place: a configuration panel somewhere else means you change a
// field, look back, and discover you picked the wrong one. Here the thing you
// click IS the thing that changes. Edit mode is explicit (the pencil) so a normal
// click never rearranges an instrument mid-flight.
//
// Telemetry and derived values share one catalog, so "AGL" or "Wind" can sit
// anywhere a raw MAVLink field can.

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
	/** Narrowest this cell may be squeezed, rem (lib/strip.ts cellMinRem). */
	minRem?: number;
	/** How long ago this reading's MAVLink stream last arrived, when the cell's
	 *  field belongs to one. Past GROUP_STALE_MS the cell is dimmed and struck
	 *  through: the value shown is the last one received, not a live reading. */
	staleMs?: number;
}

const Cell = memo(function Cell({
	view, editing, onEdit, spark,
}: {
	view: CellView; editing: boolean; onEdit: () => void;
	spark?: Array<number | undefined>;
}) {
	// Hovering a clipped cell shows the whole thing. Measured on enter rather
	// than on render: what fits depends on how many channels are in the row, how
	// wide the window is and how many digits the reading currently has, so there
	// is no static answer, and measuring every cell on every frame to pre-compute
	// one would cost more than the 25 Hz redraw it sits inside.
	const labelRef = useRef<HTMLSpanElement>(null);
	const valueRef = useRef<HTMLSpanElement>(null);
	const selfRef = useRef<HTMLButtonElement>(null);
	// Where to put the bubble, in VIEWPORT coordinates, or null for "don't show".
	//
	// It used to be an absolutely-positioned child, which worked only because
	// nothing between it and the screen clipped. The row is a scroll container
	// now -- that is what lets a crowded strip be dragged sideways instead of
	// crushed -- and a scroll container clips in BOTH axes, so an `absolute`
	// bubble reaching up out of the strip was cut off at the row's top edge:
	// exactly the cells that need it are the ones that made the row overflow.
	// `fixed` is measured against the viewport instead, so no ancestor's
	// overflow applies.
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
			onClick={editing ? onEdit : undefined}
			// NOT `disabled` when idle, which is what it used to be. A disabled
			// button is inert to the pointer in every browser, so it never fired a
			// hover and the native tooltip below could not appear either -- the
			// cell's own `title` has been unreachable the whole time. `tabIndex`
			// keeps it out of the keyboard order instead, and the click handler is
			// already gated on `editing`.
			tabIndex={editing ? 0 : -1}
			onMouseEnter={editing ? undefined : measure}
			onFocus={editing ? undefined : measure}
			onMouseLeave={() => setReveal(null)}
			onBlur={() => setReveal(null)}
			title={editing ? "Click to change or remove this field" : cellHoverText(view)}
			// Cells share the row evenly: flex-1 over a zero basis, so every channel
			// gets the same slice of the width however long its label is. Packed
			// left with shrink-0, a full-bleed strip left a dead gap on the right
			// and the columns drifted out of line between rows.
			//
			// `justify-start`, not `justify-center`: the label is the top line of
			// every cell, and it has to sit on one baseline right across the strip
			// or the row stops reading as a row. Centring the column meant a cell
			// that carries a sparkline, or a second row that does not, pushed its
			// own label up or down by a few pixels — so the header line sagged and
			// rose across the strip and the eye could no longer scan it. Height
			// differences now fall out of the BOTTOM of the cell, where nothing is
			// being compared.
			//
			// The `minWidth` floor: an even split with no floor gives a cell about
			// 40 px on a phone, which truncates every label to two characters, so
			// the strip is full of "AI…" and "AL…" and says nothing. With a floor
			// the row overflows and is dragged sideways instead — a readable
			// instrument you pan, rather than an unreadable one that fits.
			//
			// It is NOT a `sm:` rule. The binding constraint is how many channels
			// are in the row, not how wide the screen is: a phone in landscape is
			// 750 px, past every mobile breakpoint, and crushed sixteen cells just
			// as badly as it did in portrait. Below the floor a cell is not a
			// smaller instrument, it is no instrument.
			style={{ minWidth: `${view.minRem ?? cellMinRem("")}rem` }}
			className={`relative flex flex-1 basis-0 flex-col items-start justify-start
				px-2 text-left
				${editing ? "cursor-pointer rounded ring-1 ring-sky-400/40 hover:bg-sky-400/10" : "cursor-default"}`}
		>
			{/* The reveal. Upward, because the strip is on the bottom edge, and
			    `whitespace-nowrap` so it is one readable line rather than the same
			    truncation in a smaller box. Only rendered when something is
			    actually cut off -- a bubble over a cell you could already read is
			    noise, and this row is hovered constantly. */}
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
			</span>
			<div className="flex w-full items-baseline gap-1 leading-none">
				{/* A cold cell is still readable — the last value is information —
				    but struck through and dimmed, so it cannot be mistaken for a
				    live one at a glance. The frame being fresh does not make every
				    field in it fresh. */}
				{/* A cell with nothing to show is dimmed whatever its field, so the
				    readings that ARE arriving stand out from the ones that are not:
				    sixteen bright dashes read as sixteen values. */}
				<span ref={valueRef} className={`truncate font-mono text-[13px] tabular-nums ${
					isNum(view.staleMs) ? "text-white/35 line-through decoration-white/30"
						: view.value === NO_VALUE ? "text-white/30" : view.tone
				}`}>{view.value}</span>
				{view.unit ? <span className="shrink-0 text-[9px] text-white/40">{view.unit}</span> : null}
			</div>
			{/* The deflection bar goes UNDER the number, in the slot a charted cell
			    gives its sparkline. Beside it, a 60 px bar in a 58 px cell left the
			    number no room at all: on a live flight the elevator read "-…". */}
			{view.control !== undefined ? <ControlBar value={view.control} width={44} height={10} /> : null}
			{spark ? <Sparkline values={spark} width={44} height={10} /> : null}
		</button>
	);
}, (a, b) =>
	// `onEdit` is deliberately not compared: it is a fresh closure every render,
	// and what it does depends only on the cell's row and index, which are in
	// its key. Comparing it made the memo a no-op: measured against a live
	// flight, all 22 cells re-rendered on every 10 Hz tick (236 renders/s).
	a.editing === b.editing && a.spark === b.spark && sameCellView(a.view, b.view));

const NO_EDIT = () => {};

const Divider = () => <div className="mx-0.5 mt-0.5 h-7 w-px shrink-0 bg-white/10" />;

/** The link column, reserved on every row so the channels line up under it.
 *  Narrower on a phone, where 7.5rem is a fifth of the screen. */
const LINK_GUTTER = "w-[5.5rem] px-2 sm:w-[7.5rem] sm:px-3";

export function TelemetryStrip() {
	const f = useStore($hudFrame);
	const history = useStore($historyStore);
	const linkState = useStore($linkState);
	const d = useStore($derived);
	const row0 = useStore($visibleFields);
	const extra = useStore($extraRows);
	const charted = useStore($chartedFields);

	const [editing, setEditing] = useState(false);
	// Which cell the picker is open for: [row, index], or index -1 to append.
	const [picking, setPicking] = useState<[number, number] | null>(null);
	const [query, setQuery] = useState("");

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

	// One tile per battery pack gs has heard, always shown: a pack's standing
	// state is not a channel the operator has to think to add. See lib/packs.ts.
	const packs = packTiles(f);

	const dot = LINK_DOT[linkState];
	const age = f?.dataAgeMs;
	const frozen = isNum(age) && age > STALE_DATA_MS;

	/** Render one key, whether it is a raw MAVLink field or a derived value. */
	function viewFor(key: string): CellView | null {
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
					// A cold wind estimate is shown as cold. PX4 only produces one
					// while EKF2 has one, so losing the airspeed sensor stops
					// WIND_COV and leaves the last value to be redrawn as the
					// current wind forever. The link is fine, the frame is fresh,
					// and this one number is minutes old — which the strip's own
					// frame-level `frozen` flag cannot say.
					const windAge = d.wind?.ageMs;
					const windCold = isNum(windAge) && windAge > GROUP_STALE_MS;
					return {
						label: meta.label, unit: d.wind && !windCold ? meta.unit : undefined,
						value: d.wind === null ? "—"
							: windCold ? `${d.wind.speedMps.toFixed(1)} cold`
							// Direction first, so the unit follows the number: the other
							// way round read "5.6 W m/s", which is a wind from the west
							// that looks like watts.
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
						// On fixed-wing PX4 a loiter setpoint is the orbit CENTRE, so a
						// distance near the loiter radius is correct, not an error.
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
						// A dash here means "the vehicle's fence is not known" — nothing
						// read back or uploaded this session — not "there is no fence".
						// The draft the operator is drawing is deliberately not used:
						// PX4 enforces what it holds, and a green number computed from
						// a draft dragged outward is the worst possible reassurance.
						title: d.fence
							? `${d.fence.kind}${d.fence.violated ? " — BREACHED" : ""}`
							: "the vehicle's fence is not known — Download it in the geofence panel",
					};
			}
		}
		const def = FIELD_BY_KEY[key];
		if (!def) return null;
		const raw = f ? f[def.key] : undefined;
		// Has the stream behind this cell stopped? `undefined` when the field has
		// no MAVLink carrier, when the daemon reports no ages (an older gs), or
		// when the stream is current.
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
				// Armed is shown by FORM as well as colour: a filled amber block
				// against plain text, so it is told apart at the edge of vision
				// and without colour vision. Disarmed is the resting state and
				// stays quiet.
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
			// gs shows one battery and says which (batterySource): PX4's
			// battery instance 0 must not read as the aircraft's packs.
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

	// The picker is a LIST of channels, not a grid of labels. A label alone
	// ("Voltage", "Current") does not say which subsystem it came from, so each
	// row leads with the dotted channel id — bus.voltage, power.motor — grouped
	// under its subsystem and filterable by typing. A grid of bare words made
	// the operator guess; a channel list reads like the telemetry it indexes.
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
		// The strip normally sits below the dock (z-50), which is right: the dock is
		// chrome the operator reaches for, the strip is a readout. But the field
		// picker opens UPWARD out of the strip, and on a phone it is nearly screen
		// width — so it ran under the dock rail, and a tap aimed at a channel row
		// opened a panel instead. While the picker is open it outranks the dock.
		<div data-telemetry-strip className={`pointer-events-none fixed inset-x-0 bottom-0 flex flex-col items-stretch
			${picking ? "z-[60]" : "z-40"}`}>
			{/* Field picker, opened by clicking a cell in edit mode. */}
			{picking ? (
				<div className="pointer-events-auto mb-1 flex max-h-[60dvh] w-[min(24rem,calc(100vw-1.5rem))]
					self-center flex-col overflow-hidden rounded-md border border-white/15
					bg-black/90 text-[11px] backdrop-blur">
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
											// `py-2` below `sm`: a 22 px row is a mouse target, not a
											// thumb one, and picking the wrong channel here is a silent
											// error — the strip just shows something else.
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

			{/* Full-bleed: the strip spans the whole viewport width, so the grid
			    reads as an instrument row along the bottom edge rather than a
			    floating card. Only the top edge is drawn — the sides are screen. */}
			<div className="pointer-events-auto cmd-inset-bottom flex w-full flex-col
				border-t border-white/10 bg-black/70 backdrop-blur">

				{/* Pinned header line. Vehicle health sits here rather than behind a
				    dock icon — "is it safe to fly" must never cost a click — and the
				    edit affordance sits beside it, out of the channel rows, so neither
				    is pushed off the end by whatever the operator puts in the grid. */}
				<div className="flex items-center gap-2 px-3 py-1">
					<HealthStrip />
					<span className="flex-1" />
					{editing ? (
						<button
							onClick={() => addRow()}
							className="rounded border border-white/15 px-1.5 py-1 text-[10px] text-white/70 hover:bg-white/10"
							title="Add a row"
						>
							<Rows3 className="h-3.5 w-3.5" />
						</button>
					) : null}
					<button
						onClick={() => { setEditing((e) => !e); setPicking(null); }}
						className={`rounded border px-1.5 py-1 text-[10px]
							${editing ? "border-sky-400/50 bg-sky-400/10 text-sky-300"
								: "border-white/15 text-white/50 hover:bg-white/10"}`}
						title={editing ? "Done editing" : "Edit the strip: click any field to change it"}
					>
						{editing ? "Done" : <Pencil className="h-3.5 w-3.5" />}
					</button>
				</div>

				{rows.map((row, r) => (
					<div key={r}
						// Edit mode rings every cell, and rings that touch read as one
						// block rather than separate targets — so the row only gains gaps
						// (and side padding, so the end rings aren't flush against the
						// screen) while editing. Normal flight keeps the cells tight.
						// `items-start` so a taller cell cannot drag its neighbours' labels
						// off the row's top line, and `cmd-scroll-x` so a row with more
						// channels than fit is dragged sideways — with a thumb or a
						// trackpad — instead of being crushed. The scrollbar itself is
						// hidden (see globals.css); a bar across the instrument row would
						// cost more than it explains, and the clipped cells are the hint.
						className={`cmd-scroll-x flex items-start overflow-x-auto border-t border-white/10
							py-1.5 ${editing ? "gap-1.5 px-1" : ""}`}>
						{/* Link status leads the first row: the first thing to check. The
						    gutter is a FIXED width and every later row reserves it, so
						    channels on row 1+ start where row 0's channels do instead of
						    sliding under the link block — the strip reads as columns. */}
						{/* `sticky`: the channels scroll under this column, the link status
						    does not. It is the first thing to check, and it is also the
						    column every later row's channels are lined up against — both
						    of which stop being true the moment it can be scrolled away.
						    `self-stretch` so it reads as a column rather than a chip
						    floating over the row. No fill of its own: a second bg-black/70
						    over the strip's stacked into a black block in the corner. */}
						<div className={`sticky left-0 z-10 flex shrink-0 self-stretch items-start gap-2
							${LINK_GUTTER}`}
							title={r === 0 ? dot.title : undefined} aria-hidden={r > 0}>
							{r === 0 ? (
								<>
									{/* `mt-0.5` puts the dot on the LABEL's line rather than the
									    column's centre, now that the column is top-aligned. */}
									<span className={`mt-0.5 h-2 w-2 shrink-0 rounded-full ${dot.className}`} />
									<div className="flex min-w-0 flex-col leading-none">
										<span className="text-[9px] uppercase tracking-wide text-white/45">Link</span>
										{/* `truncate`: on a phone this column is 88 px, and a long outage
										    ("stale 11518s") wrapped onto three lines — which made row 0
										    taller than row 1 and pushed the strip's own bottom row off
										    the screen. The full figure is in the title either way. */}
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
									onEdit={() => { setQuery(""); setPicking([r, i]); }}
									spark={def?.kind === "num" && chartedSet.has(key)
										? seriesByKey[def.key] : undefined}
								/>
							);
						})}

						{editing ? (
							<button
								onClick={() => { setQuery(""); setPicking([r, -1]); }}
								className="mx-1 shrink-0 self-center rounded border border-dashed border-white/25
									px-2 py-1 text-white/50 hover:bg-white/10"
								title="Add a field to this row"
							>
								<Plus className="h-3.5 w-3.5" />
							</button>
						) : null}

						{editing && r > 0 ? (
							<button
								onClick={() => removeRow(r)}
								className="mr-1 shrink-0 self-center rounded border border-red-500/30 px-1.5 py-1
									text-red-400 hover:bg-red-500/10"
								title="Remove this row"
							>
								<X className="h-3 w-3" />
							</button>
						) : null}

						{/* An empty row would collapse to nothing and become unclickable. */}
						{row.length === 0 && !editing ? <span className="h-7 flex-1" /> : null}
					</div>
				))}

				{packs.length ? (
					<div data-pack-tiles className="cmd-scroll-x flex items-start overflow-x-auto
						border-t border-white/10 py-1.5">
						<div className={`sticky left-0 z-10 shrink-0 self-stretch ${LINK_GUTTER}`} aria-hidden />
						<Divider />
						{packs.map((p) => (
							<Cell key={p.pack} view={p} editing={false} onEdit={NO_EDIT} />
						))}
					</div>
				) : null}
			</div>
		</div>
	);
}

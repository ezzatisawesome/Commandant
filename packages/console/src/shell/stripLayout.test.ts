import { describe, it, expect, beforeEach } from "vitest";

import {
	$visibleFields, $extraRows, stripRows, setCell, addCell, addRow, removeRow,
	moveCell, isDerivedKey, allFieldOptions, CHANNEL_GROUPS,
} from "@/shell/displayConfig.store";

// The strip is edited in place, so its layout model is what the operator is
// actually manipulating. These pin the grid semantics.

beforeEach(() => {
	$visibleFields.set(["airspeed", "alt", "mode"]);
	$extraRows.set([["aglFt", "wind"]]);
});

describe("strip grid", () => {
	it("presents row 0 plus the extra rows", () => {
		expect(stripRows()).toEqual([["airspeed", "alt", "mode"], ["aglFt", "wind"]]);
	});

	it("swaps a cell in place, in either row", () => {
		setCell(0, 1, "voltage");
		expect($visibleFields.get()).toEqual(["airspeed", "voltage", "mode"]);
		setCell(1, 0, "sunEl");
		expect($extraRows.get()).toEqual([["sunEl", "wind"]]);
	});

	it("removes a cell when given an empty key", () => {
		setCell(0, 1, "");
		expect($visibleFields.get()).toEqual(["airspeed", "mode"]);
		setCell(1, 1, "");
		expect($extraRows.get()).toEqual([["aglFt"]]);
	});

	it("appends to the row the operator clicked + on", () => {
		addCell(0, "throttle");
		addCell(1, "fenceDist");
		expect($visibleFields.get()).toEqual(["airspeed", "alt", "mode", "throttle"]);
		expect($extraRows.get()).toEqual([["aglFt", "wind", "fenceDist"]]);
	});

	it("adds and removes whole rows, never removing row 0", () => {
		addRow();
		expect(stripRows()).toHaveLength(3);
		expect(stripRows()[2]).toEqual([]);
		removeRow(2);
		expect(stripRows()).toHaveLength(2);
		// Row 0 is emptied rather than deleted, so the strip always has a row.
		removeRow(0);
		expect(stripRows()).toHaveLength(2);
		expect(stripRows()[0]).toEqual([]);
	});

	it("moves a cell within its row and no-ops at the edges", () => {
		moveCell(0, 0, 1);
		expect($visibleFields.get()).toEqual(["alt", "airspeed", "mode"]);
		moveCell(0, 0, -1);                                    // already leftmost
		expect($visibleFields.get()).toEqual(["alt", "airspeed", "mode"]);
		moveCell(0, 2, 1);                                     // already rightmost
		expect($visibleFields.get()).toEqual(["alt", "airspeed", "mode"]);
	});

	it("ignores edits to a row that does not exist", () => {
		expect(() => { setCell(9, 0, "alt"); addCell(9, "alt"); moveCell(9, 0, 1); }).not.toThrow();
		expect(stripRows()).toHaveLength(2);
	});
});

describe("field catalog", () => {
	it("offers telemetry and derived fields from one list", () => {
		const opts = allFieldOptions();
		expect(opts.some((o) => o.key === "airspeed")).toBe(true);
		expect(opts.some((o) => o.key === "aglFt")).toBe(true);
	});

	it("names every option as a dotted channel under a known subsystem", () => {
		const known = new Set(CHANNEL_GROUPS.map((g) => g.ns));
		for (const o of allFieldOptions()) {
			expect(o.channel, o.key).toMatch(/^[a-z]+\.[a-z0-9_]+$/);
			expect(o.channel.startsWith(`${o.group}.`), o.channel).toBe(true);
			expect(known, o.channel).toContain(o.group);
		}
		const byKey = new Map(allFieldOptions().map((o) => [o.key, o.channel]));
		expect(byKey.get("voltage")).toBe("bus.voltage");
		expect(byKey.get("alt")).toBe("nav.alt");
		expect(byKey.get("wind")).toBe("derived.wind");
	});

	it("gives every channel a distinct id", () => {
		const chans = allFieldOptions().map((o) => o.channel);
		expect(new Set(chans).size).toBe(chans.length);
	});

	it("lists channels in subsystem order, so the picker groups contiguously", () => {
		const order = CHANNEL_GROUPS.map((g) => g.ns);
		const seen = allFieldOptions().map((o) => order.indexOf(o.group));
		expect(seen).toEqual([...seen].sort((a, b) => a - b));
		// Derived values are marked as computed rather than read off the wire.
		expect(allFieldOptions().filter((o) => o.derived).map((o) => o.key))
			.toEqual(["aglFt", "drift", "fenceDist", "loadEnv", "sunEl", "targetDist", "wind", "wingBend"]);
	});

	it("distinguishes derived keys, which are computed rather than on the wire", () => {
		expect(isDerivedKey("aglFt")).toBe(true);
		expect(isDerivedKey("wind")).toBe(true);
		expect(isDerivedKey("airspeed")).toBe(false);
	});
});

describe("state cells are never squeezed below their own text", () => {
	// 16 px per rem. The numbers come from gs's mode table (bridge.py _MAIN /
	// _AUTO_SUB): AUTO.PRECLAND is the longest mode PX4 can report.
	const REM = 16;
	it("reserves room for the longest flight mode", async () => {
		const { cellMinRem, cellTextPx } = await import("@/shell/strip");
		for (const mode of ["AUTO.PRECLAND", "AUTO.MISSION", "AUTO.TAKEOFF", "STABILIZED"]) {
			expect(cellMinRem("mode") * REM, mode).toBeGreaterThanOrEqual(cellTextPx(mode));
		}
	});
	it("reserves room for DISARMED, which the default floor truncates", async () => {
		const { cellMinRem, cellTextPx, CELL_MIN_REM_DEFAULT } = await import("@/shell/strip");
		expect(cellMinRem("armed") * REM).toBeGreaterThanOrEqual(cellTextPx("DISARMED"));
		// The reason the two state cells have a floor of their own.
		expect(CELL_MIN_REM_DEFAULT * REM).toBeLessThan(cellTextPx("DISARMED"));
		expect(cellMinRem("voltage")).toBe(CELL_MIN_REM_DEFAULT);
	});
});

describe("cell formatting", () => {
	it("never prints minus zero", async () => {
		const { fmtNum, NO_VALUE } = await import("@/shell/strip");
		// Seen on a live flight: "AILERON -0 %".
		expect(fmtNum(-0.3, 0)).toBe("0");
		expect(fmtNum(-0.04, 1)).toBe("0.0");
		expect(fmtNum(-0.5, 1)).toBe("-0.5");
		expect(fmtNum(-2, 0)).toBe("-2");
		expect(fmtNum(24.456, 2)).toBe("24.46");
		expect(fmtNum(undefined)).toBe(NO_VALUE);
		expect(fmtNum(NaN)).toBe(NO_VALUE);
	});
	it("skips a cell whose view draws the same thing", async () => {
		const { sameCellView } = await import("@/shell/strip");
		const v: Record<string, unknown> = { label: "Voltage", value: "24.46", unit: "V", tone: "text-white" };
		expect(sameCellView(v, { ...v })).toBe(true);
		expect(sameCellView(v, { ...v, value: "24.45" })).toBe(false);
		expect(sameCellView(v, { ...v, staleMs: 6000 })).toBe(false);
		expect(sameCellView({ ...v, staleMs: 6000 }, v)).toBe(false);
	});
});

describe("mode, armed and failsafe are as old as the heartbeat", () => {
	it("are current only while the link is alive and data is arriving", async () => {
		const { heartbeatStaleMs, STALE_DATA_MS } = await import("@/shell/strip");
		expect(heartbeatStaleMs("alive", 120)).toBeUndefined();
		// Seen live: link "stale 61s" beside a filled ARMED and a green FS clear.
		expect(heartbeatStaleMs("stale", 61_000)).toBe(61_000);
		expect(heartbeatStaleMs("lost", 61_000)).toBe(61_000);
		// The frame can be frozen before gs has changed the link state.
		expect(heartbeatStaleMs("alive", STALE_DATA_MS + 1)).toBe(STALE_DATA_MS + 1);
		// The console's own socket dropped: no age on the last frame, still old.
		expect(heartbeatStaleMs("lost", undefined)).toBe(STALE_DATA_MS);
		expect(heartbeatStaleMs("connecting", undefined)).toBeUndefined();
	});
});

describe("the default strip fits a 1280 px laptop without scrolling", () => {
	it("needs no more than 1280 px for its first row", async () => {
		const { stripRowMinPx } = await import("@/shell/strip");
		const { DEFAULT_VISIBLE } = await import("@/shell/displayConfig.store");
		// It was 1337 px: the row scrolled sideways and "Irradiance" was cut off.
		expect(stripRowMinPx(DEFAULT_VISIBLE)).toBeLessThanOrEqual(1280);
	});
	it("still leaves a numeric cell room for a six-character reading", async () => {
		const { cellMinRem, cellTextPx } = await import("@/shell/strip");
		expect(cellMinRem("alt") * 16).toBeGreaterThanOrEqual(cellTextPx("1234.5"));
	});
});

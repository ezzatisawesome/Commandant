import { describe, it, expect } from "vitest";

import { batterySourceView, packTiles, PACK_SILENT_MS } from "@/packs/packs";
import type { TelemetryFrame } from "@/types/app";

// A pack's standing state has to be on screen for a console that connects
// after the change was announced: the announcement is not resent.

const frame = (over: Partial<TelemetryFrame> = {}): TelemetryFrame => ({
	t: 0, connected: true, armed: true,
	pack1Node: 40, pack1State: "active", pack1ChargeOn: true, pack1DischargeOn: true, pack1Faults: [],
	pack1CellMinV: 3.998, pack1CellMaxV: 4.015,
	ages: { pack1: 300, pack2: 300, pack3: 300 },
	...over,
});

describe("a tile per pack", () => {
	it("draws nothing until a pack has been heard", () => {
		expect(packTiles(null)).toEqual([]);
		expect(packTiles({ t: 0, connected: true })).toEqual([]);
	});

	it("shows a healthy pack quietly, by its unit number", () => {
		const [p] = packTiles(frame());
		expect([p.pack, p.label, p.value, p.alarm]).toEqual([1, "Pack 1", "ON", false]);
		expect(p.tone).toBe("text-emerald-400");
		expect(p.title).toBe("Pack 1 (node 40); on; charge switch closed, discharge switch closed; "
			+ "no faults; cells 3.998 to 4.015 V");
	});

	it("is red on lockout, on off-while-armed, and on silence", () => {
		const tiles = packTiles(frame({
			pack2Node: 41, pack2State: "lockout", pack2Faults: ["SC"], pack2ChargeOn: false, pack2DischargeOn: false,
			pack3Node: 42, pack3State: "disabled", pack3Faults: [],
			pack4Node: 43, pack4State: "active", pack4Faults: [],
			ages: { pack1: 300, pack2: 300, pack3: 300, pack4: PACK_SILENT_MS + 3000 },
		}));
		expect(tiles.map((p) => [p.pack, p.value, p.alarm])).toEqual([
			[1, "ON", false], [2, "LOCKOUT SC", true], [3, "OFF", true], [4, "SILENT", true]]);
		for (const p of tiles.slice(1)) expect(p.tone).toContain("bg-red-500");
		expect(tiles[3].title).toContain("SILENT: no status for 8 s; what follows is the last it sent");
		expect(tiles[2].title).toContain("OFF while armed");
	});

	it.each<[string, Partial<TelemetryFrame>, [string, boolean, string]]>([
		["does not alarm for a pack that is off on the ground", { armed: false, pack1State: "disabled", pack1DischargeOn: false }, ["OFF", false, "text-white/60"]],
		["names standing faults and a charge switch that is open", { pack1Faults: ["OV", "IMBALANCE"], pack1ChargeOn: false }, ["ON no chg OV IMBALANCE", false, "text-amber-400"]],
	])("%s", (_name, over, tile) => {
		const [p] = packTiles(frame(over));
		expect([p.value, p.alarm, p.tone]).toEqual(tile);
	});
});

describe("which battery the battery cell is", () => {
	it("says so when it is not a pack", () => {
		expect(batterySourceView("px4_instance0").label).toBe("Battery (not a pack)");
		expect(batterySourceView("packs").label).toBeUndefined();
		expect(batterySourceView("feed").label).toBe("Battery (feed)");
		expect(batterySourceView(undefined)).toEqual({ title: "" });
	});
});

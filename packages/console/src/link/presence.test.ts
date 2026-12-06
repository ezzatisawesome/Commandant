import { describe, it, expect } from "vitest";

import { ago, defaultDeviceName, heldBy, holderLine, holderOf, type PresenceMessage } from "@/link/presence.store";
import { autoClaimAllowed } from "@/link/telemetry";

const NOW = 1_800_000_000_000;
const msg = (you: string, commander: PresenceMessage["commander"]): PresenceMessage => ({
	type: "presence", you, commander,
	clients: [{ id: "k1", name: "Ezzat's MacBook", addr: "192.168.1.20", since: NOW, commanding: commander?.id === "k1" },
		{ id: "k2", name: null, addr: "192.168.1.31", since: NOW, commanding: commander?.id === "k2" }],
});

describe("who holds command, as the top bar says it", () => {
	it("names the holder, its address and how long", () => {
		const p = msg("k2", { id: "k1", name: "Ezzat's MacBook", addr: "192.168.1.20", since: NOW - 12 * 60_000 });
		expect(holderLine(holderOf(p, NOW))).toBe("Ezzat's MacBook · 192.168.1.20 · 12 min");
		expect(heldBy(p)).toBe("Ezzat's MacBook (192.168.1.20) has command");
	});

	it("is You on the holder's own console", () => {
		const p = msg("k1", { id: "k1", name: "Ezzat's MacBook", addr: "192.168.1.20", since: NOW });
		expect(holderLine(holderOf(p, NOW))).toBe("You");
	});

	it("an unnamed holder is its address; nobody is nobody", () => {
		const p = msg("k1", { id: "k2", name: null, addr: "192.168.1.31", since: NOW - 5000 });
		expect(heldBy(p)).toBe("192.168.1.31 has command");
		expect(holderLine(holderOf(msg("k1", null), NOW))).toBe("nobody");
		expect(heldBy(null)).toBe("another console holds command");
	});

	it("durations read as a person says them", () => {
		expect([ago(3000), ago(40_000), ago(12 * 60_000), ago(3 * 3600_000)]).toEqual(["now", "40 s", "12 min", "3 h"]);
	});

	it("a console nobody named gets its device and browser, and a short id", () => {
		const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
		const ipad = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
		expect(defaultDeviceName(mac, "3f2a9c")).toBe("Mac · Chrome · 3f2a");
		expect(defaultDeviceName(ipad, "77aa")).toBe("iPad · Safari · 77aa");
	});

	it("a page under automation or in a background tab never bids for command", () => {
		expect(autoClaimAllowed({ webdriver: true }, { visibilityState: "visible" })).toBe(false);
		expect(autoClaimAllowed({}, { visibilityState: "hidden" })).toBe(false);
		expect(autoClaimAllowed({}, { visibilityState: "visible" })).toBe(true);
	});
});

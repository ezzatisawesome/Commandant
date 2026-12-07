import { beforeEach, describe, expect, it } from "vitest";

import { levelOf, present } from "@/log/level";
import { selectAlerts } from "@/log/alertPolicy";
import { $logLines, $statusTexts, $warning, addLog, clearLog } from "@/log/log.store";
import { passesFilter, statusLine, commandLines, type StatusTextMessage } from "@/commands/lines";
import { lineTone } from "@/log/Line";

// Red only for what needs action now. The messages are gs's as sent on the 2026-12-06 HITL bench (gs
// loudness.py tags them; logs/commandant-20261206-153348.events.jsonl).

const T = 1_796_600_000_000;
let n = 0;
const line = (m: StatusTextMessage) => statusLine(`s${n++}`, { t: T, ...m });

const AIRSPEED_GROUND: StatusTextMessage = {
	severity: 2, text: "Preflight Fail: Airspeed invalid", level: "warning", repeat: 1,
	same: "warning|text|Preflight Fail: Airspeed invalid",
	levelWhy: "disarmed and nobody is arming: this blocks the next arm, nothing is flying.",
	why: "The airspeed reading is missing or does not agree with the GPS and wind.", fix: "Check the pitot.",
};
const FAILSAFE_AIR: StatusTextMessage = { severity: 2, text: "Failsafe activated", level: "error", repeat: 1, same: "error|text|Failsafe activated" };
const SILENT = (repeat: number): StatusTextMessage => ({
	severity: 3, source: "pack", pack: 5, level: "warning", repeat, same: "warning|pack5:silent|Pack 5 went silent: no status for # s",
	text: "Pack 5 went silent: no status for 5 s while the vehicle link is up. Now: Unknown. Do: Check the pack over its USB",
	what: "Pack 5 went silent: no status for 5 s while the vehicle link is up.",
});

beforeEach(() => clearLog());

describe("the level", () => {
	it("is gs's where it sent one, whatever PX4's severity", () => {
		expect(levelOf(line(AIRSPEED_GROUND))).toBe("warning");
		expect(levelOf(line({ severity: 0, text: "MAG #0 failed:  TIMEOUT!", level: "warning" }))).toBe("warning");
	});

	it("falls back to the severity from an older gs", () => {
		expect(levelOf(line({ severity: 2, text: "Preflight Fail: Airspeed invalid" }))).toBe("error");
		expect(levelOf(line({ severity: 6, text: "Takeoff detected" }))).toBe("info");
	});

	it("colours an amber PX4 line amber, a red one red", () => {
		expect(lineTone(line(AIRSPEED_GROUND))).toBe("text-amber-400");
		expect(lineTone(line(FAILSAFE_AIR))).toBe("text-red-400");
	});
});

describe("what interrupts", () => {
	it("a preflight check on the ground is an amber toast, not a sticky red one", () => {
		addLog(line(AIRSPEED_GROUND));
		const { visible } = selectAlerts($statusTexts.get(), new Set());
		expect(visible).toHaveLength(1);
		expect(visible[0].sticky).toBe(false);
		expect(present(visible[0]).level).toBe("warning");
	});

	it("a failsafe in flight is red and sticky", () => {
		addLog(line(FAILSAFE_AIR));
		const { visible } = selectAlerts($statusTexts.get(), new Set());
		expect(visible[0].sticky).toBe(true);
		expect($warning.get()?.text).toBe("Failsafe activated");
	});

	it("an amber repeat does not toast again; a red repeat does", () => {
		expect(present({ level: "warning", repeat: 2 }).toast).toBe(false);
		expect(present({ level: "error", repeat: 7 }).toast).toBe(true);
	});

	it("info and quiet never interrupt", () => {
		expect(present({ level: "info" }).toast).toBe(false);
		expect(present({ level: "quiet", severity: 2 }).toast).toBe(false);
	});
});

describe("repeats", () => {
	it("pack 5's 194 silences are one line with a count, at the bottom", () => {
		for (let i = 1; i <= 194; i++) {
			addLog(line(SILENT(i)));
			addLog(line({ severity: 6, source: "pack", pack: 5, level: "info", repeat: i, same: "info|pack5:returned|back",
				text: "Pack 5 is reporting again after 9 s of silence." }));
		}
		const lines = $logLines.get();
		expect(lines).toHaveLength(2);
		expect(lines.map((l) => l.repeat)).toEqual([194, 194]);
		// one amber toast for the first, none for the 193 after
		expect(selectAlerts($statusTexts.get(), new Set()).visible).toHaveLength(0);
	});

	it("a first silence does toast", () => {
		addLog(line(SILENT(1)));
		expect(selectAlerts($statusTexts.get(), new Set()).visible).toHaveLength(1);
	});
});

describe("the Logs filters", () => {
	it("Faults is only what is red after classification (and practice)", () => {
		expect(passesFilter(line(AIRSPEED_GROUND), "faults")).toBe(false);
		expect(passesFilter(line(SILENT(1)), "faults")).toBe(false);
		expect(passesFilter(line(FAILSAFE_AIR), "faults")).toBe(true);
	});

	it("Warnings has amber and red", () => {
		expect(passesFilter(line(AIRSPEED_GROUND), "warn")).toBe(true);
		expect(passesFilter(line(FAILSAFE_AIR), "warn")).toBe(true);
		expect(passesFilter(line({ severity: 6, text: "Executing Mission", level: "info" }), "warn")).toBe(false);
	});
});

describe("command lines", () => {
	it("an MPPT readback that disagrees is amber, a refusal red", () => {
		const [sent, done] = commandLines([
			{ cmd: "m1", phase: "sent", t: T, mavCmd: 31011, params: [124, 3, 1] },
			{ cmd: "m1", phase: "final", t: T + 300, ok: false, result: 0, level: "warning",
				text: "MPPT 124 dcdc_en (charge while disarmed) = 1: PX4 accepted it but the MPPT reports 0 (0), not 1 (1000)" },
		], { mine: {} });
		expect(sent.kind).toBe("sent");
		expect(lineTone(done)).toBe("text-amber-400");
		const [, refused] = commandLines([
			{ cmd: "m2", phase: "sent", t: T, mavCmd: 31011, params: [124, 0, 1] },
			{ cmd: "m2", phase: "final", t: T + 300, ok: false, result: 2, text: "MPPT 124 output = 1: PX4 denied it" },
		], { mine: {} });
		expect(lineTone(refused)).toBe("text-red-400");
	});
});

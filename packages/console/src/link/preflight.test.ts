import { describe, it, expect } from "vitest";

import { PREFLIGHT_PANEL, armChoice, preflightDock, verdict, type PreflightCheck, type PreflightMessage } from "@/link/preflight.store";

// The console decides nothing about a check (gs/preflight.py does); it only picks which button to draw.

const c = (key: string, state: PreflightCheck["state"], required = true): PreflightCheck =>
	({ key, label: key, state, text: "", required });

const msg = (checks: PreflightCheck[], armed: boolean | null = false): PreflightMessage => ({
	type: "preflight", checks, armed, calibration: null,
	blocking: checks.filter((x) => x.required && x.state !== "go").map((x) => x.key),
});

describe("the Preflight panel's one button", () => {
	it("is Arm when nothing blocks", () => {
		const p = msg([c("link", "go"), c("command", "go"), c("packs", "go"), c("wind", "off", false)]);
		expect(armChoice(p).kind).toBe("arm");
		expect(verdict(p)).toEqual({ state: "go", text: "GO" });
	});

	it("is Arm anyway, naming each check, when only flyable-past checks block", () => {
		const p = msg([c("link", "go"), c("command", "go"), c("packs", "nogo"), c("params", "wait")]);
		const a = armChoice(p);
		expect(a.kind).toBe("anyway");
		expect(a.past.map((x) => x.key)).toEqual(["packs", "params"]);
		expect(verdict(p)).toEqual({ state: "nogo", text: "2 NO-GO" });
	});

	it("is nothing while the link or command is the problem, while armed, or before gs has said", () => {
		expect(armChoice(msg([c("link", "nogo")])).kind).toBe("none");
		expect(armChoice(msg([c("link", "go"), c("command", "nogo"), c("packs", "nogo")])).kind).toBe("none");
		expect(armChoice(msg([c("link", "go"), c("command", "go")], true)).kind).toBe("none");
		expect(armChoice(msg([c("link", "go"), c("command", "go")], null)).kind).toBe("none");
		expect(armChoice(null).kind).toBe("none");
		expect(verdict(null).state).toBe("wait");
	});

	it("a check still waiting reads as waiting, not as a fault", () => {
		expect(verdict(msg([c("link", "go"), c("mission", "wait")]))).toEqual({ state: "wait", text: "1 …" });
	});
});

describe("the Flight page's Preflight panel", () => {
	it("opens while disarmed, folds away once armed, and stays as the operator left it otherwise", () => {
		expect(preflightDock(null, false, null)).toBe(PREFLIGHT_PANEL);         // known disarmed: open
		expect(preflightDock(null, false, "mission")).toBe("mission");          // another panel is open: left alone
		expect(preflightDock(false, false, null)).toBeNull();                   // closed by hand: stays closed
		expect(preflightDock(false, true, PREFLIGHT_PANEL)).toBeNull();         // armed: folds away
		expect(preflightDock(false, true, "mission")).toBe("mission");
		expect(preflightDock(true, false, null)).toBe(PREFLIGHT_PANEL);         // disarmed again: back
		expect(preflightDock(false, null, PREFLIGHT_PANEL)).toBe(PREFLIGHT_PANEL);
	});
});

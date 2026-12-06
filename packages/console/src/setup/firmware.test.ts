import { beforeEach, describe, it, expect } from "vitest";

import { $firmware, flashDone, flashLine, flashPhase, flashStarted, setFirmware } from "@/setup/firmware.store";

// The Firmware tab never decides a flash worked: gs's verdict does (exit 0 AND the script's OK line), and the
// operator is told the board is back only when the link is.

describe("a flash, as the tab follows it", () => {
	beforeEach(() => setFirmware({ reason: null, dir: "/fw", script: "/router/flash.sh", images: [] }));

	it("streams lines while running, then takes gs's verdict", () => {
		flashStarted("px4_fmu-v6x_default.px4", 1);
		expect(flashPhase($firmware.get(), true)).toBe("flashing");
		flashLine("[flash] stopping the router service");
		flashLine("Erase  : [====] 100.0%");
		expect($firmware.get()?.lines).toEqual(["[flash] stopping the router service", "Erase  : [====] 100.0%"]);
		flashDone({ ok: true, text: "flashed a1b2c3d4e5 OK, router running", code: 0, commit: "a1b2c3d4e5" });
		expect($firmware.get()?.running).toBeNull();
	});

	it("is not done for the operator until the board is back on the link", () => {
		flashStarted("x.px4", 1);
		flashDone({ ok: true, text: "flashed a1b2c3d4e5 OK, router running", code: 0, commit: "a1b2c3d4e5" });
		expect(flashPhase($firmware.get(), false)).toBe("returning");
		expect(flashPhase($firmware.get(), true)).toBe("done");
	});

	it("a failure is a failure whatever the link says", () => {
		flashStarted("x.px4", 1);
		flashDone({ ok: false, text: "FAILED: the board runs 0000000000", code: 1, commit: null });
		expect(flashPhase($firmware.get(), true)).toBe("failed");
	});

	it("a new flash starts its lines again", () => {
		flashStarted("x.px4", 1);
		flashLine("old");
		flashDone({ ok: false, text: "x", code: 1, commit: null });
		flashStarted("x.px4", 2);
		expect($firmware.get()?.lines).toEqual([]);
		expect($firmware.get()?.result).toBeNull();
	});
});

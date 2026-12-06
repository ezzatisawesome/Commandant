import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// A wrong Cesium graphics property throws inside the render loop every frame and takes the globe
// down; these are source-level guards on the two mistakes we have actually made.

// Every component under src/, in whichever feature folder it lives.
const SRC = join(__dirname, "..");
const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
	.filter((f) => f.endsWith(".tsx") && !f.startsWith("app"))
	.map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);

describe("cesium graphics property types", () => {
	it("never assigns a bare CallbackProperty to a geometry material", () => {
		// A `material` is a MaterialProperty; a bare CallbackProperty throws
		// "materialProperty.getType is not a function". The fix is ColorMaterialProperty(callback).
		const offenders: string[] = [];
		for (const [name, src] of sources) {
			const re = /material:\s*new CallbackProperty/g;
			if (re.test(src)) offenders.push(name);
		}
		expect(offenders).toEqual([]);
	});

	it("wraps every per-frame material colour in a MaterialProperty", () => {
		// The inverse check: wherever a material is computed per frame, the wrapper
		// must be present in the same expression.
		for (const [name, src] of sources) {
			const matches = src.match(/material:[^,;]*CallbackProperty[^;]*/g) ?? [];
			for (const m of matches) {
				expect(m, `${name}: ${m.slice(0, 90)}`).toContain("MaterialProperty");
			}
		}
	});

	it("casts a callback to Color only for label and point colours", () => {
		// `as unknown as Color` is legitimate for fillColor/outlineColor/color and a lie for `material`.
		for (const [name, src] of sources) {
			const lines = src.split("\n");
			lines.forEach((line, i) => {
				if (!line.includes("as unknown as Color")) return;
				// Walk back to the property this cast terminates.
				const window = lines.slice(Math.max(0, i - 8), i + 1).join("\n");
				const prop = [...window.matchAll(/(\w+):\s*new (?:ColorMaterialProperty|CallbackProperty)/g)].pop();
				expect(prop?.[1], `${name}:${i + 1}`).toMatch(/^(fillColor|outlineColor|color)$/);
			});
		}
	});
});

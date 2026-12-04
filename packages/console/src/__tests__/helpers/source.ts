import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The text of a file under src/, for tests that pin what the source says. */
export const readSrc = (...path: string[]) =>
	readFileSync(join(__dirname, "..", "..", ...path), "utf8");

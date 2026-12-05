// A `.cmd` script: the command-line grammar one per line, `#` comments, plus `wait ...` (lib/console/parse.ts).

export interface ScriptLine {
	/** 1-based line number in the file. */
	n: number;
	/** The line as written. */
	raw: string;
	/** The command part, comment stripped and trimmed; "" for a blank or comment-only line. */
	code: string;
	comment: boolean;
}

/** Split a script into lines. A `#` starts a comment anywhere except inside a fault's "quoted name". */
export function splitScript(text: string): ScriptLine[] {
	return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").map((raw, i) => {
		let code = raw;
		let quoted = false;
		for (let k = 0; k < raw.length; k++) {
			if (raw[k] === "\"") quoted = !quoted;
			if (raw[k] === "#" && !quoted) { code = raw.slice(0, k); break; }
		}
		code = code.trim();
		return { n: i + 1, raw, code, comment: code === "" };
	});
}

/** The lines that do something. */
export function steps(lines: ScriptLine[]): ScriptLine[] {
	return lines.filter((l) => !l.comment);
}

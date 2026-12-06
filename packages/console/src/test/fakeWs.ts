// A WebSocket stand-in for the telemetry client's tests: records what was sent,
// and lets a test drive onopen/onmessage/onclose by hand.
export class FakeWS {
	static instances: FakeWS[] = [];
	static throwOnConstruct = false;
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 3;
	readyState = 1;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: unknown }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;

	constructor(public url: string) {
		if (FakeWS.throwOnConstruct) throw new Error("SecurityError");
		FakeWS.instances.push(this);
	}

	send(s: string) { this.sent.push(s); }
	close() { this.readyState = FakeWS.CLOSED; this.onclose?.(); }
	open() { this.readyState = FakeWS.OPEN; this.onopen?.(); }
	recv(o: unknown) { this.onmessage?.({ data: typeof o === "string" ? o : JSON.stringify(o) }); }
	lastSent() { return JSON.parse(this.sent[this.sent.length - 1]); }
}

/** As a browser socket starts: CONNECTING until open(). */
export class ColdWS extends FakeWS {
	readyState = 0;
}

/** The socket the client opened most recently. */
export const ws = () => FakeWS.instances[FakeWS.instances.length - 1];

/** Make `impl` the global WebSocket, with no sockets recorded yet. */
export function installWs(impl: typeof FakeWS = FakeWS) {
	FakeWS.instances = [];
	FakeWS.throwOnConstruct = false;
	(globalThis as { WebSocket?: unknown }).WebSocket = impl;
}

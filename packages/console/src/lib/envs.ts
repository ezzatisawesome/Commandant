const PROD = process.env.NODE_ENV === "production";

// Two deployments: COCKPIT (default; the hub, local gs, command authority, no internet needed) and VIEW (NEXT_PUBLIC_MODE=view at build;
// the public relay, read-only by construction: the telemetry client refuses to transmit).
export type AppMode = "cockpit" | "view";
export const MODE: AppMode = process.env.NEXT_PUBLIC_MODE === "view" ? "view" : "cockpit";
export const IS_VIEW = MODE === "view";

// The gs WebSocket endpoint: the host that served the page (the hub), not localhost, which would point a remote phone at itself. An env var overrides.
function resolveWsEndpoint(): string {
	const override = process.env.NEXT_PUBLIC_MAVLINK_WS_ENDPOINT;
	if (override) return override;
	// VIEW mode watches the relay, not a hub on the LAN.
	if (MODE === "view") {
		const relay = process.env.NEXT_PUBLIC_RELAY_ENDPOINT;
		if (relay) return relay;
		if (typeof window !== "undefined" && window.location?.hostname) {
			const scheme = window.location.protocol === "https:" ? "wss" : "ws";
			return `${scheme}://${window.location.hostname}/watch`;
		}
	}
	if (typeof window !== "undefined" && window.location?.hostname) {
		// A page served over https cannot open ws:// (SecurityError), so follow the page's scheme.
		const scheme = window.location.protocol === "https:" ? "wss" : "ws";
		return `${scheme}://${window.location.hostname}:8790`;
	}
	return "ws://localhost:8790";
}

export default {
	CESIUM_KEY: process.env.NEXT_PUBLIC_CESIUM_KEY ?? "",
	PROPAGATE_ENDPOINT: PROD
		? "https://r4bxsxsmoho7wkmd2x6km2s27q0iuueq.lambda-url.us-west-2.on.aws/"
		: "http://127.0.0.1:5000/propagate",
	// A getter, so it resolves against the live `window` on the client at access time.
	get MAVLINK_WS_ENDPOINT() {
		return resolveWsEndpoint();
	},
	PROD,
};

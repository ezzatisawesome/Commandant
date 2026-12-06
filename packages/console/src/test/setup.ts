// happy-dom reports itself as automation (navigator.webdriver true), and a page under automation never bids for
// command (link/telemetry.ts autoClaimAllowed). The suites stand in for a person's browser: say so.
Object.defineProperty(globalThis.navigator, "webdriver", { value: false, configurable: true });

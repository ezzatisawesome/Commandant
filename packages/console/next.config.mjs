/** @type {import('next').NextConfig} */
const nextConfig = {
	// Cesium creates a single Viewer bound to a DOM element; React Strict Mode's
	// double-mount in dev creates a second one and throws. Disable it (dev-only).
	reactStrictMode: false,
	// A production build beside a running dev server (which owns .next) builds
	// into a folder of its own: NEXT_DIST_DIR=.next-prod next build.
	distDir: process.env.NEXT_DIST_DIR || ".next",
	// The dev-mode "N" badge sits bottom-left, on top of the telemetry strip's
	// link column: the first thing an operator checks, under a framework logo.
	devIndicators: false,
	// NOTE: cesium is pinned to 1.128.0 in package.json, and @zip.js/zip.js is
	// held on the 2.7 line by a root override. Cesium >= 1.132 ships wasm-bindgen
	// glue whose inlined binary the minifier rewrites into a template literal with
	// octal escapes — invalid JS, so the production bundle fails to parse and the
	// page never mounts. Dev builds are unminified and hide it. Do not widen either
	// pin without loading a production build in a browser. (Since the external
	// below, our minifier no longer sees Cesium at all; the rule stands anyway.)

	// Cesium is not bundled. The browser runs Cesium's own RELEASE build
	// (public/cesium/Cesium.js, copied there by scripts/copy-cesium.mjs), and the
	// server leaves the package to Node.
	//
	// The package's `import` entry is Source/Cesium.js: ~1,700 modules of DEBUG
	// source, every `Check.typeOf` and DeveloperError guard intact. That is what
	// webpack was bundling, in dev unminified and module by module, and in
	// production minified but still the debug code. The release build strips the
	// guards and is minified once, upstream. MEASURED (docs/layout.md, "Cesium
	// from its release build"):
	//   - dev, the way the console is normally run: /flight shipped 13 MB of
	//     JavaScript per load (62 MB decoded) and now ships 4.4 MB; a cold start
	//     compiled 3,526 modules in 7.7 s and now compiles 873 in 3.5 s; the
	//     globe appears in 1.0 s instead of 1.7 s on a warm reload.
	//   - every frame, dev and production alike: main-thread time per rendered
	//     frame fell by about a fifth, which was the debug checks.
	//   - production first load is unchanged within noise: the release file is
	//     bigger than the tree-shaken chunk was (1.4 MB vs 0.8 MB compressed),
	//     and that is paid once, then cached.
	//
	// The server side: Node requires the package's CJS build if it ever needs it
	// instead of webpack compiling Cesium into the server bundle on every cold dev
	// start, for code that never runs there (every globe island is `ssr: false`).
	serverExternalPackages: ["cesium"],
	webpack(config, { isServer }) {
		if (!isServer) {
			// A `script` external: the first chunk that imports "cesium" makes
			// webpack load /cesium/Cesium.js with a <script> tag and wait for it,
			// then hands every `import ... from "cesium"` the `Cesium` global it
			// defines. Loaded with the globe's own chunks, in parallel, and only
			// by pages that draw a globe — not ahead of hydration on every page,
			// which is what a beforeInteractive <Script> did, measured at +440 ms
			// to the globe on a cold production load. app/layout.tsx preloads the
			// file so its download starts with the HTML.
			//
			// Modules importing "cesium" become async modules. They are all
			// behind `dynamic(..., { ssr: false })`, which awaits them anyway;
			// a STATIC import of one from a page would make the page async too,
			// so keep Cesium behind dynamic imports, as it already is.
			const prior = config.externals ? [].concat(config.externals) : [];
			config.externals = [...prior, { cesium: ["script /cesium/Cesium.js", "Cesium"] }];
			// The script external awaits the load, so webpack asks whether the
			// target supports async functions; every browser Next supports does.
			config.output.environment = { ...config.output.environment, asyncFunction: true };
		}
		return config;
	},
};

export default nextConfig;

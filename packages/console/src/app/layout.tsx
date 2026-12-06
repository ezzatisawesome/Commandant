import type { Metadata, Viewport } from "next";
import "@/app/globals.css";
import "cesium/Build/Cesium/Widgets/widgets.css";

export const metadata: Metadata = {
	title: "Commandant",
	description: "Flight/ops visualization for the solar airplane",
	// An SVG that flips with the OS light/dark scheme.
	icons: { icon: "/favicon.svg" },
};

// Without a viewport a phone laid the console out at 980 px and scaled it down. `maximumScale: 1` because
// pinch is the globe's zoom gesture; `cover` runs the globe under the notch (chrome uses the safe-area insets).
export const viewport: Viewport = {
	width: "device-width",
	initialScale: 1,
	maximumScale: 1,
	userScalable: false,
	viewportFit: "cover",
	interactiveWidget: "resizes-content",
	themeColor: "#000000",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en" className="dark">
			<head>
				{/* Preload Cesium's 1.4 MB release build (the `script` external in next.config.mjs) with the HTML, not after hydration. */}
				<link rel="preload" href="/cesium/Cesium.js" as="script" />
			</head>
			<body>
				{children}
			</body>
		</html>
	);
}

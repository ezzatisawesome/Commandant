"use client";

import dynamic from "next/dynamic";
import { Shield, Terminal, Eye, Route, Sliders, Users } from "lucide-react";
import { Saira_Condensed } from "next/font/google";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { IS_VIEW } from "@/lib/envs";
import { Dock, type DockItem } from "@/components/flight/Dock";
import { PanelTabs } from "@/components/flight/PanelTabs";
import { useStore } from "@nanostores/react";
import { $missionItems, $vehicleMission, draftDiffersFromVehicle } from "@/stores/mission.store";

const saira = Saira_Condensed({ subsets: ["latin"], weight: ["600"] });

// Cesium touches the DOM, so every island is client-only (no SSR) — the Next
// equivalent of Astro's client:only="react".
const Globe = dynamic(() => import("@/components/Globe"), { ssr: false });
const Aircraft = dynamic(() => import("@/components/flight/Aircraft"), { ssr: false });
const CommandsPanel = dynamic(() => import("@/components/flight/CommandsPanel"), { ssr: false });
const Hud = dynamic(() => import("@/components/flight/Hud"), { ssr: false });
const Alerts = dynamic(() => import("@/components/flight/Alerts"), { ssr: false });
const TokenPrompt = dynamic(() => import("@/components/flight/TokenPrompt"), { ssr: false });
const MapStatus = dynamic(() => import("@/components/flight/MapStatus"), { ssr: false });
const ReplayBanner = dynamic(() => import("@/components/flight/ReplayBanner"), { ssr: false });
const TelemetryStrip = dynamic(() => import("@/components/flight/TelemetryStrip").then((m) => m.TelemetryStrip), { ssr: false });
const ViewControls = dynamic(() => import("@/components/flight/ViewControls"), { ssr: false });
const AirframeConfig = dynamic(() => import("@/components/flight/AirframeConfig"), { ssr: false });
const ParamEditor = dynamic(() => import("@/components/flight/ParamEditor"), { ssr: false });
const MissionLayer = dynamic(() => import("@/components/flight/MissionLayer"), { ssr: false });
const MissionPanel = dynamic(() => import("@/components/flight/MissionPanel"), { ssr: false });
const GeoLayer = dynamic(() => import("@/components/flight/GeoLayer"), { ssr: false });
const RadiusEntry = dynamic(() => import("@/components/flight/RadiusEntry"), { ssr: false });
const SituationLayer = dynamic(() => import("@/components/flight/SituationLayer"), { ssr: false });
const GeoPanel = dynamic(() => import("@/components/flight/GeoPanel"), { ssr: false });
const CursorGround = dynamic(() => import("@/components/flight/CursorGround"), { ssr: false });
const OpsLayer = dynamic(() => import("@/components/flight/OpsLayer"), { ssr: false });
const SkyLayer = dynamic(() => import("@/components/flight/SkyLayer"), { ssr: false });
const PhotorealLayer = dynamic(() => import("@/components/flight/PhotorealLayer"), { ssr: false });
const NavLights = dynamic(() => import("@/components/flight/NavLights"), { ssr: false });
const OpsPanel = dynamic(() => import("@/components/flight/OpsPanel"), { ssr: false });
const EyeView = dynamic(() => import("@/components/flight/EyeView"), { ssr: false });
const FaultPalette = dynamic(() => import("@/components/flight/FaultPalette"), { ssr: false });
const PracticeBanner = dynamic(() => import("@/components/flight/PracticeBanner"), { ssr: false });
const LinkEmptyState = dynamic(() => import("@/components/flight/LinkEmptyState"), { ssr: false });
const LogFeed = dynamic(() => import("@/components/flight/LogFeed").then((m) => m.LogFeed), { ssr: false });

const ICON = "h-4 w-4";

// Screen budget, deliberately: the globe keeps everything except four edges.
//
//   everywhere   the HUD: horizon, pitch ladder, bank scale, flight path
//                marker, heading tape on top, airspeed and altitude tapes down
//                the sides. Strokes over the globe, fixed to the screen, and
//                transparent to the mouse, so it costs no area at all.
//   top-left     wordmark and the read-only badge, one line, with the autopilot
//                status lines tailing beneath it in green — the log lives here
//                now, read-only and at readable size, rather than behind an
//                icon on the right
//   top-centre   transient alerts, warning severity and worse only
//   right edge   a 36 px dock; four icons, one panel at a time, opening inboard
//   bottom edge  the telemetry strip, full width, with vehicle health pinned
//                to its header line
//
// Nothing is pinned to the left edge, and no instrument sits in a box any more.
// Panels that used to stack down the right side are dock entries, which is the
// difference between a map with chrome around it and a dashboard with a map in
// the corner.
export default function FlightPage() {
	// Four icons, down from seven. The gutter is permanent screen real estate, so
	// an icon has to earn its slot: health moved out of the dock onto the
	// telemetry strip (always visible, no click), the status log moved to the
	// top-left tail (same — the scroll icon was a click to read something the
	// screen can simply show), and the pairs that do the same job —
	// mission/geofence, parameters/airframe — share one icon with tabs, since the
	// dock only ever shows one panel anyway.
	// A draft that is not what the vehicle holds: said on the dock, where it is
	// seen with the panel closed, and in no way that interrupts.
	const planDiffers = draftDiffersFromVehicle(useStore($missionItems), useStore($vehicleMission));
	const items: DockItem[] = [
		{ key: "cmd", label: "Commands", icon: <Terminal className={ICON} />, panel: <ErrorBoundary name="Commands"><CommandsPanel /></ErrorBoundary> },
		// Authoring and parameter writing are cockpit-only. The globe still draws
		// the mission and fence the vehicle is actually flying.
		...(IS_VIEW ? [] : [
			{
				key: "mission", label: "Mission and geofence", icon: <Route className={ICON} />,
				notice: planDiffers ? "the vehicle holds a different plan than your draft" : null,
				panel: (
					<PanelTabs tabs={[
						{ key: "wp", label: "Waypoints", content: <ErrorBoundary name="Mission"><MissionPanel /></ErrorBoundary> },
						{ key: "fence", label: "Fence / rally", content: <ErrorBoundary name="Geofence"><GeoPanel /></ErrorBoundary> },
					]} />
				),
			},
			{
				key: "config", label: "Vehicle configuration", icon: <Sliders className={ICON} />,
				panel: (
					<PanelTabs tabs={[
						{ key: "params", label: "Parameters", content: <ErrorBoundary name="Parameters"><ParamEditor /></ErrorBoundary> },
						{ key: "airframe", label: "Airframe", content: <ErrorBoundary name="Airframe"><AirframeConfig /></ErrorBoundary> },
					]} />
				),
			},
		]),
		// The day's plan and its rehearsal: on both builds, because a spectator
		// standing at the edge of the field wants to see it from there too. The
		// view build gets the shared plan read-only.
		{ key: "ops", label: "Operations and practice", icon: <Users className={ICON} />, panel: <ErrorBoundary name="Operations"><OpsPanel /></ErrorBoundary> },
		{ key: "view", label: "View and overlays", icon: <Eye className={ICON} />, panel: <ErrorBoundary name="View controls"><ViewControls /></ErrorBoundary> },
	];

	return (
		<>
			<Globe />
			<Aircraft />
			<MissionLayer />
			<GeoLayer />
			<SituationLayer />
			{/* Crew stations, VLOS rings, sight lines, and the ground eye camera. */}
			<OpsLayer />
			<SkyLayer />
			<PhotorealLayer />
			<NavLights />
			{/* The cursor's plumb line to the ground. Globe entities only; it adds
			    no chrome and takes no clicks. */}
			<CursorGround />
			{/* The typed-in diameter box a click on a ring's grabber opens. */}
			<RadiusEntry />

			{/* The HUD sits above the globe and below the chrome. */}
			<ErrorBoundary name="HUD"><Hud /></ErrorBoundary>

			{/* Telemetry readout: a band over the bottom edge of the globe. */}
			<ErrorBoundary name="Telemetry strip"><TelemetryStrip /></ErrorBoundary>

			{/* The autopilot's own words, tailing down the top-left under the
			    wordmark. Read-only and transparent to the mouse, and now the whole
			    log surface: the dock's Status panel is gone. */}
			<ErrorBoundary name="Log feed"><LogFeed /></ErrorBoundary>

			{/* Wordmark. One line, top-left, the log feed beneath it. */}
			<div className="pointer-events-none cmd-inset-top cmd-inset-left fixed top-4 left-4 z-50
				flex items-center gap-2">
				<Shield className="h-[22px] w-[22px] text-white" />
				<span className={`${saira.className} text-lg font-semibold uppercase tracking-wide text-white`}>
					Commandant
				</span>
				{IS_VIEW ? (
					<span
						className="rounded border border-sky-400/40 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-sky-300"
						title="Read-only view of a live flight. Commanding happens only on the ground-station hub."
					>
						watching
					</span>
				) : null}
			</div>

			{/* Only renders with nothing to fly: no ground station, or no vehicle. */}
			<ErrorBoundary name="LinkEmptyState"><LinkEmptyState /></ErrorBoundary>

			{/* Autopilot warnings and failsafes, in front of everything. The
			    status log keeps the full record; this is what interrupts. */}
			<ErrorBoundary name="Alerts"><Alerts /></ErrorBoundary>
			{/* Only renders when gs has refused a claim for want of its token. */}
			<ErrorBoundary name="TokenPrompt"><TokenPrompt /></ErrorBoundary>
			{/* Only renders when the map itself could not be fetched. */}
			<ErrorBoundary name="MapStatus"><MapStatus /></ErrorBoundary>
			{/* Only renders while gs is serving a recorded flight. */}
			<ErrorBoundary name="ReplayBanner"><ReplayBanner /></ErrorBoundary>
			{/* Only renders while gs runs with --practice. */}
			<ErrorBoundary name="PracticeBanner"><PracticeBanner /></ErrorBoundary>
			{/* Only renders while the camera stands at a crew station. */}
			<ErrorBoundary name="EyeView"><EyeView /></ErrorBoundary>
			<ErrorBoundary name="FaultPalette"><FaultPalette /></ErrorBoundary>

			<Dock items={items} />
		</>
	);
}

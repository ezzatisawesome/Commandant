"use client";

import dynamic from "next/dynamic";
import { Terminal, Eye, Route, Sliders, Users } from "lucide-react";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { IS_VIEW } from "@/lib/envs";
import { Dock, type DockItem } from "@/components/flight/Dock";
import { PanelTabs } from "@/components/flight/PanelTabs";
import { useStore } from "@nanostores/react";
import { $missionItems, $vehicleMission, draftDiffersFromVehicle } from "@/stores/mission.store";

// Cesium touches the DOM, so every island is client-only (no SSR).
const Globe = dynamic(() => import("@/components/Globe"), { ssr: false });
const Aircraft = dynamic(() => import("@/components/flight/Aircraft"), { ssr: false });
const CommandsPanel = dynamic(() => import("@/components/flight/CommandsPanel"), { ssr: false });
const Hud = dynamic(() => import("@/components/flight/Hud"), { ssr: false });
const MapStatus = dynamic(() => import("@/components/flight/MapStatus"), { ssr: false });
const ViewControls = dynamic(() => import("@/components/flight/ViewControls"), { ssr: false });
const AirframeConfig = dynamic(() => import("@/components/flight/AirframeConfig"), { ssr: false });
const ParamEditor = dynamic(() => import("@/components/flight/ParamEditor"), { ssr: false });
const MissionLayer = dynamic(() => import("@/components/flight/MissionLayer"), { ssr: false });
const MissionPanel = dynamic(() => import("@/components/flight/MissionPanel"), { ssr: false });
const MissionView = dynamic(() => import("@/components/flight/MissionView"), { ssr: false });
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
const LinkEmptyState = dynamic(() => import("@/components/flight/LinkEmptyState"), { ssr: false });
const LogFeed = dynamic(() => import("@/components/flight/LogFeed").then((m) => m.LogFeed), { ssr: false });

const ICON = "h-4 w-4";

// Screen budget: the globe keeps everything but the edges. HUD strokes over it, the log top-left under the
// shell's bar, the dock on the right edge. The bar, alerts, banners and telemetry strip are the shell's (shell/Shell.tsx).
export default function FlightPage() {
	// A draft that differs from the vehicle's plan is flagged on the dock, visible with the panel closed.
	const planDiffers = draftDiffersFromVehicle(useStore($missionItems), useStore($vehicleMission));
	// One dock for both builds (lib/envs.ts). The cockpit flies the aircraft; the hosted view
	// (IS_VIEW) only watches: its Mission panel is the vehicle's plan and current step, read-only,
	// and the cockpitOnly panels (parameters, the crew and practice plan) are not in it at all.
	const all: (DockItem & { cockpitOnly?: true })[] = [
		{ key: "cmd", label: "Commands", icon: <Terminal className={ICON} />, panel: <ErrorBoundary name="Commands"><CommandsPanel /></ErrorBoundary> },
		{
			key: "mission", label: "Mission and geofence", icon: <Route className={ICON} />,
			notice: !IS_VIEW && planDiffers ? "the vehicle holds a different plan than your draft" : null,
			panel: IS_VIEW ? <ErrorBoundary name="Mission"><MissionView /></ErrorBoundary> : (
				<PanelTabs tabs={[
					{ key: "wp", label: "Waypoints", content: <ErrorBoundary name="Mission"><MissionPanel /></ErrorBoundary> },
					{ key: "fence", label: "Fence / rally", content: <ErrorBoundary name="Geofence"><GeoPanel /></ErrorBoundary> },
				]} />
			),
		},
		{
			key: "config", label: "Vehicle configuration", icon: <Sliders className={ICON} />, cockpitOnly: true,
			panel: (
				<PanelTabs tabs={[
					{ key: "params", label: "Parameters", content: <ErrorBoundary name="Parameters"><ParamEditor /></ErrorBoundary> },
					{ key: "airframe", label: "Airframe", content: <ErrorBoundary name="Airframe"><AirframeConfig /></ErrorBoundary> },
				]} />
			),
		},
		{ key: "ops", label: "Operations and practice", icon: <Users className={ICON} />, cockpitOnly: true, panel: <ErrorBoundary name="Operations"><OpsPanel /></ErrorBoundary> },
		{ key: "view", label: "View and overlays", icon: <Eye className={ICON} />, panel: <ErrorBoundary name="View controls"><ViewControls /></ErrorBoundary> },
	];
	const items: DockItem[] = all.filter((i) => !(IS_VIEW && i.cockpitOnly));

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
			{/* The cursor's plumb line to the ground. */}
			<CursorGround />
			{/* The typed-in diameter box a click on a ring's grabber opens. */}
			<RadiusEntry />

			{/* The HUD sits above the globe and below the chrome. */}
			<ErrorBoundary name="HUD"><Hud /></ErrorBoundary>

			{/* The autopilot's status lines, top-left under the wordmark. */}
			<ErrorBoundary name="Log feed"><LogFeed /></ErrorBoundary>

			{/* Only renders with nothing to fly: no ground station, or no vehicle. */}
			<ErrorBoundary name="LinkEmptyState"><LinkEmptyState /></ErrorBoundary>

			{/* Only renders when the map itself could not be fetched. */}
			<ErrorBoundary name="MapStatus"><MapStatus /></ErrorBoundary>
			{/* Only renders while the camera stands at a crew station. */}
			<ErrorBoundary name="EyeView"><EyeView /></ErrorBoundary>
			<ErrorBoundary name="FaultPalette"><FaultPalette /></ErrorBoundary>

			<Dock items={items} />
		</>
	);
}

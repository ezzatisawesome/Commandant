"use client";

import { useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import { ClipboardCheck, Terminal, Eye, Route, Sliders, Users } from "lucide-react";

import { ErrorBoundary } from "@/shell/ErrorBoundary";
import { IS_VIEW } from "@/shell/envs";
import { $dockOpen, Dock, type DockItem } from "@/shell/Dock";
import { $preflight, PREFLIGHT_PANEL, preflightDock } from "@/link/preflight.store";
import { PanelTabs } from "@/shell/PanelTabs";
import { useStore } from "@nanostores/react";
import { $missionItems, $vehicleMission, draftDiffersFromVehicle } from "@/mission/mission.store";

// Cesium touches the DOM, so every island is client-only (no SSR).
const Globe = dynamic(() => import("@/scene/Globe"), { ssr: false });
const Aircraft = dynamic(() => import("@/scene/Aircraft"), { ssr: false });
const PreflightPanel = dynamic(() => import("@/preflight/PreflightPanel"), { ssr: false });
const CommandsPanel = dynamic(() => import("@/commands/CommandsPanel"), { ssr: false });
const Hud = dynamic(() => import("@/scene/Hud"), { ssr: false });
const MapStatus = dynamic(() => import("@/scene/MapStatus"), { ssr: false });
const ViewControls = dynamic(() => import("@/scene/ViewControls"), { ssr: false });
const AirframeConfig = dynamic(() => import("@/params/AirframeConfig"), { ssr: false });
const ParamEditor = dynamic(() => import("@/params/ParamEditor"), { ssr: false });
const MissionLayer = dynamic(() => import("@/mission/MissionLayer"), { ssr: false });
const MissionPanel = dynamic(() => import("@/mission/MissionPanel"), { ssr: false });
const MissionView = dynamic(() => import("@/mission/MissionView"), { ssr: false });
const GeoLayer = dynamic(() => import("@/geo/GeoLayer"), { ssr: false });
const RadiusEntry = dynamic(() => import("@/mission/RadiusEntry"), { ssr: false });
const SituationLayer = dynamic(() => import("@/scene/SituationLayer"), { ssr: false });
const GeoPanel = dynamic(() => import("@/geo/GeoPanel"), { ssr: false });
const CursorGround = dynamic(() => import("@/scene/CursorGround"), { ssr: false });
const OpsLayer = dynamic(() => import("@/ops/OpsLayer"), { ssr: false });
const SkyLayer = dynamic(() => import("@/scene/SkyLayer"), { ssr: false });
const PhotorealLayer = dynamic(() => import("@/scene/PhotorealLayer"), { ssr: false });
const NavLights = dynamic(() => import("@/scene/NavLights"), { ssr: false });
const OpsPanel = dynamic(() => import("@/ops/OpsPanel"), { ssr: false });
const EyeView = dynamic(() => import("@/ops/EyeView"), { ssr: false });
const FaultPalette = dynamic(() => import("@/ops/FaultPalette"), { ssr: false });
const LinkEmptyState = dynamic(() => import("@/link/LinkEmptyState"), { ssr: false });
const LogFeed = dynamic(() => import("@/log/LogFeed").then((m) => m.LogFeed), { ssr: false });

const ICON = "h-4 w-4";

// Screen budget: the globe keeps everything but the edges. HUD strokes over it, the log top-left under the
// shell's bar, the dock on the right edge. The bar, alerts, banners and telemetry strip are the shell's (shell/Shell.tsx).
export default function FlightPage() {
	// A draft that differs from the vehicle's plan is flagged on the dock, visible with the panel closed.
	const planDiffers = draftDiffersFromVehicle(useStore($missionItems), useStore($vehicleMission));
	// The Preflight panel opens while gs says the vehicle is disarmed and folds away once it arms
	// (link/preflight.store.ts preflightDock); the strip's PRE-ARM chip opens it too.
	const armed = useStore($preflight)?.armed ?? null;
	const wasArmed = useRef<boolean | null>(null);
	useEffect(() => {
		if (IS_VIEW) return;
		$dockOpen.set(preflightDock(wasArmed.current, armed, $dockOpen.get()));
		wasArmed.current = armed;
	}, [armed]);
	// One dock for both builds (shell/envs.ts). The cockpit flies the aircraft; the hosted view
	// (IS_VIEW) only watches: its Mission panel is the vehicle's plan and current step, read-only,
	// and the cockpitOnly panels (parameters, the crew and practice plan) are not in it at all.
	const all: (DockItem & { cockpitOnly?: true })[] = [
		{ key: PREFLIGHT_PANEL, label: "Preflight", icon: <ClipboardCheck className={ICON} />, cockpitOnly: true,
			panel: <ErrorBoundary name="Preflight"><PreflightPanel /></ErrorBoundary> },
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

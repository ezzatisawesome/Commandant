"use client";

import { useStore } from "@nanostores/react";

import {
	$showTriad, $showHorizPlane, $showClearance, $showWind, $showSun, $cameraMode,
	$exaggerateSurfaces, SURFACE_EXAGGERATION, $showWingLoads, $showFence, $showPlan, $showPaths,
	$showClouds, $showPhotoreal, $photorealState,
} from "@/scene/viewControls.store";
import { CAMERA_MODES } from "@/scene/cameraRig";

// A row of words, like the log's kind filter: the picked or shown ones white, the rest dim.
const WORD = "rounded px-1.5 py-0.5";
const wordClass = (on: boolean) => `${WORD} ${on ? "bg-white/15 text-white" : "text-white/45 hover:text-white/80"}`;

// Scene-inspection toggles; state lives in viewControls.store so Aircraft can drive the Cesium entities.
export default function ViewControls() {
	const showTriad = useStore($showTriad);
	const showHorizPlane = useStore($showHorizPlane);
	const showClearance = useStore($showClearance);
	const showWind = useStore($showWind);
	const showSun = useStore($showSun);
	const showFence = useStore($showFence);
	// The camera mode is applied by Aircraft.tsx (scene/cameraDriver) so it outlives this panel (which closes on any press on the globe).
	const camera = useStore($cameraMode);
	const showPlan = useStore($showPlan);
	const showPaths = useStore($showPaths);
	const exaggerate = useStore($exaggerateSurfaces);
	const wingLoads = useStore($showWingLoads);
	const clouds = useStore($showClouds);
	const photoreal = useStore($showPhotoreal);
	const photorealState = useStore($photorealState);

	return (
		<div className="w-72 text-xs text-white">
			<div className="mb-2 text-[10px] uppercase tracking-wide text-white/50">View</div>
			<div className="flex flex-col gap-1.5">
				<div className="flex items-center gap-1" role="group" aria-label="Camera">
					<span className="w-12 text-white/50" title="C cycles them">Camera</span>
					{CAMERA_MODES.map((m) => (
						<button key={m.mode} type="button" aria-pressed={camera === m.mode} title={m.title}
							onClick={() => $cameraMode.set(m.mode)} className={wordClass(camera === m.mode)}>{m.label}</button>
					))}
				</div>
				<div className="flex items-center gap-1" role="group" aria-label="Draw">
					<span className="w-12 text-white/50">Draw</span>
					<button type="button" aria-pressed={showPlan} title="The mission: route, waypoints, loiter rings, approach (always while editing it)"
						onClick={() => $showPlan.set(!showPlan)} className={wordClass(showPlan)}>Plan</button>
					<button type="button" aria-pressed={showFence} title="The fence's walls and corners; the vehicle enforces it whether drawn or not"
						onClick={() => $showFence.set(!showFence)} className={wordClass(showFence)}>Fence</button>
					<button type="button" aria-pressed={showPaths} title="The flown track (cyan) and the setpoint path and point (orange); still recorded while hidden"
						onClick={() => $showPaths.set(!showPaths)} className={wordClass(showPaths)}>Paths</button>
				</div>
				<label className="flex items-center gap-2">
					<input type="checkbox" checked={exaggerate} onChange={(e) => $exaggerateSurfaces.set(e.target.checked)} />
					Exaggerate control surfaces (×{SURFACE_EXAGGERATION})
				</label>
				<label className="flex items-center gap-2">
					<input type="checkbox" checked={wingLoads} onChange={(e) => $showWingLoads.set(e.target.checked)} />
					Wing loads (live lift along the span)
				</label>
				<label className="flex items-center gap-2">
					<input type="checkbox" checked={showTriad} onChange={(e) => $showTriad.set(e.target.checked)} />
					Body axes (triad)
				</label>
				<label className="flex items-center gap-2">
					<input type="checkbox" checked={showHorizPlane} onChange={(e) => $showHorizPlane.set(e.target.checked)} />
					Horizontal plane (white)
				</label>

				<div className="mt-1 border-t border-white/10 pt-1 text-[10px] uppercase tracking-wide text-white/40">
					Scene
				</div>
				<label className="flex items-center gap-2" title="The sim's cloud, as someone outside would see it">
					<input type="checkbox" checked={clouds} onChange={(e) => $showClouds.set(e.target.checked)} />
					Clouds
				</label>
				<label className="flex items-center gap-2" title="Google's 3D buildings and trees in place of the terrain; needs internet">
					<input type="checkbox" checked={photoreal} onChange={(e) => $showPhotoreal.set(e.target.checked)} />
					Photorealistic 3D (Google)
					{photoreal && photorealState === "loading" ? <span className="text-white/40">loading…</span> : null}
					{photoreal && photorealState === "unavailable" ? <span className="text-amber-300">needs internet</span> : null}
				</label>

				{/* Situation overlays: opt-in, and drawn with shape or the vertical axis, not a new colour. */}
				<div className="mt-1 border-t border-white/10 pt-1 text-[10px] uppercase tracking-wide text-white/40">
					Situation
				</div>
				<label className="flex items-center gap-2" title="Vertical line to the terrain below, coloured by clearance">
					<input type="checkbox" checked={showClearance} onChange={(e) => $showClearance.set(e.target.checked)} />
					Terrain clearance
				</label>
				<label className="flex items-center gap-2" title="Arrow pointing the way the wind blows, scaled by speed">
					<input type="checkbox" checked={showWind} onChange={(e) => $showWind.set(e.target.checked)} />
					Wind vector
				</label>
				<label className="flex items-center gap-2" title="Ray toward the sun; hidden at night">
					<input type="checkbox" checked={showSun} onChange={(e) => $showSun.set(e.target.checked)} />
					Sun vector
				</label>
			</div>
		</div>
	);
}

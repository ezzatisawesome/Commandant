"use client";

import { useStore } from "@nanostores/react";

import {
	$showTriad, $showHorizPlane, $showClearance, $showWind, $showSun, $followAircraft,
	$exaggerateSurfaces, SURFACE_EXAGGERATION, $showWingLoads, $showFence,
	$showClouds, $showPhotoreal, $photorealState,
} from "@/stores/viewControls.store";
import { $aircraftEntityStore } from "@/stores/aircraft.store";

// Scene-inspection controls (right rail, under the Telemetry panel). Toggles the
// debug overlays; state lives in viewControls.store so the Aircraft component can
// drive the Cesium entities.
export default function ViewControls() {
	const showTriad = useStore($showTriad);
	const showHorizPlane = useStore($showHorizPlane);
	const showClearance = useStore($showClearance);
	const showWind = useStore($showWind);
	const showSun = useStore($showSun);
	const showFence = useStore($showFence);
	// Follow (chase camera): a toggle on $followAircraft, applied by Aircraft.tsx
	// so it outlives this panel (which closes on any press on the globe).
	const entity = useStore($aircraftEntityStore);
	const follow = useStore($followAircraft);
	const exaggerate = useStore($exaggerateSurfaces);
	const wingLoads = useStore($showWingLoads);
	const clouds = useStore($showClouds);
	const photoreal = useStore($showPhotoreal);
	const photorealState = useStore($photorealState);

	return (
		<div className="w-64 text-xs text-white">
			<div className="mb-2 text-[10px] uppercase tracking-wide text-white/50">View</div>
			<div className="flex flex-col gap-1.5">
				<label className="flex items-center gap-2">
					<input
						type="checkbox"
						checked={follow}
						disabled={!entity}
						onChange={(e) => $followAircraft.set(e.target.checked)}
					/>
					Follow aircraft (chase cam)
				</label>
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

				{/* Situation overlays. Each is opt-in because the globe has a finite
				    budget of attention, and each uses shape or the vertical axis
				    rather than a new colour — cyan/orange/white/yellow/green/red are
				    already spoken for by the track, plan and fence. */}
				<div className="mt-1 border-t border-white/10 pt-1 text-[10px] uppercase tracking-wide text-white/40">
					Situation
				</div>
				<label className="flex items-center gap-2" title="Vertical line to the terrain below, coloured by clearance">
					<input type="checkbox" checked={showClearance} onChange={(e) => $showClearance.set(e.target.checked)} />
					Terrain clearance
				</label>
				<label className="flex items-center gap-2" title="The fence's walls and corners; the vehicle enforces it whether drawn or not">
					<input type="checkbox" checked={showFence} onChange={(e) => $showFence.set(e.target.checked)} />
					Geofence boundaries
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

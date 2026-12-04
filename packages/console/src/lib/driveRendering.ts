// Requests a Cesium frame when data changes: with requestRenderMode Cesium cannot see a CallbackProperty change, and every moving thing here is one.

import type { Viewer } from "cesium";

import {
	$aircraftStore, $trailTail, $targetTail,
} from "@/stores/aircraft.store";
import { $missionItems, $missionCurrent, $missionReached } from "@/stores/mission.store";
import { $fenceItems, $rallyItems } from "@/stores/geo.store";
import { $derived } from "@/stores/derived.store";
import {
	$showTriad, $showHorizPlane, $showClearance, $showWind, $showSun,
} from "@/stores/viewControls.store";
import { easeUntilMs } from "@/lib/poseEase";

/** Ceiling on requested fps, so a burst of store changes is not a burst of renders. It was 15, MEASURED to cut main-thread script time
 *  by 31% (CPU throttled 4x beside SITL), but the aircraft visibly stepped (12 Hz in practice). 60 with the pose eased is smooth. */
const MAX_FPS = 60;
const MIN_INTERVAL_MS = 1000 / MAX_FPS;

/** Subscribe to everything the scene draws; request at most one frame per animation frame, never faster than MAX_FPS. Returns an unsubscribe. */
export function driveRendering(viewer: Viewer): () => void {
	let queued = false;
	let lastAt = 0;
	let disposed = false;

	const request = () => {
		if (disposed || queued) return;
		queued = true;
		const fire = () => {
			queued = false;
			if (disposed || viewer.isDestroyed()) return;
			const now = performance.now();
			if (now - lastAt < MIN_INTERVAL_MS) return;   // over budget; the next change will ask again
			lastAt = now;
			viewer.scene.requestRender();
		};
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(fire);
		else setTimeout(fire, 0);
	};

	// While the pose is easing, draw every animation frame (within the cap). 0.9: rAF jitters around 1/60 s and an early frame must not be skipped.
	let easing = false;
	let moved = false;      // this run of the loop drew an eased (in-between) pose
	const ease = () => {
		if (disposed || viewer.isDestroyed()) { easing = false; return; }
		const now = performance.now();
		const landed = now >= easeUntilMs();
		if ((landed && moved) || (!landed && now - lastAt >= 0.9 * MIN_INTERVAL_MS)) {
			lastAt = now;
			viewer.scene.requestRender();
		}
		if (landed) { easing = false; return; }
		moved = true;
		requestAnimationFrame(ease);
	};
	const onAircraft = () => {
		request();
		if (easing || typeof requestAnimationFrame !== "function") return;
		easing = true;
		moved = false;
		requestAnimationFrame(ease);
	};

	// `listen`, not `subscribe`: subscribe fires on attach, which would request a render per store just for mounting.
	const unsubscribers = [
		$aircraftStore.listen(onAircraft),
		$trailTail.listen(request),
		$targetTail.listen(request),
		$missionItems.listen(request),
		$missionCurrent.listen(request),
		$missionReached.listen(request),
		$fenceItems.listen(request),
		$rallyItems.listen(request),
		$showTriad.listen(request),
		$showHorizPlane.listen(request),
		$showClearance.listen(request),
		$showWind.listen(request),
		$showSun.listen(request),
		$derived.listen(request),
	];

	// One render now so the scene is not blank until the first frame arrives.
	request();

	return () => {
		disposed = true;
		unsubscribers.forEach((u) => u());
	};
}

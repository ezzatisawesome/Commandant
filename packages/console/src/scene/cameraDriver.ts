// Applies the camera mode ($cameraMode) to the globe: Follow is Cesium's trackedEntity; Tail, Pilot and Top move the camera
// before each frame from the eased pose the model is drawn at (scene/poseEase), with the geometry in scene/cameraRig.
// A drag in a moved mode hands the camera back (mode Free, said in the log) rather than fighting the hand; the wheel sets
// Tail's distance and Top's height. `C` cycles the modes. Without a position nothing moves: the camera stays where it is.

import { Cartesian3, Matrix3, Matrix4, Transforms, type Entity, type Viewer } from "cesium";

import { $cameraMode, $chaseBackM, $topUpM } from "@/scene/viewControls.store";
import {
	CAMERA_MODES, CHASE_MAX_M, CHASE_MIN_M, HEADING_SMOOTH_S, TOP_MAX_M, TOP_MIN_M,
	driven, nextMode, pilotView, smoothAngle, tailView, topView, turn, wheelRange, type Vec3, type View,
} from "@/scene/cameraRig";
import { easedPose } from "@/scene/poseEase";
import { pushStatus } from "@/log/log.store";

/** A press that moves farther than this is a drag, px. */
const DRAG_PX = 6;

const typing = (t: EventTarget | null) => {
	const el = t as HTMLElement | null;
	return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
};

export function driveCamera(viewer: Viewer, model: Entity): () => void {
	const scene = viewer.scene;
	const camera = viewer.camera;
	const canvas = scene.canvas;

	// Tail's smoothed heading (rad) and its rate; null re-seeds from the pose.
	let heading: number | null = null;
	let headingRate = 0;
	let lastMs = 0;

	const apply = (mode: (typeof CAMERA_MODES)[number]["mode"]) => {
		if (viewer.isDestroyed()) return;
		if (mode === "follow") viewer.trackedEntity = model;
		else if (viewer.trackedEntity === model) viewer.trackedEntity = undefined;
		if (driven(mode)) camera.lookAtTransform(Matrix4.IDENTITY);
		heading = null;
		scene.requestRender();
	};
	const unsubMode = $cameraMode.subscribe(apply);

	const frame = new Matrix4();
	const rot = new Matrix3();
	const toWorld = (v: Vec3, out: Cartesian3) => Matrix3.multiplyByVector(rot, new Cartesian3(v[0], v[1], v[2]), out);
	const eyeW = new Cartesian3();
	const dirW = new Cartesian3();
	const upW = new Cartesian3();

	const place = () => {
		const mode = $cameraMode.get();
		if (!driven(mode)) return;
		const p = easedPose();
		if (!p) return;
		const now = performance.now();
		const dt = Math.min(0.1, Math.max(0, (now - lastMs) / 1000));
		lastMs = now;
		let view: View;
		if (mode === "tail") {
			if (heading === null) { heading = p.yaw; headingRate = 0; }
			else [heading, headingRate] = smoothAngle(heading, headingRate, p.yaw, HEADING_SMOOTH_S, dt);
			view = tailView(heading, $chaseBackM.get());
			// Still settling onto a heading that has stopped changing: keep drawing until it lands.
			if (Math.abs(turn(heading, p.yaw)) > 1e-3) scene.requestRender();
		} else if (mode === "pilot") view = pilotView(p.roll, p.pitch, p.yaw);
		else view = topView($topUpM.get());
		const at = Cartesian3.fromDegrees(p.lon, p.lat, p.alt);
		Transforms.eastNorthUpToFixedFrame(at, undefined, frame);
		Matrix4.getMatrix3(frame, rot);
		toWorld(view.eye, eyeW);
		Cartesian3.add(at, eyeW, eyeW);
		camera.setView({
			destination: eyeW,
			orientation: { direction: toWorld(view.dir, dirW), up: toWorld(view.up, upW) },
		});
	};
	const stopPlace = scene.preUpdate.addEventListener(place);

	// A drag hands the camera back. Window capture: Cesium stops propagation on the canvas. A handle drag (mission, fence) turns
	// the globe's inputs off first, so it is not taken for one.
	let down: { x: number; y: number } | null = null;
	const onDown = (e: PointerEvent) => { down = e.target === canvas ? { x: e.clientX, y: e.clientY } : null; };
	const onMove = (e: PointerEvent) => {
		if (!down || e.buttons === 0) { down = null; return; }
		if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < DRAG_PX) return;
		down = null;
		const mode = $cameraMode.get();
		if (!driven(mode) || !scene.screenSpaceCameraController.enableInputs) return;
		const label = CAMERA_MODES.find((m) => m.mode === mode)?.label ?? mode;
		$cameraMode.set("free");
		pushStatus(6, `camera: Free (you moved it; it was ${label}; C or View to track again)`);
	};
	const onUp = () => { down = null; };
	const onWheel = (e: WheelEvent) => {
		if (e.target !== canvas) return;
		const mode = $cameraMode.get();
		if (mode === "tail") $chaseBackM.set(wheelRange($chaseBackM.get(), e.deltaY, CHASE_MIN_M, CHASE_MAX_M));
		else if (mode === "top") $topUpM.set(wheelRange($topUpM.get(), e.deltaY, TOP_MIN_M, TOP_MAX_M));
		else return;
		scene.requestRender();
	};
	const onKey = (e: KeyboardEvent) => {
		if ((e.key !== "c" && e.key !== "C") || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
		$cameraMode.set(nextMode($cameraMode.get()));
	};
	window.addEventListener("pointerdown", onDown, true);
	window.addEventListener("pointermove", onMove, true);
	window.addEventListener("pointerup", onUp, true);
	window.addEventListener("wheel", onWheel, true);
	window.addEventListener("keydown", onKey);

	return () => {
		unsubMode();
		stopPlace();
		window.removeEventListener("pointerdown", onDown, true);
		window.removeEventListener("pointermove", onMove, true);
		window.removeEventListener("pointerup", onUp, true);
		window.removeEventListener("wheel", onWheel, true);
		window.removeEventListener("keydown", onKey);
		if (!viewer.isDestroyed() && viewer.trackedEntity === model) viewer.trackedEntity = undefined;
	};
}

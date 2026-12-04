// Camera feel on a touch screen, as data: Cesium's controller is tuned for a mouse, and a map user expects glide, a reachable zoom floor and a pinch that zooms at its midpoint.

export interface TouchCameraSettings {
	/** How long a released rotate/pan/zoom keeps coasting, 0..1 (Cesium: 0.9 / 0.9 / 0.8). A glide makes a thumb sweep worth more than its ~250 px. */
	inertiaSpin: number;
	inertiaTranslate: number;
	inertiaZoom: number;
	/** Closest the camera may come to its target, m: close enough to read a wing, far enough that the near plane does not clip it. */
	minimumZoomDistance: number;
	/** Keep the camera above the terrain: inside a hill is bewildering with a thumb. */
	enableCollisionDetection: boolean;
	/** Free-look. Off: Cesium binds it to the same two-finger gesture as tilt, so the two fight. */
	enableLook: boolean;
	/** Two-finger tilt and twist. Both are map gestures and both stay. */
	enableTilt: boolean;
	enableRotate: boolean;
	enableTranslate: boolean;
	enableZoom: boolean;
}

export const TOUCH_CAMERA: TouchCameraSettings = {
	inertiaSpin: 0.95,
	inertiaTranslate: 0.95,
	inertiaZoom: 0.9,
	minimumZoomDistance: 2,
	enableCollisionDetection: true,
	enableLook: false,
	enableTilt: true,
	enableRotate: true,
	enableTranslate: true,
	enableZoom: true,
};

/** The parts of a Cesium viewer this touches, so it can be driven by a double. */
export interface CameraTarget {
	scene: {
		screenSpaceCameraController: {
			inertiaSpin: number;
			inertiaTranslate: number;
			inertiaZoom: number;
			minimumZoomDistance: number;
			enableCollisionDetection: boolean;
			enableLook: boolean;
			enableTilt: boolean;
			enableRotate: boolean;
			enableTranslate: boolean;
			enableZoom: boolean;
		};
	};
}

/** Apply the settings. Returns the target, for chaining in tests. */
export function applyTouchCamera<T extends CameraTarget>(
	viewer: T, s: TouchCameraSettings = TOUCH_CAMERA,
): T {
	const c = viewer.scene.screenSpaceCameraController;
	c.inertiaSpin = s.inertiaSpin;
	c.inertiaTranslate = s.inertiaTranslate;
	c.inertiaZoom = s.inertiaZoom;
	c.minimumZoomDistance = s.minimumZoomDistance;
	c.enableCollisionDetection = s.enableCollisionDetection;
	c.enableLook = s.enableLook;
	c.enableTilt = s.enableTilt;
	c.enableRotate = s.enableRotate;
	c.enableTranslate = s.enableTranslate;
	c.enableZoom = s.enableZoom;
	return viewer;
}

/** Is the primary pointer a finger? Asked of the device's capability, not its width. SSR and jsdom have no matchMedia and answer "mouse". */
export function isTouchPrimary(): boolean {
	if (typeof window === "undefined" || !window.matchMedia) return false;
	return window.matchMedia("(pointer: coarse)").matches;
}

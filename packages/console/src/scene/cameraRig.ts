// Camera modes' geometry, in the aircraft's local east-north-up frame (metres). Pure math: Aircraft.tsx carries the
// results to the globe each frame, from the same eased pose the model is drawn at (scene/poseEase), so nothing here filters
// the pose a second time. Only the Tail camera's heading is smoothed, because it swings the whole view.

export type CameraMode = "free" | "follow" | "tail" | "pilot" | "top";

/** In the order the View panel shows them and `C` cycles them. */
export const CAMERA_MODES: readonly { mode: CameraMode; label: string; title: string }[] = [
	{ mode: "free", label: "Free", title: "Your camera: nothing is tracked" },
	{ mode: "follow", label: "Follow", title: "Centred on the aircraft; drag to orbit it" },
	{ mode: "tail", label: "Tail", title: "Behind and above the tail, along the heading; wheel sets the distance" },
	{ mode: "pilot", label: "Pilot", title: "From the nose, with the aircraft's attitude" },
	{ mode: "top", label: "Top", title: "Straight down, north up; wheel sets the height" },
];

export const isCameraMode = (v: unknown): v is CameraMode =>
	typeof v === "string" && CAMERA_MODES.some((m) => m.mode === v);

/** The mode after `m` in the cycle. */
export function nextMode(m: CameraMode): CameraMode {
	const i = CAMERA_MODES.findIndex((x) => x.mode === m);
	return CAMERA_MODES[(i + 1) % CAMERA_MODES.length].mode;
}

/** Modes whose camera this console moves every frame (a drag in one hands the camera back: see Aircraft.tsx). */
export const driven = (m: CameraMode) => m === "tail" || m === "pilot" || m === "top";

/** Tail: distance behind and height above, m. 25 m back puts the 6 m span across about a quarter of a 60 degree view. */
export const CHASE_BACK_M = 25;
export const CHASE_UP_RATIO = 6 / 25;
export const CHASE_MIN_M = 8;
export const CHASE_MAX_M = 400;
/** Top: height above the aircraft, m. */
export const TOP_UP_M = 150;
export const TOP_MIN_M = 20;
export const TOP_MAX_M = 3000;
/** Pilot: the eye ahead of the model's origin and above it, m (the nose of a ~2 m fuselage). */
export const PILOT_FWD_M = 1.2;
export const PILOT_UP_M = 0.25;
/** Tail heading's smoothing time, s: a 10 Hz heading wobble is gone, a turn is followed within about a second. */
export const HEADING_SMOOTH_S = 0.35;

export type Vec3 = [number, number, number];

export interface View {
	/** Eye, ENU metres from the aircraft. */
	eye: Vec3;
	/** Unit look direction and up, ENU. */
	dir: Vec3;
	up: Vec3;
}

const norm = (v: Vec3): Vec3 => {
	const l = Math.hypot(v[0], v[1], v[2]) || 1;
	return [v[0] / l, v[1] / l, v[2] / l];
};

/** Shortest signed turn from a to b, rad. */
export const turn = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

/** Tail: behind the heading (yaw, rad clockwise from north) by `back`, up by back x CHASE_UP_RATIO, looking at the aircraft, horizon level. */
export function tailView(yaw: number, back: number): View {
	const up = back * CHASE_UP_RATIO;
	const eye: Vec3 = [-back * Math.sin(yaw), -back * Math.cos(yaw), up];
	const dir = norm([-eye[0], -eye[1], -eye[2]]);
	// Up orthogonal to the look and in the vertical plane through it: no roll.
	const h = Math.hypot(dir[0], dir[1]);
	const upv: Vec3 = h > 1e-9 ? [-dir[2] * dir[0] / h, -dir[2] * dir[1] / h, h] : [0, 1, 0];
	return { eye, dir, up: upv };
}

/** Body axes in ENU for an attitude (rad; yaw clockwise from north, pitch nose-up, roll right-wing-down), aerospace 3-2-1. */
export function bodyAxes(roll: number, pitch: number, yaw: number): { fwd: Vec3; right: Vec3; up: Vec3 } {
	const [cf, sf, ct, st, cp, sp] = [Math.cos(roll), Math.sin(roll), Math.cos(pitch), Math.sin(pitch), Math.cos(yaw), Math.sin(yaw)];
	// NED columns of the body-to-NED rotation, then NED -> ENU as (e, n, u) = (y, x, -z).
	const xN = [ct * cp, ct * sp, -st];
	const yN = [sf * st * cp - cf * sp, sf * st * sp + cf * cp, sf * ct];
	const zN = [cf * st * cp + sf * sp, cf * st * sp - sf * cp, cf * ct];
	const enu = (v: number[]): Vec3 => [v[1], v[0], -v[2]];
	const down = enu(zN);
	return { fwd: enu(xN), right: enu(yN), up: [-down[0], -down[1], -down[2]] };
}

/** Pilot: at the nose, looking along the body's forward axis with its up, so the view banks and pitches with the aircraft. */
export function pilotView(roll: number, pitch: number, yaw: number): View {
	const b = bodyAxes(roll, pitch, yaw);
	const eye: Vec3 = [
		b.fwd[0] * PILOT_FWD_M + b.up[0] * PILOT_UP_M,
		b.fwd[1] * PILOT_FWD_M + b.up[1] * PILOT_UP_M,
		b.fwd[2] * PILOT_FWD_M + b.up[2] * PILOT_UP_M,
	];
	return { eye, dir: b.fwd, up: b.up };
}

/** Top: straight down from `height`, north up. */
export function topView(height: number): View {
	return { eye: [0, 0, height], dir: [0, 0, -1], up: [0, 1, 0] };
}

/** Critically damped spring toward `target` (the Game Programming Gems 4 form, stable at any dt). Returns [value, velocity]. */
export function smoothDamp(value: number, velocity: number, target: number, smoothS: number, dt: number): [number, number] {
	const omega = 2 / Math.max(smoothS, 1e-4);
	const x = omega * dt;
	const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
	const change = value - target;
	const temp = (velocity + omega * change) * dt;
	const v = (velocity - omega * temp) * exp;
	return [target + (change + temp) * exp, v];
}

/** The same spring for an angle (rad), turning the short way round. */
export function smoothAngle(value: number, velocity: number, target: number, smoothS: number, dt: number): [number, number] {
	const [v, vel] = smoothDamp(value, velocity, value + turn(value, target), smoothS, dt);
	return [Math.atan2(Math.sin(v), Math.cos(v)), vel];
}

/** One wheel notch's new range (m): out on a positive deltaY, clamped. */
export function wheelRange(range: number, deltaY: number, min: number, max: number): number {
	const f = deltaY > 0 ? 1.15 : deltaY < 0 ? 1 / 1.15 : 1;
	return Math.min(max, Math.max(min, range * f));
}

// The model's moving parts: control surfaces, propellers, lift and tail bars. What moves and by how much is the model's to say (its glTF
// extras, stores/modelMeta). Above BLUR_RPM blades strobe (cruise ~2200 rpm is ~900 deg between 15 Hz frames), so a disc is drawn.

import { Cartesian3, CallbackProperty, HeadingPitchRoll, NodeTransformationProperty, Quaternion, Transforms } from "cesium";

import { loadFactor, tailForceN, type TailSurfaceSpec } from "@/scene/wingLoads";
import type { TelemetryFrame } from "@/types/app";

export interface SurfaceSpec {
	node: string;
	channel: "aileron" | "elevator" | "rudder";
	axis: [number, number, number];
	/** Degrees about `axis` per percent of the channel (-100..100). */
	deg_per_pct: number;
}

export interface PropellerSpec {
	node: string;
	/** The translucent swept-disc node shown instead of the blades at speed. */
	disc?: string;
	axis: [number, number, number];
	blades: number;
}

/** Above this the blades would strobe at 15 Hz: draw the blur disc instead. */
export const BLUR_RPM = 200;

export interface LiftBarSpec {
	node: string;
	/** Lift per metre of span at this station at 1 g, N/m. */
	lift_N_per_m_1g: number;
}

export interface TailBarSpec {
	node: string;
	surface: string;
	/** This station's share of its surface's force per metre of span, 1/m. */
	share_per_m: number;
}

export interface ModelAnimation {
	surfaces: SurfaceSpec[];
	propellers: PropellerSpec[];
	liftBars?: LiftBarSpec[];
	/** A bar's height per (N/m of lift), m. */
	liftBarMetresPerNPerM?: number;
	tailSurfaces?: TailSurfaceSpec[];
	tailBars?: TailBarSpec[];
}

/** What drives the animation: the live frame, the render clock and the viewer's display choices. */
export interface AnimationInputs {
	frame: () => TelemetryFrame | null;
	/** Count of DRAWN frames: per-frame state advances once per drawn frame. */
	frameNumber: () => number;
	nowMs?: () => number;
	/** Multiplier on surface deflections (the View panel's exaggeration). */
	surfaceGain?: () => number;
	/** Whether the lift bars are shown. */
	showLiftBars?: () => boolean;
	/** A measured angle per surface, deg (the Setup page, from the airframe's [[controls.surface]] kinematics),
	 *  instead of the frame's percentage. Positive is the direction the model's own extras call positive; null
	 *  holds the surface neutral. */
	surfaceDeg?: (s: SurfaceSpec) => number | null;
}

const DEG = Math.PI / 180;

// Reconciles the glTF's authoring axes with Cesium's body frame (heading, pitch, roll in deg).
const MODEL_CORRECTION = Quaternion.fromHeadingPitchRoll(HeadingPitchRoll.fromDegrees(0, 90, 180));

/** The body frame at a position for an attitude (rad). This source has pitch and roll about swapped axes for our
 *  frame, so they go into the swapped HPR slots. The model, the triad and the horizon plane share this builder. */
export function flightQuat(position: Cartesian3, f: { yaw?: number; pitch?: number; roll?: number }): Quaternion {
	const hpr = new HeadingPitchRoll(f.yaw ?? 0, -(f.roll ?? 0), f.pitch ?? 0);
	return Transforms.headingPitchRollQuaternion(position, hpr);
}

/** The model's orientation for an attitude: the body frame with the glTF's axes corrected. */
export function modelOrientation(position: Cartesian3, f: { yaw?: number; pitch?: number; roll?: number }): Quaternion {
	return Quaternion.multiply(flightQuat(position, f), MODEL_CORRECTION, new Quaternion());
}

/** A surface's deflection now, rad about its axis; neutral when the frame does not carry its channel. */
export function surfaceAngleRad(s: SurfaceSpec, frame: TelemetryFrame | null): number {
	const pct = frame?.[s.channel];
	if (typeof pct !== "number" || !Number.isFinite(pct)) return 0;
	return Math.max(-100, Math.min(100, pct)) * s.deg_per_pct * DEG;
}

/** How far a propeller turns per drawn frame: still when disarmed, at zero throttle or stale; otherwise 35 % to 90 % of half the blade spacing, so it reads as forward rotation. */
export function propellerStepRad(frame: TelemetryFrame | null, blades: number): number {
	const thr = frame?.throttle;
	if (!frame?.connected || !frame.armed || typeof thr !== "number" || !(thr > 0.5)) return 0;
	const halfSpacing = Math.PI / Math.max(1, blades);
	return halfSpacing * (0.35 + 0.55 * Math.min(1, thr / 100));
}

/** The propeller's real speed now, rpm; null when the feed carries none, 0 on a stale link. */
export function propellerRpm(frame: TelemetryFrame | null): number | null {
	const rpm = frame?.motorRpm;
	if (typeof rpm !== "number" || !Number.isFinite(rpm)) return null;
	return frame?.connected ? Math.max(0, rpm) : 0;
}

const ONE = new Cartesian3(1, 1, 1);
// Hiding a node is a uniform zero scale: a zero in one axis only is singular and Cesium throws ("matrix is not invertible"), stopping all rendering.
const ZERO = new Cartesian3(0, 0, 0);
/** Below this a lift bar is hidden (uniform zero), never flattened to 0 in z. */
const LIFT_BAR_MIN_M = 1e-3;

/** A bar's height now, m: zero without a live load factor. */
export function liftBarHeightM(bar: LiftBarSpec, metresPerNPerM: number, frame: TelemetryFrame | null): number {
	const n = loadFactor(frame);
	return n === null ? 0 : Math.max(0, bar.lift_N_per_m_1g * n * metresPerNPerM);
}

/** A tail bar's length now, m, signed along its surface's axis: zero without the inputs its force needs. */
export function tailBarLengthM(bar: TailBarSpec, surface: TailSurfaceSpec | undefined,
	metresPerNPerM: number, frame: TelemetryFrame | null): number {
	const F = surface ? tailForceN(surface, frame) : null;
	return F === null ? 0 : F * bar.share_per_m * metresPerNPerM;
}

/** Cesium nodeTransformations for a model entity (see AnimationInputs). */
export function nodeTransformations(anim: ModelAnimation, inputs: AnimationInputs): Record<string, NodeTransformationProperty> {
	const { frame, frameNumber } = inputs;
	const nowMs = inputs.nowMs ?? (() => performance.now());
	const surfaceGain = inputs.surfaceGain ?? (() => 1);
	const showLiftBars = inputs.showLiftBars ?? (() => true);
	const out: Record<string, NodeTransformationProperty> = {};
	for (const s of anim.surfaces ?? []) {
		const axis = Cartesian3.normalize(Cartesian3.fromArray(s.axis), new Cartesian3());
		const angle = inputs.surfaceDeg
			? () => (inputs.surfaceDeg!(s) ?? 0) * Math.sign(s.deg_per_pct) * DEG
			: () => surfaceAngleRad(s, frame()) * surfaceGain();
		out[s.node] = new NodeTransformationProperty({
			rotation: new CallbackProperty(
				(_t, result) => Quaternion.fromAxisAngle(axis, angle(),
					(result as Quaternion | undefined) ?? new Quaternion()),
				false,
			),
		});
	}
	for (const p of anim.propellers ?? []) {
		const axis = Cartesian3.normalize(Cartesian3.fromArray(p.axis), new Cartesian3());
		// One state per propeller, advanced once per drawn frame by whichever callback Cesium reads first.
		const s = { angle: 0, at: -1, atMs: 0, blurred: false };
		const advance = () => {
			const n = frameNumber();
			if (n === s.at) return;
			const now = nowMs();
			const f = frame();
			const rpm = propellerRpm(f);
			if (s.at >= 0) {
				const step = rpm === null
					? propellerStepRad(f, p.blades) * Math.min(n - s.at, 2)
					: (rpm / 60) * 2 * Math.PI * Math.min(0.25, (now - s.atMs) / 1000);
				s.angle = (s.angle + step) % (2 * Math.PI);
			}
			s.blurred = rpm !== null && rpm >= BLUR_RPM && !!p.disc;
			s.at = n;
			s.atMs = now;
		};
		out[p.node] = new NodeTransformationProperty({
			rotation: new CallbackProperty((_t, result) => {
				advance();
				return Quaternion.fromAxisAngle(axis, s.angle, (result as Quaternion | undefined) ?? new Quaternion());
			}, false),
			scale: new CallbackProperty((_t, result) => {
				advance();
				return Cartesian3.clone(s.blurred ? ZERO : ONE, (result as Cartesian3 | undefined) ?? new Cartesian3());
			}, false),
		});
		if (p.disc) {
			out[p.disc] = new NodeTransformationProperty({
				scale: new CallbackProperty((_t, result) => {
					advance();
					return Cartesian3.clone(s.blurred ? ONE : ZERO, (result as Cartesian3 | undefined) ?? new Cartesian3());
				}, false),
			});
		}
	}
	const k = anim.liftBarMetresPerNPerM ?? 0;
	for (const bar of anim.liftBars ?? []) {
		out[bar.node] = new NodeTransformationProperty({
			scale: new CallbackProperty((_t, result) => {
				const h = showLiftBars() ? liftBarHeightM(bar, k, frame()) : 0;
				const out = (result as Cartesian3 | undefined) ?? new Cartesian3();
				return h < LIFT_BAR_MIN_M ? Cartesian3.clone(ZERO, out) : Cartesian3.fromElements(1, 1, h, out);
			}, false),
		});
	}
	const tailSurfaces = new Map((anim.tailSurfaces ?? []).map((s) => [s.surface, s]));
	for (const bar of anim.tailBars ?? []) {
		const surface = tailSurfaces.get(bar.surface);
		const sideways = surface?.axis[1] === 1;
		out[bar.node] = new NodeTransformationProperty({
			scale: new CallbackProperty((_t, result) => {
				const h = showLiftBars() ? tailBarLengthM(bar, surface, k, frame()) : 0;
				const out = (result as Cartesian3 | undefined) ?? new Cartesian3();
				// A negative length is the bar reflected through its root: invertible, so Cesium draws it pointing the other way.
				if (Math.abs(h) < LIFT_BAR_MIN_M) return Cartesian3.clone(ZERO, out);
				return sideways ? Cartesian3.fromElements(1, h, 1, out) : Cartesian3.fromElements(1, 1, h, out);
			}, false),
		});
	}
	return out;
}

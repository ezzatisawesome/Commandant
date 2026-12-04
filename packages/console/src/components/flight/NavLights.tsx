"use client";

import { useEffect } from "react";
import { useStore } from "@nanostores/react";
import {
	CallbackPositionProperty, CallbackProperty, Cartesian3, Color, Matrix3, Matrix4, NearFarScalar, type Entity,
} from "cesium";

import { $viewerStore } from "@/stores/cesium.store";
import { $aircraftEntityStore, $aircraftStore } from "@/stores/aircraft.store";
import { NAV_LIGHTS, STROBES, navLightAlpha, strobeOn } from "@/lib/navLights";

// The nav lights and strobes on the aircraft (lib/navLights). They ride on the
// model entity's own pose, so they stay on the wingtips through every bank and
// ease. Their world positions are worked out once per drawn frame, from one
// model matrix, and read by the points from there; they ask for no frames.
// Lit, not dimmed at night like the overlays: they are the light.

/** Cesium turns a glTF's Y-up, Z-forward axes into its own Z-up, X-forward
 *  ones before the entity's pose (its Axis.Y_UP_TO_Z_UP then Z_UP_TO_X_UP,
 *  which it does not export); the model frame of NAV_LIGHTS is the glTF's. */
const GLTF_TO_CESIUM = Matrix4.fromRotation(
	Matrix3.multiply(Matrix3.fromRotationX(Math.PI / 2), Matrix3.fromRotationY(Math.PI / 2), new Matrix3()));

const COLORS = { red: new Color(1, 0.16, 0.12), green: new Color(0.2, 1, 0.45), white: new Color(1, 1, 1) };
/** Big enough to read from the field, small enough to look like a lamp. */
const SIZE = 6;
const SCALE = new NearFarScalar(30, 1.5, 3000, 0.7);

export default function NavLights() {
	const viewer = useStore($viewerStore);
	const aircraft = useStore($aircraftEntityStore);

	useEffect(() => {
		if (!viewer || !aircraft) return;
		const scene = viewer.scene;
		const points = [...NAV_LIGHTS.map((l) => l.at), ...STROBES];
		const local = points.map(([x, y, z]) => new Cartesian3(x, y, z));
		const world = points.map(() => new Cartesian3());
		const model = new Matrix4();
		let placed = false, alpha = 0, lit = false;

		// Once per drawn frame: where the lights are, how strong, and the strobe.
		const place = () => {
			alpha = navLightAlpha($aircraftStore.get()?.daylight);
			lit = strobeOn(performance.now() / 1000);
			if (alpha === 0) return;
			const m = aircraft.computeModelMatrix(viewer.clock.currentTime, model);
			placed = !!m;
			if (!m) return;
			Matrix4.multiplyTransformation(m, GLTF_TO_CESIUM, m);
			for (let i = 0; i < local.length; i++) Matrix4.multiplyByPoint(m, local[i], world[i]);
		};
		const stopPlace = scene.preRender.addEventListener(place);

		const add = (i: number, base: Color, strobe: boolean): Entity => {
			const color = new Color();
			return viewer.entities.add({
				position: new CallbackPositionProperty(() => (placed && alpha > 0 ? world[i] : undefined), false),
				point: {
					pixelSize: SIZE,
					scaleByDistance: SCALE,
					color: new CallbackProperty(() => Color.fromAlpha(base, strobe && !lit ? 0 : alpha, color), false),
				},
			});
		};
		const entities = [
			...NAV_LIGHTS.map((l, i) => add(i, COLORS[l.color], false)),
			...STROBES.map((_, j) => add(NAV_LIGHTS.length + j, COLORS.white, true)),
		];

		return () => {
			stopPlace();
			if (!viewer.isDestroyed()) entities.forEach((e) => viewer.entities.remove(e));
		};
	}, [viewer, aircraft]);

	return null;
}

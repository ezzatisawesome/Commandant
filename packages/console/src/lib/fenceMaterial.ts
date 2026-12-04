import { Cartesian2, Cartesian3, Color, Event, JulianDate, Material, Matrix4 } from "cesium";

import { dimmed } from "@/lib/overlayLight";

// The geofence wall's look: a chain-link diamond mesh, and a cutaway where the
// wall stands between the camera and the aircraft.
//
// A flat translucent wall read as tinted glass, not a fence, and at 22 %
// opacity a 300 m curtain still hazed out everything behind it -- including
// the aircraft, which in the chase view sits behind it for most of a loiter.
// So the mesh is mostly open (the lines carry the colour, the cells barely
// any), and while the camera follows the aircraft the wall in front of it is
// cut away in a U from the top, with a bright rim along the cut like a
// cross-section.
//
// It is a GPU material, not geometry: the cut moves with the camera every
// frame, which no amount of rebuilding the wall could keep up with.
export const FENCE_MATERIAL = "CommandantFence";

// Diamond size on the wall. Real chain link is centimetres; at the distances a
// fence is seen from, metres-scale cells are what reads as a mesh without the
// lines collapsing into moire.
export const FENCE_CELL_M = 12;
// The cutaway, sized on SCREEN (a fixed number of metres was a sliver from far
// off and, from the chase camera ~20 m behind, half the view). Tangents of
// angles off the line of sight to the aircraft:
//  the near wall's U, its bottom this far below the aircraft and this wide
//  either side of it at the aircraft's height.
export const FENCE_CUT_DEPTH = Math.tan((14 * Math.PI) / 180);
export const FENCE_CUT_HALF_WIDTH = Math.tan((32 * Math.PI) / 180);

const SOURCE = `
czm_material czm_getMaterial(czm_materialInput materialInput) {
	czm_material m = czm_getDefaultMaterial(materialInput);
	m.diffuse = color.rgb;
	if (holeOn > 0.5) {
		// Both points as screen directions (tangents of the angles off the view
		// axis; the eye looks down -z), so the cut is a shape ON SCREEN around
		// the aircraft, whatever the range.
		vec3 p = -materialInput.positionToEyeEC;
		float pz = max(-p.z, 1e-3);
		float az = max(-aircraftEC.z, 1e-3);
		vec2 d = p.xy / pz - aircraftEC.xy / az;
		// In front of the aircraft: a U cut down from the top of the wall, its
		// bottom cutDepth below the aircraft, cutHalfWidth either side at the
		// aircraft's height, widening above -- the cross-section of a cutaway
		// drawing, so the enclosure is seen into, not through a porthole.
		// The wall behind the aircraft is left whole: the airframe draws in front
		// of it, and a porthole cut there read as a target, not a cutaway.
		float u = d.y + cutDepth - cutDepth * (d.x * d.x) / (cutHalfWidth * cutHalfWidth);
		float fu = fwidth(u);
		if (-aircraftEC.z > 0.0 && pz < az) {
			if (u > 0.0) discard;
			if (u > -fu * 2.5) {
				m.emission = color.rgb * 0.8;
				m.alpha = 0.95;
				return m;
			}
		}
	}
	// The top rail, part of the wall rather than a separate line so the cutaway
	// takes it with the mesh: a band a few pixels deep along the top edge.
	float top = 1.0 - materialInput.st.t;
	if (top < fwidth(materialInput.st.t) * 3.0) {
		m.emission = color.rgb * 0.6;
		m.alpha = 0.95;
		return m;
	}
	// Two families of diagonal lines: the diamond mesh of a chain-link fence.
	// Their width is set in PIXELS (fwidth: how far u moves per pixel), so the
	// wire stays a wire up close instead of swelling into bars, and far away,
	// where a cell shrinks to a few pixels and the mesh would shimmer into
	// moire, it fades to an even tint of the same colour.
	vec2 g = materialInput.st * repeat;
	float u = g.x + g.y;
	float v = g.x - g.y;
	float fu = fwidth(u);
	float fv = fwidth(v);
	float du = abs(fract(u + 0.5) - 0.5);
	float dv = abs(fract(v + 0.5) - 0.5);
	float line = max(1.0 - smoothstep(0.0, fu * lineWidth, du),
	                 1.0 - smoothstep(0.0, fv * lineWidth, dv));
	float far = clamp((max(fu, fv) - 0.12) / 0.3, 0.0, 1.0);
	line = mix(line, 0.18, far);
	m.emission = color.rgb * 0.3 * line;
	m.alpha = mix(cellAlpha, 0.75, line);
	return m;
}`;

type MaterialCache = { addMaterial(type: string, material: object): void };
let registered = false;

function register() {
	if (registered) return;
	registered = true;
	(Material as unknown as { _materialCache: MaterialCache })._materialCache.addMaterial(FENCE_MATERIAL, {
		fabric: {
			type: FENCE_MATERIAL,
			uniforms: {
				color: Color.LIME,
				repeat: new Cartesian2(1, 1),
				lineWidth: 1.5,
				cellAlpha: 0.04,
				aircraftEC: new Cartesian3(0, 0, -1),
				cutDepth: FENCE_CUT_DEPTH,
				cutHalfWidth: FENCE_CUT_HALF_WIDTH,
				holeOn: 0,
			},
			source: SOURCE,
		},
		translucent: () => true,
	});
}

export interface FenceMaterialOptions {
	color: Color;
	/** Fence opacity between the mesh lines. */
	cellAlpha: number;
	/** Length of the wall along the ground, metres (the texture's s runs along it). */
	perimeterM: () => number;
	/** Height of the wall, metres (the texture's t runs up it). */
	heightM: () => number;
	/** The aircraft's world position when the cutaway should open, else undefined. */
	aircraft: (time: JulianDate) => Cartesian3 | undefined;
	/** The camera's view matrix, world -> eye. */
	viewMatrix: () => Matrix4;
}

/** A MaterialProperty for an entity wall: Cesium calls getValue every frame. */
export class FenceMaterialProperty {
	readonly definitionChanged = new Event();
	private readonly ec = new Cartesian3();

	constructor(private readonly opts: FenceMaterialOptions) {
		register();
	}

	get isConstant(): boolean {
		return false;
	}

	getType(): string {
		return FENCE_MATERIAL;
	}

	getValue(time: JulianDate, result?: Record<string, unknown>): Record<string, unknown> {
		const out = result ?? {};
		const o = this.opts;
		// Dimmed at night with the other unlit overlays (lib/overlayLight).
		out.color = dimmed(o.color, (out.color as Color | undefined) ?? new Color());
		out.cellAlpha = o.cellAlpha;
		out.lineWidth = 1.5;  // wire width, pixels
		out.repeat = new Cartesian2(
			Math.max(1, o.perimeterM() / FENCE_CELL_M),
			Math.max(1, o.heightM() / FENCE_CELL_M),
		);
		const at = o.aircraft(time);
		if (at) {
			Matrix4.multiplyByPoint(o.viewMatrix(), at, this.ec);
			out.aircraftEC = Cartesian3.clone(this.ec);
			out.holeOn = 1;
			out.cutDepth = FENCE_CUT_DEPTH;
			out.cutHalfWidth = FENCE_CUT_HALF_WIDTH;
		} else {
			out.holeOn = 0;
		}
		return out;
	}

	equals(other: unknown): boolean {
		return this === other;
	}
}

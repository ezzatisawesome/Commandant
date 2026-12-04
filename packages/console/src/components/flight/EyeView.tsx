"use client";

import { useEffect, useState } from "react";
import { useStore } from "@nanostores/react";

import { $aircraftStore } from "@/stores/aircraft.store";
import { $modelMeta } from "@/stores/modelMeta.store";
import {
	$eyeStation, $eyeZoom, $eyeTracking, $eyeHead, $eyeRealistic, $eyeMidday, $opsShown, $terrain,
} from "@/stores/ops.store";
import {
	DEFAULT_SPAN_M, EYE_MAX_ZOOM, ROLES, apparentArcmin, dragHead, lineOfSight, lookAngles, sizeWords, zoomFovyRad,
} from "@/lib/ops";
import { seenPosition } from "@/lib/poseEase";

// What the person at this station is seeing, in numbers: how far, which way,
// how high above their horizon, how big, and whether they can see it at all.
// Only while the camera is standing at a station (OpsLayer).
export default function EyeView() {
	const id = useStore($eyeStation);
	const plan = useStore($opsShown);
	const zoom = useStore($eyeZoom);
	const tracking = useStore($eyeTracking);
	const realistic = useStore($eyeRealistic);
	const midday = useStore($eyeMidday);
	const meta = useStore($modelMeta);
	const station = plan.stations.find((s) => s.id === id);

	// Four times a second is plenty for a readout and spares 64 terrain reads
	// per frame.
	const [, tick] = useState(0);
	// A drag turns the head; say so once, until they have.
	const [dragged, setDragged] = useState(false);
	useEffect(() => { if (!tracking) setDragged(true); }, [tracking]);
	useEffect(() => {
		if (!id) return;
		const t = setInterval(() => tick((n) => n + 1), 250);
		// The keys do what a drag and the wheel do: arrows turn the head a
		// tenth of the frame, + and - zoom, T looks back at the aircraft.
		const onKey = (e: KeyboardEvent) => {
			if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select")) return;
			const fovy = zoomFovyRad($eyeZoom.get());
			const turn = (dx: number, dy: number) => {
				$eyeTracking.set(false);
				$eyeHead.set(dragHead($eyeHead.get(), dx, dy, fovy, 10));
			};
			const zoomBy = (f: number) => $eyeZoom.set(Math.min(Math.max($eyeZoom.get() * f, 1), EYE_MAX_ZOOM));
			const k = e.key;
			if (k === "Escape") $eyeStation.set(null);
			else if (k === "ArrowLeft") turn(1, 0);
			else if (k === "ArrowRight") turn(-1, 0);
			else if (k === "ArrowUp") turn(0, 1);
			else if (k === "ArrowDown") turn(0, -1);
			else if (k === "+" || k === "=") zoomBy(1.25);
			else if (k === "-" || k === "_") zoomBy(1 / 1.25);
			else if (k === "t" || k === "T") $eyeTracking.set(true);
			else return;
			e.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => { clearInterval(t); window.removeEventListener("keydown", onKey); };
	}, [id]);

	if (!station) return null;
	const role = ROLES[station.role];
	const f = $aircraftStore.get();
	const heightAt = $terrain.get();
	const groundH = heightAt?.(station.lat, station.lon);
	const span = meta?.loads?.half_span_m ? meta.loads.half_span_m * 2 : DEFAULT_SPAN_M;

	let detail: React.ReactNode = <span className="text-white/50">no aircraft position</span>;
	const seen = seenPosition(f);
	if (seen && heightAt) {
		const eye = { lat: station.lat, lon: station.lon, alt: (groundH ?? 0) + station.eyeM };
		const a = lookAngles(eye, seen);
		// Looking elsewhere: which way to turn to find it, once it is out of
		// the frame.
		const head = $eyeHead.get();
		const deg = (r: number) => (r * 180) / Math.PI;
		const fovyDeg = deg(zoomFovyRad(zoom));
		const right = ((a.bearingDeg - deg(head.heading) + 540) % 360) - 180;
		const up = a.elevDeg - deg(head.pitch);
		const offFrame = !tracking && (Math.abs(up) > fovyDeg / 2 || Math.abs(right) * Math.cos(head.pitch) > fovyDeg * 0.8);
		const where = Math.abs(right) >= Math.abs(up)
			? `${Math.round(Math.abs(right))}° ${right > 0 ? "right" : "left"}`
			: `${Math.round(Math.abs(up))}° ${up > 0 ? "up" : "down"}`;
		const los = groundH === undefined ? null : lineOfSight(eye, seen, heightAt);
		const beyond = role.holdsVlos && a.groundM > plan.vlosM;
		const [text, cls] = los === false ? ["hidden by terrain", "text-red-400"]
			: beyond ? [`beyond the ${plan.vlosM} m VLOS limit`, "text-amber-300"]
				: los === null ? ["terrain not loaded — sight line unknown", "text-white/50"]
					: ["in sight", "text-emerald-400"];
		detail = (
			<>
				<span>{a.slantM < 1000 ? `${Math.round(a.slantM)} m` : `${(a.slantM / 1000).toFixed(2)} km`}</span>
				<span>{String(Math.round(a.bearingDeg)).padStart(3, "0")}°</span>
				<span>{a.elevDeg >= 0 ? `${a.elevDeg.toFixed(1)}° up` : `${(-a.elevDeg).toFixed(1)}° down`}</span>
				<span title={`a ${span.toFixed(1)} m wingspan at this range${zoom === 7 ? "; 7× in the glasses" : ""}`}>
					span {sizeWords(apparentArcmin(span, a.slantM) * zoom)}
				</span>
				<span className={cls}>{text}</span>
				{offFrame ? (
					<span className="text-fuchsia-300" title="Turn this way to find the aircraft, or press T">
						aircraft {where}
					</span>
				) : null}
			</>
		);
	}

	return (
		// Below the aircraft, which the camera keeps centred, and clear of the
		// alerts that stack down from the top centre.
		<div className="fixed bottom-[24%] left-1/2 z-[60] -translate-x-1/2 rounded-md border
			border-fuchsia-300/30 bg-black/70 px-3 py-1.5 text-[11px] text-white backdrop-blur">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono">
				<span className="font-sans font-semibold" style={{ color: role.color }}>
					from {station.name || role.short}
				</span>
				{detail}
			</div>
			<div className="mt-1 flex items-center gap-1 font-sans">
				<button onClick={() => $eyeTracking.set(!tracking)}
					className={`rounded px-2 py-0.5 text-[10px] ${tracking ? "bg-white/20" : "bg-white/5 hover:bg-white/10"}`}
					title="Keep looking at the aircraft (T). Drag the view to look around; arrow keys turn too">
					track aircraft
				</button>
				<button onClick={() => $eyeZoom.set(Math.abs(zoom - 7) < 0.05 ? 1 : 7)}
					className={`rounded px-2 py-0.5 text-[10px] ${Math.abs(zoom - 7) < 0.05 ? "bg-white/20" : "bg-white/5 hover:bg-white/10"}`}
					title="What a 7×50 field glass shows. The wheel, or + and -, zooms anywhere from 1× to 20×">
					7× binoculars
				</button>
				{Math.abs(zoom - 1) > 0.05 ? (
					<span className="font-mono text-[10px] text-white/60" title="Wheel or + / - to zoom; the binoculars button toggles 7×">
						{zoom.toFixed(1)}×
					</span>
				) : null}
				<button onClick={() => $eyeRealistic.set(!realistic)}
					className={`rounded px-2 py-0.5 text-[10px] ${realistic ? "bg-white/20" : "bg-white/5 hover:bg-white/10"}`}
					title="Hide the marker dot, body axes and terrain plumb line, which make the aircraft look far bigger and nearer than it is">
					true size
				</button>
				<span className="flex-1" />
				{!dragged ? (
					<span className="text-[10px] text-white/40">drag to look around · wheel to zoom</span>
				) : null}
				{midday ? (
					<span className="text-[10px] text-white/40" title="No time of day from the sim, so the sky is drawn at local noon">
						shown at midday
					</span>
				) : null}
				<button onClick={() => $eyeStation.set(null)}
					className="rounded bg-white/5 px-2 py-0.5 text-[10px] hover:bg-white/10" title="Esc">
					back to map
				</button>
			</div>
		</div>
	);
}

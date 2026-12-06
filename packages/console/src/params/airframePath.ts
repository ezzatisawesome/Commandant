// The aircraft's PX4 configuration, as AircraftSim states it: config/aircraft/<name>/px4.toml in an
// AircraftSim checkout. Both are DECLARED, never searched for: AIRCRAFTSIM_DIR (the checkout, an
// absolute path) and AIRCRAFTSIM_AIRCRAFT (the aircraft folder's name). Guessing sibling directories
// broke silently twice (a monorepo move, a renamed directory) and would read the wrong aircraft the
// moment there were two, so an unset or malformed declaration is refused with what to set.
//
// Used by /api/airframe to show the files as written; the console parses neither (gs aircraft.py asks AircraftSim).

export const DIR_ENV = "AIRCRAFTSIM_DIR";
export const AIRCRAFT_ENV = "AIRCRAFTSIM_AIRCRAFT";

export type AircraftConfigPath =
	| { ok: true; name: string; path: string; airframePath: string }
	| { ok: false; reason: string };

export function aircraftConfigPath(
	dir: string | undefined = process.env[DIR_ENV],
	aircraft: string | undefined = process.env[AIRCRAFT_ENV],
): AircraftConfigPath {
	const missing = [!dir && DIR_ENV, !aircraft && AIRCRAFT_ENV].filter(Boolean);
	if (missing.length) {
		return {
			ok: false,
			reason: `${missing.join(" and ")} not set: declare the AircraftSim checkout and the aircraft `
				+ `(e.g. ${DIR_ENV}=/Users/me/Documents/AircraftSim ${AIRCRAFT_ENV}=rev7) in packages/console/.env`,
		};
	}
	if (!dir!.startsWith("/")) return { ok: false, reason: `${DIR_ENV} must be an absolute path, got "${dir}"` };
	if (!/^[A-Za-z0-9._-]+$/.test(aircraft!) || aircraft!.startsWith(".")) {
		return { ok: false, reason: `${AIRCRAFT_ENV} must be an aircraft folder name, got "${aircraft}"` };
	}
	const folder = `${dir!.replace(/\/+$/, "")}/config/aircraft/${aircraft}`;
	return { ok: true, name: aircraft!, path: `${folder}/px4.toml`, airframePath: `${folder}/airframe.toml` };
}

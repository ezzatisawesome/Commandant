import { persistentAtom } from "@nanostores/persistent";

/** The hub's command token as typed, kept per browser (never served with the page). gs gates the command
 *  claim on it, not telemetry. Empty is normal on a bench or SITL setup with no token. */
export const $commandToken = persistentAtom<string>("commandant:token", "");

/** True once gs has refused a claim for want of the token; not persisted, it is this session's last answer. */
import { atom } from "nanostores";
export const $tokenRequired = atom(false);

export function setCommandToken(t: string) {
	$commandToken.set(t.trim());
}

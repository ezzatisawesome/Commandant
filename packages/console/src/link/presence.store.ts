import { atom } from "nanostores";

// Who is connected to gs and who holds command, as gs records it (gs/presence.py): every console gets the same
// record, told which entry is itself. Read here, drawn by the top bar and the read-only notices.

export interface PresenceEntry { id: string; name: string | null; addr: string; since: number; commanding: boolean }
export interface PresenceMessage {
	type: "presence";
	you: string | null;
	commander: { id: string; name: string | null; addr: string; since: number | null } | null;
	clients: PresenceEntry[];
}

export const $presence = atom<PresenceMessage | null>(null);

/** How long ago, as a person says it: "now", "40 s", "12 min", "3 h". */
export function ago(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 10) return "now";
	if (s < 60) return `${s} s`;
	if (s < 3600) return `${Math.floor(s / 60)} min`;
	return `${Math.floor(s / 3600)} h`;
}

/** A console as a person reads it: its name and address, or the address alone. */
export function who(e: { name: string | null; addr: string }): string {
	return e.name ? `${e.name} (${e.addr})` : e.addr;
}

export interface Holder { you: boolean; name: string; addr: string; for: string | null }

/** The holder of command from this console's seat, or null when nobody holds it (or gs has not said). */
export function holderOf(p: PresenceMessage | null, now: number): Holder | null {
	const c = p?.commander;
	if (!c) return null;
	return { you: c.id === p!.you, name: c.name ?? "a console", addr: c.addr, for: c.since ? ago(now - c.since) : null };
}

/** "Ezzat's MacBook · 192.168.1.20 · 12 min", or "You". */
export function holderLine(h: Holder | null): string {
	if (!h) return "nobody";
	if (h.you) return "You";
	return [h.name, h.addr, h.for].filter(Boolean).join(" · ");
}

/** Why this console cannot write now, naming who can: "Ezzat's iPad (192.168.1.31) has command". */
export function heldBy(p: PresenceMessage | null): string {
	const c = p?.commander;
	if (!c || c.id === p?.you) return "another console holds command";
	return `${who(c)} has command`;
}

/** A default name for a console nobody has named: the device and browser, plus a short id to tell two apart. */
export function defaultDeviceName(ua: string, id: string): string {
	const device = /iPad/.test(ua) ? "iPad" : /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android"
		: /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Browser";
	const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome"
		: /Safari\//.test(ua) ? "Safari" : "";
	return [device, browser, id.slice(0, 4)].filter(Boolean).join(" · ");
}

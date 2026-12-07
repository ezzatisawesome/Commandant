import { atom } from "nanostores";

import type { LinkState } from "@/types/app";

// Link health from each frame's `linkState`; "lost" until the first connect attempt.
export const $linkState = atom<LinkState>("lost");

// Why the link is down when gs expected it ("reboot": the vehicle was told to reboot, or is being flashed), else
// null. A drop gs expected is not a fault: the link dot shows it plainly instead of red.
export const $linkExpected = atom<string | null>(null);

// Whether the socket to gs (or the relay) is open: "connecting" alone cannot tell no daemon from no vehicle.
export const $gsReachable = atom<boolean>(false);

// Whether this client holds command authority: true, false (another GCS holds it), or null for not yet
// answered, which is treated optimistically so an older gs that does not ack claims still works.
export const $commander = atom<boolean | null>(null);

// What this console calls itself on its claim (gs labels its commands with it in every console's command log).
// Empty: gs uses the console's address. Only the /console page sets it.
export const $clientName = atom<string>("");

// Why this console last stopped holding command ("another console took command", "lost the link to gs"), set
// just before $commander leaves true, so a listener on $commander can say the real reason.
export const $commandLost = atom<string | null>(null);

/** Leave command, saying why: the reason is in place before $commander's listeners run. */
export function loseCommand(held: false | null, reason: string) {
	$commandLost.set(reason);
	$commander.set(held);
}

import { computed } from "nanostores";

import { $missionEdit } from "@/stores/mission.store";
import { $geoEdit } from "@/stores/geo.store";
import { $opsEdit } from "@/stores/ops.store";

// True while the operator authors on the globe: a click there is work, so the dock must not dismiss its panel.
export const $globeAuthoring = computed(
	[$missionEdit, $geoEdit, $opsEdit],
	(mission, geo, ops) => mission || geo || ops,
);

/** Should a pointer-down outside the dock close the panel? Escape and the dock icon still close it. */
export function shouldDismissOnOutsideClick(authoring: boolean): boolean {
	return !authoring;
}

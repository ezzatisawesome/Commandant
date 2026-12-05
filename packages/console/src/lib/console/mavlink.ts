// MAVLink numbers the console's command line speaks: message ids (for `stream`) and the MAV_CMDs behind gs's
// named commands (for the dry run, the detail rows and "one command per MAV_CMD at a time").

/** Common MAVLink message ids by name. Anything else is typed as its number. */
export const MESSAGE_IDS: Record<string, number> = {
	HEARTBEAT: 0, SYS_STATUS: 1, SYSTEM_TIME: 2, GPS_RAW_INT: 24, GPS_STATUS: 25, SCALED_IMU: 26, RAW_IMU: 27,
	SCALED_PRESSURE: 29, ATTITUDE: 30, ATTITUDE_QUATERNION: 31, LOCAL_POSITION_NED: 32, GLOBAL_POSITION_INT: 33,
	SERVO_OUTPUT_RAW: 36, MISSION_CURRENT: 42, NAV_CONTROLLER_OUTPUT: 62, RC_CHANNELS: 65, VFR_HUD: 74,
	ATTITUDE_TARGET: 83, POSITION_TARGET_LOCAL_NED: 85, POSITION_TARGET_GLOBAL_INT: 87, HIL_ACTUATOR_CONTROLS: 93,
	HIGHRES_IMU: 105, TIMESYNC: 111, ALTITUDE: 141, BATTERY_STATUS: 147, ESTIMATOR_STATUS: 230, WIND_COV: 231,
	VIBRATION: 241, HOME_POSITION: 242, EXTENDED_SYS_STATE: 245, STATUSTEXT: 253, ESC_INFO: 290, ESC_STATUS: 291,
	ODOMETRY: 331, DEBUG_FLOAT_ARRAY: 350, ACTUATOR_OUTPUT_STATUS: 375,
};

export function messageName(id: number): string | null {
	return Object.entries(MESSAGE_IDS).find(([, v]) => v === id)?.[0] ?? null;
}

/** MAV_CMD numbers the console names. */
export const MAV_CMD: Record<number, string> = {
	16: "MAV_CMD_NAV_WAYPOINT", 17: "MAV_CMD_NAV_LOITER_UNLIM", 20: "MAV_CMD_NAV_RETURN_TO_LAUNCH",
	21: "MAV_CMD_NAV_LAND", 22: "MAV_CMD_NAV_TAKEOFF", 176: "MAV_CMD_DO_SET_MODE", 178: "MAV_CMD_DO_CHANGE_SPEED",
	192: "MAV_CMD_DO_REPOSITION", 400: "MAV_CMD_COMPONENT_ARM_DISARM", 420: "MAV_CMD_INJECT_FAILURE",
	511: "MAV_CMD_SET_MESSAGE_INTERVAL", 512: "MAV_CMD_REQUEST_MESSAGE", 520: "MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES",
	246: "MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN", 31011: "MAV_CMD_USER_2 (pack relay)",
};

export function mavCmdLabel(n: number): string {
	return `${MAV_CMD[n] ?? "MAV_CMD"} (${n})`;
}

/** MAV_RESULT codes, for the detail row. */
export const MAV_RESULT: Record<number, string> = {
	0: "ACCEPTED", 1: "TEMPORARILY_REJECTED", 2: "DENIED", 3: "UNSUPPORTED", 4: "FAILED", 5: "IN_PROGRESS", 6: "CANCELLED",
};

/** The force magic number PX4 takes in ARM_DISARM param2. */
export const FORCE_MAGIC = 21196;

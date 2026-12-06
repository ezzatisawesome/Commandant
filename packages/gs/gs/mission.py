"""The mission, fence and rally plans as the console writes them and as PX4 holds them: the item mapping
both ways, the fence rule, and the readback comparison that decides an upload took.

The transfer protocol itself (MISSION_COUNT / REQUEST / ITEM / ACK, retries, reading the vehicle's plan when it
changes) is a state machine in bridge.py: it runs on gs's duration clock and its timers.
"""

from __future__ import annotations

import math
from types import SimpleNamespace
from typing import Any

from pymavlink import mavutil

from . import protocol as P
from .params import wire_f32 as _wire_f32

M = mavutil.mavlink

MAV_MISSION_TYPE_MISSION = M.MAV_MISSION_TYPE_MISSION
MAV_MISSION_TYPE_FENCE = M.MAV_MISSION_TYPE_FENCE
MAV_MISSION_TYPE_RALLY = M.MAV_MISSION_TYPE_RALLY

_MISSION_RESULT_TEXT = {0: "accepted", 1: "error", 2: "unsupported frame", 3: "unsupported", 4: "no space",
                        5: "invalid", 13: "invalid param", 14: "invalid sequence", 15: "denied", 16: "cancelled"}




def mission_result_text(result: int) -> str:
    return _MISSION_RESULT_TEXT.get(result, f"result {result}")


_KIND_TO_CMD = {
    "takeoff": M.MAV_CMD_NAV_TAKEOFF, "waypoint": M.MAV_CMD_NAV_WAYPOINT,
    "loiter_unlim": M.MAV_CMD_NAV_LOITER_UNLIM, "loiter_time": M.MAV_CMD_NAV_LOITER_TIME,
    "loiter_turns": M.MAV_CMD_NAV_LOITER_TURNS, "loiter_to_alt": M.MAV_CMD_NAV_LOITER_TO_ALT,
    "change_speed": M.MAV_CMD_DO_CHANGE_SPEED, "rtl": M.MAV_CMD_NAV_RETURN_TO_LAUNCH,
    "land": M.MAV_CMD_NAV_LAND,
    "fence_inclusion": M.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION,
    "fence_exclusion": M.MAV_CMD_NAV_FENCE_POLYGON_VERTEX_EXCLUSION,
    "fence_circle_inclusion": M.MAV_CMD_NAV_FENCE_CIRCLE_INCLUSION,
    "fence_circle_exclusion": M.MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION,
    "rally": M.MAV_CMD_NAV_RALLY_POINT,
}
_CMD_TO_KIND = {v: k for k, v in _KIND_TO_CMD.items()}
_FENCE_POLY_KINDS = ("fence_inclusion", "fence_exclusion")
_FENCE_CIRCLE_KINDS = ("fence_circle_inclusion", "fence_circle_exclusion")
_COMMAND_ONLY_KINDS = ("rtl", "change_speed")    # a command, not a place: MAV_FRAME_MISSION
_NO_POSITION_KINDS = _COMMAND_ONLY_KINDS + ("takeoff", "land")   # lat/lon 0 means "here" to PX4
_ALT_KINDS = ("takeoff", "waypoint", "loiter_unlim", "loiter_time", "loiter_turns", "loiter_to_alt")
SPEED_TYPE_AIRSPEED = M.SPEED_TYPE_AIRSPEED
SPEED_TYPE_GROUNDSPEED = M.SPEED_TYPE_GROUNDSPEED
# kind -> ((console param, MISSION_ITEM param number), ...) for the kinds whose
# params are plain numbers, in the order a readback lists them. change_speed and
# loiter_to_alt (whose radius is param2, not param3) are spelled out below.
_ITEM_PARAMS = {
    "waypoint": (("acceptRadius", 2),), "takeoff": (("pitch", 1),),
    "loiter_unlim": (("radius", 3),),
    "loiter_time": (("radius", 3), ("seconds", 1)), "loiter_turns": (("radius", 3), ("turns", 1)),
    **{k: (("vertexCount", 1),) for k in _FENCE_POLY_KINDS},
    **{k: (("radius", 1),) for k in _FENCE_CIRCLE_KINDS},
}
# A push/pull message type -> its plane: mission_type on the wire, the download
# reply's type and the ack's. One handshake serves all three.
_PLAN_PLANES = {
    f"{name}_{verb}": {"mtype": mtype, "rtype": name, "ack_type": f"{name}_ack"}
    for name, mtype in (("mission", MAV_MISSION_TYPE_MISSION), ("fence", MAV_MISSION_TYPE_FENCE),
                        ("rally", MAV_MISSION_TYPE_RALLY))
    for verb in ("push", "pull")
}


def mission_item_fields(seq: int, item: dict[str, Any]) -> dict[str, Any]:
    """Map a console mission item (docs/ws-contract.md) to MISSION_ITEM_INT
    fields. A missing or impossible coordinate is refused, never sent as 0/0."""
    if not isinstance(item, dict):
        raise ValueError("mission item must be an object")
    kind = item.get("kind", "waypoint")
    cmd = _KIND_TO_CMD.get(kind)
    if cmd is None:
        raise ValueError(f"unknown mission kind '{kind}'")
    p = item.get("params") or {}
    if not isinstance(p, dict):
        raise ValueError("params must be an object")
    where = f"item {seq} ({kind})"

    def coord(name: str, limit: float, required: bool) -> float:
        v = item.get(name)
        if v is None:
            if required:
                raise ValueError(f"{where}: {name} is required")
            return 0.0
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError(f"{where}: {name} must be a number")
        f = float(v)
        if not math.isfinite(f):
            raise ValueError(f"{where}: {name} must be a finite number")
        if abs(f) > limit:
            raise ValueError(f"{where}: {name} {f:g} is outside +/-{limit:g}")
        return f

    def num(name: str, default: float) -> float:
        """A number that decides how the aircraft flies: refused, never coerced."""
        v = p.get(name)
        if v is None:
            return default
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ValueError(f"{where}: {name} must be a finite number")
        return float(v)

    # `float(item.get("lat") or 0.0)` was the whole of the coordinate handling,
    # so a missing, null or non-numeric lat/lon became 0/0 SILENTLY. build_command
    # refuses a reposition with no destination and a takeoff to alt <= 0 -- "the
    # last thing between a malformed request and an aircraft" -- but the mission
    # plane, which uploads many items at once, had neither check. A three-vertex
    # inclusion fence with no coordinates at all passed validate_fence_plan and
    # was uploaded as a fence at the null island; a rally point the same way, and
    # that is the position the aircraft diverts to. Beyond about +/-214 degrees
    # the int32 scaling overflows and the upload is reported as a radio
    # "timeout", blaming the link for a client-side fault, after MISSION_COUNT
    # has already gone out and left PX4 mid-transfer.
    # Which items MUST carry a position is a PX4 convention, not a blanket rule:
    # takeoff and land with lat/lon 0 mean "here", which is how a plan that
    # starts from wherever the aircraft happens to be is expressed, and RTL is
    # MAV_FRAME_MISSION and carries nothing. A waypoint, a loiter, a fence
    # vertex or a rally point at 0/0 is meaningless in every case, so those are
    # where a missing coordinate is a client bug rather than a convention.
    lat = coord("lat", 90.0, kind not in _NO_POSITION_KINDS)
    lon = coord("lon", 180.0, kind not in _NO_POSITION_KINDS)
    alt = coord("alt", 100_000.0, kind in _ALT_KINDS)    # relative metres; the bound stops int32 nonsense
    if kind == "takeoff" and alt <= 0:
        raise ValueError(f"item {seq} (takeoff): alt must be above 0, got {alt:g}")
    n = [0.0] * 5                # param1..param4 at their own index
    if kind == "change_speed":   # p1 speed type, p2 speed m/s, p3 throttle %; -1 = leave it
        n[1] = num("speedType", float(SPEED_TYPE_AIRSPEED))
        if n[1] not in (SPEED_TYPE_AIRSPEED, SPEED_TYPE_GROUNDSPEED):
            raise ValueError(f"{where}: speedType must be 0 (airspeed) or 1 (groundspeed), got {n[1]:g}")
        n[3] = num("throttle", -1.0)
        if n[3] != -1.0 and not 0.0 <= n[3] <= 100.0:
            raise ValueError(f"{where}: throttle must be 0..100 % or -1 (no change), got {n[3]:g}")
        if p.get("speed") is None:
            raise ValueError(f"{where}: speed is required")
        n[2] = num("speed", -1.0)
        if not (n[2] > 0.0 or (n[2] == -1.0 and n[3] != -1.0)):    # "no change" only beside a throttle
            raise ValueError(f"{where}: speed must be above 0 m/s, got {n[2]:g}")
    elif kind == "loiter_to_alt":    # p1 leave on the heading to the next item, p4 exit from the tangent
        n[1] = 1.0 if num("headingRequired", 0.0) else 0.0
        n[2] = num("radius", 0.0)
        n[4] = 1.0 if num("exitXtrack", 0.0) else 0.0
    for name, at in _ITEM_PARAMS.get(kind, ()):
        v = p.get(name, p.get("radius", 0)) if kind == "waypoint" else p.get(name, 0)
        n[at] = float(v or 0)
    # PX4 NAKs a whole mission whose command-only item is not MAV_FRAME_MISSION;
    # fence items carry no altitude.
    # Frame by item class: command-only items (RTL) carry no position and MUST use
    # MAV_FRAME_MISSION or PX4 NAKs the whole mission as UNSUPPORTED (live-SITL
    # finding); fence vertices/circles are lat/lon-only (no alt) -> MAV_FRAME_GLOBAL;
    # everything else positional -> global relative-alt.
    if kind in _COMMAND_ONLY_KINDS:
        frame, lat, lon, alt = M.MAV_FRAME_MISSION, 0.0, 0.0, 0.0
    elif kind in _FENCE_POLY_KINDS or kind in _FENCE_CIRCLE_KINDS:
        frame = M.MAV_FRAME_GLOBAL
    else:
        frame = M.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
    return {"frame": frame, "command": cmd, "current": 1 if seq == 0 else 0, "autocontinue": 1,
            "param1": n[1], "param2": n[2], "param3": n[3], "param4": n[4],
            "x": int(round(lat * 1e7)), "y": int(round(lon * 1e7)), "z": alt}


FENCE_POLYGON_MIN_VERTICES = P.FENCE_POLYGON_MIN_VERTICES   # two points bound no area


# Check a FENCE plan and return it with `vertexCount` derived by gs.
#
# `param1` on a fence vertex is, per MAVLink, how many vertices PX4 should
# read as belonging to *this* polygon; consecutive same-kind vertices are one
# shape, so a flat list can carry several. That makes the count structural,
# not decorative: get it wrong and PX4 mis-slices the whole fence.
#
# gs used to take it from the client and forward whatever arrived. Measured on
# the pre-fix code, every one of these was accepted and acked `accepted`:
# a 2-vertex "polygon" (param1=[2,2]), a 1-vertex one, a client claiming 7 for
# 3 vertices, a client omitting the count entirely (param1=[0,0,0], i.e. "this
# polygon has no vertices"), and a circle of radius 0. In each case the
# operator is told they have a geofence when they do not -- and the whole
# point of a fence is that it is there when something else has already gone
# wrong, so `accepted` has to mean it.
#
# gs is the authority on the wire: it serves the console and anything else
# that ever speaks this protocol, so it cannot depend on a client computing
# this correctly. The count is therefore DERIVED here. A client that supplied
# a different number is refused rather than silently corrected -- if the two
# ends disagree about what the fence is, uploading either answer without
# saying so is its own failure.
def validate_fence_plan(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check a FENCE plan and return it with each polygon's `vertexCount`
    DERIVED here (consecutive same-kind vertices are one polygon). A client's
    count that disagrees is refused, never silently corrected."""
    out: list[dict[str, Any]] = []
    for it in items:
        if not isinstance(it, dict):
            raise ValueError("fence item must be an object")
        out.append({**it, "params": dict(it.get("params") or {})})
    i = 0
    while i < len(out):
        kind = out[i].get("kind")
        if kind in _FENCE_POLY_KINDS:
            j = i
            while j < len(out) and out[j].get("kind") == kind:
                j += 1
            count = j - i
            if count < FENCE_POLYGON_MIN_VERTICES:
                raise ValueError(f"item {i}: a polygon fence needs at least "
                                 f"{FENCE_POLYGON_MIN_VERTICES} vertices, got {count}")
            for k in range(i, j):
                claimed = out[k]["params"].get("vertexCount")
                if claimed is not None and int(claimed) != count:
                    raise ValueError(f"item {k}: client says vertexCount {int(claimed)} but this "
                                     f"polygon run has {count} vertices")
                out[k]["params"]["vertexCount"] = count
            i = j
            continue
        if kind in _FENCE_CIRCLE_KINDS:
            try:
                radius = float(out[i]["params"].get("radius") or 0)
            except (TypeError, ValueError):
                raise ValueError(f"item {i}: circle radius must be a number") from None
            if radius <= 0:
                raise ValueError(f"item {i}: a circle fence needs a radius > 0, got {radius:g}")
        i += 1
    return out


def _f32(v: float) -> float:
    """A float32 off the wire as the decimal it was sent as (9.7, not 9.699999809265137)."""
    return float(f"{float(v):.7g}")


MISSION_TOTAL_UNKNOWN = 65535    # MISSION_CURRENT.total when PX4 does not say
_MISSION_PROTOCOL = frozenset({"MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_COUNT",
                               "MISSION_ITEM_INT", "MISSION_ACK"})
_MAVLINK2_HEADER = 10
_MISSION_CURRENT_ID_AT = 6       # seq u16, total u16, state u8, mode u8, mission_id u32


def mission_current_id(msg: Any) -> int:
    """MISSION_CURRENT.mission_id (PX4 1.15+), or 0 when the vehicle sends none.
    Read from the frame: pymavlink 2.4.50 does not decode the extension, and
    MAVLink 2 truncates trailing zero bytes."""
    try:
        buf = bytes(msg.get_msgbuf())
    except Exception:
        return 0
    if len(buf) < _MAVLINK2_HEADER or buf[0] != 0xFD:
        return 0
    payload = buf[_MAVLINK2_HEADER:_MAVLINK2_HEADER + buf[1]]
    raw = payload[_MISSION_CURRENT_ID_AT:_MISSION_CURRENT_ID_AT + 4]
    return int.from_bytes(raw.ljust(4, b"\x00"), "little") if raw else 0


def sent_item_to_console(seq: int, f: dict[str, Any]) -> dict[str, Any]:
    """The console item a readback of exactly these wire fields would produce."""
    return mission_item_to_console(SimpleNamespace(
        seq=seq, command=f["command"], frame=f["frame"], x=f["x"], y=f["y"], z=_wire_f32(f["z"]),
        **{f"param{i}": _wire_f32(f[f"param{i}"]) for i in range(1, 5)}))


# Why the plan read back is not the plan that was sent, or None when it is.
#
# Compared as console items (kind, position, altitude, every kind-specific
# param), at the wire's precision: lat/lon are 1e-7 deg integers, the rest
# float32. An accepted upload says PX4 took the transfer; only this says the
# aircraft holds what the operator sent.
def plan_difference(sent: list[dict[str, Any]], got: list[dict[str, Any]]) -> str | None:
    """Why the plan read back is not the plan that was sent, or None when it
    is: compared as console items at the wire's precision."""
    if len(sent) != len(got):
        return f"sent {len(sent)} items, the vehicle holds {len(got)}"

    def differs(a: Any, b: Any, tol: float, rel: float = 1e-6) -> bool:
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            if not (math.isfinite(a) and math.isfinite(b)):
                return not (math.isnan(a) and math.isnan(b))
            return abs(a - b) > tol + rel * abs(a)
        return a != b

    for i, (s, g) in enumerate(zip(sent, got)):
        if s.get("kind") != g.get("kind"):
            return f"item {i}: sent {s.get('kind')}, the vehicle holds {g.get('kind')}"
        sp, gp = s.get("params") or {}, g.get("params") or {}
        checks = [(s, g, k, tol, rel) for k, tol, rel in (("lat", 2e-7, 0.0), ("lon", 2e-7, 0.0), ("alt", 1e-3, 1e-6))]
        checks += [(sp, gp, k, 1e-4, 1e-6) for k in sorted(set(sp) | set(gp))]
        for a, b, key, tol, rel in checks:
            if differs(a.get(key), b.get(key), tol, rel):
                return f"item {i} ({s['kind']}): {key} sent {a.get(key)}, read back {b.get(key)}"
    return None


def mission_item_to_console(msg: Any) -> dict[str, Any]:
    """Reverse-map a downloaded MISSION_ITEM_INT to the console item shape."""
    kind = _CMD_TO_KIND.get(msg.command, f"cmd_{msg.command}")
    if kind == "change_speed":   # no position: lat/lon/alt are left out, not sent as 0/0/0
        params = {"speedType": int(msg.param1), "speed": _f32(msg.param2)}
        if msg.param3 != -1:
            params["throttle"] = _f32(msg.param3)
        return {"seq": msg.seq, "kind": kind, "params": params}
    item: dict[str, Any] = {"seq": msg.seq, "kind": kind,
                            "lat": msg.x / 1e7, "lon": msg.y / 1e7, "alt": _f32(msg.z)}
    params: dict[str, Any] = {}
    if kind == "loiter_to_alt":
        if msg.param2:
            params["radius"] = _f32(msg.param2)
        if msg.param1:
            params["headingRequired"] = 1
        if msg.param4 and math.isfinite(msg.param4):
            params["exitXtrack"] = 1
    for name, at in _ITEM_PARAMS.get(kind, ()):
        v = getattr(msg, f"param{at}")
        if v:
            params[name] = int(v) if name == "vertexCount" else _f32(v)
    if params:
        item["params"] = params
    return item

"""Ops plans and practice: where the crew stands, and what a rehearsal throws.

An ops plan is the day written down -- who stands where (pilot in command,
visual observers, the launch crew, the public), the visual-line-of-sight limit
they are held to, and the faults a practice session will inject and when. gs
holds the one the commander shared and hands it to every console, as it does the
fence, so the whole crew is looking at the same plan rather than at copies of it.

Holding a plan is harmless. FIRING one is not: a fault is a write to the world
the aircraft flies in, and gs cannot tell a simulator from an airframe (that is
the property it is built on). So injection is refused outright unless the daemon
was started with `--practice`, which is a person stating that the vehicle on this
link is simulated. Nothing a console sends can turn it on.

How each fault reaches the aircraft:

  sim   gust, cloud, cell_sag, rail_fault -- an AircraftSim disturbance record
        POSTed to the sim API (aircraftsim/disturbance.py). The API is only up
        when the run was started through it (`make dev`), not by the CLI.
  mav   gps_loss, airspeed_fail -- PX4's own MAV_CMD_INJECT_FAILURE. PX4 refuses
        it unless SYS_FAILURE_EN is 1, and says so in the ack.
  gs    link_loss -- gs itself goes deaf and mute: received bytes are dropped
        and nothing is transmitted, GCS heartbeat included. PX4 then sees exactly
        what a dead radio looks like (COM_DL_LOSS_T, NAV_DLL_ACT), and so do the
        crew's consoles. The WebSocket side is untouched, so the session can
        still be stopped.

The clock: a time trigger counts from the moment the vehicle ARMS after the
session starts (or from the start, if it is already armed), because "four minutes
after takeoff" is how a drill is planned, and the minutes spent on the ground
before it are not part of it.
"""

from __future__ import annotations

import json
import math
import re
import threading
import urllib.error
import urllib.request
from typing import Any, Callable

from pymavlink import mavutil

ROLES = ("pic", "vo", "gcs", "launch", "spectator")

#: kind -> (route, {param: (default, lo, hi)}). Durations of 0 mean "until
#: cleared by hand", except where the kind's floor says otherwise.
FAULT_KINDS: dict[str, tuple[str, dict[str, tuple[float, float, float]]]] = {
    "gust": ("sim", {"speedMps": (6.0, 0.1, 30.0), "fromDeg": (270.0, 0.0, 360.0),
                     "rampS": (8.0, 0.0, 120.0), "holdS": (30.0, 1.0, 3600.0)}),
    "cloud": ("sim", {"irradianceWm2": (150.0, 0.0, 1400.0), "durationS": (120.0, 0.0, 7200.0)}),
    "cell_sag": ("sim", {"cell": (0.0, 0.0, 31.0), "dropV": (0.4, 0.01, 2.0),
                         "durationS": (60.0, 0.0, 7200.0)}),
    "rail_fault": ("sim", {"durationS": (0.0, 0.0, 7200.0)}),
    "gps_loss": ("mav", {"durationS": (30.0, 0.0, 3600.0)}),
    "airspeed_fail": ("mav", {"durationS": (60.0, 0.0, 3600.0)}),
    # Never latched: a blackout nobody remembers to clear is the aircraft's
    # problem, not the drill's.
    "link_loss": ("gs", {"durationS": (20.0, 1.0, 600.0)}),
}

#: What the crew's log calls each kind when a fault has no label of its own.
KIND_NAMES = {
    "gust": "wind gust", "cloud": "cloud", "cell_sag": "battery cell sag",
    "rail_fault": "power rail fault", "gps_loss": "GPS loss",
    "airspeed_fail": "airspeed sensor failure", "link_loss": "telemetry link loss",
}

_RAIL = re.compile(r"^[A-Z0-9_]{1,16}$")
_MODE = re.compile(r"^[A-Z0-9_.]{1,32}$")
MAX_STATIONS = 50
MAX_FAULTS = 50
MAX_MODE_LOG = 200


class OpsPlanError(ValueError):
    """A plan gs will not hold, with the reason naming the offending entry."""


def _num(v: Any, name: str, lo: float, hi: float) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise OpsPlanError(f"{name} must be a number")
    if not lo <= v <= hi:
        raise OpsPlanError(f"{name} must be {lo:g}..{hi:g}, got {v:g}")
    return float(v)


def _text(v: Any, name: str, limit: int, required: bool = False) -> str:
    if v is None and not required:
        return ""
    if not isinstance(v, str) or (required and not v.strip()):
        raise OpsPlanError(f"{name} must be text")
    if len(v) > limit:
        raise OpsPlanError(f"{name} is longer than {limit} characters")
    return v


def validate_ops_plan(plan: Any) -> dict[str, Any]:
    """The plan as gs will hold and broadcast it, defaults filled, or OpsPlanError.

    Strict on shape, because the plan is relayed verbatim to every console and to
    the public viewer, and because a fault's numbers become a disturbance on a
    flying aircraft: an unknown kind or an out-of-range gust is refused here, by
    name, rather than discovered when it fires."""
    if not isinstance(plan, dict):
        raise OpsPlanError("the plan must be an object")
    out: dict[str, Any] = {
        "version": 1,
        "name": _text(plan.get("name"), "name", 80),
        "vlosM": _num(plan.get("vlosM", 1000.0), "vlosM", 50.0, 10000.0),
        "stations": [],
        "faults": [],
    }
    stations = plan.get("stations") or []
    faults = plan.get("faults") or []
    if not isinstance(stations, list) or len(stations) > MAX_STATIONS:
        raise OpsPlanError(f"stations must be a list of at most {MAX_STATIONS}")
    if not isinstance(faults, list) or len(faults) > MAX_FAULTS:
        raise OpsPlanError(f"faults must be a list of at most {MAX_FAULTS}")

    ids: set[str] = set()
    for i, s in enumerate(stations):
        where = f"station {i + 1}"
        if not isinstance(s, dict):
            raise OpsPlanError(f"{where} must be an object")
        sid = _text(s.get("id"), f"{where} id", 64, required=True)
        if sid in ids:
            raise OpsPlanError(f"{where}: id {sid!r} is used twice")
        ids.add(sid)
        role = s.get("role")
        if role not in ROLES:
            raise OpsPlanError(f"{where}: role must be one of {', '.join(ROLES)}")
        out["stations"].append({
            "id": sid, "role": role,
            "name": _text(s.get("name"), f"{where} name", 40),
            "lat": _num(s.get("lat"), f"{where} lat", -90.0, 90.0),
            "lon": _num(s.get("lon"), f"{where} lon", -180.0, 180.0),
            "eyeM": _num(s.get("eyeM", 1.7), f"{where} eyeM", 0.0, 30.0),
        })

    for i, f in enumerate(faults):
        where = f"fault {i + 1}"
        if not isinstance(f, dict):
            raise OpsPlanError(f"{where} must be an object")
        fid = _text(f.get("id"), f"{where} id", 64, required=True)
        if fid in ids:
            raise OpsPlanError(f"{where}: id {fid!r} is used twice")
        ids.add(fid)
        kind = f.get("kind")
        if kind not in FAULT_KINDS:
            raise OpsPlanError(f"{where}: kind must be one of {', '.join(FAULT_KINDS)}")
        spec = FAULT_KINDS[kind][1]
        raw = f.get("params") or {}
        if not isinstance(raw, dict):
            raise OpsPlanError(f"{where}: params must be an object")
        unknown = set(raw) - set(spec) - {"rail"}
        if unknown:
            raise OpsPlanError(f"{where}: {kind} takes no {', '.join(sorted(unknown))}")
        params: dict[str, Any] = {}
        for name, (default, lo, hi) in spec.items():
            params[name] = _num(raw.get(name, default), f"{where} {name}", lo, hi)
        if kind == "cell_sag":
            params["cell"] = int(params["cell"])
        if kind == "rail_fault":
            rail = raw.get("rail", "BATT1")
            if not isinstance(rail, str) or not _RAIL.match(rail):
                raise OpsPlanError(f"{where}: rail must be a board rail name like BATT1")
            params["rail"] = rail

        trig = f.get("trigger") or {"at": "manual"}
        if not isinstance(trig, dict) or trig.get("at") not in ("time", "waypoint", "manual"):
            raise OpsPlanError(f"{where}: trigger must be at time, waypoint or manual")
        if trig["at"] == "time":
            trigger: dict[str, Any] = {"at": "time", "s": _num(trig.get("s"), f"{where} trigger s", 0.0, 86400.0)}
        elif trig["at"] == "waypoint":
            seq = trig.get("seq")
            if isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
                raise OpsPlanError(f"{where}: trigger seq must be a waypoint number")
            trigger = {"at": "waypoint", "seq": seq}
        else:
            trigger = {"at": "manual"}

        expect = f.get("expect")
        if expect is not None:
            if not isinstance(expect, dict) or not isinstance(expect.get("mode"), str) \
                    or not _MODE.match(expect["mode"]):
                raise OpsPlanError(f"{where}: expect.mode must be a mode name like AUTO.RTL")
            expect = {"mode": expect["mode"],
                      "withinS": _num(expect.get("withinS", 30.0), f"{where} expect.withinS", 1.0, 600.0)}

        out["faults"].append({
            "id": fid, "kind": kind,
            "label": _text(f.get("label"), f"{where} label", 80),
            "trigger": trigger, "params": params, "expect": expect,
            "note": _text(f.get("note"), f"{where} note", 500),
        })
    return out


# --- what a fault does -------------------------------------------------------

def sim_records(fault: dict[str, Any]) -> list[dict[str, Any]]:
    """The AircraftSim disturbance records that start a sim-routed fault, times
    relative to now (the API's convention)."""
    p, kind = fault["params"], fault["kind"]
    if kind == "gust":
        # `fromDeg` is where the wind comes FROM, as a forecast or a windsock
        # reads; the sim's wind_n/wind_e are the air's velocity, which points
        # the other way.
        to = math.radians(p["fromDeg"] + 180.0)
        n, e = p["speedMps"] * math.cos(to), p["speedMps"] * math.sin(to)
        # ramp_offset rides on the ambient wind and its turbulence; a ramp would
        # replace them and test the gust in dead air (docs/scenarios-missions.md).
        return [{"path": path, "shape": "ramp_offset", "from": 0.0, "to": round(v, 3),
                 "t0_s": 0.0, "t1_s": p["rampS"]}
                for path, v in (("env.wind_n", n), ("env.wind_e", e))]
    if kind == "cloud":
        return [{"path": "env.irradiance", "shape": "fixed", "value": p["irradianceWm2"], "t0_s": 0.0}]
    if kind == "cell_sag":
        return [{"path": f"battery.cell_v.{p['cell']}", "shape": "offset",
                 "delta": -p["dropV"], "t0_s": 0.0}]
    if kind == "rail_fault":
        return [{"path": f"board.{p['rail']}.fault", "shape": "fixed", "value": 1.0, "t0_s": 0.0}]
    raise ValueError(f"{kind} is not a sim fault")


_INJECT_UNIT = {"gps_loss": "FAILURE_UNIT_SENSOR_GPS", "airspeed_fail": "FAILURE_UNIT_SENSOR_AIRSPEED"}


def inject_command(fault: dict[str, Any], on: bool) -> tuple[int, list[float]]:
    """MAV_CMD_INJECT_FAILURE for a mav-routed fault: (command, params 1..7).
    Instance 0 is every instance, which is what "lose GPS" means."""
    m = mavutil.mavlink
    unit = getattr(m, _INJECT_UNIT[fault["kind"]])
    kind = m.FAILURE_TYPE_OFF if on else m.FAILURE_TYPE_OK
    return m.MAV_CMD_INJECT_FAILURE, [float(unit), float(kind), 0.0, 0.0, 0.0, 0.0, 0.0]


def duration_ms(fault: dict[str, Any]) -> int | None:
    """How long a fired fault lasts before gs clears it, or None for "until
    cleared by hand"."""
    p = fault["params"]
    if fault["kind"] == "gust":
        return int((p["rampS"] + p["holdS"]) * 1000)
    d = p.get("durationS", 0.0)
    return int(d * 1000) if d > 0 else None


def post_json(url: str, body: dict[str, Any], timeout_s: float = 3.0) -> tuple[bool, str]:
    """POST to the sim API. (ok, text); never raises -- an unreachable sim is a
    result to report, not an exception on the daemon's loop."""
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as res:
            res.read()
            return True, "sim accepted"
    except urllib.error.HTTPError as exc:
        try:
            reason = json.loads(exc.read() or b"{}").get("error") or f"HTTP {exc.code}"
        except Exception:
            reason = f"HTTP {exc.code}"
        return False, f"sim refused: {reason}"
    except Exception as exc:
        return False, (f"no sim API at {url.rsplit('/api/', 1)[0]} ({exc.__class__.__name__}); "
                       "start the run through AircraftSim's API (make dev)")


# --- the session -------------------------------------------------------------

class Practice:
    """The shared ops plan, and one practice session against it.

    Owned by the asyncio thread (WS handlers and the 25 Hz tick), with results
    arriving from sim-API worker threads, hence the lock. The effects themselves
    are carried out by the Bridge through `execute`, so this class can be driven
    with a fake clock in tests and nothing in it touches a socket."""

    def __init__(self, enabled: bool, sim_api: str = "http://127.0.0.1:8765",
                 execute: Callable[[str, dict[str, Any]], None] | None = None,
                 changed: Callable[[], None] | None = None) -> None:
        self.enabled = enabled
        self.sim_api = sim_api.rstrip("/")
        self._execute = execute or (lambda action, fault: None)
        self._changed = changed or (lambda: None)
        self._lock = threading.RLock()
        self.plan: dict[str, Any] | None = None
        self.active = False
        self._started_ms: int | None = None
        self._clock_ms: int | None = None     # T+0: the arm after start
        self._events: dict[str, dict[str, Any]] = {}
        self._modes: list[dict[str, Any]] = []
        self._last_mode: str | None = None
        self._last_seq: int | None = None

    # -- plan --
    def set_plan(self, plan: Any) -> dict[str, Any]:
        with self._lock:
            if self.active:
                raise OpsPlanError("stop the practice session before changing the plan")
            self.plan = validate_ops_plan(plan)
            self._events = {}
            return self.plan

    def ops_message(self) -> dict[str, Any] | None:
        with self._lock:
            return None if self.plan is None else {"type": "ops", "plan": self.plan}

    # -- session --
    def refusal(self) -> str | None:
        """Why a session cannot start or a fault cannot fire, or None."""
        if not self.enabled:
            return ("fault injection is off: start gs with --practice, and only "
                    "against a simulated vehicle")
        return None

    def start(self, now_ms: int, armed: bool) -> str:
        with self._lock:
            why = self.refusal()
            if why:
                raise OpsPlanError(why)
            if self.plan is None:
                raise OpsPlanError("share an ops plan first")
            if self.active:
                return "already running"
            self.active = True
            self._started_ms = now_ms
            self._clock_ms = now_ms if armed else None
            self._events = {f["id"]: {"state": "pending"} for f in self.plan["faults"]}
            self._modes = []
            self._last_mode = None
            self._last_seq = None
        self._changed()
        return "practice started" + ("" if armed else "; the clock starts when the vehicle arms")

    def stop(self, now_ms: int) -> str:
        with self._lock:
            if not self.active:
                return "not running"
            for fid in list(self._events):
                self._clear(fid, now_ms, "session stopped")
            for ev in self._events.values():
                if ev["state"] == "pending":
                    ev["state"] = "skipped"
            self.active = False
        self._changed()
        return "practice stopped; every active fault cleared"

    def fire(self, fault_id: str, now_ms: int) -> str:
        with self._lock:
            why = self.refusal()
            if why:
                raise OpsPlanError(why)
            if not self.active:
                raise OpsPlanError("start the practice session first")
            if fault_id not in self._events:
                raise OpsPlanError(f"no fault {fault_id!r} in the shared plan")
            if self._events[fault_id]["state"] in ("firing", "active"):
                raise OpsPlanError("that fault is already active")
            self._fire(fault_id, now_ms, "by hand")
        self._changed()
        return "fired"

    def inject(self, fault: Any, now_ms: int, armed: bool) -> str:
        """Break something now: one fault, made up on the spot, fired at once.

        It joins the plan as a by-hand fault (so it is graded, listed and in
        the debrief like any other), checked by the same rules as a planned
        one. With no session running, one is started: the point is to be one
        click away, not three."""
        with self._lock:
            why = self.refusal()
            if why:
                raise OpsPlanError(why)
            if not isinstance(fault, dict):
                raise OpsPlanError("the fault must be an object")
            base = self.plan or {"version": 1, "name": "", "vlosM": 1000.0, "stations": [], "faults": []}
            plan = validate_ops_plan({**base, "faults": [*base["faults"], {**fault, "trigger": {"at": "manual"}}]})
            fid = plan["faults"][-1]["id"]
            self.plan = plan
            started = not self.active
            if started:
                self.active = True
                self._started_ms = now_ms
                self._clock_ms = now_ms if armed else None
                self._events = {f["id"]: {"state": "pending"} for f in plan["faults"]}
                self._modes = []
                self._last_mode = None
                self._last_seq = None
            else:
                self._events[fid] = {"state": "pending"}
            self._fire(fid, now_ms, "live")
        self._changed()
        return "practice started; fired" if started else "fired"

    def clear(self, fault_id: str, now_ms: int) -> str:
        with self._lock:
            if fault_id not in self._events:
                raise OpsPlanError(f"no fault {fault_id!r} in the shared plan")
            cleared = self._clear(fault_id, now_ms, "by hand")
        self._changed()
        return "cleared" if cleared else "was not active"

    def tick(self, now_ms: int, armed: bool, mode: str | None, mission_seq: int | None) -> None:
        """Advance the session: start the clock, fire what is due, end what has
        run its course, and judge the crew's responses."""
        if not self.active:
            return
        dirty = False
        with self._lock:
            if self._clock_ms is None and armed:
                self._clock_ms = now_ms
                dirty = True
            if mode and mode != self._last_mode:
                self._last_mode = mode
                self._modes.append({"atS": self._t_s(now_ms), "mode": mode})
                del self._modes[:-MAX_MODE_LOG]
                dirty = True
            reached = mission_seq if mission_seq != self._last_seq else None
            self._last_seq = mission_seq
            for f in self.plan["faults"] if self.plan else []:
                ev = self._events.get(f["id"])
                if ev is None:
                    continue
                trig = f["trigger"]
                if ev["state"] == "pending" and armed:
                    due = ((trig["at"] == "time" and self._clock_ms is not None
                            and now_ms - self._clock_ms >= trig["s"] * 1000)
                           or (trig["at"] == "waypoint" and reached == trig["seq"]))
                    if due:
                        self._fire(f["id"], now_ms, "on schedule")
                        dirty = True
                if ev["state"] in ("firing", "active") and ev.get("clearAtMs") is not None \
                        and now_ms >= ev["clearAtMs"]:
                    self._clear(f["id"], now_ms, "duration over")
                    dirty = True
                verdict = ev.get("verdict")
                if verdict and verdict["state"] == "watching":
                    if mode == verdict["mode"]:
                        verdict.update(state="pass", responseS=round((now_ms - ev["firedMs"]) / 1000, 1))
                        dirty = True
                    elif now_ms > verdict["deadlineMs"]:
                        verdict.update(state="fail", text=f"still in {mode or 'an unknown mode'} "
                                                          f"after {verdict['withinS']:g}s")
                        dirty = True
        if dirty:
            self._changed()

    def note_result(self, fault_id: str, phase: str, ok: bool, text: str) -> None:
        """How carrying out a fire or a clear went (from the sim API or PX4's ack)."""
        with self._lock:
            ev = self._events.get(fault_id)
            if ev is None:
                return
            ev[f"{phase}Text"] = text
            if phase == "fire":
                if ok and ev["state"] == "firing":
                    ev["state"] = "active"
                elif not ok:
                    # The fault never happened, so nobody can be graded on it.
                    ev["state"] = "failed"
                    ev.pop("clearAtMs", None)
                    if ev.get("verdict"):
                        ev["verdict"] = None
        self._changed()

    # -- internals (lock held) --
    def _t_s(self, now_ms: int) -> float | None:
        return None if self._clock_ms is None else round((now_ms - self._clock_ms) / 1000, 1)

    def _fault(self, fault_id: str) -> dict[str, Any]:
        return next(f for f in self.plan["faults"] if f["id"] == fault_id)

    def _fire(self, fault_id: str, now_ms: int, how: str) -> None:
        f = self._fault(fault_id)
        dur = duration_ms(f)
        ev = self._events[fault_id] = {
            "state": "firing", "how": how, "firedMs": now_ms, "firedAtS": self._t_s(now_ms),
            "clearAtMs": (now_ms + dur) if dur else None,
            "modeAtFire": self._last_mode,
        }
        if f["expect"]:
            ev["verdict"] = {"state": "watching", "mode": f["expect"]["mode"],
                             "withinS": f["expect"]["withinS"],
                             "deadlineMs": now_ms + int(f["expect"]["withinS"] * 1000)}
        self._execute("fire", f)

    def _clear(self, fault_id: str, now_ms: int, how: str) -> bool:
        ev = self._events[fault_id]
        if ev["state"] not in ("firing", "active"):
            return False
        ev.update(state="cleared", clearedAtS=self._t_s(now_ms), clearedHow=how, clearAtMs=None)
        verdict = ev.get("verdict")
        if verdict and verdict["state"] == "watching" and how == "session stopped":
            verdict.update(state="fail", text="session stopped before a response")
        self._execute("clear", self._fault(fault_id))
        return True

    def message(self, now_ms: int, up_origin_ms: int) -> dict[str, Any]:
        """The session as every console sees it. Times are T+ seconds; `clockUpMs`
        is T+0 on gs's monotonic clock, so a console can run the clock itself
        from each frame's `upMs` instead of gs broadcasting a tick."""
        with self._lock:
            events = []
            for fid, ev in self._events.items():
                out = {k: v for k, v in ev.items() if k not in ("firedMs", "clearAtMs")}
                if ev.get("verdict"):
                    out["verdict"] = {k: v for k, v in ev["verdict"].items() if k != "deadlineMs"}
                if ev.get("clearAtMs") is not None and self._clock_ms is not None:
                    out["clearsAtS"] = round((ev["clearAtMs"] - self._clock_ms) / 1000, 1)
                events.append({"faultId": fid, **out})
            return {
                "type": "practice", "enabled": self.enabled, "active": self.active,
                "clockUpMs": None if self._clock_ms is None else self._clock_ms - up_origin_ms,
                "events": events, "modes": list(self._modes),
            }

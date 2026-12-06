"""What the hub believes from senders it has not authenticated (the JSON feed, plan items, plan
pulls, a wedged console), and what it abandons when the link underneath it changes."""

from __future__ import annotations

import inspect
import os
import threading

os.environ.setdefault("MAVLINK20", "1")

import pytest                                                    # noqa: E402

from gs import bridge as mod                                      # noqa: E402
from gs.bridge import (                                           # noqa: E402
    CLIENT_BACKLOG_MAX_BYTES,
    FEED_KEYS,
    FEED_REFUSED_KEYS,
    PLAN_PULL_COOLDOWN_MS,
    dumps,
    json_value_ok,
    mission_item_fields,
    validate_fence_plan,
)

from _helpers import capturing_loop, stub_bridge, with_manifest    # noqa: E402


def _feed_bridge(**kw):
    return with_manifest(stub_bridge(json_port=0, **kw))


# --- the unauthenticated JSON feed -----------------------------------------

@pytest.mark.parametrize("key, value", [
    ("genW", {"nested": [1, 2, 3]}),    # a dict where a number belongs
    ("genW", "120"),                    # a string that merely looks numeric
    ("genW", True),                     # bool is an int subclass in Python
    ("loadW", "A" * 200_000),           # one packet, every frame, 25 Hz
    ("truthLat", "not-a-latitude"),
    ("truthLat", 500.0),                # out of range, not a reading
    ("truthLon", -2000.0),
    ("daylight", [1] * 10),
    ("cloudCover", 9.0),                # a fraction cannot be 9
])
def test_the_json_feed_cannot_write_unbelievable_values(key, value):
    assert json_value_ok(key, value) is False, (key, value)
    b = _feed_bridge()
    b._apply_json({key: value})
    assert key not in b.latest, f"{key}={value!r} was believed"
    assert b.json_rejected == 1


@pytest.mark.parametrize("key, value", [
    ("genW", 120.5), ("genW", 0), ("truthLat", 37.4), ("truthLat", 0.0), ("truthLon", -122.1),
    ("daylight", 1), ("windN", -1.5), ("sunEpochMs", 1.8e12),
])
def test_believable_values_still_get_through(key, value):
    assert json_value_ok(key, value) is True, (key, value)
    b = _feed_bridge()
    b._apply_json({key: value})
    assert b.latest.get(key) == value
    assert b.json_rejected == 0


def test_a_nan_is_a_reading_that_is_absent_not_a_wrong_type():
    """dumps() renders it null; rejecting it would turn "no reading" into "never seen"."""
    b = _feed_bridge()
    b._apply_json({"genW": float("nan")})
    assert "genW" in b.latest
    assert b.json_rejected == 0


def test_a_packet_of_pure_garbage_does_not_fake_a_live_link():
    """`last_json_at` was set before anything was examined, so one malformed UDP packet from
    anyone in WiFi range reported `alive` with no aircraft; nor may keys the feed does not own."""
    b = _feed_bridge()
    b._apply_json({"genW": "x", "loadW": {"n": 1}})
    b._apply_json({"lat": 37.4, "armed": True, "voltage": 24.8})
    assert b.last_json_at == 0, "a frame with nothing believable counted as telemetry"
    assert b._link_state(mod._mono_ms(), b.last_mav_at or b.last_json_at) == "connecting"


@pytest.mark.parametrize("vehicle", [None, (1, 1)])
def test_the_feed_cannot_write_a_value_mavlink_owns(vehicle):
    """One owner per key, vehicle or not: one unauthenticated packet could set the battery number
    an operator comes home on. gs names the keys it ignored, once per key."""
    assert not FEED_KEYS & FEED_REFUSED_KEYS
    b = _feed_bridge()
    said = []
    b._broadcast = said.append
    b._vehicle = vehicle
    b.latest.update({"voltage": 24.8, "current": 3.1, "batteryRemaining": 71})
    for _ in range(3):
        b._apply_json({"voltage": 0.1, "current": 0, "batteryRemaining": 5,
                       "lat": 1.0, "mode": "MANUAL", "armed": True, "genW": 80.0})
    assert (b.latest["voltage"], b.latest["current"], b.latest["batteryRemaining"]) == (24.8, 3.1, 71)
    assert not {"lat", "mode"} & set(b.latest) and b.latest.get("armed") is not True
    assert b.latest["genW"] == 80.0
    assert len(said) == 1 and said[0]["type"] == "statustext"
    for key in ("armed", "batteryRemaining", "current", "lat", "mode", "voltage"):
        assert key in said[0]["text"]
    b._apply_json({"targetLat": 37.4})              # a key not named yet is named once too
    assert len(said) == 2 and "targetLat" in said[1]["text"] and "voltage" not in said[1]["text"]


def test_one_packet_cannot_bloat_every_telemetry_frame():
    """Measured before the cap: a 200 kB `mode` rode every 25 Hz frame, 5 MB/s per client."""
    b = _feed_bridge()
    b._apply_json({"mode": "A" * 200_000})
    assert len(dumps(dict(b.latest))) < 10_000


def test_the_json_feed_bind_address_can_be_narrowed():
    """`--ws-host` existed for the command socket; the feed was pinned to every interface."""
    b = _feed_bridge(json_host="127.0.0.1")
    assert b.json_host == "127.0.0.1"
    assert b.status()["jsonHost"] == "127.0.0.1"


# --- plan item coordinates -------------------------------------------------

@pytest.mark.parametrize("kind", [
    "waypoint", "loiter_unlim", "loiter_time", "loiter_turns",
    "fence_inclusion", "fence_exclusion",
    "fence_circle_inclusion", "fence_circle_exclusion", "rally",
])
def test_an_item_that_needs_a_position_refuses_to_default_to_the_null_island(kind):
    """A missing or null coordinate became 0/0 silently: a fence or a rally point (where the
    aircraft diverts to) off the coast of Africa."""
    params = {"vertexCount": 3} if kind.startswith("fence_i") or kind.startswith("fence_e") else {}
    if kind.startswith("fence_circle"):
        params = {"radius": 50}
    with pytest.raises(ValueError, match="lat is required"):
        mission_item_fields(0, {"kind": kind, "alt": 50, "params": params})
    with pytest.raises(ValueError, match="lon is required"):
        mission_item_fields(0, {"kind": kind, "lat": 37.4, "alt": 50, "params": params})


@pytest.mark.parametrize("item", [{"kind": "takeoff", "alt": 30}, {"kind": "land"}, {"kind": "rtl"}])
def test_items_that_mean_here_may_still_omit_a_position(item):
    """A PX4 convention: takeoff and land at lat/lon 0 mean "at the current position"."""
    f = mission_item_fields(0, item)
    assert f["x"] == 0 and f["y"] == 0


@pytest.mark.parametrize("item, complaint", [
    # build_command already refuses a `takeoff` verb with alt <= 0; the mission item was sent.
    ({"kind": "takeoff", "alt": 0}, "alt must be above 0"),
    ({"kind": "takeoff", "alt": -5}, "alt must be above 0"),
    # Past about +/-214 degrees the 1e7 scaling overflows int32 and was reported as a radio
    # "timeout", after MISSION_COUNT had already left PX4 mid-transfer.
    ({"kind": "waypoint", "lat": 500.0, "lon": 0.0, "alt": 50}, "outside"),
    ({"kind": "waypoint", "lat": 0.0, "lon": 2000.0, "alt": 50}, "outside"),
    ({"kind": "waypoint", "lat": 91.0, "lon": 0.0, "alt": 50}, "outside"),
    ({"kind": "waypoint", "lat": float("nan"), "lon": -122.1, "alt": 50}, "finite"),
])
def test_an_item_that_cannot_be_flown_is_refused_before_it_is_sent(item, complaint):
    with pytest.raises(ValueError, match=complaint):
        mission_item_fields(0, item)


def test_a_fence_with_no_coordinates_no_longer_passes_validation():
    """validate_fence_plan checked vertex counts and radii, never the coordinates."""
    plan = [{"kind": "fence_inclusion", "params": {}} for _ in range(3)]
    checked = validate_fence_plan(plan)          # count check still passes
    with pytest.raises(ValueError, match="required"):
        [mission_item_fields(i, it) for i, it in enumerate(checked)]


# --- a link reopen abandons what belonged to the old link ------------------

def test_a_link_reopen_abandons_every_in_flight_handshake():
    """Unplug the autopilot, attach a radio to another aircraft, and an arm still in `_pending`
    was retransmitted on the NEW link and reported accepted/timeout to the client."""
    events: list = []
    b = stub_bridge()
    b._loop = capturing_loop(events)
    b._vehicle = (7, 1)
    b._pending["c1"] = {"mav_cmd": 400, "params": [1, 0, 0, 0, 0, 0, 0],
                        "tries": 1, "at": 0}
    b._param_set_pending["MAV_SYS_ID"] = {"id": "p1", "name": "MAV_SYS_ID",
                                          "value": 2, "tries": 1, "at": 0}
    b._mission = {"op": "upload", "id": "m1", "rtype": "mission",
                  "ack_type": "mission_ack", "items": [], "seq": 0,
                  "tries": 1, "at": 0, "count": 1}

    b._on_reopen()

    assert b._pending == {}, "an arm survived the link it was addressed to"
    assert b._param_set_pending == {}
    assert b._mission is None
    assert b._vehicle is None
    # All three are told the link went away, not "timeout", which points at the radio.
    failed = [e for e in events if e.get("ok") is False]
    assert len(failed) == 3, events
    assert {e.get("text") for e in failed} == {"link reopened"}, events
    assert {e.get("id") for e in failed} == {"c1", "p1", "m1"}, events


def test_a_reopen_takes_the_lock_for_the_state_the_other_threads_read():
    """`_vehicle` and `_src_at` were written unlocked, so on every reconnect the feed could see
    "no vehicle locked" mid-flight and accept position and armed state from anyone."""
    class SpyLock:
        """A real lock that records whether it is held."""

        def __init__(self):
            self._lock = threading.Lock()
            self.held = False
            self.entered = 0

        def __enter__(self):
            self.entered += 1
            self.held = True
            return self._lock.__enter__()

        def __exit__(self, *exc):
            self.held = False
            return self._lock.__exit__(*exc)

    b = stub_bridge()
    b._loop = capturing_loop([])
    b._vehicle = (7, 1)
    b._src_at["attitude"] = 123
    spy = SpyLock()
    b._lock = spy
    seen: list[bool] = []       # the lock state at the moment `_src_at` is cleared

    class WatchedDict(dict):
        def __delitem__(self, key):
            seen.append(spy.held)
            super().__delitem__(key)

    b._src_at = WatchedDict(b._src_at)
    b._on_reopen()
    assert seen == [True], (
        "_on_reopen cleared `_src_at` outside the lock that every other access "
        f"to it takes (lock held during clear: {seen})")
    assert b._vehicle is None and b._src_at == {}
    assert spy.entered >= 1


# --- the console fan-out ---------------------------------------------------

class _FakeTransport:
    def __init__(self, buffered: int):
        self._buffered = buffered

    def get_write_buffer_size(self) -> int:
        return self._buffered


class _FakeClient:
    def __init__(self, buffered: int):
        self.transport = _FakeTransport(buffered)
        self.closed_with: tuple | None = None

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed_with = (code, reason)


def test_a_console_that_cannot_keep_up_is_dropped():
    """`websockets.broadcast` is not flow-controlled: a wedged console's backlog is this
    process's memory, on a Pi, in the flight-critical daemon."""
    b = stub_bridge()
    fast = _FakeClient(0)
    slow = _FakeClient(CLIENT_BACKLOG_MAX_BYTES + 1)
    b._clients = {fast, slow}
    assert b._drop_slow_clients() == 1
    assert slow not in b._clients and fast in b._clients
    assert b.clients_dropped == 1
    assert b.status()["clientsDropped"] == 1


def test_dropping_the_commander_releases_authority_rather_than_stranding_it():
    """Dropping the commander's socket silently would leave an inert command bar, unexplained."""
    b = stub_bridge()
    slow = _FakeClient(CLIENT_BACKLOG_MAX_BYTES + 1)
    b._clients = {slow}
    b._commander = slow
    b._drop_slow_clients()
    assert b._commander is None


@pytest.mark.parametrize("client", [
    # A drop costs command authority until reconnect, so the threshold sits well past what the
    # 5 s ping cycle already allows (~10 s of 25 Hz telemetry).
    _FakeClient(CLIENT_BACKLOG_MAX_BYTES - 1),
    type("Bare", (), {})(),             # no transport at all
], ids=["a_little_behind", "no_transport"])
def test_a_console_that_is_not_wedged_is_left_alone(client):
    b = stub_bridge()
    b._clients = {client}
    assert b._drop_slow_clients() == 0
    assert client in b._clients


def test_every_broadcast_runs_the_slow_client_check():
    """The relay's version of this guard sat in a helper nothing ever called. Pin the call."""
    assert inspect.getsource(mod.Bridge).count("websockets.broadcast(self._clients, payload)") >= 1
    assert "self._drop_slow_clients()" in inspect.getsource(mod.Bridge._do_broadcast)


def test_the_plan_pull_cooldown_is_a_real_bound():
    """A pull holds gs's single mission slot for up to ~4.5 s, and pulls had no cooldown: a loop
    of them refused the operator's own geofence upload as "busy"."""
    assert 0 < PLAN_PULL_COOLDOWN_MS <= 60_000

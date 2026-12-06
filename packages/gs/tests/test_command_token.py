"""Watching the aircraft is open; arming it is not.

gs binds 0.0.0.0 on an open flight-line WiFi and gave authority to whoever claimed first.
The token gates ONE message, the claim, because that is the only door to authority."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import io
import json
import os

import pytest

os.environ.setdefault("MAVLINK20", "1")

from pymavlink.dialects.v20 import common as m         # noqa: E402

from gs.__main__ import _print_status                  # noqa: E402
from gs.bridge import _TRIMMABLE, Bridge               # noqa: E402

TOKEN = "correct-horse-battery-staple"


def _b(**kw):
    kw.setdefault("mavlink_endpoint", "udpin:127.0.0.1:1")
    return Bridge(**kw)


class Sock:
    """A websocket that remembers what gs said to it."""

    def __init__(self):
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))

    def acks(self):
        return [m for m in self.sent if m.get("type") == "ack"]


def _run(scenario, **kw):
    """Run `scenario(bridge)` on a loop the bridge knows as its own."""
    async def main():
        b = _b(**kw)
        b._loop = asyncio.get_running_loop()
        await scenario(b)
    asyncio.run(main())


async def _say(b, ws, **msg):
    await b._on_ws_message(ws, json.dumps(msg))


async def _claim(b, ws, token=None, force=False, cid="c1"):
    msg = {"type": "claim", "id": cid, "force": force}
    if token is not None:
        msg["token"] = token
    await _say(b, ws, **msg)


def _printed(snap) -> str:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        _print_status(snap)
    return buf.getvalue()


@pytest.mark.parametrize("offered,granted", [(None, False), ("hunter2", False), (TOKEN, True)])
def test_only_the_right_token_takes_command(offered, granted):
    async def scenario(b):
        ws = Sock()
        await _claim(b, ws, token=offered)
        assert b._commander is (ws if granted else None), offered
        ack = ws.acks()[-1]
        assert ack["ok"] is granted
        if offered is None:
            assert "token" in ack["text"].lower(), ack["text"]
    _run(scenario, command_token=TOKEN)


def test_a_forced_takeover_still_needs_the_token():
    """`force` is a flag the attacker also sets, so it must not be a way around the secret."""
    async def scenario(b):
        good, bad = Sock(), Sock()
        await _claim(b, good, token=TOKEN)
        assert b._commander is good
        await _claim(b, bad, token="hunter2", force=True, cid="c2")
        assert b._commander is good, "force walked past the token"
    _run(scenario, command_token=TOKEN)


@pytest.mark.parametrize("msg", [
    {"type": "command", "id": "x1", "mav_cmd": int(m.MAV_CMD_COMPONENT_ARM_DISARM),
     "params": [1, 0, 0, 0, 0, 0, 0]},
    {"type": "param_set", "id": "x2", "name": "FW_AIRSPD_TRIM", "value": 15.0, "ptype": 9},
    {"type": "mission_push", "id": "x3", "items": []},
    {"type": "fence_push", "id": "x4", "items": []},
    # `param_refresh` is deliberately absent: a read, open to viewers (H22), rate-limited below.
], ids=lambda msg: msg["type"])
def test_every_privileged_message_is_refused_without_authority(msg):
    """Gating only the claim is safe only if authority really gates everything else."""
    async def scenario(b):
        ws = Sock()
        await _claim(b, ws, token="nope")        # never becomes commander
        assert b._commander is None
        ws.sent.clear()
        await _say(b, ws, **msg)
        # `ack` or `param_ack`: what matters is ok:false and a reason, not the wrapper.
        refused = [a for a in ws.sent if a.get("ok") is False]
        assert refused, f"{msg['type']} was not refused outright: {ws.sent}"
        assert any("not commander" in (a.get("text") or "")
                   for a in refused), f"{msg['type']} gave no reason: {refused}"
    _run(scenario, command_token=TOKEN)


def test_telemetry_is_not_gated_because_watching_is_the_point():
    """A spectator on the hub's WiFi should see the aircraft fly."""
    b = _b(command_token=TOKEN)
    assert b._token_ok(None) is False            # cannot command
    assert "token" not in inspect.getsource(b._broadcast), "the broadcast grew a token check"


def test_an_unset_token_keeps_the_old_behaviour_deliberately():
    """Unsecured is a configuration (bench, SITL), announced at startup, not an accident."""
    async def scenario(b):
        ws = Sock()
        await _claim(b, ws)
        assert b._commander is ws
    _run(scenario, command_token="")
    assert _b(command_token="").status()["commandTokenRequired"] is False
    assert _b(command_token=TOKEN).status()["commandTokenRequired"] is True


def test_the_token_itself_is_never_in_the_status_snapshot():
    """Status is broadcast to every client, including those that could not claim."""
    assert TOKEN not in json.dumps(_b(command_token=TOKEN).status())


def test_a_viewer_cannot_hold_the_link_by_re_reading_parameters():
    """A walk is ~10 s of 30% of a 57600 radio, so a viewer repeating it holds that share
    for the whole flight. The commander is exempt: after a reboot the pilot must re-read."""
    async def scenario(b):
        pilot, viewer = Sock(), Sock()
        await _claim(b, pilot)
        assert b._commander is pilot

        await _say(b, viewer, type="param_refresh", id="v1")
        assert not b._param_queue.empty(), "a viewer's first refresh was refused"
        while not b._param_queue.empty():
            b._param_queue.get_nowait()

        viewer.sent.clear()
        await _say(b, viewer, type="param_refresh", id="v2")
        assert b._param_queue.empty(), "a viewer re-read the whole set immediately"
        told = [x for x in viewer.sent if x.get("error")]
        assert told and "shared" in told[-1]["error"], told
        assert "again in" in told[-1]["error"], "did not say when it could retry"

        await _say(b, pilot, type="param_refresh", id="p1")
        assert not b._param_queue.empty(), "the commander was rate-limited"
    _run(scenario)


def test_the_token_rides_on_the_claim_and_nothing_else_needs_one():
    """A per-message gate is a list that is wrong the first time somebody adds a message."""
    src = inspect.getsource(Bridge._on_ws_message)
    assert src.count("_token_ok") == 1, "the token check spread beyond the claim"
    claim_part = src[src.index('mtype == "claim"'):src.index('elif mtype == "command"')]
    assert "_token_ok" in claim_part, "the token check is not on the claim"


@pytest.mark.parametrize("offer,ok", [("", False), (None, False), (0, False), (TOKEN, True)])
def test_an_empty_offer_is_not_equal_to_an_unset_token(offer, ok):
    """`secrets.compare_digest("", "")` is True: a configured token demands a non-empty match."""
    assert _b(command_token=TOKEN)._token_ok(offer) is ok


@pytest.mark.parametrize("token,expected", [(TOKEN, "REQUIRED"), ("", "not set")])
def test_status_says_whether_a_token_is_required_without_leaking_it(token, expected):
    """`commandant status` is what somebody runs when the console will not let them arm."""
    out = _printed(_b(command_token=token).status())
    assert expected in out, out
    assert TOKEN not in out, "printed the token itself"


def test_status_names_the_streams_gs_asked_the_vehicle_to_stop():
    """Otherwise someone hunts a flight log for a message gs deliberately turned off."""
    b = _b()
    b._trim_at[_TRIMMABLE["ODOMETRY"]] = 1
    out = _printed(b.status())
    assert "ODOMETRY" in out
    assert "reads none of these" in out


# --- who may open the socket at all ---------------------------------------------------

def test_gs_refuses_to_serve_beyond_this_machine_without_a_token():
    from gs.bridge import exposure_refusal
    assert exposure_refusal("127.0.0.1", "") is None
    assert exposure_refusal("::1", "") is None
    assert exposure_refusal("0.0.0.0", TOKEN) is None
    assert "no command token" in exposure_refusal("0.0.0.0", "")
    with pytest.raises(ValueError, match="no command token"):
        _b(ws_host="0.0.0.0")
    assert _b().ws_host == "127.0.0.1"          # the default reaches this machine only


def test_a_page_from_another_origin_cannot_open_the_socket(ports):
    import websockets
    from _helpers import run_served, ws_bridge, ws_url
    from gs import protocol as P
    from gs.bridge import origin_allowed
    assert origin_allowed(None, P.DEFAULT_CONSOLE_ORIGINS)         # not a browser
    assert origin_allowed("http://localhost:4300/", P.DEFAULT_CONSOLE_ORIGINS)
    assert not origin_allowed("https://evil.example", P.DEFAULT_CONSOLE_ORIGINS)
    bridge = ws_bridge(ports, loops=(), console_origins=("http://commandant.local",))

    async def scenario():
        with pytest.raises(websockets.InvalidStatus) as refused:
            async with websockets.connect(ws_url(ports), origin="https://evil.example"):
                pass
        assert refused.value.response.status_code == 403
        async with websockets.connect(ws_url(ports), origin="http://commandant.local") as ws:
            await ws.send(json.dumps({"type": "claim", "id": "c1"}))
            assert json.loads(await asyncio.wait_for(ws.recv(), 2))
        assert bridge.origin_refused == 1

    run_served(bridge, scenario)

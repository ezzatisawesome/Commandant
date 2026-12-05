"""The /console page's protocol (docs/ws-contract.md, "The console"): every
write's journey told to every console, the raw allowlist, and the scripts folder."""

from __future__ import annotations

import json

import pytest
import websockets
from _helpers import (
    ack_for,
    claim,
    m,
    recv_until,
    run_served,
    send,
    start_px4,
    ws_bridge,
    ws_url,
)

from gs import bridge as bridgemod
from gs import console


def _ack_commands(px4, got):
    if got.get_type() == "COMMAND_LONG":
        px4.mav.command_ack_send(got.command, m.MAV_RESULT_ACCEPTED)


def _log(ws, rid, phase):
    return recv_until(ws, lambda x: x.get("type") == "cmd_log" and x.get("cmd") == rid
                      and x.get("phase") == phase, tries=200)


def test_a_command_is_told_to_every_console_with_who_and_why(ports):
    """The commander's arm reaches a second console as sent then final, with
    the commander's name and the script line it came from."""
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _ack_commands)

    async def scenario():
        async with websockets.connect(ws_url(ports)) as pilot, websockets.connect(ws_url(ports)) as watcher:
            assert (await claim(pilot, name="you@laptop"))["ok"] is True
            await send(pilot, type="command", id="a1", name="arm", args={},
                       via="script preflight.cmd run 1 line 3")
            sent = await _log(watcher, "a1", "sent")
            assert sent is not None, "the other console never heard the command"
            assert sent["by"] == "you@laptop"
            assert sent["via"] == "script preflight.cmd run 1 line 3"
            assert sent["mavCmd"] == 400 and sent["params"][0] == 1
            final = await _log(watcher, "a1", "final")
            assert final is not None and final["ok"] is True and "by" not in final
            assert (await ack_for(pilot, "a1", "ack"))["ok"] is True     # the asker's own ack still comes

    run_served(bridge, scenario, stop=stop)


def test_a_refused_write_is_told_and_a_late_console_gets_the_history(ports):
    """The commander's refused write is everyone's to see, late consoles included;
    a write from a console without command is told to it alone."""
    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws, websockets.connect(ws_url(ports)) as other:
            await send(other, type="command", id="o1", name="arm", args={})     # never claimed
            assert (await ack_for(other, "o1", "ack"))["text"] == "not commander"
            assert (await claim(ws))["ok"] is True
            await send(ws, type="command", id="x1", name="frob", args={})
            refused = await _log(ws, "x1", "refused")
            assert refused is not None and refused["ok"] is False and "frob" in refused["text"]
        async with websockets.connect(ws_url(ports)) as late:
            hist = await recv_until(late, lambda x: x.get("type") == "cmd_history")
            assert hist is not None and [e["cmd"] for e in hist["items"]] == ["x1"]

    run_served(ws_bridge(ports), scenario)


def test_a_retry_is_told(monkeypatch, ports):
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 50)     # nobody answers: it resends, then times out

    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            assert (await claim(ws))["ok"] is True
            await send(ws, type="command", id="t1", name="takeoff", args={"alt": 30})
            resent = await _log(ws, "t1", "resent")
            assert resent is not None and resent["try"] == 2
            final = await _log(ws, "t1", "final")
            assert final is not None and final["ok"] is False and final["text"] == "timeout"

    run_served(ws_bridge(ports), scenario)


def test_raw_commands_are_off_without_an_allowlist(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            assert (await claim(ws))["ok"] is True
            await send(ws, type="command_raw", id="r1", command=192, params=[0] * 7)
            ack = await ack_for(ws, "r1", "ack")
            assert ack["ok"] is False and "raw commands are off" in ack["text"]

    run_served(ws_bridge(ports), scenario)


def test_raw_command_only_from_the_allowlist(tmp_path, ports):
    allow = tmp_path / "raw.toml"
    allow.write_text('[[allow]]\ncommand = 192\nname = "MAV_CMD_DO_REPOSITION"\nreason = "fly to a point"\n')
    bridge = ws_bridge(ports, raw_allow=str(allow))
    stop = start_px4(ports["mav"], _ack_commands)

    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            assert (await claim(ws))["ok"] is True
            await send(ws, type="command_raw", id="r1", command=31000, params=[0] * 7)
            no = await ack_for(ws, "r1", "ack")
            assert no["ok"] is False and no["text"] == "command 31000 is not in raw.toml"     # the file's name, not its path
            await send(ws, type="command_raw", id="r2", command=192, params=[-1, 1, 0, 0])
            bad = await ack_for(ws, "r2", "ack")
            assert bad["ok"] is False and "7" in bad["text"]
            await send(ws, type="command_raw", id="r3", command=192, params=[-1, 1, 0, 0, 37.4, -122.2, 80])
            ok = await ack_for(ws, "r3", "ack")
            assert ok["ok"] is True

    run_served(bridge, scenario, stop=stop)


@pytest.mark.parametrize("text, why", [
    ("", "one or more"),
    ('[[allow]]\ncommand = 192\nname = "x"\n', "exactly"),
    ('[[allow]]\ncommand = 192\nname = "x"\nreason = "y"\nextra = 1\n', "exactly"),
    ('[[allow]]\ncommand = 192\nname = "x"\nreason = "y"\n[[allow]]\ncommand = 192\nname = "x"\nreason = "y"\n', "twice"),
    ('[[allow]]\ncommand = true\nname = "x"\nreason = "y"\n', "0..65535"),
])
def test_a_bad_allowlist_is_refused(tmp_path, text, why):
    f = tmp_path / "raw.toml"
    f.write_text(text)
    with pytest.raises(console.ConsoleError, match=why):
        console.load_raw_allow(str(f))


def test_scripts_list_read_and_save(tmp_path, ports):
    (tmp_path / "preflight.cmd").write_text("arm\nmode mission\n")
    (tmp_path / "notes.txt").write_text("not a script")
    bridge = ws_bridge(ports, scripts_dir=str(tmp_path))

    async def scenario():
        async with websockets.connect(ws_url(ports)) as pilot, websockets.connect(ws_url(ports)) as watcher:
            await send(watcher, type="scripts_list", id="l1")
            listed = await ack_for(watcher, "l1", "scripts")
            assert [(i["name"], i["lines"]) for i in listed["items"]] == [("preflight.cmd", 2)]
            await send(watcher, type="script_get", id="g1", name="preflight.cmd")
            assert (await ack_for(watcher, "g1", "script"))["text"] == "arm\nmode mission\n"
            await send(watcher, type="script_save", id="s0", name="x.cmd", text="arm\n")
            assert (await ack_for(watcher, "s0", "script_ack"))["text"] == "not commander"
            for i, bad in enumerate(("../escape.cmd", "x.txt", ".hidden.cmd", 7, "x.cmd\n")):
                await send(watcher, type="script_get", id=f"gb{i}", name=bad)
                got = await ack_for(watcher, f"gb{i}", "script")
                assert got["ok"] is False and "name" in got["text"], bad
            assert (await claim(pilot))["ok"] is True
            await send(pilot, type="script_save", id="s1", name="loiter.cmd", text="mode loiter\n")
            assert (await ack_for(pilot, "s1", "script_ack"))["ok"] is True
            fresh = await recv_until(watcher, lambda x: x.get("type") == "scripts" and x.get("id") is None)
            assert sorted(i["name"] for i in fresh["items"]) == ["loiter.cmd", "preflight.cmd"]

    run_served(bridge, scenario)
    assert (tmp_path / "loiter.cmd").read_text() == "mode loiter\n"
    assert not (tmp_path / "escape.cmd").exists()


def test_scripts_are_refused_without_a_folder(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            await send(ws, type="scripts_list", id="l1")
            got = await ack_for(ws, "l1", "scripts")
            assert got["ok"] is False and "--scripts" in got["text"]

    run_served(ws_bridge(ports), scenario)


def test_another_console_cannot_rewrite_a_command_by_quoting_its_id(ports):
    """A viewer that reuses the commander's id (it is in every cmd_log) is
    turned away without touching the commander's log: the arm still gets its
    real verdict, and nobody is told it was refused."""
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _ack_commands)

    async def scenario():
        async with websockets.connect(ws_url(ports)) as pilot, websockets.connect(ws_url(ports)) as viewer:
            assert (await claim(pilot, name="pilot"))["ok"] is True
            await send(pilot, type="command", id="a1", name="arm", args={})
            assert await _log(viewer, "a1", "sent") is not None
            await send(viewer, type="command", id="a1", name="disarm", args={})
            await send(viewer, type="script_save", id="a1", name="x.cmd", text="")
            final = await _log(viewer, "a1", "final")
            assert final is not None and final["ok"] is True, "the arm's verdict was lost or rewritten"
        assert not [e for e in bridge._cmd_ring if e["phase"] == "refused"], list(bridge._cmd_ring)

    run_served(bridge, scenario, stop=stop)


def test_param_set_is_told_and_the_relay_never_hears_who(ports):
    bridge = ws_bridge(ports)
    offered = []
    class Relay:                    # the hosted viewer's uplink, recording what it is offered
        connected, sent, dropped = True, 0, 0

        def offer(self, payload, kind):
            offered.append((kind, payload))

        async def run(self):
            return None

    bridge.relay = Relay()

    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            assert (await claim(ws, name="you@laptop"))["ok"] is True
            await send(ws, type="param_set", id="p1", name="FW_AIRSPD_TRIM", value=11.5, via="script t.cmd run 1 line 1")
            sent = await _log(ws, "p1", "sent")
            assert (sent["name"], sent["value"], sent["by"]) == ("FW_AIRSPD_TRIM", 11.5, "you@laptop")

    run_served(bridge, scenario)
    told = [json.loads(p) for kind, p in offered if kind == "cmd_log"]
    assert told and all("by" not in e and "via" not in e for e in told), told


def test_pack_and_stream_cannot_be_allowlisted_raw(tmp_path):
    for cmd, verb in ((31011, "pack"), (511, "stream")):
        f = tmp_path / "raw.toml"
        f.write_text(f'[[allow]]\ncommand = {cmd}\nname = "x"\nreason = "y"\n')
        with pytest.raises(console.ConsoleError, match=verb):
            console.load_raw_allow(str(f))


def test_a_refused_claim_keeps_no_name_and_viewers_cannot_fill_the_log(ports):
    """Without the hub token a console's claim is refused and its name is not
    kept; its writes never reach the shared log or the public viewer."""
    bridge = ws_bridge(ports, command_token="secret")
    offered = []

    class Relay:
        connected, sent, dropped = True, 0, 0

        def offer(self, payload, kind):
            offered.append((kind, payload))

        async def run(self):
            return None

    bridge.relay = Relay()

    async def scenario():
        async with websockets.connect(ws_url(ports)) as pilot, websockets.connect(ws_url(ports)) as spoof:
            assert (await claim(pilot, name="pilot", token="secret"))["ok"] is True
            assert (await claim(spoof, cid="s0", name="pilot"))["ok"] is False
            await send(pilot, type="command", id="a1", name="arm", args={})
            assert await _log(pilot, "a1", "sent") is not None
            for i in range(250):
                await send(spoof, type="command", id=f"x{i}", name="hello world", args={})
            assert (await ack_for(spoof, "x249", "ack"))["text"] == "not commander"

    run_served(bridge, scenario)
    assert [e["cmd"] for e in bridge._cmd_ring if e["phase"] == "sent"] == ["a1"], "the commander's arm was evicted"
    assert all(e["cmd"] == "a1" for e in bridge._cmd_ring)
    assert not [p for kind, p in offered if kind == "cmd_log" and "hello" in p]


def test_a_write_that_breaks_gs_is_answered_under_its_own_id(ports):
    async def scenario():
        async with websockets.connect(ws_url(ports)) as ws:
            assert (await claim(ws))["ok"] is True
            await ws.send('{"type":"command","id":"s1","name":"set_message_interval","args":{"msgId":Infinity,"hz":5}}')
            ack = await ack_for(ws, "s1", "ack")
            assert ack is not None and ack["ok"] is False
            await send(ws, type="command", id="s1", name="land", args={})       # the id is free again
            again = await ack_for(ws, "s1", "ack")
            assert again["text"] != "request id already in use"

    run_served(ws_bridge(ports), scenario)


def test_script_text_must_be_unicode_and_names_are_whole(tmp_path):
    s = console.Scripts(str(tmp_path))
    with pytest.raises(console.ConsoleError, match="Unicode"):
        s.save("x.cmd", "\ud800")
    with pytest.raises(console.ConsoleError, match="name"):
        s.save("x.cmd\n", "arm\n")
    (tmp_path / "big.cmd").write_bytes(b"arm\n" * (console.SCRIPT_MAX_BYTES // 2))
    with pytest.raises(console.ConsoleError, match="KiB"):
        s.read("big.cmd")
    assert [i["name"] for i in s.list()] == ["big.cmd"]

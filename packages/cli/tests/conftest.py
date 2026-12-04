"""A fake hub for both suites: every command is recorded, none is run."""

from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest

from commandant_cli import hub
from commandant_cli import main as cli_main

RADIO = ["--radio", "udpin:0.0.0.0:14550"]


class Machine:
    def __init__(self, monkeypatch, tmp_path):
        self.mp = monkeypatch
        self.calls: list[list[str]] = []    # argv of everything run
        self.kw: list[dict] = []            # and what subprocess.run was given with it
        self.stdout = ""                    # what every command prints
        self.rc = lambda cmd: 0             # every command's exit code
        self.repo = tmp_path / "repo"
        self.repo.mkdir()
        self.gs_env = tmp_path / "gs.env"
        monkeypatch.setattr(hub.subprocess, "run", self._run)
        monkeypatch.setattr(hub, "GS_ENV", str(self.gs_env))
        self.user(0, "root")

    def _run(self, cmd, check=False, **kw):
        self.calls.append(list(cmd))
        self.kw.append(kw)
        rc = self.rc(cmd)
        if isinstance(rc, Exception):
            raise rc
        if check and rc:
            raise subprocess.CalledProcessError(rc, cmd)
        return SimpleNamespace(returncode=rc, stdout=self.stdout, stderr="")

    def patch(self, **attrs):
        for name, value in attrs.items():
            self.mp.setattr(hub, name, value)

    def user(self, uid: int, name: str) -> None:
        self.mp.setattr(hub.os, "geteuid", lambda: uid)
        self.patch(_current_user=lambda: name)

    def which(self, found) -> None:
        """Which tools exist: True for all, False for none."""
        self.mp.setattr(hub.shutil, "which", lambda b: f"/usr/bin/{b}" if found else None)

    def flat(self, calls=None) -> str:
        return " ".join(" ".join(c) for c in (self.calls if calls is None else calls))

    def ready(self, tmp_path, *, systemd=True, backend=hub.NETWORKMANAGER, addrs=(), active=(),
              wifi=("wlp2s0",)) -> None:
        """A machine that passes preflight, with one thing changed per test."""
        real_path = hub.Path
        run = tmp_path / "run-systemd"
        if systemd:
            run.mkdir(exist_ok=True)
        self.patch(Path=lambda p, *a: run if p == "/run/systemd/system" else real_path(p, *a),
                   _network_backend=lambda: backend, _iface_addresses=lambda iface: list(addrs),
                   _active=lambda unit: unit in active, _wifi_ifaces=lambda: list(wifi))

    def idle(self, gs_status=None) -> None:
        """The lifecycle verbs with install and status stubbed, and gs answering
        `gs_status` (None: no gs to ask, and none running)."""
        self.patch(cmd_install=lambda a: self.calls.append(["install"]) or 0,
                   cmd_status=lambda a: 0, _saved=lambda elevate=False: {},
                   _declared_radio=lambda o: True, _gs_status=lambda o: gs_status,
                   _active=lambda unit: False)

    def install(self, argv=None, *, saved=None, gs_env=None, rc=0, preflight=False, as_user=None):
        """cmd_install end to end on the fake. Returns {dest: (text, mode)} written;
        the AP it built is in .ap, the build steps it ran in .built."""
        self.written: dict[str, tuple[str, str]] = {}
        self.ap: dict = {}
        self.built: list[list[str]] = []

        def build(user, cmd, cwd=None, check=True):
            self.built.append(cmd)
            return as_user(cmd) if as_user else 0
        self.patch(_saved=lambda elevate=False: dict(saved or {}),
                   _install_packages=lambda b, skip: True, _ensure_home=lambda user: None,
                   _as_user=build,
                   _install_text=lambda text, dest, mode: self.written.update({dest: (text, mode)}),
                   _ap_networkmanager=lambda o, set_country=True: self.ap.update(
                       o=o, set_country=set_country),
                   _ap_hostapd=lambda o: self.ap.update(o=o))
        if not preflight:
            self.patch(_preflight=lambda o, force: hub.NETWORKMANAGER)
        self.gs_env.unlink(missing_ok=True)
        if gs_env is not None:
            self.gs_env.write_text(gs_env)
        if argv is None:    # a first install must be told the radio; an update finds it
            argv = RADIO if gs_env is None else []
        assert cli_main.main(["install", "--repo", str(self.repo), *argv]) == rc
        return self.written


@pytest.fixture
def m(monkeypatch, tmp_path) -> Machine:
    return Machine(monkeypatch, tmp_path)

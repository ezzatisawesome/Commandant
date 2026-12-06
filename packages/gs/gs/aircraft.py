"""The aircraft's flight settings, as AircraftSim states them: what `board upload` sends to the board, and the rule
it keeps the board's own params by (calibrations and the like), read from AircraftSim itself.

AircraftSim owns both (its px4/board.py): gs never parses px4.toml. Its command
`python -m aircraftsim board params --aircraft <name> --json` prints them, run in the declared checkout
(--aircraftsim-dir, --aircraft; never searched for). It is run again whenever px4.toml's mtime changes, off the
event loop (a uv start takes a second or two); until it has answered, the set is "not read yet". The Preflight
"Parameters" line and the Setup page's px4.toml badges both read this one answer (`message()`, sent to every
console as `aircraft_params`).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

AIRCRAFT_NAME = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]*$")
#: How long AircraftSim gets to answer.
RUN_TIMEOUT_S = 60.0


def command(aircraftsim_dir: str, aircraft: str) -> list[str]:
    """The AircraftSim command that prints the set, run with the checkout as its working directory."""
    return ["uv", "run", "--quiet", "--project", aircraftsim_dir, "python", "-m", "aircraftsim", "board", "params",
            "--aircraft", aircraft, "--json"]


def _run(aircraftsim_dir: str, aircraft: str) -> str:
    r = subprocess.run(command(aircraftsim_dir, aircraft), cwd=aircraftsim_dir, capture_output=True, text=True,
                       timeout=RUN_TIMEOUT_S)
    if r.returncode != 0:
        said = (r.stderr.strip().splitlines() or r.stdout.strip().splitlines() or [f"exit {r.returncode}"])[-1]
        raise ValueError(f"AircraftSim said: {said}")
    return r.stdout


def parse(text: str) -> dict[str, Any]:
    """AircraftSim's answer, checked: {"params": {name: number}, "board_owned": {"prefixes", "except"}, ...}."""
    doc = json.loads(text.strip().splitlines()[-1])
    params, owned = doc.get("params"), doc.get("board_owned")
    if not (isinstance(params, dict) and all(isinstance(k, str) and isinstance(v, (int, float))
                                             and not isinstance(v, bool) for k, v in params.items())):
        raise ValueError("AircraftSim's answer has no params table of numbers")
    if not (isinstance(owned, dict) and all(isinstance(owned.get(k), list)
                                            and all(isinstance(p, str) for p in owned[k])
                                            for k in ("prefixes", "except"))):
        raise ValueError("AircraftSim's answer has no board-owned rule")
    return {"params": {k: float(v) for k, v in params.items()},
            "board_owned": {"prefixes": list(owned["prefixes"]), "except": list(owned["except"])},
            "file": doc.get("file") if isinstance(doc.get("file"), str) else None}


def board_owned(name: str, rule: dict[str, list[str]]) -> bool:
    """AircraftSim's rule (px4/board.py board_own), applied: the board's own param, never the aircraft's."""
    return name.startswith(tuple(rule["prefixes"])) and not name.startswith(tuple(rule["except"]))


class AircraftParams:
    """The declared aircraft's upload set, read from AircraftSim and read again when its px4.toml changes."""

    def __init__(self, aircraftsim_dir: str | None, aircraft: str | None,
                 runner: Callable[[str, str], str] = _run) -> None:
        self.name = aircraft or None
        self.dir = aircraftsim_dir or None
        self.reason: str | None = None
        self.watch: Path | None = None
        missing = [n for n, v in (("--aircraftsim-dir", aircraftsim_dir), ("--aircraft", aircraft)) if not v]
        if missing:
            self.reason = (f"not configured: start gs with {' and '.join(missing)} (or AIRCRAFTSIM_DIR and "
                           "AIRCRAFTSIM_AIRCRAFT) to compare the board with the aircraft's px4.toml")
        elif not os.path.isabs(aircraftsim_dir or ""):
            self.reason = f"--aircraftsim-dir must be an absolute path, got {aircraftsim_dir!r}"
        elif not AIRCRAFT_NAME.match(aircraft or ""):
            self.reason = f"--aircraft must be an aircraft folder name, got {aircraft!r}"
        else:
            # Watched for a change only: AircraftSim reads it, gs does not.
            self.watch = Path(aircraftsim_dir or "") / "config" / "aircraft" / (aircraft or "") / "px4.toml"
        self._runner = runner
        self._lock = threading.Lock()
        self._mtime: float | None = None
        self._busy = False
        self._doc: dict[str, Any] | None = None
        self._error: str | None = None
        self.version = 0            # bumped whenever the answer (or the failure) changes

    @property
    def configured(self) -> bool:
        return self.watch is not None

    def refresh(self, wait: bool = False) -> None:
        """Ask AircraftSim again if px4.toml changed since the last answer; in a thread unless `wait`."""
        if self.watch is None:
            return
        try:
            mtime = self.watch.stat().st_mtime
        except OSError as exc:
            self._set(None, f"{self.watch}: {exc.strerror}", None)
            return
        with self._lock:
            if self._busy or mtime == self._mtime:
                return
            self._busy = True
        if wait:
            self._ask(mtime)
        else:
            threading.Thread(target=self._ask, args=(mtime,), daemon=True, name="aircraft-params").start()

    def _ask(self, mtime: float) -> None:
        try:
            doc = parse(self._runner(self.dir or "", self.name or ""))
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self._set(None, str(exc) or type(exc).__name__, mtime)
        else:
            self._set(doc, None, mtime)
        finally:
            with self._lock:
                self._busy = False

    def _set(self, doc: dict[str, Any] | None, error: str | None, mtime: float | None) -> None:
        with self._lock:
            if (doc, error) != (self._doc, self._error):
                self.version += 1
            self._doc, self._error = doc, error
            if mtime is not None:
                self._mtime = mtime

    def params(self) -> dict[str, float]:
        """The upload set, or ValueError with why there is none (yet)."""
        with self._lock:
            if self._error is not None:
                raise ValueError(self._error)
            if self._doc is None:
                raise LookupError("not read from AircraftSim yet")
            return self._doc["params"]

    def message(self) -> dict[str, Any]:
        """The `aircraft_params` message: what the Setup page compares the board with."""
        with self._lock:
            doc, error = self._doc, self._error
        return {"type": "aircraft_params", "name": self.name,
                "file": doc["file"] if doc else None,
                "params": doc["params"] if doc else None,
                "boardOwned": doc["board_owned"] if doc else None,
                "reason": self.reason or error or (None if doc else "not read from AircraftSim yet")}

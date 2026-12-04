"""Shared test plumbing: unique free ports per test so files never collide."""

from __future__ import annotations

import socket

import pytest


def _free_port(kind: int) -> int:
    with socket.socket(socket.AF_INET, kind) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def ports() -> dict[str, int]:
    """Fresh OS-assigned ports: `mav` (UDP in), `json` (UDP in), `ws` (TCP)."""
    return {
        "mav": _free_port(socket.SOCK_DGRAM),
        "json": _free_port(socket.SOCK_DGRAM),
        "ws": _free_port(socket.SOCK_STREAM),
    }


@pytest.fixture(autouse=True)
def _restore_gs_clock():
    """Put gs's duration clock back after every test.

    Three tests in test_statustext_chunks.py replace `gs.bridge._mono_ms` by
    assignment to drive time by hand, and nothing put it back: every test that
    ran after them in the session saw a clock frozen at the last value, so no
    timeout, retry or quiet period in gs ever elapsed. The files that sort
    after it happened not to wait on gs's clock; the first one that did
    (test_vehicle_plan.py) failed only in a full run."""
    import gs.bridge as mod
    real = mod._mono_ms
    yield
    mod._mono_ms = real

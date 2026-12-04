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
    """Put gs's duration clock back: tests assign `gs.bridge._mono_ms`, and a clock left
    frozen meant no timeout in gs ever elapsed for any later test (seen only in a full run)."""
    import gs.bridge as mod
    real = mod._mono_ms
    yield
    mod._mono_ms = real

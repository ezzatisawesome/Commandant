"""Commandant relay: the public view-only window onto a live flight. The hub
dials OUT and pushes frames; browsers connect here and read them (README.md)."""

__all__ = ["Relay"]

from .server import Relay

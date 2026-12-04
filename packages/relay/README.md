# relay — the public window onto a live flight

Backs the hosted viewer at `commandant.guppidev.com`, served from
`wss://commandant-relay.fly.dev/`. The field hub dials **out** and pushes telemetry;
browsers connect and watch. Nothing more.

```
 hub (gs --relay) ──wss /publish──► relay ──wss / ──► browsers (view mode)
        ▲                                                  │
        └──────────── no route back, by design ────────────┘
```

## Why it exists

A hub in a field cannot be reached inbound (hotspot, CGNAT, no static address),
and **must not be**: command authority lives on the hub's own WiFi and nowhere
else. An outbound push is the only topology that gives public visibility without
creating an internet-reachable path to an aircraft.

## The read-only guarantee

Read-only is structural, not configuration:

1. A **viewer's bytes are never interpreted.** The handler sends the current
   state, then hangs up (close 1003) on the first data frame a viewer sends,
   without looking at it.

   This once said those bytes were "discarded by the transport", which was
   wrong in a way worth recording: websockets parses them into frames and
   queues them regardless of whether the application reads them, so a viewer
   sending junk parked memory **inside this process** — measured at ~20 MB per
   viewer, with the slow-viewer guard seeing nothing, because that guard only
   inspects the *write* buffer. Watching needs no token and the machine has
   256 MB. The frame size and queue depth are now capped (`MAX_FRAME_BYTES`,
   `MAX_QUEUED_FRAMES`), so what a viewer can hold is bounded by TCP
   backpressure at a few hundred kB. Never interpreted is the guarantee;
   never buffered was never true.
2. The **publisher socket is never written to.** There is no `send` on that path.
3. The hosted console is built with `NEXT_PUBLIC_MODE=view`, whose telemetry
   client refuses to transmit at its single send chokepoint.

Any one of the three would be sufficient. `tests/test_relay.py` pins (1) and (2)
by firing arm, disarm, param_set and mission_push at the relay as a viewer and
asserting the publisher receives nothing.

## Limits

Each number in `server.py` has a measured failure behind it:

- **`SLOW_VIEWER_BYTES` (256 KiB).** `websockets.broadcast` has no backpressure:
  frames pile up in a slow viewer's write buffer inside this process. A viewer
  past the limit is closed (1013) and counted in `/healthz` `viewers_dropped`;
  it reconnects to the retained state, not a backlog. The close is not awaited.
- **`MAX_FRAME_BYTES` (256 KiB), `MAX_QUEUED_FRAMES` (1).** Applied to every
  connection, so above the hub's largest frame: a retained `mission` measured at
  ~115 B per waypoint (1000 items = 114 KiB; a 64 KiB cap closed the uplink).
- **Pings every 10 s, 10 s timeout.** A stalled socket is reclaimed only when its
  ping times out; at 20 s each it buffered 40 s of a 5 Hz stream.
- **`STALE_AFTER_S` (10 s).** A hub holding its socket open but silent is told to
  viewers as `link: lost` and its telemetry is no longer replayed; `alive` is
  announced when it resumes, because the hub sends `link` only when its own
  (PX4 to hub) state changes. A new hub connection starts this clock afresh.
- **One publisher.** A second connection with the token supersedes the first at
  once (close 4000, not awaited: a half-open socket takes 10 s to close) and the
  old socket's late frames are dropped. When the publisher leaves, all retained
  state is cleared: a later viewer must not see the last flight's final frame.
- **The token** is compared in constant time, as bytes, and an unset token
  refuses every publish.

## Run it

```sh
cd packages/relay
uv venv && uv pip install -e ".[dev]"
RELAY_TOKEN=devtoken uv run python -m relay --port 8791
```

Then publish a synthetic flight (no PX4 needed) and watch it:

```sh
uv run python scripts/fake_hub.py                      # circles over Mountain View
cd ../console && NEXT_PUBLIC_MODE=view \
  NEXT_PUBLIC_RELAY_ENDPOINT=ws://127.0.0.1:8791/ npm run dev -- -p 4301
```

From a real hub, point the daemon at it:

```sh
cd packages/gs
uv run python -m gs --vehicle mavlink --mavlink udpin:0.0.0.0:14550 --relay ws://127.0.0.1:8791/publish --relay-token devtoken
# deployed:  --relay wss://commandant-relay.fly.dev/publish --relay-token "<secret>"
```

## Deploy

See `fly.toml` and `../../docs/hosting.md`. In short: set `RELAY_TOKEN` as a
secret, `fly deploy`, then give the hub
`--relay wss://commandant-relay.fly.dev/publish` with that token. No custom
domain: the hostname is never user-facing, so it is one less DNS record.

One instance only. Viewers must reach the same process the hub publishes to, and
the current frame is held in memory. Scaling out would need a shared bus first,
which is not worth it until several flights run at once.

## What it deliberately does not do

- **No storage.** Flight history lives in Guppi, which is the data plane and has
  the viewer for it. The relay forwards and forgets.
- **No viewer auth.** What is on screen is an aircraft flying, not secrets.
  Publishing needs a token; watching does not.
- **No interpretation.** Payloads are forwarded verbatim; the relay reads only
  the `type` field to decide what to retain for late joiners.

## Tests

```sh
uv run pytest -q
```

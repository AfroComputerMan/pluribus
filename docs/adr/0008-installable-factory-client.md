# An installable client for an existing factory

Accepted 2026-12-30. Revises F4, I1 and I2 of [ADR 0006](0006-server-hosted-software-factory.md).

## Decision

The existing factory remains responsible for planning, execution and merges.
Pluribus reads its state through an adapter. People steer agents in T3 Code
and submit issues and replies on GitHub. An Open Factory Spec definition can
live in a project's `.factory/` or in a separate directory.

One installable web app serves phones and desktops. A Bun process can serve it
alongside the factory API. Operators can also run the server and client
independently. Only the server opens SQLite. Clients pair individually and
resume page subscriptions over one WebSocket.

The first hosting target is Tailscale Serve over HTTPS. The server binds to
loopback. The protocol also accepts a configured HTTPS origin behind another
proxy, including a public URL. Publishing an endpoint is a separate operator
decision. Origin checks and device authentication apply in every mode.

## Why

The factory already runs every day. Reading it lets us inspect real work
without introducing a second scheduler or competing for claims. An external
definition keeps that checkout untouched. One web release covers every device
and lets the host keep its CLI credentials and database local.

## Consequences

Data can lag upstream changes, so the app reports freshness and coverage.
An open client can keep its last view while reconnecting. A device needs a
connection to load fresh data. The older Tauri app stays separate.

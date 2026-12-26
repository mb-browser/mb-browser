# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-26

First public release.

### Platform

- Cloudflare Worker API, on Hono with D1 and R2.
- Electron Desktop control panel.
- Vue Admin console.
- `mb-browser` CLI.
- Standalone Windows shell for exported browser packages.

### Browsers

- Full and incremental sync of browser profiles to R2.
- Controller locks and takeover between devices.
- Per-browser proxy profiles, including a local VLESS proxy core with leak hardening.
- Geo templates for browser locale and timezone.

### Accounts and access

- Ownership, sharing, transfer and an admin-managed shared pool.
- Per-device sessions.
- Licenses for exported browser packages, with idempotent launch counting.

### Reliability

- Network retry with backoff across core clients.

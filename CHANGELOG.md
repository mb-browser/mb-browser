# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [0.2.2] - 2026-12-26

### Added

- Desktop shows an in-app notice when a newer release is published on GitHub (checked 30 s after start and every 6 hours), with Download and Skip this version actions. Installers are not downloaded automatically.

## [0.2.1] - 2026-12-26

### Changed

- CloakBrowser is pinned to the same Chromium major (145) on every platform, so a Browser opened on one platform can be opened on the others (ADR-024). Windows and Linux move from 146 to 145; profiles already opened with 146 need to be recreated or cloned.
- The CloakBrowser binary is verified against `binaries.lock.json` right after its first download, before the first launch.

## [0.2.0] - 2026-12-26

### Added

- GitHub sign-in with admin-approved trial accounts, per-trial quotas and expiry (ADR-023).
- `VITE_PASSWORD_LOGIN=false` build option for Admin and Desktop: the sign-in page shows only GitHub sign-in.
- `VITE_RELEASES_REPO` build option for Admin: the sign-in page links to desktop installers for each platform.
- Release workflow: pushing a version tag builds macOS, Windows and Linux installers and publishes them to GitHub Releases with checksums.

### Fixed

- Admin no longer crashes on load with `AsyncLocalStorage is not a constructor`: the browser bundle no longer pulls in a Node-only module.
- Admin pages show MB Browser branding instead of the template's name and logo.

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

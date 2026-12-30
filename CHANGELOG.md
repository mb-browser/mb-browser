# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- A standalone package whose Browser needs the proxy core (a node profile or authenticated SOCKS5) but was assembled without mihomo used to fail only after license activation, costing a launch. Export now records a non-secret `requirements.proxyCore` flag in the package manifest; startup checks it before activation, and `scripts/assemble-standalone-win.mjs` refuses to assemble without `--mihomo` when it is set. The assembler also requires `--chromium`, since a packaged shell never downloads it.

## [0.3.2] - 2026-12-30

### Added

- Forgotten-password recovery from the server side: `node main.js reset-password <username>` for self-hosted servers and `pnpm cf:reset-password <username> [--local]` for Cloudflare. The new password is read from a hidden prompt, `MB_NEW_PASSWORD`, or stdin; the user's sessions are signed out and login lockouts are cleared.
- Proxy profiles support VMess, Trojan, Shadowsocks (AEAD / 2022 ciphers, obfs and v2ray-plugin) and Hysteria2 (`hysteria2://` / `hy2://`) alongside VLESS, over tcp, ws or grpc. Admin detects the protocol from the pasted link or single-node YAML. Unsupported transports are rejected instead of being dropped silently.
- Users can create private proxy profiles in Desktop (Browser settings → Proxy profile → New private profile): a share link or an HTTP/SOCKS5 proxy. Only the owner and administrators can see, edit or bind one. Private profiles cannot be assigned to other users (`400 proxy_profile_private`); each user can have up to 50 (`409 proxy_profile_limit`); they are deleted with the user. Admin lists the owner of each profile. Migration `0028_proxy_profile_owner.sql`.
- The Desktop proxy test also checks the saved custom proxy when no profile is bound; the password read is audited with `purpose=test`.

### Fixed

- SOCKS5 proxies with a username or password (profiles and custom proxies) no longer fail to launch: Chromium does not support SOCKS5 authentication, so they now go through the local proxy core, as node profiles do, for Desktop launches, packaged launches and the proxy test.
- Proxy profiles saved with VMess, Trojan, Shadowsocks or Hysteria2 used to pass validation and then fail at launch; the runtime now generates them.

### Changed

- Non-admin requests for a proxy profile's details return `404` whether the profile is missing or belongs to someone else (previously `403`).

## [0.3.1] - 2026-12-30

### Added

- Desktop settings have an About section with the version and links to the source code and releases.

### Changed

- The Admin sign-in page shows Desktop downloads by default, from the upstream repository's latest release. Set `VITE_RELEASES_REPO=off` to hide them or `owner/name` to point at a fork.
- The self-hosted server lists a storage prefix one directory level at a time, so the daily cleanup no longer walks every sync object for each page of browsers.

### Fixed

- Direct-upload URLs are always signed under `browsers/<id>/`, the only place the server reads browser objects. A storage target's prefix is now fixed to `browsers/` (other values return `400 storage_prefix_fixed`) and is read-only in Admin; previously a custom prefix sent uploads where the server could not find them.

### Security

- The proxy core log tail masks the node's VLESS credential even when it is not UUID-shaped, and caps an unterminated line at 8 KiB instead of buffering it without limit.

## [0.3.0] - 2026-12-28

### Added

- Self-hosted server (ADR-025): a Node server running the same API on SQLite or PostgreSQL. It stores objects in a local directory and serves Admin at `/admin/`. Ships with a Dockerfile, `deploy/compose.yaml` and a `pnpm build:selfhost` bundle. Self-hosting is now the primary deployment; Cloudflare Workers remains supported.
- Desktop can connect to any server address. The address is checked to be an MB Browser server before it is saved.
- Desktop settings show local runtime status (proxy core and CloakBrowser binaries). The browser configuration panel can test a proxy profile.
- Built-in daily SQLite snapshot backup with a restore command for the self-hosted server.

### Changed

- Storage configuration moves from "Cloudflare accounts" to storage targets with an upload mode: `direct` (presigned URLs to an S3-compatible bucket such as R2) or `proxy` (through the server). Migration `0027` converts existing rows. A self-hosted server with local storage only accepts `proxy`.
- On Cloudflare, Admin is served by the Worker at `/admin/`. Cloudflare Pages, Pages Functions and `PROXY_SHARED_SECRET` are removed, and `ADMIN_ORIGIN` must be the Worker's own origin.
- Proxy core start failures and geo lookup failures now include the specific reason, using the kept proxy core log.
- Daily database backups never delete the newest complete backup, even when every backup is past the 30-day retention.
- `pnpm deploy:check` fails when `ADMIN_ORIGIN` still points to Cloudflare Pages. A deployment-specific `ADMIN_ORIGIN` no longer counts as drift from `wrangler.jsonc.example`.
- The Admin sign-in page links to the source repository.
- `/health` no longer reports a false storage failure when two health checks run at once. Concurrent checks on the self-hosted server share one storage probe.
- `mb-server restore` holds the data directory lock for the whole restore, so a server started meanwhile cannot open the database being replaced.
- A timed-out SQLite snapshot only reports failure once its worker has stopped, so the next backup cannot overlap it.
- When SQLite has already rolled back a failed transaction or migration (for example on a full disk), the original error is reported instead of "no transaction is active".
- PostgreSQL: connections give up after 10 seconds instead of waiting forever, and a connection whose rollback failed is discarded rather than reused. Several instances starting at once apply each migration once instead of failing on startup.

### Security

- The self-hosted server limits request bodies (`MB_MAX_UPLOAD_BYTES`, 4 GiB by default for uploads; 16 MiB for other requests) and raises Node's request timeout to one hour (`MB_REQUEST_TIMEOUT_MS`) so large uploads are not cut off.
- `X-Forwarded-For` is only honoured from trusted proxy addresses (`MB_TRUSTED_PROXIES`, loopback and private ranges by default), so clients reaching an exposed port directly cannot bypass per-IP sign-in limits.
- `ENVIRONMENT=local`, which falls back to public development secrets, only listens on loopback addresses.
- The local object store syncs files to disk before renaming them into place and refuses to serve a truncated body after a crash.

### Compatibility

- Desktop 0.3.0 and the server must be upgraded together; there is no compatibility with 0.2.x.
- Clients now send a protocol version (`X-MB-Protocol`). The server answers older clients with `426 client_upgrade_required` at sign-in and on every request (sign-out still works), so Desktop 0.2.x shows "please upgrade to 0.3.0 or later" instead of failing in other ways. Desktop 0.3.0 and later show a persistent upgrade notice with a download link.
- Renamed in the API: `/health` checks `d1` / `r2_binding` → `database` / `storage`; setup checks `proxy_secret`, `cf_default`, `r2_direct`, `d1_backup` → `storage_default`, `storage_upload`, `db_backup`; `/api/admin/cloudflare-accounts` → `/api/admin/storage-targets`; upload credential modes `presigned` / `worker_proxy` → `direct` / `proxy`; client config `defaultAccount` → `storage`.
- After migration `0027` the Worker cannot be rolled back to 0.2.x. Cut-over steps: [docs/upgrade.md](docs/upgrade.md).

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

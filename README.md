# MB Browser

**English** · [简体中文](./README.zh-CN.md)

**A control plane for many persistent browser instances, backed by Cloudflare.**

Each browser environment's full state lives in the cloud. A local desktop control panel launches, organizes and syncs them.

## What it is

- **Cloud persistence**: a Worker backend with **D1** for metadata and **R2** for browser data and sync objects.
- **Multi-user ownership**: browsers belong to an owner. They can be shared with or transferred to other accounts. Admins maintain a shared pool and assign browsers from it. Regular users see their own browsers, the ones shared with them, and the shared pool.
- **Two management surfaces**:
  - **Admin**, a web console.
  - **Desktop**, an Electron control panel. Browsers run in separate **CloakBrowser** OS windows, not embedded in the app.
- **One source of logic**: `@mb-browser/core` holds the API client, sync and lifecycle code. The **CLI** and the **REST API** can be used by scripts and integrations. Desktop uses core directly rather than spawning the CLI.

## Components

| Component | Path | Responsibility |
|---|---|---|
| Admin | `apps/admin` | Tags, browser metadata and config, ownership and shared pool, message inbox, instance monitoring, readiness checks |
| Desktop | `apps/desktop` | Browser list, start/stop, sync, config, share / transfer / messages |
| Standalone | `apps/standalone` | Thin Windows shell for a single exported browser, with no login and no sync (ADR-022) |
| API | `apps/api` | Hono app (runtime-neutral): auth, API, presigned URLs |
| Server | `apps/server` | Self-hosted Node entry: SQLite or PostgreSQL, local storage, serves Admin at `/admin/` (ADR-025) |
| Core | `packages/core` | Single source of truth for sync, browser lifecycle and `ApiClient` |
| CLI | `packages/cli` | The `mb-browser` terminal client |
| Shared | `packages/shared` | Types and API contract |
| Wrangler kit | `packages/wrangler-kit` | Wrangler bootstrap helpers (Cloudflare deployment) |

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the architecture and [docs/adr/](./docs/adr/README.md) for design decisions.

## Requirements

- Supported platforms (startup and installation refuse anything else):
  - macOS on Apple Silicon
  - Windows x64
  - Ubuntu x64 / arm64
- Node.js ≥ 22.23 and pnpm ≥ 9. Some Node releases between 22.5 and 22.22 cannot bind numbered `node:sqlite` placeholders. `pnpm check:runtime` checks for this.
- Self-hosting: Docker, or Node.js on the server. A Cloudflare account is only needed for the Cloudflare deployment. Local development runs against a local server with a seeded local storage target.

## Quick start

```bash
pnpm install
pnpm migrate:local

pnpm dev:desktop       # Electron + local API
pnpm build:cli && pnpm cli api test

```

Self-host with Docker (SQLite by default, PostgreSQL optional):

```bash
cp deploy/.env.example deploy/.env    # fill in the secrets
docker compose -f deploy/compose.yaml up -d --build
# Admin: http://<host>:8787/admin/   Desktop server URL: http://<host>:8787
```

See [docs/deployment.md](./docs/deployment.md) for the Node and Cloudflare deployments.

Run unit tests with `pnpm test`. It runs the packages serially, the same way CI does.

## Documentation

Most documentation is written in Chinese:

| Topic | Document |
|---|---|
| Product and roadmap | [docs/product.md](./docs/product.md) |
| Setup, deployment, troubleshooting | [docs/setup-guide.md](./docs/setup-guide.md) |
| HTTP API | [docs/api.md](./docs/api.md) |
| Full and incremental sync | [docs/incremental-sync.md](./docs/incremental-sync.md) |
| Security model | [docs/security.md](./docs/security.md) |
| Documentation index | [docs/README.md](./docs/README.md) |

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE).

`apps/admin` is based on [pure-admin-thin](https://github.com/pure-admin/pure-admin-thin), which is also MIT licensed. Its original copyright notice is kept in [apps/admin/LICENSE](./apps/admin/LICENSE).

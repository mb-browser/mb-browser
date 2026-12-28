# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report them privately through GitHub's **Security → Report a vulnerability** (private vulnerability reporting) on this repository. Include:

- the affected component (`apps/api`, `apps/server`, `apps/desktop`, `apps/standalone`, `packages/core`, …) and version or commit;
- steps to reproduce, or a proof of concept;
- the impact you expect.

We aim to acknowledge reports within 7 days and to agree on a disclosure timeline with you.

## Supported versions

Only the latest release on `main` receives security fixes.

## Scope notes

- The default local development admin password exists only for `ENVIRONMENT=local`. Production deployments must set `INITIAL_ADMIN_PASSWORD`: as an environment variable on the self-hosted server, or as a Worker secret on Cloudflare. Without it no admin account is created. See [docs/secrets.md](./docs/secrets.md).
- The threat model and hardening details are in [docs/security.md](./docs/security.md).

# <img src="./internal/server/web/static/logo.svg" alt="" width="44"> Pappice

A small, self-hosted support desk with chat-style tickets. Pappice runs as one
Go binary with embedded web assets, SQLite and a directory for attachments.

We built Pappice for our consultancy because the support desks we tried were too
heavy, not fully open source, or missing the workflow we needed. We now use it
in production across multiple clients.

**[Live demo](https://demo.pappice.eu/) · [Install](./deploy/README.md) · [Website](https://pappice.eu/)**

The demo runs entirely in your browser. Choose a role without signing up.
Each tab has its own data. Reload to start over. To try file uploads,
[run the native demo](#development).

![A support agent reviews a customer's screenshot, replies and closes the ticket](./assets/demo.gif)

## Features

- Customers open tickets and follow their own conversations in the portal.
- Staff assign tickets, set priorities and filter the queue by product, status, assignee or unread activity.
- Public replies and internal notes support file uploads, drag and drop, pasted images and inline previews.
- Admins manage accounts, issue one-time setup or reset links, assign [product roles](./docs/access.md) and review the audit log.
- Optional [SMTP notifications](./docs/configuration.md#email) link directly to the ticket. [Requester replies via IMAP](./docs/configuration.md#replies-through-imap-optional) are available on `main` ([unreleased](./CHANGELOG.md#unreleased)).
- [API tokens and webhooks](./docs/integrations.md) connect Pappice to other tools.

## Install

Follow the deployment guide for **[Docker Compose](./deploy/README.md#docker-compose)**
(recommended) or [binary + systemd](./deploy/README.md#binary-and-systemd).
It covers HTTPS, first setup, backups, restore and upgrades.
See [configuration](./docs/configuration.md) for optional settings.

Current Linux builds are about 14 MiB. Our small production instance uses roughly
20–30 MiB of RAM. See the [memory benchmark](./benchmark/README.md).

Pappice is in 0.x and has not been externally security audited. Check the
[changelog](./CHANGELOG.md) for migrations before upgrading and the
[security policy](./SECURITY.md) for reporting issues.

## Development

From a source checkout with Go 1.26+, run the native demo with sample data.

```sh
go run ./demo/native
```

It prints the local HTTPS URL and credentials, uses a self-signed certificate
and removes its data on shutdown. Pass `-keep` to retain the temporary directory.
Building the [browser demo](./docs/architecture.md#browser-demo) also requires Node.js 22+.

Build the binary and run the checks before submitting a focused pull request.

```sh
go build -trimpath -o dist/pappice ./cmd/pappice
scripts/check.sh
```

Browser tests need Node.js 22+, OpenSSL and Chromium or Chrome
(`PAPPICE_E2E_CHROMIUM` overrides discovery). Set `PAPPICE_CHECK_STRICT=1`
to require all browser and race checks, as releases do.

See [architecture and change guidelines](./docs/architecture.md).
Run `scripts/build-release.sh` to build a release archive.

Application source (`npm run loc`, including comments, excluding demos and tests)

| Backend | Frontend |
| ---: | ---: |
| 13,406 LoC | 9,043 LoC |

## License

[GNU GPL v3.0 only](./LICENSE) (`GPL-3.0-only`). Copyright 2026 Paolo Marrone and contributors.

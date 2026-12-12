# Pappice Architecture

Pappice runs as one Go process with embedded browser assets, SQLite for metadata,
and a filesystem directory for uploads. It has no external queue or worker service.

## Packages

| Package | Responsibility |
|---|---|
| `cmd/pappice` | CLI commands, flags, and environment loading |
| `internal/app` | Native server configuration, startup, shutdown, and worker orchestration |
| `internal/server` | HTTP routing, authentication, CSRF, uploads, event projection, webhooks, and embedded assets |
| `internal/store` | SQLite, migrations, transactional mutations, access rules, and durable outboxes |
| `internal/notify` | Email rendering, SMTP delivery, IMAP polling and reply validation |
| `internal/backup` | Database and upload snapshots, restore, and recovery |
| `internal/dblock` | Shared database locks and exclusive restore locks |
| `internal/security` | Password hashing, tokens, and HMAC helpers |
| `demo/native` | Standalone native demo, temporary storage, TLS certificate, and cleanup |
| `demo/browser` | Separate Go module, WebAssembly entry point, and browser host adapters |
| `demo/internal/data` | Sample accounts and tickets shared by both demos |

The native demo uses `internal/app` to start the regular server. Both demos
reuse the application handlers and store; the production binary has no demo code.

## Request Flow

For an authenticated browser mutation:

1. The server authenticates the session and checks CSRF and HTTP permissions.
2. The handler calls a store mutation.
3. The store validates domain data and writes changes and domain events in one transaction.
4. The handler calls `dispatchEventsSoon` to wake event projection.
5. Workers project events into audit rows and email/webhook notifications, then deliver them.

Handlers do not build SQL. The store does not depend on cookies, request origins,
CSRF, or response formats.

## Persistence

`store.Open` installs the schema for an empty database. It rejects existing
databases with pending migrations or a schema newer than the binary.
`pappice doctor` reports schema state without applying changes; migration commands
belong to the [deployment procedure](../deploy/README.md#upgrade).

SQLite stores attachment metadata and storage keys; files hold the content.
Each upload owns a separate file, so failed-request cleanup cannot affect a
concurrent upload. SHA-256 is content metadata, not a storage key. Deletion
removes a stored file only when no attachment references it.

Pappice database operations hold shared OS locks on `<database>.lock`; restore holds an
exclusive lock until completion or rollback. The lock file stays in place and
locks are released when the process exits.

Restore stages replacements and saves originals beside each destination, using
`.<name>.restore-pre-<timestamp>` recovery directories. Failed operations roll back
completed renames; failed rollback preserves originals and reports their paths.
The rename sequence is not atomic across a process crash or power loss.
See [backup and restore operations](../deploy/README.md#restore).

## Domain Events And Outboxes

Event projection, webhook delivery, and SMTP delivery run in separate workers.
Projection writes audit entries and queues notifications; committed webhook work
wakes its worker. The webhook worker polls for delayed work and drains full
batches without waiting for another poll. SQLite outboxes use leases and track
delivery attempts so work can resume after a restart.

Webhook delivery IDs and payloads remain fixed once delivery is attempted;
only unattempted notifications can be coalesced. Ticket idempotency keys and
request hashes live in `ticket_requests`, committed with the mutation and its
domain events. See [API and webhook contracts](./integrations.md) for retry semantics.

Webhook DNS lookups and HTTP requests inherit their worker or manual-test request
context. SMTP uses one timeout across connection, TLS, and message exchange;
cancellation closes the connection. Shutdown cancels and waits for workers
before closing SQLite.

With [IMAP enabled](./configuration.md#replies-through-imap-optional), a worker
validates incoming mail and passes each reply to `AcceptEmailReply`. The server
checks attachments. The store verifies the requester and ticket access, then
saves the public reply through `saveTicketTx`, just like a portal reply.

## Authentication And Authorization

Browser authentication uses secure session cookies and an API-issued CSRF token.
Session creation requires HTTPS, JSON, and a matching `Origin` or `Referer`.
API automation uses bearer tokens; browser-only operations reject token auth.

Browser and API requests share authorization checks. Ticket reading, internal-note
access, and editing are separate permissions, including for downloads and unread
counts. See [account types and product roles](./access.md).

Passwords use PBKDF2-SHA256. Successful login rehashes passwords whose stored
parameters fall below the requirements in `internal/security`. Account setup and
password reset consume one-time links, set the password, and update reset state
in one transaction. Changing the account email invalidates outstanding setup and
reset links. An admin can issue a fresh link for the new address.

## Frontend

`internal/server/web` contains plain JavaScript modules and CSS embedded in the
binary. `app.js` coordinates the feature modules that render the interface.

Run `npm run demo:gif` with Chromium and FFmpeg to record `assets/demo.gif`
against a temporary local server.

## Browser demo

Run `npm run demo:browser` with Go 1.26+ and Node.js 22+, then open
`http://127.0.0.1:8389`. Run `npm run test:browser` to test the static build.

To publish the demo, run `npm run build:browser` and serve `dist/browser/` over
HTTPS. Subdirectories work without route rewrites. Enable gzip or Brotli for
WebAssembly. The build includes a precompressed `.wasm.gz` file.

The [live demo](https://demo.pappice.eu/) runs the same handlers and store in a
dedicated Web Worker. Native builds use `modernc.org/sqlite`; `js/wasm` builds use
`ncruces/go-sqlite3` with an in-memory database. A local cookie jar retains browser
sessions inside the worker. API calls never go to the static host.

The frontend's `platform.js` boundary supplies HTTP transport and navigation.
The demo's import map selects its worker transport and hash routing adapter;
application modules are copied unchanged. Each tab owns its database; reload
discards it. Account setup/reset links work only within that tab. All sections
remain visible, including webhook configuration, delivery history, and maintenance.
File transfers and outgoing email/webhook deliveries are unsupported.

## Testing

Run the [local quality gate](../README.md#development). Group Go tests by
responsibility beside the implementation: store invariants and transactions,
HTTP authentication and contracts, CLI arguments and process behavior.
Share setup helpers within each package, using `t.Cleanup` to close databases.

Native browser tests cover UI workflows; browser-demo tests cover WebAssembly,
worker transport, offline use, and tab isolation. Assert behavior and usable
layout rather than exact colors or fonts. Force state transitions or notification
timestamps instead of waiting on wall-clock sleeps.

## Change Guidelines

- Before tagging a release, update `VERSION`, move the release notes out of
  `Unreleased` in the changelog and check the README for unreleased features.
  Copy the backend and frontend line counts from `npm run loc` into the README.
- Prefer the standard library and existing package boundaries.
- Keep CLI and HTTP code thin over store methods; use one transaction per mutation.
- Add layers only to remove duplication or isolate a product boundary.
- Add external services only when the single-process model cannot meet requirements.
- Document current behavior in reference docs; put release-specific changes in the
  changelog and link shared rules instead of repeating them.

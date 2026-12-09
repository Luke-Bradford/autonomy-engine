# Autonomy studio

A config-driven, open-source harness for building and running AI-automation
pipelines — author a pipeline as a graph of activities, connect an LLM or CLI
agent, wire a trigger, fire it, and watch each run live. Runs are event-sourced
against an immutable pipeline version, so every run is reproducible and
auditable.

TypeScript end to end: a React + React Flow authoring UI, a Fastify API, and a
Drizzle + SQLite store, in a pnpm workspace. MIT-licensed, with a
permissive-only dependency tree enforced by `pnpm run audit:licenses`.

> Studio is this repository's front door: new work starts here. The older
> bash/python autonomy **engine** has been set aside under [`engine/`](../engine/).
> It is kept, not deleted, and still runs (`engine/start` from the repository
> root; the repository's [README](../README.md) documents it). The two do not
> share code or configuration.

## Self-host with Docker (recommended)

The whole app — web UI and API — runs in a single container. From this
directory:

```bash
docker compose up --build
```

Then open <http://localhost:8080>.

The SQLite database and the secret-encryption master key both live under
`/app/data`, persisted in the named `studio-data` volume, so your pipelines and
stored connection secrets survive a restart or rebuild.

### Plain `docker run`

Equivalent without Compose:

```bash
docker build -t autonomy-studio .
docker run -p 8080:8080 -v studio-data:/app/data autonomy-studio
```

## Security posture — read before exposing it

The app **authenticates nothing yet**: every request runs as a single fixed
local principal. The container also binds `0.0.0.0` (via `HOST`) so Docker's
published port is reachable — a loopback bind inside the container network
namespace would not be.

The one surface that reads a **host credential** is `GET /api/quota`, which
reports the account's Claude subscription utilization for the build loop's spend
guard. Enabled (the default), it reads the operator's Claude OAuth token from the
macOS Keychain **on request only** — a lazy read, so an install that never calls
the route never touches the credential store — and queries the provider's usage
endpoint, caching the result for 60s. The token is never logged, never placed on
a command line, and never appears in the response; the body carries only two
utilization fractions and two reset timestamps, plus — when there is no reading —
an `unavailable.claude` field naming WHY. That field is a fixed enum
(`rate_limited`, `no_credential`, …) carrying no host detail, no path and no
provider text; it is advisory, and is present only alongside a `null` reading.
A sibling route, `GET /api/quota/display`, serves the same reading to the
Monitor › AI activity page, and — when there is no current reading — the last one
that WAS obtained, with the timestamp it was taken at. That split exists because
the two consumers need opposite staleness contracts: a gate must never see a
stale number (it would permit a fire the live figure refuses), while a person
looking at a panel is better served by "58%, read 12 minutes ago" than by
"unreadable". The last-known value is held outside the reader and is reachable
only from the display route; `GET /api/quota` never carries it.

That display route is also the **only** one that reports a second provider.
`account.codex` appears there when the host has codex session data, carrying the
same per-window utilization and reset instants — but scraped from the records
codex's own CLI writes under `$CODEX_HOME/sessions` (it has no usage endpoint to
poll), so it additionally states `read_at`: the reading is as old as the last
codex run, and the panel renders it with that age rather than beside a live
figure as though it were equally current. Three states are kept distinct on this
surface, and the distinction is enforced by the schema rather than by
convention: the key **absent** means the provider is not on this host, `null`
plus an `unavailable.<provider>` reason means present-but-UNREADABLE, and a
value is a reading. Codex is deliberately **not** on `GET /api/quota`: the spend
guard reads Claude and should keep doing so, and a filesystem walk inside that
route would spend the guard's request budget — a timeout there does not degrade
to a stale number, it spends one of a bounded allowance of blind fires. Set
`CODEX_QUOTA_ENABLED=0` to switch the codex half off; the host is probed once at
boot, so installing codex later needs a restart before the panel lists it. Both routes are
**unauthenticated**
like everything else here, so on an exposed instance that figure is readable by
anyone who can reach the port. Set `CLAUDE_QUOTA_ENABLED=0` to switch it off
entirely, after which it always reports `null` (with `unavailable.claude:
"disabled"`) and the credential store is never touched. Note that only the exact string `0` disables it — the flag fails
towards _armed_, since a typo that silently disarmed the spend guard would be
the worse outcome.

The provider's usage endpoint enforces a tight, sticky, **account-level** rate
limit — measured at roughly a handful of calls per minute, after which it returns
`429` and stays there while you keep polling. So when it rate-limits, the reader
**backs off geometrically** — the window doubles from the 60s baseline (120s, 240s, …) up to a cap of 8 minutes — rather than
re-asking every 60s, and logs a `warn` on entering and leaving that state. During
a backoff the route reports `null`, which is honest: it never serves a stale
reading to fill the gap. Because the limit is per-account, anything else on the
host polling the same endpoint — notably the prototype engine's dashboard sampler
— contends for the same budget.

By default the reader is **lazy**: it polls only when someone calls the route, so
an install that never asks never touches the credential store. `CLAUDE_QUOTA_SAMPLER=1`
instead arms a background sampler that polls every five minutes, so a reading is
taken even when nobody asks (it feeds the Monitor panel's last-known value). It
is deliberately slower than the one-minute cache TTL: the account's limit
refills about one call per 80-90s, and a one-minute cadence kept it empty and
flapping (#1292). So a caller arriving after the cache expires still pays for a
live provider call, against a bucket the sampler has left room in. Arming it
makes those calls standing (~12/hour) and puts one Keychain read on the boot
path. **Leave it off unless nothing else on
the host is sampling that endpoint** — the limit is per-account, so two samplers
starve each other. It stays off unless the value is exactly `1`; any other value
fails the boot with a clear error rather than guessing, because both wrong
answers are bad here (a spurious sampler contends, a spurious dormant leaves
nothing sampling at all).

**It is macOS-only.** On any other host — including the Docker image above —
the reading is always `null`, permanently, while the route still answers `200`.
That is the fail-safe direction (the consumer treats `null` as "unknown" rather
than as `0%`), but a Linux deployment gets a quota surface that never once knows
the number.

Only expose it on a trusted network or behind your own authenticating reverse
proxy. To keep it strictly local, bind the published port to loopback on the
host — change the Compose port mapping to `127.0.0.1:8080:8080` (or use
`docker run -p 127.0.0.1:8080:8080 ...`).

## The master key — back it up

Every connection secret is encrypted at rest with a 32-byte master key. Under
Docker it is auto-generated on first boot and stored at
`/app/data/secrets/master.key` inside the persisted volume. **If that key is
lost, every stored secret becomes permanently undecryptable.**

For a production deployment, pin your own key instead of relying on the
generated one, and back it up:

- `AUTONOMY_MASTER_KEY` — the key itself, base64 or hex, supplied via the
  environment, or
- `AUTONOMY_MASTER_KEY_FILE` — an absolute path to a mounted key file (must be
  mode `0600`).

The Compose file has a commented-out `AUTONOMY_MASTER_KEY_FILE` example.

## Backup and restore

The server backs its SQLite database up on a schedule: once a day by default,
into `backups/` beside the database (`/app/data/backups` in the image, so
inside the persisted volume). It keeps the newest 7 and deletes older ones.
`AUTONOMY_BACKUP_DIR`, `AUTONOMY_BACKUP_INTERVAL_HOURS` and
`AUTONOMY_BACKUP_RETAIN` change that (see Configuration below). Point the
directory at a different disk if a backup should outlive the one the database
is on.

Each backup is one SQLite file, `studio-<UTC time>.sqlite`, taken online while
the server runs. Connection secrets are inside it, still encrypted. **The
master key is not copied into the backup**, so a stolen backup does not give
away the secrets. Back the key up separately (see above): a backup without its
key restores everything except the secrets.

From the API:

- `GET /api/backups`: the settings, the backups (newest first) and any staged
  restore.
- `POST /api/backups`: back up now.
- `POST /api/backups/<name>/restore`: stage that backup. It is checked first:
  it must be an intact Studio database from this version or an older one. The
  swap happens at the next start, and the database it replaces is kept beside
  it as `<db>.pre-restore-<time>`.
- `DELETE /api/backups/restore`: cancel a staged restore.

From the host, with the server **stopped** (it reads the same `DB_PATH` and
`AUTONOMY_BACKUP_*` variables):

```sh
node dist/backup/cli.js list
node dist/backup/cli.js backup
node dist/backup/cli.js restore <backup name or file>
```

In the image: `docker compose run --rm studio node dist/backup/cli.js list`.

### What a backup holds, and what it leaves out

| Item                                                    | In the backup?     | Why                                                                              |
| ------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------- |
| Pipelines, connections, triggers, run history, settings | Yes                | They are all in the SQLite database.                                             |
| Connection secrets                                      | Yes, as ciphertext | They are rows in the database.                                                   |
| `master.key` (or `AUTONOMY_MASTER_KEY`)                 | **No**             | Kept apart on purpose: one stolen file must not give both secrets and their key. |
| Workspace git clones (under the data dir)               | No                 | They are clones of a remote, so they can be cloned again.                        |

Anything in a clone that was never pushed to its remote is lost with the
clone, so push before you rely on it. After a restore, reconnect the
workspace's repository to clone it again.

### Restoring onto a clean install

A restore has been checked to work on a machine that has only the backup file
and the key (`backup/__tests__/restore-clean-install.test.ts`):

1. Install Studio and leave it stopped, with an empty data directory.
2. Put the saved master key where Studio will read it
   (`<data dir>/secrets/master.key`, mode `0600`), or set `AUTONOMY_MASTER_KEY`
   / `AUTONOMY_MASTER_KEY_FILE` to it.
3. Run `node dist/backup/cli.js restore <backup file>`.
4. Start Studio. Pipelines, connections and history are back, and the stored
   secrets decrypt. With a different key they would not, and Studio says so
   instead of returning garbage.

Try this once while nothing is wrong. A backup you have never restored is a guess.

## Install and update on macOS (no terminal)

A release publishes, per architecture (`arm64`, `x64`), a bundle with its own Node runtime, a checksum, and a
`manifest-<arch>.json` carrying the patch notes. Two ways in:

- **First install:** open `studio-<version>-<arch>.pkg`. It installs for the current user only (no admin
  password) under `~/Library/Application Support/autonomy-studio/`, starts the service, waits for `/health`
  and opens the browser. It refuses to run over an existing install: use the in-app update instead.
- **Updating:** when a newer release exists the banner at the top of the app shows what changed and an
  **Update now** button. The server never restarts itself. It writes `state/update-request.json`, a small
  separate launchd agent notices, downloads the bundle, checks the checksum, swaps `app/` (keeping the old
  one as `app-previous/`), restarts the service and polls `/health`. If the new build does not answer, the
  agent puts the old one back and the banner says so. **Roll back** returns to `app-previous/` at any time.

```text
autonomy-studio/
  app/             replaced wholesale by an update (bundled node, dist, web, manifest.json)
  app-previous/    one generation, for rollback
  state/           never touched by an update: app.sqlite, master.key, git/, update-request.json,
                   update-result.json
  updater/         the agent that replaces app/ (outside it, so it survives the swap)
  logs/
```

Every request and its outcome is recorded in the workspace audit log (`update.requested`,
`update.completed`). Installs that are not packaged (a dev checkout, Docker) have no `STUDIO_HOME`, so the
update routes refuse there and the banner only links to the release. The updater agent itself is installed
once by the `.pkg` and is not replaced by an update. Design: `docs/2026-07-30-packaging-and-updates.md`.

## API reference

`GET /api/docs` returns an OpenAPI 3.1 document for every API route. Scripts
and API clients can read it, or you can load it into any OpenAPI viewer. It is
built from the same Zod schemas the server checks requests with, so it cannot
drift from them. Where a response has no shared schema yet, the document says
only that it is JSON.

To add a route, give it an entry in
`packages/server/src/openapi/operations.ts`. The server test fails until you do.

## Configuration

All configuration is via environment variables. The value shown is the default
you get in the Docker image; where the image explicitly overrides a
bare-process default (`HOST`, `DB_PATH`, `AUTONOMY_DATA_DIR`, `WEB_ROOT`), the
description notes the bare-process value.

| Variable                          | Default                | Description                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                            | `8080`                 | HTTP port the server listens on.                                                                                                                                                                                                                                                                                            |
| `HOST`                            | `0.0.0.0`              | Bind address. Defaults to `127.0.0.1` for a bare process; the image binds all interfaces so the published port is reachable.                                                                                                                                                                                                |
| `DB_PATH`                         | `/app/data/app.sqlite` | SQLite database file. Bare-process default is `data/app.sqlite` (relative to the working directory).                                                                                                                                                                                                                        |
| `AUTONOMY_DATA_DIR`               | `/app/data`            | Base directory for derived state — the master key is stored at `<dir>/secrets/master.key` when no explicit key/key-file is set.                                                                                                                                                                                             |
| `AUTONOMY_DEMO_ROOT`              | `/app/data/demo`       | Where **Load demo** (`POST /api/demo/seed`) writes each owner's sample files and SQLite warehouse, as `<dir>/<ownerId>`. The demo's connections are rooted there and nowhere wider. Bare-process default is `<AUTONOMY_DATA_DIR>/demo`, else `demo/` beside `DB_PATH`.                                                      |
| `AUTONOMY_PUBLIC_URL`             | _(unset)_              | Where other systems reach this server: Web's **Wait for callback** sends `<this>/api/external-wait/<token>` as `callBackUri`. An `http(s)` URL, path prefix allowed, no query; a bad value fails boot. Unset: `http://<HOST>:<PORT>` (wildcard as `127.0.0.1`), local only, and a loopback URL warns in the run log.        |
| `WEB_ROOT`                        | `/app/web`             | Directory of the built web bundle to serve. Unset for a bare process (dev serves the web via Vite); the image serves the built SPA.                                                                                                                                                                                         |
| `AUTONOMY_MASTER_KEY`             | _(unset)_              | Pin the secret-encryption master key directly (base64 or hex). Takes precedence over the key file and generation.                                                                                                                                                                                                           |
| `AUTONOMY_MASTER_KEY_FILE`        | _(unset)_              | Absolute path to a mounted master-key file (`0600`). Used when `AUTONOMY_MASTER_KEY` is unset.                                                                                                                                                                                                                              |
| `GH_TOKEN` / `GITHUB_TOKEN`       | _(unset)_              | GitHub token used to auto-open pull requests for git-connected workspaces. Without one, PRs fall back to a guided-manual flow.                                                                                                                                                                                              |
| `WAKEUP_RETENTION_DAYS`           | `30`                   | Days to retain settled scheduled-wakeup rows before the housekeeping sweep prunes them. `0` disables the sweep.                                                                                                                                                                                                             |
| `WEBHOOK_RETENTION_DAYS`          | `30`                   | Days to retain delivered webhook rows before pruning. `0` disables the sweep.                                                                                                                                                                                                                                               |
| `DEBUG_RETENTION_DAYS`            | `7`                    | Days to keep the editor's **Debug** runs (the unsaved draft, run as a hidden debug version). After that the debug version **and its runs** are deleted; a version with a run still in flight is kept until it settles. `0` keeps them forever.                                                                              |
| `RUN_RETENTION_DAYS`              | `0` (off)              | Days to keep a finished run and its event log. Off by default: runs are kept forever. When set, older runs are deleted, except each pipeline's newest runs (below) and its most recent failed run. `POST /api/runs/purge` applies the same rules on demand (body `{"olderThanDays": n}` overrides the window).              |
| `RUN_RETENTION_KEEP_PER_PIPELINE` | `0`                    | How many of each pipeline's newest runs are kept whatever their age. `0` lets age alone decide.                                                                                                                                                                                                                             |
| `AUTONOMY_BACKUP_DIR`             | `/app/data/backups`    | Where scheduled and on-demand backups are written. Bare-process default is `backups/` beside `DB_PATH`.                                                                                                                                                                                                                     |
| `AUTONOMY_BACKUP_INTERVAL_HOURS`  | `24`                   | Hours between scheduled backups, the first one interval after start. `0` turns scheduled backups off; at most `596`.                                                                                                                                                                                                        |
| `AUTONOMY_BACKUP_RETAIN`          | `7`                    | How many of the newest backups are kept; older ones are deleted after each backup. At least `1`.                                                                                                                                                                                                                            |
| `GIT_FETCH_MAX_AGE_SECONDS`       | `120`                  | With a git repo connected, how old the server's copy of the remote may be before the editor's git badge (uncommitted / behind main) fetches it again. The comparison itself is local and runs whenever the editor opens, regains focus or sees a new saved version; only the fetch waits this long. `0` fetches every time. |
| `RETENTION_BATCH_ROWS`            | `1000`                 | Rows deleted per bounded batch by the retention sweeps.                                                                                                                                                                                                                                                                     |
| `RETENTION_SWEEP_MAX_BATCHES`     | `50`                   | Max batches a recurring sweep tick prunes (the boot sweep always fully drains).                                                                                                                                                                                                                                             |
| `CLAUDE_QUOTA_ENABLED`            | `1` (enabled)          | Set to `0` to switch off the account-quota surface (`GET /api/quota`) — see below. macOS-only either way.                                                                                                                                                                                                                   |
| `CLAUDE_QUOTA_SAMPLER`            | `0` (dormant)          | Set to `1` to keep the quota reading warm with a background sampler instead of polling on the request path. Any other value fails boot.                                                                                                                                                                                     |
| `CODEX_QUOTA_ENABLED`             | `1` (enabled)          | Set to `0` to switch off the codex half of `GET /api/quota/display`. Absent codex session data omits it regardless.                                                                                                                                                                                                         |
| `STUDIO_INTEGRATIONS_LATEST_URL`  | _(unset)_              | A JSON document of the latest release of each integration, keyed `<concern>/<option>` (`{"versions": {"host_tools/git": {"version": "2.47.0"}}}`). **Settings › Integrations** then shows _Update available_ beside an older install. Unset (airgapped): no check is made. Read at most once a day.                         |

An invalid numeric value (e.g. a non-integer `PORT`, or a retention count below
`1`) fails fast at boot with a clear error rather than degrading silently.

## Local development

Requires Node.js **>= 22** and pnpm **11** (via `corepack enable`).

```bash
pnpm install
pnpm dev
```

`pnpm dev` runs the API on `:8080` and the Vite web dev server on `:5173`, which
proxies `/api` and `/health` (WebSocket upgrades included) to the API. Open
<http://localhost:5173>.

Other workspace scripts:

| Command                   | What it does                                                    |
| ------------------------- | --------------------------------------------------------------- |
| `pnpm build`              | Build `shared`, `server`, and `web` for production.             |
| `pnpm test`               | Run the vitest suites across all packages.                      |
| `pnpm test:e2e`           | Playwright browser specs (needs `playwright install chromium`). |
| `pnpm typecheck`          | Type-check every package (strict).                              |
| `pnpm lint`               | ESLint (flat config) + Prettier check.                          |
| `pnpm format`             | Apply Prettier formatting.                                      |
| `pnpm run audit:licenses` | Fail-closed audit that every dependency license is permissive.  |

## User guide

The [user guide](docs/guide/README.md) explains each activity, its settings and
outputs, and how to write expressions. Its reference sections are generated from
the activity catalog and checked by a test, so they match the code.

## Example pipelines

Ready-to-import example pipelines live in [`examples/`](examples/) — import one
via `POST /api/import` to get a fresh install off the ground. Start with
`01-filter-numbers.pipeline.json`, which needs no connection to run. See
[`examples/README.md`](examples/README.md) for the full set and how to import.

## Layout

```text
packages/
  shared/   Zod schemas + the pure run reducer, shared front-end and back-end
  server/   Fastify API, Drizzle + SQLite store, engine, scheduler
  web/       React + React Flow authoring UI (Vite)
  cli/       command-line tooling (e.g. the license audit)
docs/       target architecture, foundation specs, backlog
  guide/    the user guide
examples/   ready-to-import example pipelines (see examples/README.md)
```

## License

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

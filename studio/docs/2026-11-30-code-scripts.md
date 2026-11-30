# Code scripts: Python, Node and shell on Script, with managed dependencies (2026-11-30)

**Status:** spec (OR12, #1403). The build tickets in §10 follow it. The operator approves it, and changes to it go through a PR.

**Asked for by the operator (2026-09-30):**

> "Can we apply different scripts to be called and hosted, how do we manage dependencies?"

**Amends:** [`2026-10-08-activity-catalogue.md`](2026-10-08-activity-catalogue.md) §2, which already settled that code scripts are a *Language* choice on Script, not a new palette item. This doc is that choice's design.

**Measured baseline:** origin/main `d913ae3d`, `CATALOG_VERSION` 91.

- `script` is the SQL Script activity (catalogue §4.5, C10 complete). It runs SQL blocks on a SQLite or PostgreSQL connection.
- The only way to run a program is Agent task on an `agent_cli` connection. It spawns a command that is already installed, through `workers/process-supervisor.ts` (execa, no shell, its own process group, tree-kill on timeout and cancel, a shared stdout and stderr byte cap). The child gets the server's environment minus the harness's own secret-bearing variables (`connectors/agent.ts`).
- No runtime or dependency is managed. The Docker image is `node:22-slim` with no Python, `uv` or Docker client.
- Workspace git and export know five resource kinds (`RESOURCE_KINDS` in `shared/src/portability/paths.ts`): pipeline, connection, trigger, dataset, global-param.
- The Integrations page (#1418, OR25) already probes host tools by running them (`IntegrationProbe` `command`).

---

## 1. Decisions in one place

| # | Decision | Section |
|---|---|---|
| D1 | Code scripts are a **Language** on the existing Script activity: SQL (default) · Python · Node · Shell. No new activity type and no new palette item. | §2 |
| D2 | Code lives in a new versioned resource, the **Script file** (kind `script-file`, folder `scripts/`). A node pins one version. Short code can also be inline on the node. | §3 |
| D3 | Python runs through `uv` and Node through `pnpm`, each in an **environment** cached by a hash of the runtime version and the lockfile. Shell has no dependencies. | §4 |
| D4 | Code scripts are **off** until the workspace turns them on, and then run in a **Container** or as a **Host process**. Which is the default is the operator's decision (§9, Q1). | §5 |
| D5 | Inputs are a JSON file plus environment variables. Outputs are a JSON file checked against the node's declared outputs. stdout and stderr stream as run log lines. Data moves as staged files through datasets. | §6 |
| D6 | A new **Script environments** page lists the cached environments, their size and last use, and purges them. | §7 |
| D7 | Agent task stays separate. It runs an LLM CLI on a connection; a code script runs the author's own code. | §8 |

---

## 2. The Language selector on Script

### 2.1 The field

Script's Settings tab gains **Language**, first in the tab:

| Value | Key | What runs |
|---|---|---|
| SQL | `sql` | Today's blocks on a database connection (catalogue §4.5). |
| Python | `python` | A Python 3 file, in a `uv` environment. |
| Node | `node` | A JavaScript (ESM) file, in a `pnpm` environment. |
| Shell | `shell` | A bash script. |

- **Stored key:** `config.language`. A stored Script with no `language` is SQL. This keeps every saved pipeline valid and running unchanged, which is catalogue §8's rule. No lowering is needed.
- **New-node default:** SQL, so the palette's Script behaves as today until the author picks another language.
- **What the tabs show:** with SQL, today's tabs (General · Settings · Script). With a code language, the tabs are General · Settings · Code · Inputs · Outputs. The connection picker is hidden, because a code script needs no connection (§6.4 explains how it reaches data).
- **Changing language** on a node that has blocks or code asks first, and keeps the other language's fields in the doc until save, so a slip can be undone.
- **`CATALOG_VERSION`:** the slice that adds the field bumps it once, because `script`'s config schema widens.

### 2.2 Why not a new activity

Catalogue §1 rule 1 says the palette names the verb and properties carry the how. "Run a script" is one verb whether the text is SQL or Python. Catalogue §2 already lists OR12 as a Language selector. Fabric's Script activity is SQL only; ADF runs code through Custom or Azure Batch, which have no counterpart here. This is a deliberate difference from ADF, recorded in §9 of the catalogue on merge.

### 2.3 Code config

| Field | Key | Default | Notes |
|---|---|---|---|
| Code from | `source.mode` | Inline | *Inline* keeps the code on the node; *Script file* names a Script file and a version (§3). |
| Code | `source.code` | empty | Inline only. Literal: save refuses a `${`, as SQL blocks do. Up to 64 KiB. |
| Script file | `source.scriptFileId` + `source.version` | — | *Script file* only. Version is a number or *Latest at save* (written as the number on save). |
| Entry point | `source.entry` | `main.py` · `main.mjs` · `main.sh` | *Script file* only: the file inside it to run. |
| Arguments | `args` | none | A list of strings, each a literal or `${}`. Passed as argv, never through a shell. |
| Environment variables | `env` | none | Name · value ⓕ rows. Names must match `^[A-Z_][A-Z0-9_]*$` and may not start with `STUDIO_`. |
| Secrets | `secretEnv` | none | Name · secret rows: the secret's value is put in that variable only, never in argv, logs or outputs (§5.4). |
| Isolation | `isolation` | the workspace's | *Container* or *Host process*, limited to what the workspace allows (§5). |
| Image | `image` | the workspace's per-language image | Container only. A literal, pinned by digest on save (§5.2). |
| Network | `network` | Off | Container only; on the host it cannot be enforced, and the field says so. |
| Limits | `limits.cpu`, `limits.memoryMb`, `limits.outputMb` | 1 CPU, 1024 MB, 100 MB | Capped by workspace maxima. The time limit is the General tab's activity timeout. |

Inline code has no dependencies beyond the runtime's own library. Code that needs packages lives in a Script file, because the manifest and lockfile belong with it.

---

## 3. The Script file resource

### 3.1 What it is

A **Script file** is a small, named folder of code. It is a first-class resource, like a dataset:

- `name`, `description`, `language` (`python` · `node` · `shell`), `runtimeVersion` (for example `3.12`, `22`; ignored for shell);
- `files`: a map of relative path to text. Up to 50 files and 1 MiB in all. Paths are relative, use `/`, and may not contain `..`, start with `/` or `.git`. Binary files are out of scope;
- the **manifest** and **lockfile**, as ordinary entries in `files`:
  - Python: `pyproject.toml` (dependencies in `[project].dependencies`) and `uv.lock`;
  - Node: `package.json` and `pnpm-lock.yaml`;
  - Shell: none. A shell script that needs tools runs in a container image that has them (§5.2).

A `requirements.txt` is accepted for Python as a convenience. *Lock dependencies* (§4.3) turns it into `pyproject.toml` + `uv.lock`, because only a lockfile makes the environment repeatable.

### 3.2 Versions

Script files are versioned the way pipelines are: **saving mints an immutable version** (a new row in `script_file_versions`; the database refuses an update, as `pipeline_versions` does). A node pins a version number. So:

- a run binds to the exact code it ran, and a rerun from failed runs that code again;
- editing a Script file never changes a pipeline that already pins an older version;
- the Script file's page lists the pipelines that pin each version (the same reference query a dataset has, M9 #1185), and offers *Move pins to this version* per pipeline, which saves a new pipeline version.

A node's `source.version` is written as a number on save. *Latest at save* is an editor convenience only, never a run-time lookup, so a run is reproducible.

### 3.3 Editing in the app

The Script file page has a file tree on the left and a code editor on the right. Today the SQL blocks use a plain text area with no highlighting; CS7 picks one editor component (with highlighting for Python, JavaScript, bash, TOML, JSON and YAML) and uses it for SQL blocks too, so studio has one code editor. The page also shows:

- **Dependencies:** the manifest's packages as a list, an *Add package* field, and **Lock dependencies** (§4.3);
- **Environment:** whether an environment exists for the current lockfile, its size, and **Build now**;
- **Test run:** run the entry point once with sample inputs (a JSON field), with the same isolation a pipeline gets, and show the log and `outputs.json`. A test run is a real run under a hidden one-node pipeline, so it is logged and limited like any other.

### 3.4 Git and export

- `script-file` is appended to `RESOURCE_KINDS` (append, never insert: §2.3 of the data-movement spec explains why order matters). Its folder is `scripts/`.
- A Script file serializes as a **folder**, not one JSON file, so a reviewer can read a diff of the code: `scripts/<slug>/script.json` holds the metadata and resource id; every entry of `files` is a real file beside it (`scripts/<slug>/main.py`, `scripts/<slug>/uv.lock`). The path policy's slug and containment checks apply to the folder; each file path is checked again on import.
- Only the latest version is committed, as for pipelines. Import mints a new version when the content differs.
- Export and import carry it as `kind: 'script-file'`, `data` = metadata plus `files`. A pipeline export that pins a Script file includes it, as it includes its datasets.
- **Apply order:** Script files apply before pipelines, since a pipeline names them.
- Environments are **never** committed or exported. They are rebuilt from the lockfile.

---

## 4. Runtimes and dependencies

### 4.1 Where the tools come from

| Tool | Used for | Found by |
|---|---|---|
| `uv` (≥ 0.5) | Python versions, venvs, lock, install | The Integrations page probe (`uv --version`), new *Script runtimes* concern. |
| `pnpm` (11, the version studio itself pins) | Node installs | Corepack, which ships with Node; probed the same way. |
| `node` | Node scripts | The server's own Node, unless the Script file asks for another major; then the container image's. |
| `bash` | Shell scripts | `/bin/bash`; probed. |
| `docker` (or `podman`) CLI and a reachable daemon | Container isolation | Probed with `docker version --format`; the probe reports *installed* and *daemon reachable* separately. |

A missing tool disables that language's choice in the Language select with the reason ("uv is not installed: see Integrations"), per catalogue rule 3. Nothing is installed silently.

The **Docker image** gains `uv` (a static binary copied from its official image, pinned by digest) and `bash`. Python itself is not baked in: `uv` downloads the requested CPython on first use into the cache (§4.2), so the image does not grow by a Python per version.

### 4.2 Environments

An **environment** is a built set of dependencies for one lockfile:

- **Key:** `sha256(language, runtime version, lockfile bytes, platform, tool major version)`. Two Script files with the same lockfile share one environment.
- **Python:** `uv venv --python <version>` then `uv sync --frozen --no-install-project` into `<cache>/envs/<key>/`. `uv`'s own download and wheel cache lives at `<cache>/uv/`, so a rebuild is mostly a link, not a download.
- **Node:** `pnpm install --frozen-lockfile --ignore-scripts` into `<cache>/envs/<key>/node_modules`, against a shared content-addressed store at `<cache>/pnpm-store/`. Install scripts are off by default (they are arbitrary code run at install time); a Script file can turn them on, which the page warns about.
- **Shell:** no environment.
- **Cache root:** `AUTONOMY_DATA_DIR/script-cache/`, or `AUTONOMY_SCRIPT_CACHE_DIR` when set. On Docker this is on the `/app/data` volume, so environments survive a restart.
- **Built when:** on *Lock dependencies*, on *Build now*, and on first dispatch when missing. A dispatch that has to build logs it as a progress line (`building environment …`), and the build counts against the activity timeout.
- **Concurrency:** one build per key at a time, behind a lock file in the env folder; a second run waits for the first build. A build writes to a temp folder and renames it into place when it succeeds, so a half-built environment is never used.
- **Frozen at run time:** a run never resolves versions. A lockfile that does not match its manifest fails the build with "The lockfile is out of date: open the Script file and choose Lock dependencies." (`permanent`).
- **Read-only:** the run gets the environment mounted or pointed at read-only where the isolation allows (container: `:ro` mount; host: no guarantee, stated in §5.3).

### 4.3 Lock dependencies

*Lock dependencies* runs `uv lock` or `pnpm install --lockfile-only` in a temp folder holding only the manifest, with network on, and writes the resulting lockfile into the Script file's draft. It is an author action, not run-time behaviour. Package indexes come from the workspace setting *Package index URLs* (default PyPI and the npm registry); a private index's token is a secret mapped in that setting, never in the manifest.

### 4.4 Runtime versions

- Python: any `3.x` that `uv` can provide, chosen per Script file; the workspace sets the default (3.12).
- Node: the server's major by default. Another major needs Container isolation with an image that has it, because the host has one Node.
- An inline script uses the workspace default for its language.

---

## 5. Isolation

This section is security-critical. Code scripts run code the author wrote, with the data the pipeline gives it. The aim is to bound what a mistaken or hostile script can reach.

### 5.1 The modes

A workspace setting **Code scripts** has three values. An activity can pick a stricter mode than the workspace's, never a looser one.

| Mode | What it means |
|---|---|
| **Off** | A code Script fails at save with "Code scripts are off in this workspace: turn them on in Settings." SQL Script is unaffected. |
| **Container** | Each run is a new container from a pinned image (§5.2). |
| **Host process** | Each run is a child process of the server (§5.3). Allowed only when the workspace has turned on *Allow host process*, which shows the warning in §5.3. |

The default is the operator's decision (§9, Q1). This spec recommends **Off**, with **Container** as the recommended mode once turned on, because the target architecture says the code activity is "sandboxed + opt-in (highest-risk)" and §5.3 shows the host mode is not a sandbox.

### 5.2 Container

- **Runtime:** the `docker` CLI (or `podman`, same flags), driven through the process supervisor, so cancel and timeout tree-kill the client and then run `docker rm -f` on the named container.
- **Image:** per language, a workspace default (`python:3.12-slim` with `uv` added, `node:22-slim`, `bash:5`), overridable per activity. Save resolves a tag to its digest and writes the digest, so a run never picks up a changed image. Pulling is an author action on the Settings page or at save, not at dispatch; a dispatch with the image missing pulls it once and logs that.
- **Flags:** `--rm`, `--read-only`, `--user 65534:65534`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 256`, `--cpus`, `--memory` and `--memory-swap` equal (no swap), `--network none` unless *Network* is on (then the default bridge), a `tmpfs` at `/tmp`.
- **Mounts:** the run's work folder at `/work` read-write; the environment at `/env` read-only; staged input files read-only (§6.4). Nothing else: no Docker socket, no data dir, no home folder.
- **Studio itself in Docker:** container mode then needs the host's Docker socket mounted into studio's container. That gives studio full control of the host's Docker, so it is documented as an explicit opt-in in the README, never in the default compose file. Without it, the Docker deployment has only Off and Host process.

### 5.3 Host process

A child process of the server, through the process supervisor:

- **Work folder:** a new folder under the OS temp dir per attempt, mode 0700, deleted after the outputs are read (kept on failure for the run's retention period when *Keep work folder on failure* is on).
- **Environment:** built from an **allow-list**, not the server's environment minus a deny-list (Agent task's approach). Only `PATH` (fixed to the runtime's bin folders and `/usr/bin:/bin`), `HOME` and `TMPDIR` (both the work folder), `LANG=C.UTF-8`, the `STUDIO_*` variables (§6), the node's `env` rows and its mapped secrets.
- **Limits:** wall time through the supervisor (the activity timeout). Memory and CPU: on Linux through `prlimit` (address space, CPU seconds, open files, processes) when present; on macOS only CPU seconds and open files through `ulimit` in a wrapper, because macOS ignores address-space limits. Output size through the supervisor's byte cap and a check of `outputs.json`'s size.
- **What it does not stop**, stated in the UI and the README: the process runs as the studio user. It can read anything that user can, **including the data dir, the database and the secrets master key**. It can reach the network and other processes. Host process is for code the operator trusts as much as studio itself. On Docker, "host" means inside studio's own container, with the same exposure.

### 5.4 Secrets

- A code script gets **no secret** unless its node maps one in *Secrets* (`secretEnv`: variable name → secret).
- The value is resolved at dispatch by the executor, as for Agent task, and put only in the child's environment (container: `--env-file` written 0600 in the work folder and deleted after start, never `-e NAME=value` on argv).
- Every mapped secret's value is redacted from stdout, stderr and `outputs.json` before anything is stored, through `redactSecrets` and `deepRedactSecrets` (`connectors/redact.ts`, which the adapters already use), and studio marks the node as carrying secrets so *Secure output* defaults on.
- A connection's credential is never given to a script. A script that needs a database reads a staged dataset (§6.4) or gets a secret mapped by name.

### 5.5 Who may do what

- Only an owner who can edit the pipeline can save a code Script, and only an owner of the workspace can change *Code scripts* and *Allow host process*. Today there is one local owner; the routes check the owner anyway, so multi-user needs no change.
- A Script file is owner-scoped like every resource. A node may pin only its own owner's Script files; dispatch checks it again.
- Every change to *Code scripts*, *Allow host process*, the default images and the package index URLs appends a workspace-audit event.

---

## 6. The I/O contract

### 6.1 Inputs

The node's **Inputs** tab is a name · type · value ⓕ table (types: string, number, boolean, JSON). At dispatch, values are resolved with `${}` like any config, and written to `/work/inputs.json` (`$STUDIO_WORK/inputs.json` on the host) as one JSON object. Small scalar inputs are also set as `STUDIO_INPUT_<NAME>` for shell scripts.

| Variable | Value |
|---|---|
| `STUDIO_WORK` | The work folder (`/work` in a container). |
| `STUDIO_INPUTS` | Path of `inputs.json`. |
| `STUDIO_OUTPUTS` | Path the script writes `outputs.json` to. |
| `STUDIO_RUN_ID`, `STUDIO_NODE_ID`, `STUDIO_ATTEMPT` | Identity, for the script's own logs. |
| `STUDIO_INPUT_<NAME>` | Each scalar input, as text. |
| `STUDIO_DATASET_<NAME>` | Path of each staged input dataset (§6.4). |

A Python and a Node helper are shipped with the image and on the host (`studio_io.py`, `studio-io.mjs`) with `read_inputs()` and `write_outputs(obj)`; scripts may use them or read the files directly.

### 6.2 Outputs

- The node's **Outputs** tab declares outputs as name · type (string, number, boolean, JSON) · required. This is the `outputs` contract, so `${nodes.<id>.output.<name>}` is checked at save like any other output.
- The script writes `outputs.json`. After exit code 0, the executor reads it (up to 1 MiB, `LOOKUP_BYTE_CAP`), checks it against the declared outputs, and the node succeeds with them.
- A missing file with no declared required outputs is success with no outputs. A missing required output, a wrong type, invalid JSON or a file over the cap fails the node `permanent` with the reason, for example "Output `rowCount` is a string; the Outputs tab says number."
- Undeclared keys are dropped with a warning (`script_output_undeclared`), so the contract stays the source of truth.
- Always added: `exitCode` (number), `durationMs` (number), `stdoutTail` (string, last 4 KiB, redacted), `truncated` (boolean, true when the log cap was hit).

### 6.3 Logs

stdout and stderr stream to the run log as lines, in bounded chunks, exactly as Agent task's do (OR9): the same `stdout` / `stderr` progress outputs, the same combined byte cap (workspace setting, default `DEFAULT_MAX_OUTPUT_BYTES`), the same redaction. A line starting `::warning::` becomes an `activity.warned` with the rest as its message; that is the only parsed convention.

### 6.4 Data in and out: datasets

A script does not open connections. Data reaches it as files:

- **Input datasets** (Inputs tab, *Datasets* block): name · dataset · format (CSV or Parquet). Before the process starts, the executor copies the dataset to `/work/in/<name>.<ext>` through the Copy pump, with the same mapping, coercion, caps and session log a Copy has. Its path is `STUDIO_DATASET_<NAME>`. In a container the folder is mounted read-only.
- **Output datasets** (Outputs tab, *Datasets* block): name · dataset · format · write behaviour. The script writes `/work/out/<name>.<ext>`; after exit 0, the executor copies it into the dataset through the pump, with the sink's own write behaviour and `writable` check. A missing output file fails the node unless that dataset is marked optional.
- A staged copy counts against the node's timeout and is logged as part of the node, so the monitor's rows and bytes columns fill as for a Copy.
- Size: a staged input is limited by a workspace setting (*Max staged dataset size*, default 1 GiB) so a script cannot fill the disk by asking for a large table.

### 6.5 Failure, retry and cancel

| Case | Kind | Code |
|---|---|---|
| Exit code non-zero | `permanent` (the script decides; a retry policy still retries it) | `script_exit` with the code and the last stderr lines |
| Exit code 75 (`EX_TEMPFAIL`) | `transient` | `script_exit` |
| Killed by the memory limit (container OOM, or signal 9 from `prlimit`) | `permanent` | `script_oom` |
| Activity timeout | as today (`timeout`) | `timeout` |
| Cancel | `cancelled` | — |
| Environment build failed | `permanent` | `script_env_build` |
| Docker daemon unreachable, image pull failed by network | `transient` | `script_runtime_unavailable` |
| Output contract broken | `permanent` | `script_output_invalid` |

A code script is never assumed idempotent: catalogue §4.5's rule for SQL applies, and the retry policy is the author's.

On server restart, an attempt in flight is reconciled `interrupted` as Agent task's is; the container is removed by name on boot (`studio-run-<runId>-<nodeId>-<attempt>`).

---

## 7. The Script environments page

Under **Settings → Script environments**, next to Integrations.

| Column | Meaning |
|---|---|
| Language and runtime | `Python 3.12`, `Node 22` |
| Used by | The Script files (and versions) whose lockfile has this key, as links |
| Size | On disk, measured by a walk, refreshed when the page opens |
| Built | When it was built |
| Last used | The last dispatch that used it |
| State | Ready · Building · Failed (with the error) |

Actions:

- **Purge** one environment: refused while a run is using it ("In use by 1 running script: try again when it ends"). The next run rebuilds it.
- **Purge unused**: every environment not used for *N* days (default 30) and not pinned by any Script file's latest version.
- **Purge package cache**: `uv cache clean` and `pnpm store prune`.
- The page header shows total size against the workspace's *Max cache size* (default 10 GiB). Past it, the least recently used environments not in use are purged after each build, and an `activity.warned` says which.

Every purge appends a workspace-audit event. The page reads `GET /api/script-environments`; purge is `DELETE /api/script-environments/:key` and `POST /api/script-environments/purge`.

---

## 8. Relationship to Agent task

They stay separate (D7), extending catalogue §9's "LLM call and Agent task stay separate":

- Agent task runs an installed **CLI on a connection** (Claude Code, Codex), reads its JSON-per-line protocol and error envelopes, counts tokens, and supports structured output. Its isolation is the CLI's own.
- A code Script runs **the author's own code** from a Script file, in a built environment, with a file-based I/O contract and studio's isolation.
- They share the process supervisor, the stdout and stderr log stream and the secret mapping. A later change may move Agent task onto §5.3's allow-list environment; that is out of this spec's scope and listed as a follow-up.

---

## 9. Operator decisions

Each has a recommendation. The build starts with the recommended answer unless the operator says otherwise; only Q1 changes the first slice.

**Q1. What is the default for code scripts?**

- *Off until turned on, Container recommended* (recommended): safe on upgrade; nothing runs code until someone chooses to. Costs one setting change before first use.
- *Host process on by default*: works with no Docker; any pipeline author can run code as the studio user, which can read every secret.
- *Container only, no host mode*: the safest; studio without Docker cannot run code scripts at all.

**Q2. May a code script reach the network by default?** Recommended: no in a container; the author turns it on per activity. (On the host it cannot be stopped.)

**Q3. Should Node install scripts run?** Recommended: off by default, on per Script file with a warning.

---

## 10. Build slices (each a ticket, each a merged PR with tests)

Sizes: S under a day, M one to three days, L more. Each slice's Done when is a checklist the verify step can prove.

**CS1 — Language field and Script file resource (M).**
Outcome: a Script file can be created, edited, versioned, committed and exported; Script has a Language field that is SQL by default.
Done when:
- [ ] `script_file` and `script_file_versions` tables; versions are immutable (database trigger, test).
- [ ] CRUD routes, owner-checked; Zod schemas in shared; file-path rules tested (`..`, absolute, `.git`, size caps).
- [ ] `script-file` appended to `RESOURCE_KINDS`; folder serialization with per-file paths; round-trip, rename and import tests.
- [ ] `config.language` on Script, absent = `sql`; every existing Script test passes unchanged; `CATALOG_VERSION` bumped.
- [ ] Workspace setting *Code scripts* (§5.1) with the Q1 default; save refuses a code Script when Off.

**CS2 — Shell on the host (M).** Depends on CS1.
Outcome: a Shell Script runs inline code or a Script file as a host process, with inputs, outputs and logs.
Done when:
- [ ] Allow-list environment (§5.3) — a test proves a server variable, the master key variable included, is absent in the child.
- [ ] Work folder per attempt, 0700, removed after; `inputs.json`, `outputs.json` contract with declared outputs (§6.1, §6.2).
- [ ] stdout and stderr stream as Agent task's do; mapped secrets are redacted (test with a secret echoed).
- [ ] Failure table §6.5 for exit codes, timeout and cancel, each tested.
- [ ] *Allow host process* setting and its warning; refused when off.

**CS3 — Python with uv (M).** Depends on CS2.
Outcome: a Python Script file with a `pyproject.toml` and `uv.lock` runs in a cached environment.
Done when:
- [ ] Environment key, build-to-temp-then-rename, per-key lock, frozen install (§4.2); tests for a shared key, a stale lockfile and a concurrent build.
- [ ] *Lock dependencies* action and route; `requirements.txt` conversion.
- [ ] `uv` and `bash` in the Docker image, pinned by digest; Integrations probes for `uv`, `pnpm`, `bash`.
- [ ] Language select disabled with the reason when `uv` is missing.

**CS4 — Node with pnpm (S).** Depends on CS3.
Outcome: the same for Node, with install scripts off by default.

**CS5 — Container isolation (L).** Depends on CS2.
Outcome: a code Script runs in a new container with the flags and mounts in §5.2.
Done when:
- [ ] Image pinned by digest at save; Docker probe reports installed and daemon reachable.
- [ ] Flags and mounts as §5.2, asserted from the built command line; a live test (skipped without Docker in CI) proves no network, read-only root, non-root user.
- [ ] Cancel and timeout remove the container; boot removes leftover `studio-run-*` containers.
- [ ] Secrets through an env file, never argv (test reads the command line).
- [ ] README section on mounting the Docker socket, and what it grants.

**CS6 — Datasets in and out (M).** Depends on CS2.
Outcome: a script reads a staged CSV or Parquet and writes one back into a dataset through the Copy pump (§6.4).

**CS7 — Script file page and editor (M, web).** Depends on CS1, CS3.
Outcome: the file tree, code editor, dependency list, Lock dependencies, Build now and Test run (§3.3); Code, Inputs and Outputs tabs on the Script node.

**CS8 — Script environments page (S server + S web).** Depends on CS3.
Outcome: the page and routes in §7, with purge refused while in use, LRU past the size cap, and audit events.

**CS9 — User guide and catalogue (S, docs).** Depends on CS2.
Outcome: `docs/guide/activities/script.md` covers the languages; the catalogue's §4.5, §6 and §9 name the code languages and the ADF difference.

**Order:** CS1, CS2, then CS3 and CS5 and CS6 in any order, CS4, CS7, CS8, CS9. With Q1 answered *Container only*, CS2 is built inside CS5 and host mode is not built.

---

## 11. Ticket coverage

| The ticket asks | Answered in |
|---|---|
| Script as a resource: versioned, manifest, editor, git, export | §3 |
| Runtimes: Python via uv, Node via pnpm, bash | §4 |
| Isolation: temp dir, scrubbed env, limits, no secrets unless mapped; optional container | §5 |
| Host vs container default as an operator decision | §5.1, §9 Q1 |
| I/O: JSON inputs and `${}`, typed outputs file, logs, datasets as files | §6 |
| Dependency cache UI: list, size, last used, purge | §7 |
| Relationship to Agent task | §8 |
| Ticket breakdown | §10 |

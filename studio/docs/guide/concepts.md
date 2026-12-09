# Concepts

The few ideas Studio is built on, and how they fit together. If you have used
Azure Data Factory, most of them will be familiar.

## Connections and datasets

A **connection** says where a system is and how to sign in to it: a folder on
this machine, a PostgreSQL server, an S3 bucket, an HTTP API, a language model
provider. Create them in **Manage › Connections**.

Passwords, keys and tokens are stored encrypted. A connection can also point at
a named secret from **Manage › Secrets**, so one key is shared by several
connections and changed in one place. No run log, export or git commit ever
holds a secret's value.

A **dataset** names one file or table on a connection and says how to read it:
a CSV file and its delimiter, a JSON lines file, a database table, a SQL query.
Activities that move data, such as [Copy data](activities/copy.md) and
[Lookup](activities/lookup.md), read and write datasets rather than raw
connections. Create them in **Manage › Datasets**.

A dataset's settings are fixed by default. Tick a setting under **Overridable
per node** to let each activity set it, often from an expression: one CSV
dataset can then read a different file name on every run.

## Pipelines and versions

A **pipeline** is a graph of **activities** joined by links. Each activity does
one thing: copy rows, call an API, ask a model, wait, branch. A link says when
the next activity runs: when the first succeeds, fails, finishes either way, or
is skipped. Activities with no link between them run at the same time.

**Containers** group activities:

- **ForEach** runs its activities once for each element of an array, with
  `${item}` as the current element. Set **Batch count** to run several at once.
- **Until** repeats its activities until **Exit when** is true, up to **Max
  rounds**.
- **Stage** runs its activities as one unit, so one link can follow them all.

**Save version** stores the pipeline as a new numbered **version**. A version
never changes after it is saved: a run always records the version it ran, so
you can see exactly what ran, even after later edits. The version history
shows every earlier version; **Restore** one to carry on editing from it.

## Parameters, variables and globals

Three kinds of named value, read with [expressions](expressions.md):

| | Read as | Set by | Changes during a run? |
| --- | --- | --- | --- |
| **Parameter** | `${params.<name>}` | The pipeline's **Parameters** tab gives a default; a trigger or a run form can give another value. | No |
| **Variable** | `${vars.<name>}` | Declared on the **Variables** tab; changed by [Set variable](activities/set_variable.md) and [Append variable](activities/append_variable.md). | Yes |
| **Global parameter** | `${global.<name>}` | **Manage › Global parameters**, once for the whole workspace. | No: a run keeps the values it read when it started. |

Use a parameter for what changes between runs (a date, a region), a variable
for what the pipeline works out as it goes (a page number, a running list), and
a global for what every pipeline shares (a base URL, an environment name).

## Triggers

A **trigger** starts runs of a pipeline. Create them in **Manage › Triggers**,
or from the pipeline editor with **Trigger › New trigger…**. Each has a mode:

| Mode | Starts a run when |
| --- | --- |
| Manual | someone presses **Fire now**. |
| Schedule | the clock reaches a time it lists, such as every hour or each weekday at 09:00. |
| Webhook | another system posts a signed request to the trigger's URL. |
| Event | a request names its event at the `/api/events` endpoint. |
| Tumbling window | a fixed-size time window closes. Each window runs once, and `${trigger.windowStart}` and `${trigger.windowEnd}` say which window it is. |
| Storage event | a new file arrives in a folder on a file system, S3 or Azure Blob connection, or a file there changes. The trigger checks the folder every so many seconds and starts one run per file; `${trigger.body.fileName}` and `${trigger.body.folderPath}` name it. Files already there when the watch is set up do not start runs. |

Continuous mode is not built. A trigger already in that mode still loads and
can be fired by hand, but no new trigger can use it.

A trigger can also give parameter values, limit runs to set hours (**run
windows**), and say what happens when it fires while a run is still going:
**Queue** waits, **Skip if running** drops the new run, **Parallel** runs both up
to a cap.

A trigger runs either one saved version or whichever version is current when
it fires: the newest saved one, or the published one when the workspace uses
git (below).

## Runs

A **run** is one execution of one pipeline version. It is **queued** or
**pending** before it starts, **running** or **waiting** (paused on a timer or
a callback) while it goes, and ends as **success**, **failure**, **cancelled**,
**interrupted** (the server stopped mid-run) or **skipped** (it never started).

Studio records every step of a run as it happens, so the run page can replay it
exactly, and a failed run can be **rerun from failed**: the activities that
succeeded keep their outputs, and only the rest run again. See
[Monitoring and troubleshooting](monitoring.md).

## Git and publish

Without git, the version that triggers follow is simply the newest saved one.

Connect a git repository in **Manage › Git** to keep the workspace in source
control. Then:

1. **Save version** saves to Studio as before.
2. **Commit** on the Git page writes the whole workspace (pipelines,
   connections, datasets, triggers and global parameters, never secrets) to
   your working branch. Review and merge it in your git host as usual.
3. **Import** on the Git page brings the merged branch back into Studio as new
   versions.
4. **Publish** in the pipeline's version history makes one imported version the
   **live** one. Triggers that follow the live version run it from then on.

So with git, saving is drafting, and only reviewed, published versions run on
their own.

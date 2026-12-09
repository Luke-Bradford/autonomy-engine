# Monitoring and troubleshooting

How to follow a run, find out why it failed, run it again, and fix the
problems people meet most often.

## Find a run

**Monitor › Runs** lists every run, newest first, with its pipeline, status,
start time and duration. Filter by pipeline, status or time to narrow it down,
and open a run to see it in full. A run started from the editor shows a link to
it straight away.

## Read a run

The run page updates live while the run goes on.

- **The header** shows the status, the version that ran, how it was started
  and how long it took.
- **The failure banner**, on a failed run, names the activity that failed and
  its error. Start here.
- **The activity runs table** has one row per activity attempt: its status,
  duration, and its input and output. Open a row to see the settings as they
  were after every expression was filled in, which is usually where a wrong
  value shows itself.
- **The tabs** below give other views of the same run:
  - **Gantt**: when each activity started and how long it ran, to find what is
    slow.
  - **Graph**: the pipeline with each activity coloured by its outcome.
  - **Events**: everything Studio recorded, in order.
  - **Variables**: each variable's value as the run went on.
  - **Cost**: tokens and spend for the model and agent activities.

**Monitor › AI activity** sums model and agent use across runs.

## Run it again

On a run that has ended, the header offers:

| Action | What it does |
| --- | --- |
| **Rerun** | Runs the same version again from the start, with the same parameters. |
| **Rerun with params…** | The same, with the parameter values edited first. |
| **Rerun from activity…** | Runs again from the activity you pick; what came before it keeps its outputs from this run. |
| **Rerun from failed** | Only on a failed run. The activities that succeeded keep their outputs; everything from the failure on runs again. |

Every rerun is a new run, linked to the one it came from, and it runs the same
version. To run a fix you have saved since, start a fresh run from the editor
or the trigger instead.

Rerun from failed saves time and money when the early activities are slow or
costly, such as a long copy or a model call. Activities from the failure on
run again in full, so they cost again.

**Cancel run** stops a run that is still going. Activities already running are
told to stop, and nothing new starts.

## Get told when a run fails

An alert rule sends a message when a run fails, when a pipeline recovers
(it succeeds after a failure), or when a run takes longer than you set. A rule
covers one pipeline or every pipeline. It sends to a channel: a webhook,
a Slack incoming webhook, or email through your SMTP server. The channel's
credential is a secret you add under **Manage › Secrets**: the webhook signing
key, the Slack webhook URL, or the SMTP password.

Rules and channels are set up through the API, at `/api/alerts/channels` and
`/api/alerts/rules`. **Monitor › Alerts** lists every alert sent and whether it
got through. A send that failed shows why, after three tries.

## Common problems

### An expression fails or gives the wrong value

- **The name is wrong.** `${nodes.<id>.output.<name>}` uses the activity's id
  and the exact output name from its page in this guide. Check the activity run
  row to see what the earlier activity really output.
- **An operator in an expression.** There are no `>`, `+` or `==`. Use
  `greater(a, b)`, `add(a, b)` and `equals(a, b)`; see [Expressions](expressions.md).
- **Text where a whole value is needed.** A condition, a wait time or an array
  must be one `${...}` and nothing else. `${params.flag} ` with a trailing space
  is text, not a boolean.
- **A type mismatch.** `add('2', 3)` fails: values are never converted for you.
  Use `int(...)`, `string(...)` and the other conversion functions.

**Validate** in the editor finds most of these before you run.

### A connection fails

Press **Test connection** on the connection's page: it says whether Studio
could reach the system and sign in. A connection that came from an import or a
git commit has no secret, because secrets never leave Studio; enter it again
before the connection is used.

### A file connection refuses a path

A **File system** connection only reads and writes inside the folders it
allows. A path outside them is refused. Add the folder to the connection, or
move the file.

### A trigger does not fire

Open **Manage › Triggers** and check, in order:

1. **Enabled** is ticked.
2. It is bound to a pipeline version. A trigger that came from an import
   starts with no version and disabled.
3. Now is inside its **run windows**, if it has any. Run windows are in UTC.
4. The pipeline is not archived.
5. With **Skip if running**, an earlier run is not still going.

**Fire now** runs a trigger at once and reports why it could not, if it
cannot.

### An activity fails now and then

For a call that sometimes fails, such as a busy API, set **Retries** and
**Retry interval** on the activity's General tab. Set **Timeout** so a call
that hangs fails instead of holding the run.

### A copy fails part way

Every copy into a database runs in one transaction: a failed copy leaves the
table as it was, so you can fix the cause and use **Rerun from failed**. To log
bad rows and carry on instead, turn on **Skip incompatible rows** on the
[Copy data](activities/copy.md) activity.

# Getting started

This page takes you from nothing to a pipeline that runs on a schedule: install
Studio, add a connection, build a pipeline, run it, then schedule it.

## 1. Install and open Studio

Studio runs as one container. From the `studio/` folder of the repository:

```bash
docker compose up --build
```

Open <http://localhost:8080>. Your pipelines, connections and the key that
encrypts their secrets live in the `studio-data` volume, so they survive a
restart.

Studio has no sign-in yet. Keep it on your own machine or a trusted network:
see the security notes in the [README](../../README.md).

To try Studio before you set anything up, press **Load demo** on the Home page.
It adds sample files, a small database and a few pipelines that use them.

## 2. Add a connection

A connection says where Studio reaches a system and how it signs in. Create
one before you build anything that reads or writes data.

1. Go to **Manage › Connections** and press **New connection**.
2. Pick the **Kind**. The line under the picker says what each kind is for.
   For a first try, pick **File system** and allow one folder on your machine.
3. Fill in the settings. Passwords and API keys go in the secret fields: they
   are encrypted, and no run log or export ever shows them.
4. Press **Test connection**, then **Save**.

To read a file or a table, add a **dataset** too: **Manage › Datasets** names
one file or table on a connection and how to read it, such as a CSV file with a
header row. See [Concepts](concepts.md#connections-and-datasets).

## 3. Build a pipeline

1. Go to **Author › Pipelines** and press **New pipeline**.
2. Drag activities from the toolbox on the left onto the canvas. For example,
   drop a [Get metadata](activities/get_metadata.md) and point it at a file in
   the folder your connection allows.
3. Join activities by dragging from one activity to the next. A new link runs
   the next activity when the first succeeds; you can change it to run on
   failure, on completion (either way) or when the first is skipped.
4. Select an activity to set it up in its settings panel. Each activity's page
   in this guide says what its settings do.
5. Pass values between activities with expressions such as
   `${nodes.meta.output.size}`. See [Expressions](expressions.md).
6. Press **Validate** to check the pipeline, then **Save version**. Each save
   makes a new numbered version; the old ones stay as they were.

## 4. Run it

- **Debug** runs the pipeline as it is on the canvas, saved or not. Use it
  while you build.
- **Trigger › Trigger now** runs the newest saved version.

Either way, Studio shows a link to the run. The run page shows each activity as
it runs, its inputs and outputs, and why it failed if it did. See
[Monitoring and troubleshooting](monitoring.md).

## 5. Schedule it

1. In the pipeline editor, open **Trigger › New trigger…**.
2. Set **Mode** to **Schedule**, then set **Frequency**, **Hours** and
   **Minutes**: for 02:00 every day, pick `day`, hour `2` and minute `0`. Put your time zone in
   **Time zone**, such as `Europe/London`; blank means UTC.
3. Keep the version Studio picks: a trigger made from the editor runs the
   latest saved version (or the published one, if your workspace is connected
   to a git repository), so later saves are picked up without editing the
   trigger.
4. Tick **Enabled** and save the trigger.

**Manage › Triggers** lists every trigger, with a **Fire now** button to run
one straight away.

## Next steps

- [Concepts](concepts.md): what connections, datasets, versions, triggers and
  runs are, and how they fit together.
- [Recipes](recipes.md): whole pipelines for common jobs.
- [Activities](README.md#activities): every activity, with its settings and
  outputs.

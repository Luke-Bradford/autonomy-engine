# Autonomy Studio user guide

How to use Autonomy Studio: how to get started, the ideas it is built on, what
each activity does and how to set it up, how to write the expressions that pass
values between activities, and how to follow and fix a run.

The design documents in `studio/docs/` say how Studio is built. This guide says
how to use it.

In Studio, open this guide with **Help**, the `?` at the foot of the left-hand
rail. The `?` beside an activity's name in the editor links to that activity's
page.

## Start here

- [Getting started](getting-started.md): install Studio, add a connection,
  build a pipeline, run it and schedule it.
- [Concepts](concepts.md): connections, datasets, pipelines and versions,
  parameters and variables, triggers, runs, and git publish.
- [Monitoring and troubleshooting](monitoring.md): read a run, rerun it, and
  fix common problems.
- [Recipes](recipes.md): whole pipelines for common jobs, such as a nightly CSV
  load, a paged API, LLM enrichment and processing files as they arrive.

## Expressions

- [Expressions](expressions.md): how to write `${...}`, and every value you can
  refer to.
- [Expression functions](expression-functions.md): every function, with an
  example.

## Activities

One page per activity: when to use it, how to set it up, and every setting and
output it has. The settings and outputs are generated from Studio's own
activity catalog, so they match the version you run.

<!-- generated:start (do not edit; see user-guide.test.ts) -->

### General

- [Web](activities/web.md): Call a URL over an HTTP connection and read its response.
- [Get metadata](activities/get_metadata.md): Read facts about a file, folder or table: whether it exists, its size, dates or columns, or list what a folder holds.
- [Delete](activities/delete.md): Delete a file, or the files in a folder that match a wildcard, on a file system, S3 or Azure Blob connection.
- [Copy data](activities/copy.md): Copy rows from a source dataset into a sink dataset, mapping columns between them, or copy or move files as they are.
- [Lookup](activities/lookup.md): Read a bounded set of rows from a dataset, or a whole file as text, so later activities can use them.
- [Script](activities/script.md): Run SQL blocks in order on a database connection: queries that return rows, and statements that change data or schema.
- [HTTP request](activities/http_request.md) (not in the toolbox): Send a request to a URL over an HTTP connection and capture the response.
- [Lookup](activities/file_read.md) (not in the toolbox): Read the contents of a file on a file system connection.
- [Write file](activities/file_write.md) (not in the toolbox): Write text to a file on a file system connection.
- [Copy file](activities/file_copy.md) (not in the toolbox): Copy a file to another path on a file system connection.
- [Move file](activities/file_move.md) (not in the toolbox): Move or rename a file on a file system connection.
- [Delete file](activities/file_delete.md) (not in the toolbox): Delete a file on a file system connection.
- [List directory](activities/file_list.md) (not in the toolbox): List the files and folders in a directory on a file system connection.
- [Copy data](activities/copy_files.md) (not in the toolbox): Copy files as they are, without parsing them, from one file connection to another.

### AI

- [LLM call](activities/llm_call.md): Send a prompt to a language model and use its reply in later activities.
- [Agent task](activities/agent_task.md): Hand a task to a coding agent such as Claude Code or Codex and capture its result.

### Control flow

- [If condition](activities/if.md): Run one branch when a condition is true and another when it is false.
- [Switch](activities/switch.md): Pick the branch whose case matches a value, or the default branch when none does.
- [Fail](activities/fail.md): Fail this step with an error message you write.
- [Set variable](activities/set_variable.md): Set a pipeline variable, add a value to the end of an array variable, or return values to the calling pipeline.
- [Filter](activities/filter.md): Keep only the items of an array that match a condition.
- [Wait](activities/wait.md): Pause this branch of the pipeline for a set number of seconds.
- [Execute pipeline](activities/execute_pipeline.md): Run another pipeline as a step of this one.
- [Append variable](activities/append_variable.md) (not in the toolbox): Add a value to the end of an array variable.
- [Webhook (external wait)](activities/webhook.md) (not in the toolbox): Pause until another system calls back over HTTP, or fail when the timeout passes.

<!-- generated:end -->

# engine/ — set aside

This is the original bash/python autonomy engine. It has been set aside: the repo's front door
is now [`studio/`](../studio/README.md). Nothing here was deleted. The engine is kept in the
repo and its history, and it still runs and passes its tests.

Start new work in `studio/`. Use this folder only to run the old engine or to read it as the
spec the studio was built from.

## Still running it

From the repository root:

```bash
engine/start                      # set up a repo, or open the control app
engine/start /path/to/target-repo # guided setup for that repo, then the app
engine/start status               # one-shot health report
engine/bin/control.sh list        # registered repos and their loops
engine/tests/run_all.sh           # the engine's full test suite
```

The root `justfile` wraps the same commands (`just console`, `just status`, `just stop`,
`just onboard <repo>`). The root [README](../README.md) documents the engine in full.

## Still live

`engine/lib/ci_retry.sh`, `engine/lib/config_parser.py`, `engine/lib/review_prompt.py` and
`is_doc_only` in `engine/bin/safe_merge.sh` are loaded by the PR review workflow on every PR.
Treat them as live code. The engine CI job (`lint-and-test`) stays because it runs their tests.

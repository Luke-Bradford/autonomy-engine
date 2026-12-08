# autonomy-engine task runner (https://github.com/casey/just).
# `just` lists recipes. The studio (studio/) is the front door; its recipes come first.
# The engine recipes further down wrap the set-aside engine (engine/start), kept and still runnable.

# default: show the recipe list
default:
    @just --list --unsorted

# studio: install deps and run the dev server (API :8080, web :5173)
studio:
    pnpm -C studio install
    pnpm -C studio dev

# studio: build and run the studio in docker compose
studio-docker:
    cd studio && docker compose up --build

# set-aside engine: terminal control app (dashboard + live logs + commands; Ctrl-C to stop)
console:
    engine/start console

# set-aside engine: one-shot health report (dashboard, loops, quota) -- read-only
status:
    engine/start status

# set-aside engine: hard-stop the background dashboard service
stop:
    engine/start stop

# set-aside engine: onboard a repo (guided): just onboard /path/to/repo
onboard repo:
    engine/start "{{repo}}"

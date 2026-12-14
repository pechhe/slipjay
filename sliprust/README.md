# sliprust

A tiny (~650 LOC), zero-dependency Rust local Git merge-queue runner.

## What it does
1. Agents commit in their normal worktrees (e.g. T3 Code worktrees) and run `sliprust land`.
2. `sliprust land` verifies the working tree is clean and pushes `HEAD` to `refs/sliprust/queue/<timestamp>-<id>` on `origin`.
3. `sliprust runner` polls configured repos in FIFO order, locks one repo at a time, rebases onto fresh `origin/<branch>` in a disposable scratch worktree, loads `slipjay.json` from the trusted integration branch, runs `requiredLandingVerification` locally (including `concurrent: true` waves and process-group timeouts), and pushes atomically with `--force-with-lease`.
4. If `origin/<branch>` moved while checks ran, the runner re-rebases and retries automatically.
5. Results are written to `refs/sliprust/result/<id>` (and pruned after 7 days) while `refs/sliprust/queue/<id>` is removed.

## Quick start

```sh
# Build release binary (~1s, zero external crates)
cd sliprust && cargo build --release --locked --offline
install -m 755 target/release/sliprust ~/.local/bin/sliprust

# Register repos on the runner host
sliprust repo add git@github.com:pechhe/slipjay.git --name slipjay --branch main
sliprust repo add git@github.com:pechhe/yardsmith.git --name yardsmith --branch main

# Run once (or install systemd/sliprust-runner.service)
sliprust runner --once
```

## Agent usage (from any machine with Git push access)

```sh
sliprust land                        # queue HEAD and wait for local checks + push to main
sliprust land --into group/<arc>     # queue HEAD onto a shared Group integration branch
sliprust land --no-wait              # queue HEAD and return the queue ID immediately
sliprust status <id>                 # check queued / published / conflict / failed result
sliprust queue                       # list currently queued items on origin
sliprust gc [--dry-run]              # remove clean merged/untouched worktrees & prune idle caches
sliprust deploy [--env production]   # run slipjay.json deploy scripts from origin/main & update tag
```

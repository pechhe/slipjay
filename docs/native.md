# Native client and runner

`native/` holds a native Rust replacement for SlipJay's delivery path, built alongside the
TypeScript one and not yet used by anything. Two binaries take one Spec from a Git
repository's integration tip to a verified publication: `slipjay-native` (the client) and
`slipjay-native-runner` (the runner). They use Git and conventional Git worktrees only, and
never run `jj`. The installed `slipjay` CLI and the live runner do not change; cutover is
later work.

Both binaries are standard-library-only Rust (edition 2024, `unsafe_code` forbidden) and
build offline from `native/Cargo.lock`. Each prints exactly one JSON object: `{"ok":true,…}`
on success, or `{"ok":false,"code","reason"}` with exit 2 for a usage error and 1 otherwise.
`--help` prints the commands.

## Isolation

Nothing runs without an explicit, disposable state root, and every refusal happens before
any side effect.

- **State roots.** The client takes `--state-root` or `SLIPJAY_NATIVE_STATE_ROOT`; the runner
  takes `--state-root` or `SLIPJAY_NATIVE_RUNNER_ROOT`. A root must be absolute, outside
  `~/.slipjay`, `~/.slipway` and `~/.pi` (and any path with one of those names as a
  component), and created by that binary's `init`, which writes a
  `.slipjay-native-root.json` marker naming its kind. A missing, relative, live, unmarked or
  wrong-kind root fails closed (`STATE_ROOT_REQUIRED`, `PATH_NOT_ABSOLUTE`,
  `LIVE_STATE_REFUSED`, `STATE_ROOT_UNSAFE`).
- **Remotes.** A primary repository's remote and a registered runner repository must be local
  (an absolute path or `file://`); anything else is `REMOTE_NOT_LOCAL`.
- **Git.** Every Git call removes the variables that redirect it (`GIT_DIR`,
  `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the rest), never prompts and runs in the C locale.

## Client

The client's root holds `specs/<spec>.json` (the Spec's record), `worktrees/<spec>` (its Git
worktree) and `locks/`. A record is written atomically before each Git step it describes,
so an interrupted command is resumed from the record, never guessed from the disk.

- **`start --spec S --repo DIR`** with `{"requestId","ownerId","credential","controller"}` on stdin
  (`controller` is `{"pid": n}` or null):
  fetches the remote named by the repository's `slipjay.json` (`remote`, default `origin`),
  creates branch `slipjay-native/S` and its worktree from the remote integration tip
  (`integrationBranch`, default `main`) and returns the claim; the caller's credential is
  stored only as a hash.
  The primary checkout is never touched. A concurrent or repeated start of the same Spec
  resumes the one worktree and reports its owner; a different Spec gets its own.
- **Claims** (`claims acquire|release|transfer`) are generation-bound. Each request carries a `requestId`; a replay with the same body returns the
  original answer, a different body is `CLAIM_REPLAY_CONFLICT`, and a request against an
  earlier generation is `CLAIM_GENERATION_MISMATCH`. Release needs a `settlementRef`, and a
  transfer completes only when the recipient acknowledges it.
- **Controller loss.** A claim records its controller's process identity (PID, start time
  and boot, read in the C locale so every caller sees the same identity). When that controller is gone, or cannot be identified, the claim is
  `recovery-required`: a dead PID, the claim's age or a restart never unlocks it, and a stale
  caller can neither mutate nor retire a successor.
- **`land --spec S --runner-root DIR [--commit REV] [--no-wait | --wait-seconds N]`**
  with the claim credential on stdin: refuses a dirty worktree, records an immutable
  submission ref (`refs/slipjay-native/submissions/S/<operation>`) for the named commit,
  and hands the runner an operation. Edits made after submission cannot change what is
  published. Repeating `land` after a lost reply follows the same operation and never
  submits twice; the reply names the Spec, submission, tested base, candidate and attempt.
- **`status --spec S`** reports the record, claims and landing.
- **`retire --spec S`** removes the worktree and branch and ends the generation, so the
  Spec can be started afresh. It refuses while any claim is unreleased (`CLAIM_RETAINED`),
  and while the branch holds an undelivered commit or the worktree holds staged, unstaged or
  untracked files outside the policy's `generatedPaths` (`RETIREMENT_REFUSED`). Retirement first fences
  the record, so an interrupted retirement refuses new admission and resumes on the next
  `retire`.

## Runner

The runner's root holds `config.json` (registered repositories), `inbox/`,
`operations/<id>/`, `results/` and `repos/` (one Git mirror per repository). One runner
process holds a root at a time; another is refused with `RUNNER_BUSY`.

- **`register --name N --url PATH --committer-name NAME --committer-email EMAIL`** adds a
  local repository.
- **`drain`** processes every queued operation and exits; **`serve [--poll-ms N]
  [--idle-exit-ms N]`** keeps doing so. **`status --operation ID`** prints one operation.
- **Candidate.** For each attempt the runner fetches the integration tip and merges the
  submission onto that exact tip as one commit. A conflict rejects the landing and leaves
  the author's work intact.
- **Verification.** The checks are the integration tip's `requiredLandingVerification`,
  run in a disposable worktree of the candidate with `SLIPJAY_NATIVE_BASE` and
  `SLIPJAY_NATIVE_CANDIDATE` set. A failing check leaves integration untouched. No checks,
  or malformed ones (an entry without an `executable`, or `args` that is not an array of
  strings), mean the landing is refused: the runner never publishes unverified.
- **Publication.** A verified candidate is pushed with a lease on the exact tip it was
  verified on. A push that fails is kept as `publish-failed`, because it may still have
  landed; if integration moved, the runner fetches it again and settles the attempt as
  below, so an ordinary move goes on to rebuild and re-verify on the new tip. A verification
  a previous runner process did not finish is recorded as `interrupted` and never published.
- **Lost acknowledgements.** When an attempt's checks pass, the runner binds it to that
  exact candidate with a ref in its mirror, `refs/slipjay-verified/<operation>/attempt-<n>`,
  written once and never moved. Before each push the operation record durably holds the
  attempt as `publishing`: operation, submission, candidate, the base it was verified on
  and the attempt number. Before each attempt the runner settles that record against Git,
  never against commit messages. First every pushed attempt must still be its verified
  intent: its candidate is the one bound to its attempt number, that commit's only parent
  is the recorded base, and its tree is the merge of that base and the submission. A
  record that fails any of these is uncertain, whatever integration shows. Then:
  - **Published:** the recorded candidate is on integration's first-parent history, however
    far integration has moved since. It is then recorded as published, exactly once.
  - **Not landed:** integration still contains the base without the candidate. The push
    provably did not land, and the next attempt verifies on the new tip; when the tip is
    still the base, the same verified candidate is pushed again.
  - **Uncertain:** anything else, such as rewritten history, a candidate merged in beside
    the first-parent line, or a record that is not its verified intent. The operation stays
    non-terminal as `publication-uncertain`, with no new candidate, no publication and no
    delivery, so retirement stays refused until an operator resolves it.

## Tests

`native/tests/` holds the behavioural tests: each builds a disposable sandbox with a local
bare remote, a primary clone, both roots, a private `HOME` and a `jj` on `PATH` that records
any call, and finishes by asserting `jj` never ran and the primary checkout is clean. They
cover concurrent starts, interruption, controller loss, stale callers, failing and moving
integration, conflicts, lost replies, single-instance serving, retirement and isolation.
`reconciliation.rs` covers lost acknowledgements: a commit forging the runner's trailers, a
publication more than 500 commits deep, a push whose reply is lost while integration moves
on, and evidence that must fail closed, including a record naming another existing commit
as its candidate.

`bun scripts/test-native.ts` (the `native` lane of `bun run test:landing` and the nightly
audit, for every candidate) builds both binaries with warnings denied and runs every suite,
failing unless each ran all its tests. It finds `cargo` on `PATH`, then in `CARGO_HOME/bin`,
then in `~/.cargo/bin`, since the runner service's `PATH` has none; a host with no Rust
toolchain fails the gate rather than skipping it. Cargo builds into `.build/cargo`, which is
ignored and disposable. Run one suite with
`CARGO_TARGET_DIR=.build/cargo cargo test --manifest-path native/Cargo.toml --test landing`.

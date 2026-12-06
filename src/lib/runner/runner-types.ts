import type { BoundedProcessRequest, BoundedProcessResult } from "../infra/bounded-process.ts";
import type { ReleaseResult } from "../release/release-types.ts";
import type { VerificationDeclaration } from "../policy/verification-policy.ts";
import type { StartSteps } from "../workspace/start-steps.ts";
import type { TestReportReading } from "./test-reports.ts";
// A value read only in a type position: `typeof TERMINAL_EVENT_TYPES` names a terminal event. Erased at runtime.
import type { TERMINAL_EVENT_TYPES } from "./runner-contract.ts";

/**
 * The runner's contract as data: every declaration a client, a projection or a test needs
 * to name an operation, an event or a request. Type-only, so reading it costs no runtime
 * module: `runner-contract.ts` holds the contract's values.
 */

/**
 * Stages of one operation, in order; `queued` until the queue reaches it. `paused` is
 * never recorded: a queued operation shows it while the owner has paused the runner or boat admission is held.
 */
export type RunnerStage = "queued" | "paused" | "fetching" | "rebasing" | "installing" | "screening" | "verifying" | "waiting-for-budget" | "waiting-for-predecessor" | "integrating" | "finalizing" | "publishing" | "deploying" | "resetting";

/** Terminal and live states of an operation, derived from its events. */
export type OperationStatus = "queued" | "running" | "landed" | "released" | "verified" | "deployed" | "reset" | "audited" | "failed" | "declined" | "superseded" | "cancelled";

/** A release the runner verified and published, or found already published. */
export type CompletedRelease = Extract<ReleaseResult, { status: "released" | "released_by" }>;

/** A reached deploy step; elapsed time uses a monotonic clock. Absent from older records. */
export type DeployStepTiming = { startedAt: string; durationMs: number; outcome: "passed" | "failed" };
export type DeployStep = "preflight" | "build" | "migrate" | "health" | "activate" | "rollback";

/**
 * One project's outcome in a deploy: `url` is the deployment its command reported, and
 * `ok` that it deployed and passed its health check. In an environment that activates,
 * `activated` says whether the project's traffic moved to it; `unknown` means an
 * activation or recovery command failed and the runner cannot establish what serves.
 * A project proved moved back after activation failed is `restored`.
 */
export type DeployProjectOutcome = { name: string; ok: boolean; url?: string; reason?: string; activated?: boolean | "unknown"; restored?: boolean; timings?: Partial<Record<DeployStep, DeployStepTiming>> };

/**
 * What one deploy put in an environment: the commit, the commit the environment
 * served before (null for its first deploy), the commits between them, newest first,
 * and each project's outcome. A production problem narrows to one record.
 */
export type DeployRecord = {
  environment: string; commitId: string; previous: string | null;
  changes: { commitId: string; subject: string }[];
  projects: DeployProjectOutcome[];
  /** Absent on older records; elapsed time includes source preparation and cleanup. */
  startedAt?: string;
  durationMs?: number;
  /**
   * A promotion that does not serve: `automatic` when production stays on what it served
   * before and the release branch returns to the commit before the release merge
   * (`releaseBranch`). False means restoration was prohibited or remained incomplete:
   * the reason names the unresolved outcome and the owner decides recovery.
   */
  rollback?: { automatic: boolean; releaseBranch?: string; reason: string };
  /** Present once an environment that declares migrations reached them: see `DeployMigrations`. */
  migrations?: DeployMigrations;
  /** The build machine leased to the deploy, and what boat billed while it was leased (null when boat could not say). */
  machine?: RemoteMachine & { billed: RemoteUsage | null };
};

/**
 * What a deploy did to its database. `artifacts` are the promotion's migration files.
 * `current`: the database already matched the commit, so nothing was applied (a rerun);
 * `applied`: they were pending, applied, and verified; `verify_failed`: the first
 * verify refused, so nothing was applied; `apply_failed`: apply or the verify after it
 * failed, so the database may be partly migrated. Either failure activates nothing.
 */
export type DeployMigrations = { artifacts: string[]; status: "current" | "applied" | "verify_failed" | "apply_failed"; reason?: string };

/**
 * What a promotion's production deploy needs: the release merge to undo it, the
 * migrations that make undoing it manual, and the migration files it carries
 * (absent from deploys recorded before the runner applied them).
 */
export type PromotionFacts = { merge: string; nonAdditiveMigrations: string[]; migrationArtifacts?: string[]; automatic?: AutomaticPromotion };

/** A promotion the runner submitted by itself, and the policy setting that allowed it: `process: "development"`. */
export type AutomaticPromotion = { setting: "process"; value: "development" };

/** One fact appended to the log. Nothing is updated or deleted. */
export type CauseClass = "gate" | "conflict" | "infrastructure" | "policy" | "killed" | "paused_out" | "held" | "superseded" | "cancelled";

export type ClientFact =
  | { kind: "workspace_start"; workspace: string; machine: string; startedAt: string }
  | { kind: "pool_claim"; workspace: string; hit: boolean; spareCount: number; durationMs: number; steps?: StartSteps }
  | { kind: "land_follow"; reattached: boolean }
  | { kind: "ssh_forward_failure"; reason: string; observedAt: string }
  | { kind: "preview_start"; workspace: string; port: number }
  /** A repository's landing preflight ran on `commitId` before submission; `reason` is its last line when it refused. */
  | { kind: "preflight"; workspace: string; commitId: string; outcome: "passed" | "refused"; durationMs: number; reason?: string };

/** One failed verification check of a `failed` event; `runId` names its run when the runner ran it. */
export type VerificationFailureRef = { checkIndex: number; command: string; outcome: "nonzero_exit" | "timeout" | "cancelled" | "signal" | "spawn_failure"; runId?: string };

/** A failing test and the first line of its error, as the gate's failure summary paired them (rule 2). */
export type FirstError = { test: string; error: string };

/**
 * What a failure names beyond its cause class (rule 2): `firstErrors` pairs failing tests with their first error and
 * `failureCauses` names causes that are not a test (a type check, a timeout, memory, a moved candidate). Each is
 * absent when the gate's output named none.
 */
export type NamedFailure = { firstErrors?: FirstError[]; failureCauses?: string[] };

/** One failed check's own classification (SJ-51): `failingTests` are the tests that command failed. */
export type ClassifiedCheck = { checkIndex: number; command: string; cause: CauseClass; runId?: string; failingTests: string[]; diagnostics: string[] } & NamedFailure;

/**
 * Why a failed landing or audit failed, for someone reading delivery health (rule 3). `regression`: the checked code
 * itself fails, named by a test, an error or a diagnostic. `flake`: a failure the ledger shows another run of the same
 * input passing. `infrastructure`: the runner, a host or a remote broke, not the code. `moved_base`: the integration
 * branch moved under the candidate. `unresolved`: the evidence does not decide it. `evidence` says why, in one line.
 */
export type FailureCategoryKind = "regression" | "flake" | "infrastructure" | "moved_base" | "unresolved";
export type FailureCategory = { kind: FailureCategoryKind; evidence: string };

export type ClassifiedFact = NamedFailure & { type: "classified"; ruleVersion: number; cause: CauseClass; category?: FailureCategory; command?: string; failingTests: string[]; diagnostics: string[]; checks?: ClassifiedCheck[]; interaction?: { earlierOperation: string; fromBase: string; toBase: string } };

/**
 * Why a failing audit failed, as the person who looked recorded it. `culprits` names the
 * published commits of the landings that broke the suite; the others say no landing did.
 */
export type AuditCause = { kind: "culprits"; landings: string[] } | { kind: "flake" } | { kind: "infrastructure" } | { kind: "unresolved" };

export type RunPurpose = "gate" | "dependencies" | "finalization" | "migration_generate" | "migration_verify" | "deploy" | "reset";

/** The exact preinstalled runtime selected for a candidate command and its children. */
export type RuntimeIdentity = { name: "bun"; version: string; path: string; sha256: string };

export type CommandEvidence = { status: "unavailable"; reason: "capacity" } | {
  status: "recorded"; executable: string; args: string[]; cwd: string | null; environmentNames: string[];
  redacted: boolean; configurationSha256: string;
  runtime?: RuntimeIdentity;
};

export type CommandArtifact = { status: "unavailable"; reason: "private-output" | "capture-failed" } | {
  status: "retained"; version: 1; sha256: string; bytes: number; complete: boolean;
  retention: "runner-retention-policy";
  /** The logs a failed run wrote under its report directory's `logs/`, kept in the artifact's `logs`. */
  logs?: string[];
};

export type ArtifactChunk = { version: 1; operationId: string; runId: string; sha256: string; bytes: number; offset: number; nextOffset: number | null; dataBase64: string };

export type FailureProvenance = {
  migrations: { paths: string[]; truncated?: true } | { unavailable: string };
  toolchain: { runtime: { name: string; version: string; sha256: string } | { unavailable: string }; lockfiles: { path: string; blob: string }[]; truncated?: true };
  fixture: { paths: { path: string; tree: string }[]; truncated?: true } | { unavailable: string };
};

export type WatchRepositoryPolicy = { integrationBranch: string; releases: boolean; stagingSkipped: boolean; promotionAudit?: boolean; staging?: boolean; images?: boolean; audit: { timeOfDay: string; timeZone: string } | null };

export type OperationEvent =
  | { type: "repository_policy"; repo: string; policy: WatchRepositoryPolicy }
  | { type: "landing_title"; title: string }
  | { type: "provenance"; value: FailureProvenance }
  | { type: "repair_claimed"; claimId: string; tokenSha256: string; source: string; workspace: string; by: string }
  | { type: "repair_released"; claimId: string; by: string; reason: "released" | "revoked" }
  | { type: "repair_proposed"; operationId: string; claimId: string; source: string }
  | { type: "screen_started"; slot: number; behind?: string }
  | { type: "screen_reused"; attempt: number; base: string; candidate: string; behind?: string; reason: string }
  | { type: "screen_admitted"; attempt: number }
  | { type: "attempt_started"; attempt: number; source: string; checkout: string }
  | { type: "attempt_prepared"; attempt: number; source: string; base: string; candidate: string; predecessor?: { operationId: string; attempt: number; candidate: string }; overlap: boolean; checkout: string }
  | { type: "light_admitted"; attempt: number; behind: string; base: string; candidate: string }
  | { type: "light_preempted"; attempt: number; by: string }
  | { type: "attempt_invalidated"; attempt: number; reason: string; cause?: { kind: "landing"; operationId: string } | { kind: "integration_tip" | "own_attempt" } }
  | { type: "publication_intent"; attempt: number; base: string; candidate: string }
  | { type: "client_operation"; repo: string; workspace: string; machine: string }
  | { type: "identity"; ticket?: number; spec?: number; submitterKind: "person" | "agent" | "unknown"; submitterId: string; harness?: string; sessionId?: string; workspace: string; machine: string }
  | { type: "queue_snapshot"; position: number; depth: number; waitingFor: string | null; paused: boolean }
  | { type: "stage_detail"; stage: RunnerStage; durationMs: number; conflict?: boolean; files?: string[]; installSource?: "cloned" | "fresh" | "existing"; base?: string; remoteMoved?: boolean; migrateDurationMs?: number; pushDurationMs?: number;
    /** The jj, git and gh commands the stage ran on the runner: how many, their total time and the slowest five (SJ-200). */
    commands?: { count: number; ms: number; slowest: Array<{ command: string; ms: number }> } }
  | { type: "change_shape"; files: number; insertions: number; deletions: number; packages: string[]; apps: string[]; migrationBearing: boolean; testFiles: string[]; fileSet: string; sizeBucket: "small" | "medium" | "large" }
  | ClassifiedFact
  | { type: "held"; repo: string; commitId: string; retries: number; durationMs: number; published: boolean }
  | { type: "client"; id: string; fact: ClientFact }
  /** `candidate` is the exact revision verified on `base`; rows from before it was recorded lack it. */
  /**
   * A remote verifier (`RemoteVerification`) took this attempt's gate: `ready` once the machine holds the exact candidate,
   * `finished` after the gate, with the tree the machine's checkout held then (null when tracked files changed), `failed`
   * when setup failed on a machine it had.
   */
  /** `placement` is where the attempt's gate was placed when its commands were about to run; rows before SJ-189 lack it and were all `boat`. */
  | { type: "remote_verification"; phase: "ready"; machine: RemoteMachine; placement?: GatePlacement; slot: number; screening?: boolean; pool?: string; candidate: string; tree: string; setupMs: number; usage?: RemoteUsage | null; steps?: Readonly<Record<string, number>> }
  | { type: "remote_verification"; phase: "finished"; machine: RemoteMachine; tree: string | null; trackedChanges: number; machineMs: number; usage?: RemoteUsage | null; memory?: AttemptMemory }
  /** The machine was acquired but never came to hold the candidate; its readings before and after setup keep it in the window's spend. */
  | { type: "remote_verification"; phase: "failed"; machine: RemoteMachine; infrastructure?: boolean; placement?: GatePlacement; setupMs?: number; reason: string; usageBefore: RemoteUsage | null; usage: RemoteUsage | null }
  /** The gate waited for its busy machine place and then took it (SJ-200). */
  | { type: "gate_waited"; placement: `machine:${string}`; waitedMs: number }
  /** A job waited for its host's CPU budget before its commands started (SJ-212). */
  | { type: "host_budget_waited"; placement: GatePlacement; waitedMs: number }
  | { type: "gate_fallback"; placement: `machine:${string}`; reason: string; cause: "busy" | "infrastructure" }
  | { type: "verification_base"; base: string; candidate?: string;
      /** The candidate policy's time budgets, so metrics can judge each repository by its own. */
      budgets?: import("../policy/execution-policy.ts").TimeBudgets }
  | { type: "verification_passed"; base: string; candidate: string }
  /** A settings landing: only `fields` of the policy changed, so its landing checks did not run (see `policy-settings.ts`). */
  | { type: "verification_skipped"; base: string; candidate: string; fields: string[]; reason: string }
  /**
   * `patchId` is the retained commit's verbatim patch-id (`git diff-tree -p <commit> | git patch-id --verbatim`), absent when
   * git gave none (an empty diff, a diff past the output bound) or the row predates it. Build matches a preliminary review
   * by it, so a rebase or reworded message after the review keeps the review (WV-74).
   */
  | { type: "source_retained"; commitId: string; sourceRef: string; manifestSha256: string; handoffComplete: false; patchId?: string }
  /**
   * What the retained source changes: a digest of each path its commit adds, changes or deletes against its first parent,
   * with the content it leaves there. Two submissions with one digest submitted the same source (YS-1305).
   */
  | { type: "source_identity"; digest: string }
  /** Retained source, manifest and command artifacts were deleted under the runner's retention policy. */
  | { type: "evidence_expired"; policy: "published" | "unadopted" }
  /** Immutable request-to-operation binding; survives terminal outcomes and follower loss. */
  | { type: "submission_request"; repairClaimId?: string; handoffSha256?: string; requestId: string; repo: string; changeId: string; commitId: string; bookmark: string; submittedBy: string }
  /** A landing of one change; rows from before releases existed carry no `kind`. */
  | { type: "submitted"; kind?: "landing"; handoffSha256?: string; repo: string; changeId: string; commitId: string; bookmark: string; submittedBy: string;
      /** Build-bound: the queue starts it only after `build_admitted`. `supersedes` is the admitted operation it replaces in Build's custody. */
      admission?: BuildAdmissionRecord;
      /** Declared by its author as belonging to no Spec: once published, reported to Build as a chore landing. */
      chore?: { title: string; helperRevisions: string[]; project?: string } }
  /** Build could not answer admission; the ledger timestamp records when the reason changed. Does not settle admission. */
  | { type: "admission_unavailable"; reason: string }
  /** Build admitted this operation's `submitted` fact at `sequence`, its ledger sequence. */
  | { type: "build_admitted"; sequence: number; sessionId: string; recordedAt: string | null;
      /** The admitted Spec's and Tickets' numbers; absent on admissions recorded before they were read. */
      items?: BuildAdmittedItems }
  /** The receipt for this operation's fact at `sequence` reached Build, or was parked because Build refused it with `code`.
      A delivered chore landing names the Build item Build created for it, read by the id Build's answer gave. */
  | { type: "build_receipt"; sequence: number; state: "delivered" | "parked"; code?: string; chore?: { number: number } }
  /** An operator asked for the parked receipt at `sequence` to be sent again (`slipjay runner resend`): it is owed once more. */
  | { type: "build_receipt"; sequence: number; state: "requeued"; code: string; by: string }
  /** Runner-wide, under RUNNER_CONTROL_ID: Build stopped (or resumed) answering receipt delivery. */
  | { type: "build_delivery"; state: "available" | "unavailable"; reason?: string }
  /** A release of `commitId`, the integration commit a human approved. */
  | { type: "submitted"; kind: "release"; repo: string; commitId: string; migrationsReady: boolean; submittedBy: string; automatic?: AutomaticPromotion }
  /** A deploy of `commitId`, already on the integration branch, to a declared environment. */
  | { type: "submitted"; kind: "deploy"; repo: string; environment: string; commitId: string; submittedBy: string; promotion?: PromotionFacts }
  /** Release verification of `commitId`, which staging deployed, before anyone approves it: see `VerificationOperation`. */
  | { type: "submitted"; kind: "verification"; repo: string; commitId: string; submittedBy: string }
  /** A reset of the repository's declared target; `commitId` is its last landed commit at submission, for reading only. */
  | { type: "submitted"; kind: "reset"; repo: string; commitId: string; submittedBy: string }
  /** The recovery of a held integration, `commitId`: see `RecoveryOperation`. */
  | { type: "submitted"; kind: "recovery"; repo: string; commitId: string; submittedBy: string }
  /**
   * A nightly audit for the wall-clock `slot` (an ISO instant). `commitId` is the integration head last known at
   * submission, for reading only: the audited head is the one `audit_head` records when the run resolves it.
   */
  | { type: "submitted"; kind: "audit"; repo: string; commitId: string; slot: string; submittedBy: string }
  /** The exact integration-branch head an audit run resolved and is auditing; a rerun records its own. */
  | { type: "audit_head"; commit: string }
  /** An audit's declared commands all ran, in full, against `commit`: none skipped (`skipped`), none reused (`reused`). Anything less is not green. */
  | { type: "audited"; commit: string; commands: string[]; passed: string[]; skipped: string[]; reused: string[] }
  /** Someone recorded why this failing audit failed, for its whole open failure; the newest record stands. */
  | { type: "audit_cause"; cause: AuditCause; by: string; note?: string }
  /**
   * A batch check began (SJ-192): the pre-verification of the frozen `head` measured from `base`, the commit
   * Production served when it began (the release branch when nothing was served), on `machine`, the pool of the VM
   * held for it (`host` when the runner has no remote verifier). `landings` are the batch's landings in landing order.
   */
  /**
   * `landings` are the diagnosis candidates: every landing from `base` to `head`, or only those after `after`, the newest
   * of them a complete check already passed (SJ-202). `background` marks a check the interval started.
   */
  | { type: "batch_started"; base: string; head: string; machine: string; scheduled: boolean; background?: boolean; after?: string; landings: { commitId: string; operationId: string }[] }
  /** One run of the batch's release checks at `commit`: the complete check, the rerun of what failed, or a diagnosis step. */
  | { type: "batch_run"; phase: "complete" | "rerun" | "diagnosis"; commit: string; status: "passed" | "failed" | "infrastructure";
      keys?: string[]; failingTests?: string[]; reason?: string; setupMs?: number; durationMs: number }
  /**
   * How the batch check ended. `green` promotes as before; `flaky` failed once and its rerun passed or failed only other tests, so it routes
   * nothing and the head needs another complete check, unless `batchVerification.promoteFlaky` let a rerun that passed
   * every failed suite verify it (`verified`); `infrastructure` is a machine, setup or tooling failure, never
   * routed; `red` names each culprit landing and the suites that started failing there, and may offer
   * `shorterCandidate`, which still needs its own complete check; `stopped` was stopped for a release the owner pushed
   * (SJ-202): no verdict, never routed, and the head is checked again later.
   */
  | { type: "batch_outcome"; outcome: "green" | "flaky" | "infrastructure" | "red" | "stopped"; base: string; head: string; machine: string; reason?: string;
      keys?: string[]; diagnosis?: "complete" | "incomplete"; shorterCandidate?: string | null;
      culprits?: { commitId: string; operationId: string; workspace: string | null; keys: string[]; failingTests: string[]; command: string | null; output: string }[];
      /** Failures first seen past a landing diagnosis could not run at: one of the landings after `after` (null: the base) caused each; none is routed. */
      unattributed?: { keys: string[]; after: string | null; firstFailing: string }[];
      /** A green check's suites that could not run at its head (an inconclusive prebuild): it passed, but proves nothing about them, so no diagnosis starts after it. */
      unproven?: string[];
      /** A flaky check whose rerun passed everything it ran, which verified its head under `batchVerification.promoteFlaky`. */
      verified?: true }
  /** A culprit's failure was recorded on its Forge work: `runId` holds the blocking finding, `noteId` the message to its open lead thread. */
  | { type: "batch_routed"; commitId: string; operationId: string; specId: string; number: number | null; runId: string; noteId: string | null }
  /** A culprit has no Forge association (a chore, or a landing Forge never recorded): it stays reported here only. */
  | { type: "batch_unrouted"; commitId: string; operationId: string; reason: string; keys?: string[] }
  | { type: "stage"; stage: RunnerStage; health?: RunnerHealth;
    /** On a landing's first stage when it was admitted as short: it counts toward `workers + 1`, not toward `workers`. */
    shortLanding?: true }
  /**
   * One line of landing progress, as the local landing printed it. A "Not promoting" note carries `hold`, what the
   * refused promotion waits on (T3-700): `decision` until someone decides, `slot` until the next scheduled promotion at
   * `at`, `busy` until running work ends. Readers classify by it, never by the line's text.
   */
  | { type: "progress"; line: string; hold?: PromotionHold }
  /** An executor began a command; `host` is where it ran. */
  | { type: "run_started"; runId: string; command: string; host: string; timeoutMs?: number; purpose?: RunPurpose; attempt?: number; commandEvidence?: CommandEvidence }
  /** What a gate run's test reports said (see `test-reports.ts`); absent when the command wrote none. */
  | ({ type: "test_report"; runId: string } & TestReportReading)
  | { type: "run_finished"; runId: string; exitCode: number | null; signal: string | null; timedOut: boolean; durationMs: number; outputBytes?: number; killed?: boolean; failingTests?: string[]; diagnostics?: string[]; testBodyRan?: boolean; diagnosticCapture?: "selected" | "incomplete" | "unavailable"; artifact?: CommandArtifact } & NamedFailure
  /** The integration bookmark moved locally to `commitId`; publication is next. Recovery reads it. */
  | { type: "integrated"; base: string; commitId: string; process?: "development" | "standard" }
  | { type: "landed"; base: string; commitId: string; branch: string; remote: string;
      /**
       * The repository and the deployment environments the landed commit's `slipjay.json` declares, so Build can
       * tell a repository with no staging from one whose deploy has not reached it. Absent when the policy could
       * not be read, and on landings from before 3.39.0: unknown, never "none".
       */
      repo?: string; declaredEnvironments?: string[];
      /** Release process applied at publication; light uses the standard release path. Unknown on older events. */
      process?: "development" | "standard" }
  /** A release's outcome. A promotion names `deploy`, the production deploy of its candidate, which the deploy lane runs. */
  | { type: "released"; result: CompletedRelease; deploy?: string }
  /** A pre-verification passed: `checks` ran against `candidate`'s tree while the release branch was at `base`. */
  | { type: "verified"; base: string; candidate: string; checks: VerificationDeclaration[]; nonAdditiveMigrations?: string[] }
  /** A running pre-verification stopped for `to` (a runner restart, or on older logs a landing, reset or release) and is queued again; its runs so far stay on record. */
  | { type: "yielded"; to: string }
  /** Every project of the environment deployed. */
  | { type: "deployed"; record: DeployRecord }
  /** The declared reset step ran against `target` from the exact source of `source`, the integration tip. */
  | { type: "reset"; target: string; source: string }
  /** The change touches migration trigger or artifact paths; the author lands it locally (until #11). */
  | { type: "declined"; reason: string; paths: string[]; build?: { code: string; retryable: boolean } }
  /**
   * `command` and `output` describe the first failing command (bounded as the local gate bounds it).
   * `failures` lists every failed verification check in declaration order (SJ-51).
   */
  | { type: "failed"; stage: RunnerStage; reason: string; command?: string; output?: string; failures?: VerificationFailureRef[]; deployment?: DeployRecord;
    /** An audit (`kind: "audit"` only) whose every failure was a declared could-not-judge exit: no verdict, fixed when it ends. Older events lack it and stay failures. */
    inconclusive?: true }
  /** A queued operation replaced by a newer submission of the same change. */
  | { type: "superseded"; by: string }
  | { type: "cancelled"; reason: string; by?: string }
  | { type: "prioritized"; whilePaused?: boolean; reason?: string }
  /** Runner-wide, under RUNNER_CONTROL_ID: only explicitly exempted landings may start until resumed. */
  | { type: "paused"; by: string }
  | { type: "resumed"; by: string }
  /** Repository-local admission hold while the boat API is unreachable. */
  /** `hostPlace`: the repository has a runner-host gate place, which still takes a gate while boat is held. */
  /** A machine gate place went down (a gate then used boat) or recovered (SJ-200). */
  | { type: "machine_place"; name: string; state: "down" | "up"; reason: string }
  /** Whether boat could start a gate VM, read periodically without starting one (SJ-307); recorded when it changes. */
  | { type: "boat_readiness"; state: "blocked" | "ready"; reason: string }
  | { type: "boat_circuit"; repo: string; state: "open" | "closed"; reason: string; hostPlace?: true }
  | { type: "integration_held"; repo: string; commitId: string; reason: string; targetReached?: boolean; branch?: string; remote?: string }
  | { type: "integration_recovered"; repo: string; commitId: string; retried?: boolean }
  /** A hold discarded unpublished after reconciliation or proof that its target command never started. */
  | { type: "integration_released"; repo: string; commitId: string; reason: string; by?: string };

/** A landing's `submitted` event; rows from before releases existed carry no `kind`. */
export type LandingSubmission = Extract<OperationEvent, { type: "submitted"; changeId: string }>;

/** A stored event: `seq` is global and strictly increasing across operations. */
export type StoredEvent = { seq: number; operationId: string; at: string; event: OperationEvent };

/** One executed command of an operation, projected from its run events. */
export type RunRecord = NamedFailure & {
  runId: string; command: string; host: string; startedAt: string; timeoutMs?: number; purpose?: RunPurpose; attempt?: number; commandEvidence?: CommandEvidence;
  finishedAt?: string; exitCode?: number | null; signal?: string | null; timedOut?: boolean; durationMs?: number; outputBytes?: number; killed?: boolean; failingTests?: string[]; diagnostics?: string[]; testBodyRan?: boolean; diagnosticCapture?: "selected" | "incomplete" | "unavailable"; artifact?: CommandArtifact;
  /** The per-file timings its command reported (see `test-reports.ts`); absent when it wrote none. */
  testReport?: TestReportReading;
};

/** The runner's machine as a stage began: 1-minute load average, memory, and operations then running. */
export type RunnerHealth = { load1: number; cpus: number; freeMemoryBytes: number; totalMemoryBytes: number; running: number };

type OperationFields = {
  id: string; repo: string; commitId: string; submittedBy: string;
  status: OperationStatus;
  /** Latest stage reached; `queued` until it starts. */
  stage: RunnerStage;
  /** 1-based place in its lane's serial queue, across repositories (1 = running or next); absent once closed. */
  position?: number;
  /** While queued, the running operation it waits behind, e.g. `release 1a2b3c4d5e6f`. */
  waitingFor?: string;
  submittedAt: string; finishedAt?: string;
  /** When it left the queue for its first stage; set once, so a yield back to the queue keeps it. */
  startedAt?: string;
  /** Admitted as a short landing (see `runnerLogOptions`). */
  shortLanding?: true;
  runs: RunRecord[];
  /** The terminal event, when closed. */
  result?: Extract<OperationEvent, { type: (typeof TERMINAL_EVENT_TYPES)[number] }>;
  /** Seq of the latest event, for resuming a stream after it. */
  lastSeq: number;
};

export type LandingOperation = OperationFields & { kind: "landing"; changeId: string; bookmark: string; outcome?: LandingOutcome;
  /** Build-bound only: `pending` until Build admits it, and the queue never starts it while pending. */
  admission?: "pending" | "admitted";
  /** Latest unanswered admission attempt, while admission is pending. */
  admissionUnavailable?: { reason: string; at: string };
  /** The first priority request sets the landing’s place; later requests can allow it through a pause. */
  prioritized?: { seq: number; whilePaused: boolean; reason?: string } };

export type PrioritizeOptions = { whilePaused?: boolean; reason?: string };
export type PrioritizeOutcome = { ok: true; operation: LandingOperation } | { ok: false; status: 404 | 409; error: string };

/** Versioned recorded evidence, not authority to repair, retry, or release the author. */
export type LandingOutcome = {
  version: 1; operationId: string; repo: string; changeId: string; sourceCommitId: string;
  status: OperationStatus; stage: RunnerStage; terminal: boolean; asOfSeq: number;
  submittedAt: string; finishedAt?: string;
  identity?: Extract<OperationEvent, { type: "identity" }>;
  requestId?: string;
  sourceRetention?: Extract<OperationEvent, { type: "source_retained" }>;
  /** Completed screening-stage time, retained after authoritative publication. */
  screening?: { durationMs: number };
  /** When set, retained source, manifest and artifacts no longer exist; the ledger's own record remains. */
  evidenceExpired?: { at: string; policy: "published" | "unadopted" };
  attempt?: Extract<OperationEvent, { type: "attempt_prepared" }>;
  publication: { state: "not-attempted" | "unconfirmed" | "published"; base?: string; commitId?: string; process?: "development" | "standard" };
  failure?: { reason: string; stage?: RunnerStage; command?: string; excerpt?: string; excerptTruncated: boolean };
  classification?: ClassifiedFact;
  runs: (RunRecord & { outcome: "passed" | "failed" | "incomplete" | "killed"; invalidated: boolean })[];
  evidence: { coverage: "partial"; gaps: string[]; logCommand: string; logPath: string };
  recovery: { kind: "follow" | "inspect-failure" | "reconcile-publication" | "already-published" | "owner-stopped" | "superseded" | "policy-refusal"; automaticRetry: false };
  /** Build-bound only. `receipts` concerns delivery to Build, never the landing's own verdict. */
  /** `unassociated`: its author declared it part of no Spec, so it is never admitted and reports only its publication.
      `chore` is Build's own item number for that publication, once Build has recorded it and its number was read. */
  build?: { admission: "pending" | "admitted" | "refused" | "unassociated"; receipts: "none" | "pending" | "delivered" | "parked";
    admissionUnavailable?: { reason: string; at: string }; chore?: { number: number } };
};

/** Releases share the serial queue with landings: a landing submitted behind a release waits for it. */
export type ReleaseOperation = OperationFields & { kind: "release"; migrationsReady: boolean; automatic?: AutomaticPromotion };

/**
 * Release verification of a commit staging deployed, run before the owner approves it so a
 * confirm of the same commit can skip straight to publication. It runs in its repository's
 * release lane, admitted like a release: beside the repository's landings, never beside its
 * reset, and never stopped by either. Its commit's own green staging deploy queues it, so newer
 * landings never hold it.
 * It never counts as an approval.
 */
export type VerificationOperation = OperationFields & { kind: "verification" };

/**
 * A pre-verification as `GET /v1/promotion` returns it: only what a promotion plan reads (see `release.ts`),
 * the verdict reduced to its type and the fields the plan quotes.
 */
export type PromotionVerification = Pick<VerificationOperation, "id" | "commitId" | "status" | "submittedAt" | "finishedAt"> & {
  result?: { type: "verified"; base: string; checks: VerificationDeclaration[] } | { type: "failed"; reason: string; command?: string }
    | { type: "superseded"; by: string } | { type: "cancelled"; reason: string; by?: string }
    | { type: Exclude<(typeof TERMINAL_EVENT_TYPES)[number], "verified" | "failed" | "superseded" | "cancelled"> } };

/** Deploys take turns in their own lane, so a slow deploy never holds a landing. */
export type DeployOperation = OperationFields & { kind: "deploy"; environment: string; promotion?: PromotionFacts };

/**
 * Resets share the serial queue with landings and releases: a landing finalizes its
 * migrations against the same target, so the two never run together.
 */
export type ResetOperation = OperationFields & { kind: "reset" };

/**
 * Publishes the integration a repository holds, so no later landing has to. It takes its repository's lane like a
 * landing, finishes and publishes `commitId` (the held commit when it was queued), and is `landed` once the
 * remote has it. A restart mid-recovery queues it again.
 */
export type RecoveryOperation = OperationFields & { kind: "recovery" };

/**
 * The nightly audit: the complete suite on the exact integration head, at a wall-clock time. It takes its
 * repository's lane like a landing (see `audit-scheduler.ts`). `slot` is the scheduled instant it covers; `head` the
 * commit it resolved and audited (absent until it resolves one); `cause` the newest cause recorded on it.
 */
export type AuditOperation = OperationFields & { kind: "audit"; slot: string; head?: string; cause?: { cause: AuditCause; by: string; at: string; note?: string };
  /** What the runner classified its failure as, and the host load when its checks began (for a classification recorded before rule 3 named its category). */
  classification?: ClassifiedFact; verifyLoad?: { load1: number; cpus: number } };

/** An operation as clients see it: a pure projection of its stored events plus queue order. */
export type Operation = LandingOperation | ReleaseOperation | VerificationOperation | DeployOperation | ResetOperation | RecoveryOperation | AuditOperation;

/** A landing that published, as the audit ledger reads it: the integration commit it made, on `base`. A recovery that published a held commit has no change. */
export type PublishedLanding = {
  operationId: string; changeId: string | null; commitId: string; base: string; at: string;
  /** `green`: the published commit passed the landing checks. `skipped`: a settings landing, whose checks did not run. */
  gate: "green" | "skipped" | "none";
};

/** The append-only log and its projections. One implementation, on `node:sqlite`. */
export interface OperationLog {
  /** Append one event; returns it stored. Appends are serialized by the caller's single process. */
  append(operationId: string, event: OperationEvent): StoredEvent;
  subscribe(listener: (event: StoredEvent) => void): () => void;
  snapshot(runner: string, now?: Date): QueueSnapshot;
  /** The snapshot's per-repository release state alone, as Build's export sends it. */
  releaseState(now?: Date): Pick<QueueSnapshot, "observedAt" | "repositories">;
  latestSeq(): number;
  /** Events after `afterSeq` (exclusive), optionally for one operation, in seq order. */
  /** `since` (ISO time) and `repo` keep only operations submitted since then (of that repository), plus operations that never submit. */
  events(options?: { operationId?: string; afterSeq?: number; limit?: number; since?: string; repo?: string }): StoredEvent[];
  operation(id: string): Operation | null;
  /**
   * A persisted landing request, including terminal operations, scoped to its repository, while the ledger keeps the
   * operation: inside the fact horizon (`LEDGER_FACT_MS`), or longer when another live fact still names it. A request whose
   * operation the ledger has forgotten is unknown, so resubmitting it opens a new operation.
   */
  submission(repo: string, requestId: string): { operation: LandingOperation; request: Extract<OperationEvent, { type: "submission_request" }> } | null;
  /** Every operation of a change, newest first. */
  operationsForChange(repo: string, changeId: string): LandingOperation[];
  /** Open (queued or running) operations of a repository, oldest first: the queue. */
  openOperations(repo?: string): Operation[];
  /** A repository's deploys, newest first, optionally of one environment. */
  deployments(repo: string, environment?: string): DeployOperation[];
  /** A repository's release operations, newest first; only those of `commitId` when one is named. */
  releases(repo: string, commitId?: string): ReleaseOperation[];
  /** A repository's pre-verifications, newest first; only those of `commitId` when one is named. */
  verifications(repo: string, commitId?: string): VerificationOperation[];
  /** A repository's reset operations, newest first. */
  resets(repo: string): ResetOperation[];
  /** A repository's audits, newest first. */
  audits(repo: string): AuditOperation[];
  /** The landings a repository published, oldest first, each with the gate evidence of the commit it made. */
  landings(repo: string): PublishedLanding[];
  /** The latest landing a repository published, if any. */
  lastLanded(repo: string): { commitId: string; at: string } | null;
  /**
   * Whether a repository's landings are short: its verify-stage p90 over the budget window, from at least the minimum
   * samples (`pipelineMetrics`), is at or below the log's `shortLandingP90Ms`. Never without that option.
   */
  shortRepository(repo: string): boolean;
  /** The owner's pause, while it holds. */
  paused(): { by: string; at: string } | null;
  /** Integrations kept locally but not yet published, by repository. */
  held(): HeldIntegrationState[];
  /** Every Build-bound landing (offered for admission, or declared a chore) that may still owe Build an admission or a receipt, or holds a parked one, with its own events: what receipt delivery reads. Settled landings are left out. */
  buildBound(): { operation: LandingOperation; history: StoredEvent[] }[];
  /** Whether any landing was ever Build-bound, settled or not. */
  anyBuildBound(): boolean;
  /** Every event settling a held integration (confirmed published, or released unpublished), in ledger order, keyed by `recoveryKey(repo, commitId)`. */
  integrationSettlements(): Map<string, StoredEvent[]>;
  /** Checkpoint the write-ahead log, truncating it to the pages still in use. Safe to call while anything reads. */
  checkpoint(): void;
  /**
   * Forget what closed operations recorded: past the history window (`LEDGER_HISTORY_MS`) everything that only
   * explained them, keeping the facts a read across operations needs; past the fact horizon (`LEDGER_FACT_MS`) the
   * operation and those facts too. Open operations, ones inside the window, ones whose retained evidence has not been
   * recorded as expired, and the ids in `keep` stay whole. A client's own operation, which is never submitted, goes
   * entirely once the window passes. Returns how much went.
   */
  forgetHistory(now?: Date, keep?: ReadonlySet<string>): { events: number; operations: number };
  /** The operations that still name retained evidence (a source ref, or a retained command artifact): the retention pass's work. */
  retainedEvidence(): string[];
  /**
   * The operations with a receipt-key event (`RECEIPT_KEY_EVENT_TYPES`) that has no `build_receipt` settlement: the only
   * ones that can still owe Build a receipt, so the only ones whose history an owed receipt is built from.
   */
  unsettledReceipts(): string[];
  close(): void;
}

/** POST /v1/operations body. The commit must already be on the remote as `bookmark`.
 * Optional requestId binds a transport retry to one operation, even after it finishes.
 * It acknowledges request identity only, not a durable source handoff.
 */
export type SubmitRequest = { repair?: RepairProof; handoff?: SubmissionHandoff; requestId?: string; repo: string; changeId: string; commitId: string; bookmark: string; submittedBy: string; identity?: Extract<OperationEvent, { type: "identity" }> };

/**
 * POST /v1/releases body: the full id of a candidate already published on the
 * integration branch. An open release of the same candidate is returned instead
 * of a second (`reattached: true`), so a confirm rerun follows it.
 */
export type ReleaseRequest = { repo: string; candidate: string; migrationsReady: boolean; submittedBy: string };

export type ReleaseResponse = { operation: ReleaseOperation; reattached: boolean };

/**
 * POST /v1/verifications body: the full id of a commit staging recorded a green deploy of. Queues its
 * pre-verification unless it has one on record (any status), without superseding another; 400 for a commit staging did not deploy green.
 */
export type VerificationRequest = { repo: string; commitId: string; submittedBy: string };

export type VerificationResponse = { operation: VerificationOperation; requested: boolean };

/**
 * POST /v1/deploys body: the full id of a commit already on the integration branch.
 * An open deploy of the same environment is returned instead of a second.
 */
export type DeployRequest = { repo: string; environment: string; commitId: string; submittedBy: string };

export type DeployResponse = { operation: DeployOperation; reattached: boolean };

/**
 * POST /v1/resets body: reset the repository's declared target now. An open reset of
 * the repository is returned instead of a second.
 */
export type ResetRequest = { repo: string; submittedBy: string };

export type ResetResponse = { operation: ResetOperation; reattached: boolean };

/**
 * POST /v1/audits/cause body: record why a failing audit failed. `audit` names the failing audit (default: the
 * repository's open failure); `landings` are culprit landings, by operation id or by commit id (12 or more hex digits).
 * Exactly one of `landings` (one or more) and `kind` (the other causes) is given.
 */
export type AuditCauseRequest = { repo: string; by: string; audit?: string; note: string; replace?: true } & ({ landings: string[]; kind?: undefined } | { kind: "flake" | "infrastructure" | "unresolved"; landings?: undefined });

/**
 * POST /v1/operations response.
 * - A known requestId returns its original operation, including a terminal result.
 *   Reusing it for different source/attribution returns 409 `{ error }` without submitting.
 * - No open operation for the change: a new one (`reattached: false`).
 * - An open one for the same commit: that one (`reattached: true`), never a second.
 * - A queued one for an older commit: superseded by a new one (`superseded` names it).
 * - A running one for a different commit: HTTP 409 with that operation, so the client
 *   follows it and tells the author to land again afterwards.
 */
export type SubmitResponse = { requestId?: string; operation: Operation; reattached: boolean; superseded?: string };

/**
 * List routes (verifications, releases, deploys, audits) return lean operations: each run keeps its identity, timing and
 * outcome but not `testReport`, `commandEvidence`, `diagnostics` or `artifact`, which make a long history hundreds of MB;
 * `GET /v1/operations/:id` returns them. A client reads `result` and the operation fields from a list, and tolerates either shape.
 *
 * Routes (all require `Authorization: Bearer <token>`; anything else is 401):
 * - POST /v1/operations                         SubmitRequest → SubmitResponse (200, or 409 `{ operation }`)
 * - POST /v1/releases                           ReleaseRequest → ReleaseResponse
 * - POST /v1/deploys                            DeployRequest → DeployResponse
 * - POST /v1/verifications                      VerificationRequest → VerificationResponse
 * - POST /v1/resets                             ResetRequest → ResetResponse (400 until the repository has landed here)
 * - GET  /v1/resets?repo=<owner/name>           → `{ operations: ResetOperation[] }` newest first
 * - GET  /v1/audits?repo=<owner/name>           → `{ operations: AuditOperation[], summary: AuditSummary }` newest first; each operation's runs are lean (see below)
 * - POST /v1/audits/cause                       AuditCauseRequest → `{ operation: AuditOperation, summary: AuditSummary }` (400 when it has no note, names no failing audit or an unknown landing; 409 when the audit has a recorded cause and `replace` is not true)
 * - GET  /v1/deploys?repo=<owner/name>[&environment=<name>] → `{ operations: DeployOperation[] }` newest first, runs lean
 * - GET  /v1/releases?repo=<owner/name>         → `{ operations: ReleaseOperation[] }` newest first, runs lean
 * - GET  /v1/verifications?repo=<owner/name>   → `{ operations: VerificationOperation[] }` newest first, runs lean
 * - GET  /v1/promotion?repo=<owner/name>[&commit=<id or 12+ character prefix>]... → `PromotionState` (400 for a malformed commit), what
 *                                                 a promotion plan reads in one answer whose size does not grow with history. `commit`
 *                                                 repeats for the candidates the plan cares about. `verifications` are `PromotionVerification`s,
 *                                                 newest first: every one of a named commit, every open one, and the newest three finished
 *                                                 (failed/verified) of others. Past a year the ledger keeps only those a lookup naming
 *                                                 at most one of the three newest finished checks' commits needs, so a lookup naming
 *                                                 several of them reads the newest of the others it kept. `approved` is the release
 *                                                 candidates (not cancelled or superseded) newest first, cut at the newest release that shipped (inclusive): the
 *                                                 integration branch is linear, so an older approval is an ancestor of it and counts as shipped.
 *                                                 `stagingGreenCommits` is the newest 20 commits staging is green on, extended through the
 *                                                 newest named commit. `auditRefusal` is `promotionRefusal` of the repository's audits.
 * - GET  /v1/operations/:id/source              → authenticated bounded Git bundle (no mutation)
 * - GET  /v1/operations/:id                     → `{ operation }` (404 when unknown)
 * - GET  /v1/operations/:id/events?after=<seq>  → `text/event-stream`, one `data: <StoredEvent JSON>` per event,
 *                                                 replaying after `seq`, then live; ends after the terminal event
 * - GET  /v1/operations/:id/log                 → `text/plain` retained operation events (not complete process output)
 * - GET  /v1/operations/:id/outcome             → `{ outcome: LandingOutcome }` (409 for other operation kinds)
 * - GET  /v1/operations/:id/artifacts/:runId?offset=0&limit=1048576 → ArtifactChunk (410 if unavailable; 400 invalid range)
 * - POST /v1/operations/:id/prioritize          `{ whilePaused?, reason? }` → `{ operation }`; only an open landing (else 409)
 * - POST /v1/operations/:id/cancel              → `{ operation }`; only a queued operation can be cancelled (else 409)
 * - GET  /v1/changes/:changeId?repo=<owner/name> → `{ operations: Operation[] }` newest first
 * - POST /v1/runner/kill                         `{ by }` → `{ operation }`: the running operation as the kill
 *                                                 found it, or `null` when idle; its `cancelled` verdict
 *                                                 (OWNER_KILL_REASON) follows in its events once it stops;
 *                                                 409 `{ operation, reason }` once it is past KILLABLE_STAGES
 * - POST /v1/runner/pause, /v1/runner/resume     `{ by }` → `{ paused: boolean }`; the running operation finishes
 * - GET  /v1/health                             → `{ ok: true, runner: <name>, queued: number, paused: boolean,
 *                                                 held: HeldIntegrationState[] }`, with `revision: <commit>` when the
 *                                                 runner runs from an `installs/<commit>` of this machine
 */
export type RunnerHandler = (request: Request) => Promise<Response>;

/** Runs one command in a checkout and returns its output and exit status. Never touches the log or the queue. */
export interface Executor {
  /** Where commands run; recorded on each run. */
  readonly host: string;
  /** Every run and descendant joins the same enforced host budget; failure refuses execution. */
  readonly combinedLimits?: boolean;
  run(request: BoundedProcessRequest): Promise<BoundedProcessResult>;
  /**
   * Stop every command an earlier process of this executor's owner left running, before anything
   * reuses their checkouts; throws when they cannot be shown stopped. Absent when runs cannot outlive
   * their process's knowledge of them.
   */
  recover?(): Promise<void>;
}

/** Where a remote-verifying repository's gate ran, including the configured name of a fixed SSH machine. */
export type GatePlacement = "host" | "boat" | `machine:${string}`;

/** What the remote machine's provider has billed for it so far: running time, idle included, and its price. */
export type RemoteUsage = { seconds: number; dollars: number };

/** The remote machine an attempt's gate ran on, as the ledger records it. */
export type RemoteMachine = { verifier: "boat"; id: string; name: string; size: string; image: string }
  | { verifier: "machine"; id: string; name: string; size: "machine"; image: "fixed SSH machine" }
  /** A gate placed in the runner host's own gate place (`hostPlaces`): `name` is the runner host. */
  | { verifier: "host"; id: string; name: string; size: "host"; image: "runner checkout" };

/**
 * Where a repository's gate runs when its runner entry names a `verifier`: a machine the attempt has to itself, whose
 * checkout holds the exact candidate. Boat mirrors the runner's path; fixed machines map it into their dedicated root.
 * The runner still prepares the candidate locally; only the gate's commands run remotely.
 */
export interface RemoteVerification {
  /** A machine for `slot` of `repo`, holding exactly `candidate` on `base` with `integrationBranch` at `base`.
   * `screening` selects a separate pool, never an authoritative numeric slot. */
  /** `retrying`: a landing's attempt after one whose machine was not ready; it reuses the slot's VM and forks none. */
  /** `pool` names a held VM of its own (a batch check's, SJ-192) instead of a gate slot; it takes turns like a build machine. */
  open(input: { repo: string; slot: number; pool?: string; screening?: boolean; retrying?: boolean; checkout: string; base: string; candidate: string; integrationBranch: string;
    /** Runner-provided services a fixed place must connect before any gate command starts. */
    environment?: NodeJS.ProcessEnv; signal: AbortSignal;
    /** Ordinary landing whose machine admission may reclaim a light screen. */
    landingOperation?: string;
    /** The nightly audit, which shares the release-check place: it asks the host for memory as an audit, not as a release check. */
    audit?: boolean;
    /** Admission progress before verification commands, separate from their timeouts. */
    onCapacityWait?: (line: string, waitedMs: number, finished: boolean) => void }): Promise<RemoteAttempt>;
  /** Read-only API availability check; never opens or starts a VM. */
  probe?(signal: AbortSignal): Promise<void>;
  /**
   * Whether the verifier could start a gate VM now, read without starting one (SJ-307): null when it could, otherwise why
   * not, such as a starting image that is gone or a scope that refuses starts. Throws when it cannot tell.
   */
  readiness?(signal: AbortSignal): Promise<string | null>;
  /** Stop whatever an earlier runner process left running on the pools of `repos`; best effort. */
  recover?(repos: readonly string[]): Promise<void>;
  lease?: LeaseBuildMachine;
}

/** `repo`'s build machine of `pool`, holding `commitId` from `gitDirectory`, for one command of at most `lifetimeS`. */
export type LeaseBuildMachine = (input: { repo: string; pool: string; gitDirectory: string; commitId: string; lifetimeS: number; signal?: AbortSignal }) => Promise<MachineLease>;

/**
 * A build machine leased to one deploy. `env` is what the command is given: `SLIPJAY_MACHINE_SSH`, an executable
 * that runs ssh to the machine with the arguments it is given (options, then the remote command), and
 * `SLIPJAY_MACHINE_GIT_DIR`, the machine's Git directory holding the commit. `close` ends the lease; on a boat VM it
 * returns the machine to idle, which stops it after a quiet period, and reads what it billed since the lease began.
 */
export interface MachineLease {
  readonly machine: RemoteMachine;
  readonly env: Record<string, string>;
  close(): Promise<RemoteUsage | null>;
}

/**
 * An `open` that failed: `boatUnavailable` when boat's API went unanswered, `remote` once it had a machine, and
 * `machineUnavailable` only when boat's VM never became ready (its disk still restoring), the one failure a landing
 * retries. A refusal (a plan limit) and a fault in setup or the bundle on a supplied machine stay unmarked and fail at once.
 */
export type RemoteOpenFailure = Error & { boatUnavailable?: boolean; machineUnavailable?: boolean; remote?: { machine: RemoteMachine; usageBefore: RemoteUsage | null; usage: RemoteUsage | null } };

export interface RemoteAttempt {
  /** Runs the gate's commands; `runtime` is the Bun they run with there, for command evidence. */
  readonly executor: Executor & { runtime?: RuntimeIdentity;
    /** The real checkout root for absolute paths in remote reports; absent when it mirrors the runner path. */
    reportRoot?: string };
  readonly machine: RemoteMachine;
  /** The tree of the files the machine's checkout holds before the gate: the candidate's, or the attempt fails. */
  readonly tree: string;
  /** The machine's billing when it took the attempt. */
  readonly usage: RemoteUsage | null;
  /** Where opening it spent its time, by step, in milliseconds: a fixed machine's place records these (SJ-223). */
  readonly steps?: Readonly<Record<string, number>>;
  /** The checkout's files after the gate: `tree` null, and a count, when they no longer match the candidate. */
  /** `memory`: a fixed machine's whole-attempt memory peak and out-of-memory kills, so a kill inside its limit is not
   * mistaken for the candidate's own failure. */
  finish(): Promise<{ tree: string | null; trackedChanges: number; changedPaths?: string[]; usage: RemoteUsage | null; memory?: AttemptMemory }>;
  /** Stop everything the attempt started on the machine. */
  close(): Promise<void>;
}

/** Runner-side configuration: `~/.slipjay/runner/config.json`. The token comes from `SLIPJAY_RUNNER_TOKEN`. */
/** `operation` names the operation a kill targets; pause and resume take none. */
export type RunnerControlRequest = { by: string; operation?: string };

/**
 * What a kill found. `refused`: the operation is past the killable stages. `not_running`: the named
 * operation is not running (it finished, or has not started); `operation` is it, when known.
 * `ambiguous`: an unnamed kill found several running, so it killed none.
 */
export type KillOutcome =
  | { status: "idle" }
  | { status: "killed"; operation: Operation }
  | { status: "refused"; operation: Operation }
  | { status: "not_running"; operation: Operation | null }
  | { status: "ambiguous"; operations: Operation[] };

export type RunnerLimits = { memoryHigh?: string; memoryMax?: string; cpuQuota?: string; tasksMax?: number };

/** What an attempt's slice used on its machine place: its memory peak, the limit's kills, and its CPU time (SJ-202). */
export type AttemptMemory = { peakBytes: number; oomKills: number; cpuMs?: number };
export type GateMachineConfig = { ssh: string; root: string; account: string;
  /** How many gates the machine runs at once, each in its own place (SJ-200); default 1. */
  places?: number;
  /**
   * One further place, `check` under the root, that gates never use (SJ-202), serving the boat pool this names: the
   * release checks (background, scheduled or for a confirm) and the nightly audit of a repository whose
   * `batchVerification.machine` is that pool run there, in `release-check` slices the machine's installer bounds and
   * ranks with the gates, and on the pool's boat VMs only while the place is down.
   */
  checkPlace?: string;
  /** A separately bounded, opportunistic gate checkout, outside the ordinary places. */
  lightPlace?: boolean;
  /** The build machine pool (a deployment's `machine`) this machine builds for, before boat. See `machineBuildLease`. */
  buildPool?: string };
export interface MachineVerification extends RemoteVerification {
  available(): boolean;
  reason(): string;
}

export type ReleaseAlertDetails =
  | { event: "batch_culprit_unassociated"; culprit: { commitId: string; operationId: string }; failingTests: string[]; command: string | null; output: string }
  | { event: "batch_unattributed"; unattributed: { keys: string[]; after: string | null; firstFailing: string }[] }
  | { event: "release_failed"; reason: string; automatic: boolean }
  | { event: "production_deploy_failed"; reason: string; rolledBack?: boolean };

export type ReleaseAlertPayload = ReleaseAlertDetails & {
  source: "slipjay-runner"; repo: string; operationId: string; headCommitId: string;
  suites: string[]; logCommand: string; timestamp: string;
};

export type RunnerConfig = {
  /** Best-effort alerts for release failures, production deploy failures and red batches Forge cannot route. */
  releaseAlertWebhook?: { url: string; timeoutMs?: number };
  /** Shown in every client progress line; defaults to the host name. */
  name?: string;
  /** Always loopback; the port defaults to RUNNER_DEFAULT_PORT. */
  listen?: { host?: "127.0.0.1"; port?: number };
  /**
   * Repositories this runner lands, keyed `owner/name`, with the git URL its warm checkout clones.
   * Repositories with the same `lane` share one serial lane: give it to repositories whose gates
   * share external state (a database, a deploy environment, fixed ports). Each defaults to its own.
   */
  repos: Record<string, { url: string; lane?: string; verificationDepth?: 1 | 2;
    /** Independent remote screens; absent or zero preserves ordered admission. */
    screeningLanes?: number;
    /**
     * Run the gate on a remote verifier instead of this host. Depth two then needs no host budget. `boat` gates on a boat
     * VM, or on `gateMachine` with boat for a place that is down; `machine` gates only on `gateMachine`'s places and never
     * opens boat: a gate that finds every place down returns to the queue a bounded number of times, then fails.
     */
    verifier?: "boat" | "machine";
    /**
     * With `verifier`, 1 gives the repository one gate place on this host (SJ-189): a gate that finds it free when its
     * commands are about to run runs them here, in its runner checkout; any other opens the verifier as before. 0 or
     * absent: the verifier only. The place holds one landing or screening gate and does not count against `combinedLimits`.
     */
    hostPlaces?: 0 | 1;
    /** One shared SSH place replaces the runner-host place; otherwise use verifier. */
    gateMachine?: string }>;
  /**
   * boat.dev VMs for repositories whose `verifier` is `boat`: one per verification place, created from `image` (the name
   * of a saved snapshot, `boat snapshot <id> <name>`, which boat keeps past its 14 days for stopped sandboxes) and reached
   * over SSH with `sshKey`. `cli` is the boat CLI, which authenticates
   * with `BOAT_API_KEY` from the runner's environment.
   */
  machines?: Record<string, GateMachineConfig>;
  boat?: { image: string; cli?: string; sshKey?: string; size?: "small" | "default" | "large" | "xlarge" };
  /**
   * jj settings the runner sets as repository config in every warm checkout before it
   * touches one, over RUNNER_JJ_DEFAULTS, so nothing depends on the host's own jj config. The runner commits as
   * `user.name` and `user.email`, which it requires at startup.
   */
  jj?: Record<string, string>;
  /**
   * How many repositories' serial lanes run at once (RUNNER_DEFAULT_WORKERS); each repository
   * still runs one landing, release or reset at a time. 1 is the single serial lane.
   */
  workers?: number;
  /** Runner-wide deploy concurrency, separate from workers; default 1, always one per repository. */
  deployWorkers?: number;
  /**
   * A repository whose landings' verify-stage p90 over the budget window (`pipeline-metrics.ts`) is at or below this
   * many seconds is short (RUNNER_DEFAULT_SHORT_LANDING_SECONDS): its landings may start while other operations hold
   * every worker, at most `workers + 1` running in all. Only with enforced combined limits.
   */
  shortLandingP90Seconds?: number;
  /** Combined limits of every run on a systemd host (RUNNER_DEFAULT_LIMITS), deploys included. */
  limits?: RunnerLimits;
  /** HQ's origin for Build admission and receipts; with BUILD_TOKEN_ENV, required to accept Build-bound submissions. */
  build?: { origin: string };
};

export type HeldIntegrationState = { repo: string; commitId: string; since: string; reason: string; retries: number; targetReached?: boolean; branch?: string; remote?: string };

export type WatchOperation = Operation & {
  title?: string;
  lane?: number;
  stageStartedAt?: string;
  /** The Spec its submitter named: the Build item or Issue the submitting workspace was started for, or a `Spec:` trailer. */
  spec?: number;
  timing: { state: "unknown" | "normal" | "amber" | "red"; medianMs: number | null; amberAfterMs: number | null; samples: number; commandDeadlineAt: string | null };
  kill: { allowed: boolean; reason: string | null };
};

/** A terminal event failure classification reads: the raw fact, before any cause is decided. */
export type FailureEvent = Extract<OperationEvent, { type: "failed" | "declined" | "cancelled" | "superseded" }>;

/**
 * The interpretations the event store may apply on its caller's behalf. The store owns none of them: it
 * appends and reads events. A runner composes the ones it reports (from `failure-classification`,
 * `landing-outcome`, `runner-watch-projection`, `build-receipts` and `pipeline-metrics`); a caller that
 * reads the ledger itself supplies none and gets the bare facts.
 */
export type OperationLogProjections = {
  /** The classification to append before a failure, declined, cancelled or superseded event. */
  classify?(input: { event: FailureEvent; operation: Operation | null; history: StoredEvent[]; paused: boolean; held: boolean }): ClassifiedFact;
  /** A landing's recorded outcome, attached to its projected operation. */
  landingOutcome?(operation: LandingOperation, history: StoredEvent[]): LandingOutcome;
  /** The watch timing and kill permission a snapshot's lanes report; absent, lanes carry no timing and no kill permission. */
  watch?(operation: Operation, events: readonly StoredEvent[], now: Date): WatchOperation;
  repositories?(log: OperationLog, events: readonly StoredEvent[], now: Date): WatchRepository[];
  /** Build's receipt-delivery state a snapshot reports; absent, the snapshot reports none. */
  deliveryState?(log: OperationLog): QueueSnapshot["build"];
  /** The repositories whose landings are short at `p90Ms`, keyed as `repositoryKey`, read from the budget-window events; absent, none is short. */
  shortRepositories?(read: (since: Date) => StoredEvent[], now: Date, p90Ms: number): ReadonlySet<string>;
};

export type WatchRepository = {
  repo: string; screeningLanes: number; today: { landed: number; failedScreens: number }; release: WatchRelease | null;
};
export type WatchRelease = {
  integrationBranch: string;
  candidate: { commitId: string; landedAt: string } | null;
  stagingSkipped: boolean;
  /** Staging uses the same ledger-derived live/attempt facts as production; null when skipped or undeclared. */
  staging: WatchRelease["production"] | null;
  production: {
    live: { commitId: string; deployedAt: string; healthy: boolean | null } | null;
    latestAttempt: { commitId: string; status: "running" | "failed" | "rolled_back"; at: string; reason: string | null } | null;
  };
  /** Image builds are deploys to the environment literally named `images`. */
  images: { commitId: string; status: "built" | "building" | "failed" | "none"; at: string | null; reason: string | null } | null;
  audit: { latest: { status: "green" | "failed" | "inconclusive"; commitId: string | null; finishedAt: string } | null; nextRunAt: string | null } | null;
  /**
   * `withheld`: a promotion refused until someone decides (its reason in `detail`). `scheduled`: the routine wait for the
   * next promotion slot, `at`. `failed`: a release step failed. Readers must accept a kind before a runner sends it.
   */
  waitingOn: { kind: "up_to_date" | "paused" | "images" | "audit" | "verification" | "deploy" | "approval" | "withheld" | "scheduled" | "failed"; detail: string | null; at?: string };
};

/** What a refused automatic promotion waits on; see the `progress` event. */
export type PromotionHold = { kind: "decision" } | { kind: "slot"; at: string } | { kind: "busy" };

export type QueueSnapshot = {
  version: 1; runner: string; seq: number; observedAt: string;
  repositories: WatchRepository[];
  lanes: { serial: WatchOperation[]; deploy: WatchOperation[] };
  paused: { by: string; at: string } | null; held: HeldIntegrationState[];
  /** Finished history carries its result but not its runs, which `runner log` and the outcome endpoint keep. */
  recentReleases: Omit<ReleaseOperation, "runs">[]; recentProductionDeploys: Omit<DeployOperation, "runs">[]; lastStagingDeploys: Omit<DeployOperation, "runs">[];
  lastSuite: { status: "unavailable" };
  /** Receipt delivery to Build; null while the runner has never admitted a Build-bound landing. */
  build: BuildDeliveryState | null;
};

export type RepairProof = { operationId: string; claimId: string; token: string };
/**
 * The author's Build binding, retained as supplied. `bodyRevision` is the numeric HQ Docs revision and is
 * unrelated to the Spec's `bodySha256`; `null` says the author does not know it. An empty `ticketIds` is Spec
 * work with no Tickets. A handoff with no `build` key makes no claim about Build at all.
 */
export type BuildBinding = { specId: string; ticketIds: string[]; bodyRevision: number | null; bindGeneration: number; sessionId: string };
/** The author's explicit statement that this work belongs to no Spec: once published, Build records it as a chore. */
export type BuildUnassociated = { unassociated: true;
  /** The Forge project the chore files in, when its workspace names one; else the repository's own. Frozen here, so a replayed receipt files where the landing said. */
  project?: string };

/** Author reports are provenance, never runner verification or repair authority. */
export type SubmissionHandoff = {
  version: 1; source: string; intent: string; scope: string[];
  spec: { ref: string; bodySha256: string; snapshot: string } | null;
  build?: BuildBinding | BuildUnassociated;
  helpers: { revision: string; base: string; scope: string }[];
  checks: { revision: string; command: string; result: "passed" | "failed" | "not-run"; detail: string }[];
  reviews: { revision: string; reference: string; result: "complete" | "incomplete"; detail: string }[];
  toolchain: { name: string; version: string }[]; gaps: string[];
};
/** The numbers of the Spec and Tickets an admission names, read from Build by their ids. */
export type BuildAdmittedItems = { specNumber: number; ticketNumbers: number[] };

/**
 * What a Build-bound `submitted` record keeps so its admission can be resent from the ledger alone, byte for
 * byte, by the handler or a later reconciliation. `supersedes` is the admitted operation it replaces in Build's custody.
 */
export type BuildAdmissionRecord = {
  binding: BuildBinding; specBodyHash: string | null; helperRevisions: string[]; repairsOperationId: string | null; supersedes: string | null;
};

/** Delivery as the runner snapshot reports it: receipts still owed, and whether Build is answering. */
export type BuildDeliveryState = {
  state: "available" | "unavailable"; since: string | null; reason: string | null;
  pending: number; oldestPendingAt: string | null; parked: number;
};

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, vi } from "vite-plus/test";
import { auditSummary, promotionRefusal } from "../../src/lib/release/audit-ledger.ts";
import { candidateBookmark, recordOf, RUNNER_CONTROL_ID, servedCommit, servedDeploy } from "../../src/lib/runner/runner-contract.ts";
import { promotionState } from "../../src/lib/runner/runner-promotion.ts";
import type { DeployProjectOutcome, OperationEvent, OperationLog } from "../../src/lib/runner/runner-types.ts";
import { LEDGER_FACT_MS, LEDGER_HISTORY_MS, newOperationId, openOperationLog } from "../../src/lib/runner/runner-log.ts";
import { createRunnerQueue } from "../../src/lib/runner/runner-queue.ts";
import { createRunnerHandler } from "../../src/lib/runner/runner-api.ts";
import { classifyEvent } from "../../src/lib/runner/failure-classification.ts";
import { directExecutor } from "../support/executor.ts";

const openLog = (path = ":memory:") => openOperationLog(path, {}, { classify: classifyEvent });
const DAY = 24 * 60 * 60 * 1000;
/** A clock far enough ahead that everything this test appended is outside the ledger's window. */
const beyondWindow = () => new Date(Date.now() + LEDGER_HISTORY_MS + 10 * DAY);

function submission(changeId: string, commitId: string): OperationEvent {
  return { type: "submitted", repo: "owner/repo", changeId, commitId, bookmark: candidateBookmark(changeId), submittedBy: "author" };
}

test("a closed operation past the window keeps what reads across operations depend on", () => {
  const log = openLog();
  try {
    const id = newOperationId();
    log.append(id, submission("c".repeat(32), "commit-1"));
    log.append(id, { type: "stage", stage: "verifying" });
    log.append(id, { type: "run_started", runId: "run-1", command: "bun run check", host: "localhost" });
    log.append(id, { type: "run_finished", runId: "run-1", exitCode: 0, signal: null, timedOut: false, durationMs: 10 });
    log.append(id, { type: "integrated", base: "old", commitId: "commit-1" });
    log.append(id, { type: "verification_passed", base: "old", candidate: "commit-1" });
    log.append(id, { type: "landed", base: "old", commitId: "commit-1", branch: "main", remote: "origin" });

    assert.deepEqual(log.forgetHistory(beyondWindow()), { events: 4, operations: 1 });
    assert.deepEqual(log.events({ operationId: id }).map((row) => row.event.type), ["submitted", "integrated", "verification_passed", "landed"]);
    // What a later landing, deploy, audit or promotion reads from this repository's history.
    assert.deepEqual(log.landings("owner/repo").map(({ commitId, gate }) => ({ commitId, gate })), [{ commitId: "commit-1", gate: "green" }]);
    assert.equal(log.lastLanded("owner/repo")?.commitId, "commit-1");
    assert.equal(log.operation(id)?.status, "landed");
    // Nothing is left to forget, so a second pass is a no-op.
    assert.deepEqual(log.forgetHistory(beyondWindow()), { events: 0, operations: 0 });
  } finally { log.close(); }
});

test("an operation stays whole while it is open, inside the window, or its retained source has not expired", () => {
  const log = openLog();
  try {
    const open = newOperationId();
    log.append(open, submission("a".repeat(32), "open-commit"));
    log.append(open, { type: "run_started", runId: "run-open", command: "bun install", host: "localhost" });

    const retained = newOperationId();
    log.append(retained, submission("b".repeat(32), "held-commit"));
    log.append(retained, { type: "source_retained", commitId: "held-commit", sourceRef: "refs/slipjay/source/held", manifestSha256: "0".repeat(64), handoffComplete: false });
    log.append(retained, { type: "run_started", runId: "run-retained", command: "bun install", host: "localhost" });
    log.append(retained, { type: "failed", stage: "verifying", reason: "gate failed" });

    const renewed = newOperationId();
    log.append(renewed, submission("d".repeat(32), "expired-commit"));
    log.append(renewed, { type: "source_retained", commitId: "expired-commit", sourceRef: "refs/slipjay/source/expired", manifestSha256: "1".repeat(64), handoffComplete: false });
    log.append(renewed, { type: "evidence_expired", policy: "published" });
    log.append(renewed, { type: "run_started", runId: "run-expired", command: "bun install", host: "localhost" });
    log.append(renewed, { type: "failed", stage: "verifying", reason: "gate failed" });

    log.forgetHistory(beyondWindow());
    const types = (id: string) => log.events({ operationId: id }).map((row) => row.event.type);
    assert.ok(types(open).includes("run_started"), "an open operation keeps everything");
    assert.ok(types(retained).includes("run_started"), "unexpired retained source keeps its operation whole");
    assert.ok(!types(renewed).includes("run_started"), "expired evidence lets the explanation go");
    assert.deepEqual(types(renewed), ["submitted", "evidence_expired", "classified", "failed"]);

    // Inside the window nothing is touched at all.
    const inside = newOperationId();
    log.append(inside, submission("e".repeat(32), "recent-commit"));
    log.append(inside, { type: "run_started", runId: "run-recent", command: "bun install", host: "localhost" });
    log.append(inside, { type: "landed", base: "old", commitId: "recent-commit", branch: "main", remote: "origin" });
    assert.deepEqual(log.forgetHistory(), { events: 0, operations: 0 });
    assert.ok(types(inside).includes("run_started"));
  } finally { log.close(); }
});

test("an operation the caller still owes a read keeps its whole history", () => {
  const log = openLog();
  try {
    const owed = newOperationId();
    log.append(owed, submission("h".repeat(32), "owed-commit"));
    log.append(owed, { type: "run_started", runId: "run-owed", command: "bun run check", host: "localhost" });
    log.append(owed, { type: "landed", base: "old", commitId: "owed-commit", branch: "main", remote: "origin" });
    assert.deepEqual(log.forgetHistory(beyondWindow(), new Set([owed])), { events: 0, operations: 0 });
    assert.ok(log.events({ operationId: owed }).some((row) => row.event.type === "run_started"));
    assert.equal(log.forgetHistory(beyondWindow()).events, 2, "unnamed next time, the run and its queue snapshot go");
  } finally { log.close(); }
});

test("past the fact horizon even an operation's lasting facts go, unless something still owes them", () => {
  const log = openLog();
  try {
    const old = newOperationId();
    log.append(old, submission("i".repeat(32), "old-commit"));
    log.append(old, { type: "verification_passed", base: "old", candidate: "old-commit" });
    log.append(old, { type: "landed", base: "old", commitId: "old-commit", branch: "main", remote: "origin" });
    const owed = newOperationId();
    log.append(owed, submission("j".repeat(32), "owed-commit"));
    log.append(owed, { type: "landed", base: "old", commitId: "owed-commit", branch: "main", remote: "origin" });
    const horizon = new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS);
    // Inside the horizon its facts stay, even though the window has passed.
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS - 10 * DAY));
    assert.equal(log.lastLanded("owner/repo")?.commitId, "owed-commit");
    // A read kept since then (SJ-200) is not served again once its facts are forgotten, though no newer landing arrived.
    assert.deepEqual(log.landings("owner/repo").map((entry) => entry.commitId), ["old-commit", "owed-commit"]);
    assert.equal(log.forgetHistory(horizon, new Set([owed])).operations, 1);
    assert.deepEqual(log.landings("owner/repo").map((entry) => entry.commitId), ["owed-commit"]);
    assert.deepEqual(log.events({ operationId: old }), [], "a year on, the operation and its facts are gone");
    assert.equal(log.operation(old), null);
    assert.ok(log.events({ operationId: owed }).length > 0, "what a caller still owes stays whole");
    assert.equal(log.lastLanded("owner/repo")?.commitId, "owed-commit", "and reads still find it");
  } finally { log.close(); }
});

test("a settlement another operation owes survives the horizon, so a released hold does not come back", () => {
  const log = openLog();
  try {
    const commitId = "k".repeat(40);
    // An attempt the caller still owes a receipt: kept whole. Its hold is settled by a recovery operation.
    const attempt = newOperationId();
    log.append(attempt, submission("k".repeat(32), commitId));
    log.append(attempt, { type: "integration_held", repo: "owner/repo", commitId, reason: "push failed" });
    const recovery = newOperationId();
    log.append(recovery, { type: "submitted", kind: "recovery", repo: "owner/repo", commitId, submittedBy: "runner:recovery" });
    log.append(recovery, { type: "integration_released", repo: "owner/repo", commitId, reason: "push failed" });
    assert.deepEqual(log.held(), [], "the hold is released");
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS), new Set([attempt]));
    assert.deepEqual(log.held(), [], "the settlement outlives the horizon while what it settled is kept");
    assert.ok(log.events({ operationId: recovery }).length > 0);
  } finally { log.close(); }
});

test("a repository's newest landing outlives the horizon, and older ones do not", () => {
  const log = openLog();
  try {
    const older = newOperationId();
    log.append(older, submission("l".repeat(32), "older-commit"));
    log.append(older, { type: "landed", base: "old", commitId: "older-commit", branch: "main", remote: "origin" });
    const newest = newOperationId();
    log.append(newest, submission("m".repeat(32), "newest-commit"));
    log.append(newest, { type: "landed", base: "old", commitId: "newest-commit", branch: "main", remote: "origin" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS));
    assert.deepEqual(log.events({ operationId: older }), [], "an older landing is forgotten");
    assert.equal(log.lastLanded("owner/repo")?.commitId, "newest-commit", "the newest landing is what a deploy, reset or audit reads");
  } finally { log.close(); }
});

test("the newest landing of every repository outlives the horizon when its landed event names no repository", () => {
  const log = openLog();
  try {
    const first = newOperationId();
    log.append(first, submission("o".repeat(32), "first-commit"));
    log.append(first, { type: "landed", base: "old", commitId: "first-commit", branch: "main", remote: "origin" });
    const second = newOperationId();
    log.append(second, { type: "submitted", repo: "owner/other", changeId: "p".repeat(32), commitId: "second-commit",
      bookmark: candidateBookmark("p".repeat(32)), submittedBy: "author" });
    log.append(second, { type: "landed", base: "old", commitId: "second-commit", branch: "main", remote: "origin" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS));
    assert.equal(log.lastLanded("owner/repo")?.commitId, "first-commit");
    assert.equal(log.lastLanded("owner/other")?.commitId, "second-commit", "a historic landed event names its repository only through its submission");
  } finally { log.close(); }
});

test("two expired attempts that name each other's commit expire together, while a kept operation still holds one", () => {
  const log = openLog();
  try {
    // Each attempt integrated the commit the other one submitted: neither is needed by anything else.
    const first = newOperationId(), second = newOperationId();
    log.append(first, submission("q".repeat(32), "alpha-commit"));
    log.append(first, { type: "integrated", base: "old", commitId: "beta-commit" });
    log.append(first, { type: "failed", stage: "integrating", reason: "gate failed" });
    log.append(second, submission("r".repeat(32), "beta-commit"));
    log.append(second, { type: "integrated", base: "old", commitId: "alpha-commit" });
    log.append(second, { type: "failed", stage: "integrating", reason: "gate failed" });
    const horizon = new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS);
    // Kept, the first still names the second, so the second keeps the facts that name it.
    log.forgetHistory(horizon, new Set([first]));
    assert.equal(log.operation(second)?.status, "failed");
    // Released, they name only each other, so both go rather than keep each other forever.
    log.forgetHistory(horizon);
    assert.equal(log.operation(first), null);
    assert.equal(log.operation(second), null);
  } finally { log.close(); }
});

test("a candidate a survivor keeps protects what it names, so a chain of settlements survives", () => {
  const log = openLog();
  try {
    // Kept A names commit X; expired B also names X and holds Y; expired recovery C releases Y.
    const held = newOperationId();
    log.append(held, submission("s".repeat(32), "x-commit"));
    log.append(held, { type: "integrated", base: "old", commitId: "x-commit" });
    const middle = newOperationId();
    log.append(middle, submission("t".repeat(32), "x-commit"));
    log.append(middle, { type: "integration_held", repo: "owner/repo", commitId: "y-commit", reason: "push failed" });
    log.append(middle, { type: "failed", stage: "integrating", reason: "gate failed" });
    const settling = newOperationId();
    log.append(settling, { type: "submitted", kind: "recovery", repo: "owner/repo", commitId: "y-commit", submittedBy: "runner:recovery" });
    log.append(settling, { type: "integration_released", repo: "owner/repo", commitId: "y-commit", reason: "push failed" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS), new Set([held]));
    assert.notEqual(log.operation(middle), null, "the held attempt survives because a kept operation names its commit");
    assert.notEqual(log.operation(settling), null, "and the settlement it owes survives with it");
    assert.deepEqual(log.held(), [], "so the released hold does not come back");
  } finally { log.close(); }
});

test("protection passes along a chain of forgotten attempts, each naming the next one's commit", () => {
  const log = openLog();
  try {
    // Kept A names X; ended B names X and integrated Y; ended C submitted Y. B survives through A, and C through B.
    const kept = newOperationId(), middle = newOperationId(), last = newOperationId();
    log.append(kept, submission("a".repeat(32), "x-commit"));
    log.append(middle, submission("b".repeat(32), "x-commit"));
    log.append(middle, { type: "integrated", base: "old", commitId: "y-commit" });
    log.append(middle, { type: "failed", stage: "integrating", reason: "gate failed" });
    log.append(last, submission("c".repeat(32), "y-commit"));
    log.append(last, { type: "failed", stage: "verifying", reason: "gate failed" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS), new Set([kept]));
    assert.equal(log.operation(middle)?.status, "failed");
    assert.equal(log.operation(last)?.status, "failed");
  } finally { log.close(); }
});

test("the runner's own control events keep the newest pause, resume and delivery state past the horizon", () => {
  const log = openLog();
  try {
    log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "owner" });
    log.append(RUNNER_CONTROL_ID, { type: "integration_recovered", repo: "owner/repo", commitId: "n".repeat(40) });
    log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    log.append(RUNNER_CONTROL_ID, { type: "build_delivery", state: "available" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS));
    assert.deepEqual(log.events({ operationId: RUNNER_CONTROL_ID }).map((row) => row.event.type), ["resumed", "paused", "build_delivery"],
      "the newest pause, resume and delivery state stay; the settlement nothing names goes");
    assert.equal(log.paused()?.by, "owner");
  } finally { log.close(); }
});

test("a control settlement a survivor names does not keep every other settlement alive", () => {
  const log = openLog();
  try {
    // A kept attempt names one commit; the control operation settled that one and two it does not name.
    const kept = newOperationId();
    log.append(kept, submission("u".repeat(32), "kept-commit"));
    log.append(kept, { type: "integrated", base: "old", commitId: "named-commit" });
    log.append(kept, { type: "failed", stage: "integrating", reason: "gate failed" });
    for (const commitId of ["named-commit", "other-commit", "third-commit"])
      log.append(RUNNER_CONTROL_ID, { type: "integration_released", repo: "owner/repo", commitId, reason: "push failed" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + LEDGER_HISTORY_MS), new Set([kept]));
    const survives = (commitId: string) => log.events({ operationId: RUNNER_CONTROL_ID })
      .some((row) => (row.event as { commitId?: string }).commitId === commitId);
    assert.equal(survives("named-commit"), true, "the settlement the kept attempt names survives");
    assert.equal(survives("other-commit"), false, "an unrelated settlement goes");
    assert.equal(survives("third-commit"), false);
  } finally { log.close(); }
});

test("a checkpoint truncates the write-ahead log to the pages still in use", () => {
  const home = mkdtempSync(join(tmpdir(), "slipjay-ledger-wal-"));
  const path = join(home, "operations.sqlite");
  const log = openOperationLog(path, {}, { classify: classifyEvent });
  try {
    for (let index = 0; index < 500; index++)
      log.append(`op-${index}`, { type: "progress", line: `progress line ${index} `.repeat(20) });
    assert.ok(statSync(`${path}-wal`).size > 0);
    log.checkpoint();
    assert.equal(statSync(`${path}-wal`).size, 0);
  } finally {
    log.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the queue projection answers a new append and a pause without a stale answer", () => {
  const log = openLog();
  try {
    const first = newOperationId();
    log.append(first, submission("f".repeat(32), "first-commit"));
    assert.equal(log.openOperations().length, 1);
    assert.equal(log.openOperations()[0]?.position, 1);
    const second = newOperationId();
    log.append(second, submission("g".repeat(32), "second-commit"));
    assert.deepEqual(log.openOperations().map((operation) => [operation.commitId, operation.position]), [["first-commit", 1], ["second-commit", 2]]);
    log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    assert.equal(log.openOperations()[0]?.stage, "paused");
    log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "owner" });
    assert.equal(log.openOperations()[0]?.stage, "queued");
    log.append(first, { type: "landed", base: "old", commitId: "first-commit", branch: "main", remote: "origin" });
    assert.deepEqual(log.openOperations().map((operation) => operation.commitId), ["second-commit"]);
  } finally { log.close(); }
});


test("retention preserves the latest boat circuit state for each repository", () => {
  const log = openLog();
  try {
    const id = newOperationId();
    log.append(id, submission("a".repeat(32), "queued"));
    log.append(RUNNER_CONTROL_ID, { type: "boat_circuit", repo: "owner/repo", state: "open", reason: "old outage" });
    log.append(RUNNER_CONTROL_ID, { type: "boat_circuit", repo: "owner/repo", state: "closed", reason: "recovered" });
    log.append(RUNNER_CONTROL_ID, { type: "boat_circuit", repo: "owner/other", state: "open", reason: "API unavailable" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + DAY));
    assert.deepEqual(log.events({ operationId: RUNNER_CONTROL_ID }).flatMap(({ event }) => event.type === "boat_circuit" ? [[event.repo, event.state]] : []),
      [["owner/repo", "closed"], ["owner/other", "open"]]);
    assert.equal(log.operation(id)?.stage, "queued", "a recovered repository never resurrects its old hold");
  } finally { log.close(); }
});

/** Appends stamped at `start` and after: the ledger records its own clock, so a test sets it. */
function clock(start = Date.parse("2026-01-01T00:00:00Z")) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  return { start, set: (time: number) => vi.setSystemTime(time), [Symbol.dispose]: () => vi.useRealTimers() };
}

test("recording evidence expired weeks after an operation ended extends neither its window nor its horizon", () => {
  using time = clock();
  const log = openLog();
  try {
    const expired = newOperationId(), unexpired = newOperationId();
    for (const [id, letter] of [[expired, "v"], [unexpired, "w"]] as const) {
      log.append(id, submission(letter.repeat(32), `${letter}-commit`));
      log.append(id, { type: "source_retained", commitId: `${letter}-commit`, sourceRef: `refs/slipjay/source/${letter}`, manifestSha256: "0".repeat(64), handoffComplete: false });
      log.append(id, { type: "run_started", runId: `run-${letter}`, command: "bun install", host: "localhost" });
      log.append(id, { type: "failed", stage: "verifying", reason: "gate failed" });
    }
    // A retention pass records the published policy's expiry two weeks and more after the operation ended.
    time.set(time.start + 20 * DAY);
    log.append(expired, { type: "evidence_expired", policy: "published" });
    const types = (id: string) => log.events({ operationId: id }).map((row) => row.event.type);

    log.forgetHistory(new Date(time.start + LEDGER_HISTORY_MS + DAY));
    assert.deepEqual(types(expired), ["submitted", "classified", "failed", "evidence_expired"], "31 days after it ended, only its facts remain");
    assert.ok(types(unexpired).includes("run_started"), "evidence not yet recorded expired keeps its operation whole");

    log.forgetHistory(new Date(time.start + LEDGER_FACT_MS + DAY));
    assert.deepEqual(types(expired), [], "a year after it ended, its facts go too");
    assert.ok(types(unexpired).includes("run_started"));
  } finally { log.close(); }
});

test("a client's own operation goes once the window passes, unless the caller still names it", () => {
  using time = clock();
  const log = openLog();
  try {
    const clientOperation = (kind: "preflight" | "land_follow") => {
      const id = newOperationId();
      log.append(id, { type: "client_operation", repo: "owner/repo", workspace: "ws", machine: "laptop" });
      log.append(id, { type: "client", id: `${id}-1`, fact: kind === "preflight"
        ? { kind, workspace: "ws", commitId: "a".repeat(40), outcome: "passed", durationMs: 10 } : { kind, reattached: false } });
      return id;
    };
    const preflight = clientOperation("preflight"), followed = clientOperation("land_follow");
    // Neither submitted nor a client's: whatever wrote it, this rule is not the one to forget it.
    const unclaimed = newOperationId();
    log.append(unclaimed, { type: "progress", line: "no submission" });
    time.set(time.start + 20 * DAY);
    const recent = clientOperation("preflight");

    assert.deepEqual(log.forgetHistory(new Date(time.start + LEDGER_HISTORY_MS + DAY), new Set([followed])), { events: 2, operations: 1 });
    const count = (id: string) => log.events({ operationId: id }).length;
    assert.equal(count(preflight), 0, "past the window it goes whole");
    assert.equal(count(followed), 2, "one the caller names stays");
    assert.equal(count(recent), 2, "one inside the window stays");
    assert.equal(count(unclaimed), 1);
  } finally { log.close(); }
});

const watchdog = fileURLToPath(new URL("../../scripts/release-watchdog-probe.ts", import.meta.url));

/**
 * A ledger file holding one repository's releases, deploys, audits and batch checks, appended a minute apart on `time`,
 * and what the readers of that history answer: the release watchdog reads the file itself, in Bun, as it does live.
 */
function releaseHistory(time: ReturnType<typeof clock>) {
  const home = mkdtempSync(join(tmpdir(), "slipjay-ledger-anchors-"));
  const path = join(home, "operations.sqlite");
  const log = openOperationLog(path, {}, { classify: classifyEvent });
  const repo = "owner/repo";
  let now = time.start;
  const operation = (submitted: OperationEvent, ...after: OperationEvent[]) => {
    time.set(now += 60_000);
    const id = newOperationId();
    for (const event of [submitted, ...after]) log.append(id, event);
    return id;
  };
  const record = (environment: string, commitId: string, activated?: boolean) =>
    ({ environment, commitId, previous: null, changes: [], projects: [{ name: "app", ok: true, ...activated === undefined ? {} : { activated } }] });
  const failed: OperationEvent = { type: "failed", stage: "verifying", reason: "red" };
  const ended = {
    failed, released: { type: "released", result: { ok: true, status: "released" } as never } as OperationEvent,
    cancelled: { type: "cancelled", reason: "stopped" } as OperationEvent,
    inconclusive: { ...failed, inconclusive: true } as OperationEvent,
    deployed: (environment: string, commitId: string): OperationEvent => ({ type: "deployed", record: record(environment, commitId) }),
    /** A promotion that deployed but did not serve: production stays on what it served before. */
    deployedUnserved: (environment: string, commitId: string): OperationEvent => ({ type: "deployed", record: record(environment, commitId, false) }),
    /** A deploy that failed after it activated a project, so its environment serves its commit. */
    servedThenFailed: (environment: string, commitId: string): OperationEvent => ({ ...failed, deployment: record(environment, commitId, true) }),
  };
  const release = (commitId: string, end: OperationEvent) => operation({ type: "submitted", kind: "release", repo, commitId, migrationsReady: true, submittedBy: "owner" }, end);
  const deploy = (environment: string, commitId: string, end: OperationEvent = ended.deployed(environment, commitId)) =>
    operation({ type: "submitted", kind: "deploy", repo, environment, commitId, submittedBy: "owner" }, end);
  const audit = (commitId: string, end: OperationEvent = { type: "audited", commit: commitId, commands: ["test"], passed: ["test"], skipped: [], reused: [] }, ...after: OperationEvent[]) =>
    operation({ type: "submitted", kind: "audit", repo, commitId, slot: "nightly", submittedBy: "runner:audit" }, end, ...after);
  const verification = (commitId: string, end: OperationEvent = { type: "verified", base: "base", candidate: commitId, checks: [] }) =>
    operation({ type: "submitted", kind: "verification", repo, commitId, submittedBy: "runner:staging" }, end);
  const check = (commitId: string, outcome: "green" | "red" | "stopped", end: OperationEvent = { type: "verified", base: "base", candidate: commitId, checks: [] }, shorterCandidate?: string) =>
    operation({ type: "submitted", kind: "verification", repo, commitId, submittedBy: "runner:batch" },
      { type: "batch_started", base: "base", head: commitId, machine: "host", scheduled: true, landings: [] },
      { type: "batch_outcome", outcome, base: "base", head: commitId, machine: "host", ...shorterCandidate ? { shorterCandidate } : {} }, end);
  const alerts = (at: Date): string[] => {
    const run = spawnSync("bun", ["-e", `import { runReleaseWatchdog } from ${JSON.stringify(watchdog)};
      await runReleaseWatchdog({ db: ${JSON.stringify(path)}, repo: ${JSON.stringify(repo)}, dryRun: true, runnerActive: true, nowMs: ${at.getTime()},
        webhookFile: ${JSON.stringify(join(home, "webhook"))}, cooldownFile: ${JSON.stringify(join(home, "cooldown.json"))} });`],
    { encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home } });
    assert.equal(run.status, 0, run.stderr);
    const line = run.stdout.split("\n").find((entry) => entry.startsWith("DRY_RUN_ALERT "));
    return (JSON.parse(line?.slice(line.indexOf("{")) ?? "{\"alerts\":[]}") as { alerts: { key: string }[] }).alerts.map((alert) => alert.key).sort();
  };
  const audits = (at: Date) => {
    const summary = auditSummary({ audits: log.audits(repo), landings: log.landings(repo) }, at);
    return { summary, refusal: promotionRefusal(summary) };
  };
  /** A landing that published `commitId` on `base`. */
  const landing = (commitId: string, base: string) => operation({ type: "submitted", repo, changeId: commitId.padEnd(32, "0"), commitId, bookmark: candidateBookmark(commitId.padEnd(32, "0")), submittedBy: "author" },
    { type: "landed", base, commitId, branch: "main", remote: "origin" });
  return { log, repo, ended, release, deploy, audit, verification, check, landing, alerts, audits,
    /** A year and a day past everything appended so far. */
    pastHorizon: () => new Date(now + LEDGER_FACT_MS + DAY),
    later: (ms: number) => { time.set(now += ms); },
    [Symbol.dispose]: () => { log.close(); rmSync(home, { recursive: true, force: true }); } };
}

test("past the horizon each repository's newest release, deploy, audit and batch check stay, so what reads them still sees them", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, release, deploy, audit, check } = history;
  // An older staging deploy and check stay for promotion: a staging-green candidate, and one of its three newest finished checks.
  const older = [release("release-1", ended.released), deploy("production", "production-1"), audit("audit-1")];
  deploy("staging", "staging-1");
  const olderCheck = check("check-1", "green");
  const lastReleased = release("release-2", ended.released), failedRelease = release("release-3", ended.failed);
  const served = deploy("production", "production-2"), failedProduction = deploy("production", "production-3", ended.failed);
  const lastStaging = deploy("staging", "staging-2");
  const lastGreenAudit = audit("audit-2"), failedAudit = audit("audit-3", ended.failed);
  const greenCheck = check("check-2", "green"), redCheck = check("check-3", "red", ended.failed);

  const later = history.pastHorizon();
  const before = { alerts: history.alerts(later), audits: history.audits(later), promotion: promotionState(log, repo, []) };
  assert.deepEqual(before.promotion.stagingGreenCommits, ["staging-2", "staging-1"]);
  log.forgetHistory(later);
  assert.deepEqual(promotionState(log, repo, []), before.promotion);
  for (const id of older) assert.equal(log.operation(id), null, "an older one of each goes");
  const ids = (operations: readonly { id: string }[]) => operations.map((entry) => entry.id);
  assert.deepEqual(ids(log.releases(repo)), [failedRelease, lastReleased], "the newest release to fail and to ship stay");
  assert.deepEqual(ids(log.deployments(repo, "production")), [failedProduction, served], "as do the deploy production serves and the one that failed after it");
  assert.deepEqual(ids(log.verifications(repo)), [redCheck, greenCheck, olderCheck]);
  const snapshot = log.snapshot("runner", later);
  assert.deepEqual(ids(snapshot.lastStagingDeploys), [lastStaging]);
  assert.deepEqual(ids(snapshot.recentReleases), [failedRelease, lastReleased]);
  assert.deepEqual(history.audits(later), before.audits);
  assert.equal(history.audits(later).summary.lastGreen?.operationId, lastGreenAudit);
  assert.deepEqual(history.audits(later).summary.openFailure?.audits, [failedAudit]);
  assert.deepEqual(history.alerts(later), before.alerts);
  assert.deepEqual(before.alerts, [`production_deploy_failed:${failedProduction}`, "red_batch_stalled", `release_failed:${failedRelease}`].sort());
});

test("past the horizon an unexplained audit failure still refuses promotion, however many inconclusive audits follow it", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, ended, audit } = history;
  const old = audit("audit-0");
  audit("audit-1");
  audit("audit-2", ended.failed);
  audit("audit-3", ended.inconclusive);
  audit("audit-4", ended.inconclusive);
  const later = history.pastHorizon();
  const before = history.audits(later);
  assert.ok(before.refusal);
  log.forgetHistory(later);
  assert.equal(log.operation(old), null, "an audit before the newest green one goes");
  assert.deepEqual(history.audits(later), before);
});

test("past the horizon a cause recorded on an earlier night of an open audit failure still explains it", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, ended, audit } = history;
  const old = audit("audit-0");
  audit("audit-1");
  audit("audit-2", ended.failed, { type: "audit_cause", cause: { kind: "flake" }, by: "owner" });
  audit("audit-3", ended.failed);
  const later = history.pastHorizon();
  const before = history.audits(later);
  assert.equal(before.refusal, null);
  log.forgetHistory(later);
  assert.equal(log.operation(old), null);
  assert.deepEqual(history.audits(later), before);
});

test("past the horizon an environment still serves the commit a failed deploy activated, though newer ones served nothing", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, deploy } = history;
  const old = deploy("production", "production-0");
  deploy("production", "production-1", ended.servedThenFailed("production", "production-1"));
  deploy("production", "production-2", ended.deployedUnserved("production", "production-2"));
  deploy("production", "production-3", ended.failed);
  const later = history.pastHorizon();
  const before = { served: servedCommit(log.deployments(repo, "production")), alerts: history.alerts(later) };
  assert.equal(before.served, "production-1");
  log.forgetHistory(later);
  assert.equal(log.operation(old), null);
  assert.deepEqual({ served: servedCommit(log.deployments(repo, "production")), alerts: history.alerts(later) }, before);
});

test("past the horizon a stopped check and a later verification do not turn the watchdog's green batch red", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, ended, check, verification } = history;
  const old = check("check-0", "red", ended.failed);
  check("check-1", "green");
  check("check-2", "stopped", ended.cancelled);
  verification("staging-commit");
  verification("staging-commit-2");
  verification("staging-commit-3");
  const later = history.pastHorizon();
  const before = history.alerts(later);
  assert.deepEqual(before, []);
  log.forgetHistory(later);
  assert.equal(log.operation(old), null);
  assert.deepEqual(history.alerts(later), before);
});

test("past the horizon a green check of a red head's shorter candidate, or a cancelled one, does not clear the red", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, ended, check } = history;
  const old = check("check-0", "green");
  // Promotion keeps the newest finished checks of other commits than the newest: these, not the oldest.
  check("check-1a", "green");
  check("check-1", "green");
  check("check-2", "red", ended.failed, "shorter-commit");
  // Green on the commit before the red head's culprit says nothing about the head; nor does a check that was cancelled.
  check("shorter-commit", "green");
  check("check-3", "green", ended.cancelled);
  const later = history.pastHorizon();
  const before = history.alerts(later);
  assert.deepEqual(before, ["red_batch_stalled"]);
  log.forgetHistory(later);
  assert.equal(log.operation(old), null);
  assert.deepEqual(history.alerts(later), before);
});

test("a red batch streak that began past the horizon still alerts from when it began", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, ended, check } = history;
  const old = check("check-0", "green");
  check("check-1", "green");
  check("check-2", "red", ended.failed);
  // The streak goes on: its newest checks are minutes old, too recent to alert on their own.
  history.later(LEDGER_FACT_MS + 2 * DAY);
  check("check-3", "red", ended.failed);
  check("check-4", "red", ended.failed);
  const now = new Date(Date.now() + 60_000);
  const before = history.alerts(now);
  assert.deepEqual(before, ["red_batch_stalled"]);
  log.forgetHistory(now);
  assert.equal(log.operation(old), null);
  assert.deepEqual(history.alerts(now), before);
});

test("past the horizon the runner keeps the newest machine place and boat readiness state", () => {
  const log = openLog();
  try {
    log.append(RUNNER_CONTROL_ID, { type: "machine_place", name: "box", state: "down", reason: "unreachable" });
    log.append(RUNNER_CONTROL_ID, { type: "machine_place", name: "box", state: "up", reason: "recovered" });
    log.append(RUNNER_CONTROL_ID, { type: "machine_place", name: "other", state: "down", reason: "unreachable" });
    log.append(RUNNER_CONTROL_ID, { type: "boat_readiness", state: "ready", reason: "ok" });
    log.append(RUNNER_CONTROL_ID, { type: "boat_readiness", state: "blocked", reason: "no starting image" });
    log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + DAY));
    assert.deepEqual(log.events({ operationId: RUNNER_CONTROL_ID }).map(({ event }) => event.type === "machine_place" ? [event.name, event.state]
      : event.type === "boat_readiness" ? ["boat", event.state] : [event.type]), [["box", "up"], ["other", "down"], ["boat", "blocked"]]);
  } finally { log.close(); }
});

test("the queue reads boat circuits back from the runner's own record at start, not the whole ledger", () => {
  const log = openLog();
  const home = mkdtempSync(join(tmpdir(), "slipjay-queue-start-"));
  const unscoped: unknown[] = [];
  // A read that names no operation would parse every event the ledger keeps.
  const watched: OperationLog = { ...log, events: (options) => { if (options?.operationId === undefined) unscoped.push(options); return log.events(options); } };
  const queue = (() => {
    const id = newOperationId();
    log.append(id, submission("x".repeat(32), "unrelated-commit"));
    log.append(RUNNER_CONTROL_ID, { type: "boat_circuit", repo: "owner/gone", state: "open", reason: "could not reach the Boat API" });
    return createRunnerQueue({ log: watched, executor: directExecutor("test"), home, config: { repos: {} } });
  })();
  try {
    assert.deepEqual(log.events({ operationId: RUNNER_CONTROL_ID }).flatMap(({ event }) => event.type === "boat_circuit" ? [[event.repo, event.state, event.reason]] : []),
      [["owner/gone", "open", "could not reach the Boat API"], ["owner/gone", "closed", "Repository no longer verifies on boat"]], "the open circuit was read back, and closed as no longer boat's");
    assert.deepEqual(unscoped, []);
  } finally {
    queue.close();
    log.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("forgetting the newest events moves no metrics cursor back, so one a client holds stays valid", async () => {
  using time = clock();
  const log = openLog();
  try {
    const landing = newOperationId();
    log.append(landing, submission("y".repeat(32), "landed-commit"));
    log.append(landing, { type: "landed", base: "old", commitId: "landed-commit", branch: "main", remote: "origin" });
    // The newest events belong to a client's own operation, which the window takes whole.
    const preflight = newOperationId();
    log.append(preflight, { type: "client_operation", repo: "owner/repo", workspace: "ws", machine: "laptop" });
    const cursor = log.latestSeq();
    log.forgetHistory(new Date(time.start + LEDGER_HISTORY_MS + DAY));
    assert.deepEqual(log.events({ operationId: preflight }), []);
    assert.equal(log.latestSeq(), cursor);
    const handler = createRunnerHandler({ log, token: "secret", runnerName: "r", readLog: async () => null, onSubmitted() {}, kill: () => ({ status: "idle" }), subscribe: log.subscribe });
    const response = await handler(new Request(`http://localhost/v1/metrics/events?since=${cursor}`, { headers: { authorization: "Bearer secret" } }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { events: [], nextSeq: cursor, hasMore: false });
  } finally { log.close(); }
});

test("a pass that trims an operation and then forgets it counts it once", () => {
  const log = openLog();
  try {
    const id = newOperationId();
    log.append(id, submission("z".repeat(32), "failed-commit"));
    log.append(id, { type: "run_started", runId: "run-1", command: "bun run check", host: "localhost" });
    log.append(id, { type: "failed", stage: "verifying", reason: "gate failed" });
    assert.deepEqual(log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + DAY)), { events: 5, operations: 1 });
  } finally { log.close(); }
});

test("past the horizon a promotion still reads its three newest finished checks and the newest ordinary check to pass and to fail", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, verification, check } = history;
  const old = verification("ordinary-0");
  verification("ordinary-pass");
  verification("ordinary-fail", ended.failed);
  check("check-1", "green");
  check("check-2", "green");
  check("check-3", "green");
  const named = ["ordinary-pass", "ordinary-fail"];
  const later = history.pastHorizon();
  const before = { newest: promotionState(log, repo, []), named: promotionState(log, repo, named) };
  assert.deepEqual(before.newest.verifications.map((entry) => entry.commitId), ["check-3", "check-2", "check-1"]);
  assert.deepEqual(before.named.verifications.map((entry) => entry.commitId), ["check-3", "check-2", "check-1", "ordinary-fail", "ordinary-pass"]);
  log.forgetHistory(later);
  assert.equal(log.operation(old), null, "an ordinary check older than both goes");
  assert.deepEqual({ newest: promotionState(log, repo, []), named: promotionState(log, repo, named) }, before);
});

test("past the horizon an older staging-green commit stays a promotion candidate, with its pre-verification, while nothing has shipped", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, deploy, verification } = history;
  deploy("staging", "commit-a");
  verification("commit-a");
  deploy("staging", "commit-b");
  // More green commits than a promotion lists by default, so only the candidate rule keeps the oldest.
  for (let index = 1; index <= 20; index++) deploy("staging", `commit-c${index}`);
  const later = history.pastHorizon();
  const before = promotionState(log, repo, ["commit-a"]);
  assert.deepEqual(before.stagingGreenCommits.slice(-2), ["commit-b", "commit-a"]);
  assert.deepEqual(before.verifications.map((entry) => entry.commitId), ["commit-a"]);
  log.forgetHistory(later);
  assert.deepEqual(promotionState(log, repo, ["commit-a"]), before);
});

test.each([
  ["staging deployed the shipped commit", true],
  ["the shipped commit skipped staging", false],
])("past the horizon a staging-green commit newer than the shipped one stays a candidate, and one behind it past the newest 20 goes (%s)", (_, staged) => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, deploy, release, verification, landing } = history;
  const commits = ["commit-behind", "commit-shipped", "commit-a", "commit-b", ...Array.from({ length: 20 }, (_, index) => `commit-c${index + 1}`)];
  commits.forEach((commit, index) => landing(commit, commits[index - 1] ?? "root"));
  const behind = deploy("staging", "commit-behind");
  // A green commit the recorded landings do not place: nothing proves it behind the shipped one.
  const unplaced = deploy("staging", "commit-elsewhere");
  if (staged) deploy("staging", "commit-shipped");
  release("commit-shipped", ended.released);
  deploy("staging", "commit-a");
  verification("commit-a");
  deploy("staging", "commit-b");
  for (const commit of commits.slice(4)) deploy("staging", commit);
  const later = history.pastHorizon();
  const before = promotionState(log, repo, ["commit-a"]);
  assert.deepEqual(before.stagingGreenCommits.slice(-2), ["commit-b", "commit-a"]);
  log.forgetHistory(later);
  assert.deepEqual(promotionState(log, repo, ["commit-a"]), before);
  assert.equal(log.operation(behind), null, "a green commit behind the shipped one, outside the newest 20, goes");
  assert.notEqual(log.operation(unplaced), null);
});

test("past the horizon a staging-green commit ahead of the shipped one stays a candidate, though staging deployed the shipped one after it", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, deploy, release, verification, landing } = history;
  const descendants = Array.from({ length: 21 }, (_, index) => `commit-d${index + 1}`);
  const commits = ["commit-behind", "commit-behind-recently", "commit-shipped", ...descendants];
  commits.forEach((commit, index) => landing(commit, commits[index - 1] ?? "root"));
  const behind = deploy("staging", "commit-behind");
  for (const commit of descendants) {
    deploy("staging", commit);
    if (commit === "commit-d1") verification(commit);
  }
  // Staging deploys ancestors last, and the newest ships: every descendant is still ahead of the release.
  deploy("staging", "commit-behind-recently");
  deploy("staging", "commit-shipped");
  release("commit-shipped", ended.released);
  const later = history.pastHorizon();
  const before = { named: promotionState(log, repo, ["commit-d1"]), newest: promotionState(log, repo, []) };
  assert.equal(before.named.stagingGreenCommits.at(-1), "commit-d1");
  assert.deepEqual(before.named.verifications.map((entry) => entry.commitId), ["commit-d1"]);
  assert.equal(before.newest.stagingGreenCommits[1], "commit-behind-recently", "behind the release, yet one of the newest 20 a promotion lists");
  log.forgetHistory(later);
  assert.deepEqual({ named: promotionState(log, repo, ["commit-d1"]), newest: promotionState(log, repo, []) }, before);
  assert.equal(log.operation(behind), null, "the ancestor behind the shipped commit, outside the newest 20, goes");
});

test("past the horizon a deploy still rolls each project back to the URL it last served, though a newer deploy served only another", () => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, deploy } = history;
  const served = (commitId: string, ...projects: DeployProjectOutcome[]): OperationEvent =>
    ({ type: "deployed", record: { environment: "production", commitId, previous: null, changes: [], projects } });
  const project = (name: string, url: string): DeployProjectOutcome => ({ name, ok: true, url });
  const old = deploy("production", "commit-0", served("commit-0", project("backend", "https://backend-0"), project("frontend", "https://frontend-0")));
  deploy("production", "commit-a", served("commit-a", project("backend", "https://backend-a"), project("frontend", "https://frontend-a")));
  deploy("production", "commit-b", served("commit-b", project("frontend", "https://frontend-b")));
  // What a deploy reads as each project's restore target (`previousUrls` in the deploy lane).
  const previousUrls = () => Object.fromEntries(["backend", "frontend"].flatMap((name) => {
    const url = log.deployments(repo, "production").flatMap((entry) => recordOf(entry)?.projects ?? [])
      .find((entry) => entry.name === name && servedDeploy(entry))?.url;
    return url ? [[name, url]] : [];
  }));
  const later = history.pastHorizon();
  const before = { urls: previousUrls(), served: servedCommit(log.deployments(repo, "production")) };
  assert.deepEqual(before, { urls: { backend: "https://backend-a", frontend: "https://frontend-b" }, served: "commit-b" });
  log.forgetHistory(later);
  assert.equal(log.operation(old), null);
  assert.deepEqual({ urls: previousUrls(), served: servedCommit(log.deployments(repo, "production")) }, before);
});

test.each([
  ["a green audit its landing's commit names", "landing-0"],
  ["a green audit of a branch head", "main"],
])("past the horizon an open audit failure keeps every suspect, and once an audit is green again the old landings go (%s)", (_, auditedAs) => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, audit, landing } = history;
  const green = (commit: string): OperationEvent => ({ type: "audited", commit, commands: ["test"], passed: ["test"], skipped: [], reused: [] });
  const greenLanding = landing("landing-0", "root");
  audit(auditedAs, green("landing-0"));
  const suspects = [landing("landing-1", "landing-0"), landing("landing-2", "landing-1")];
  audit("main", ended.failed, { type: "audit_head", commit: "landing-2" });
  const later = history.pastHorizon();
  const before = history.audits(later);
  assert.deepEqual(before.summary.openFailure?.suspects, ["landing-1", "landing-2"]);
  log.forgetHistory(later);
  assert.deepEqual(history.audits(later), before);
  for (const id of suspects) assert.notEqual(log.operation(id), null);
  // Only the green audit's own commit keeps the landing it audited: the suspects' ancestry stops short of it.
  assert.equal(log.operation(greenLanding) === null, auditedAs === "main");

  audit("main", green("landing-2"));
  const greenAgain = history.pastHorizon();
  log.forgetHistory(greenAgain);
  assert.equal(history.audits(greenAgain).summary.openFailure, null);
  assert.deepEqual(log.landings(repo).map((entry) => entry.commitId), ["landing-2"], "the landings before the green head go");
});

test("a pass that forgets only the runner's own control events counts the runner's record as the operation it changed", () => {
  const log = openLog();
  try {
    log.append(RUNNER_CONTROL_ID, { type: "integration_recovered", repo: "owner/repo", commitId: "n".repeat(40) });
    log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    const recorded = log.events({ operationId: RUNNER_CONTROL_ID }).length;
    assert.deepEqual(log.forgetHistory(new Date(Date.now() + LEDGER_FACT_MS + DAY)), { events: recorded - 1, operations: 1 });
    assert.deepEqual(log.events({ operationId: RUNNER_CONTROL_ID }).map((row) => row.event.type), ["paused"]);
  } finally { log.close(); }
});

test.each([
  ["the named commit was checked once", ["commit-1", "commit-2", "commit-3", "commit-named"]],
  ["the named commit holds the newest checks", ["commit-1", "commit-2", "commit-3", "commit-named", "commit-named", "commit-named"]],
])("past the horizon a promotion naming its newest checked commit still reads the three newest checks of others (%s)", (_, checked) => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, verification } = history;
  const old = verification("commit-0");
  checked.forEach((commit, index) => verification(commit, index % 2 ? ended.failed : undefined));
  const later = history.pastHorizon();
  const before = promotionState(log, repo, ["commit-named"]);
  assert.deepEqual(before.verifications.map((entry) => entry.commitId), [...checked].reverse());
  log.forgetHistory(later);
  assert.equal(log.operation(old), null, "a check older than those goes");
  assert.deepEqual(promotionState(log, repo, ["commit-named"]), before);
});

test.each([
  ["green on a direct descendant of the shared ancestor", ["green"], false],
  ["green two landings above the shared ancestor", ["green", "green-1"], false],
  ["a shared ancestor another kept operation names", ["green", "green-1"], true],
])("past the horizon an audit failing on another line than the green one blames only its own landings (%s)", (_, greenLine, ancestorDeployed) => {
  using time = clock();
  using history = releaseHistory(time);
  const { log, repo, ended, audit, landing, deploy } = history;
  const green = (commit: string): OperationEvent => ({ type: "audited", commit, commands: ["test"], passed: ["test"], skipped: [], reused: [] });
  landing("ancestor", "root");
  if (ancestorDeployed) deploy("staging", "ancestor");
  // The green line, oldest first, from the shared ancestor; the failing line branches off that ancestor too.
  const greenLandings = [...greenLine].reverse().map((commit, index, line) => landing(commit, line[index - 1] ?? "ancestor"));
  audit("main", green("green"));
  landing("failing", "ancestor");
  audit("main", ended.failed, { type: "audit_head", commit: "failing" });
  const later = history.pastHorizon();
  const before = history.audits(later);
  assert.deepEqual(before.summary.openFailure?.suspects, ["failing"]);
  log.forgetHistory(later);
  assert.deepEqual(history.audits(later), before);
  assert.equal(log.landings(repo).some((entry) => entry.commitId === "ancestor"), ancestorDeployed);

  audit("main", green("failing"));
  const greenAgain = history.pastHorizon();
  log.forgetHistory(greenAgain);
  assert.equal(history.audits(greenAgain).summary.openFailure, null);
  for (const id of greenLandings) assert.equal(log.operation(id), null, "once the failure closes, the old green line goes");
});

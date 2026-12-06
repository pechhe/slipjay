import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { admissionLane, admits, awaitingReplacement, recoveryKey, RECEIPT_KEY_EVENT_TYPES, RECEIPT_SETTLEMENT_EVENT_TYPES, repositoryKey, RUNNER_CONTROL_ID, RUNNER_DEFAULT_WORKERS, RUNNER_DEFAULT_DEPLOY_WORKERS, servedDeploy, TERMINAL_EVENT_TYPES } from "./runner-contract.ts";
import { PROMOTION_FINISHED_VERIFICATIONS, PROMOTION_GREEN_COMMITS } from "./runner-promotion.ts";
import type { AuditOperation, DeployOperation, HeldIntegrationState, LandingOperation, Operation, OperationEvent, OperationLog, OperationLogProjections, PublishedLanding, ReleaseOperation, ResetOperation, RunRecord, StoredEvent, VerificationOperation, WatchOperation, WatchRepository } from "./runner-types.ts";

export function newOperationId(): string {
  return `op_${Date.now().toString(36).padStart(10, "0")}_${randomBytes(12).toString("hex")}`;
}

type EventRow = { seq: number; operation_id: string; at: string; data: string };

/** How long a repository's short-landing class stands before the sliding budget window is read again. */
const SHORT_CLASS_REFRESH_MS = 600_000;

/** What the queue admits by, so a queued operation names what it really waits for: `runnerLogOptions` derives it from the runner config. */
export type OperationLogOptions = {
  workers?: number; deployWorkers?: number; separateDeploys?: boolean; lane?: (repo: string) => string; depth?: (repo: string) => 1 | 2;
  /** The verify-stage p90 at or below which a repository's landings are short; absent, there is no short place. */
  shortLandingP90Ms?: number;
};

/**
 * How long the live ledger keeps all of a closed operation's events before only its lasting facts remain:
 * longer than the evidence windows, so nothing those windows still explain is forgotten first.
 */
export const LEDGER_HISTORY_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * How long the lasting facts themselves stay: a year, past every window in which something reads them (evidence,
 * repair claims, a resubmission, an audit, a landing an operation is reconciled against). Without this the ledger would
 * keep every fact it ever recorded, so each pass over them, and the ledger itself, would grow with the runner's age.
 */
export const LEDGER_FACT_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * The events a read across operations needs however old their operation is: what identifies it, what it
 * concluded and published, the holds, published commits and settlements another landing is reconciled
 * against, gate verdicts, audits, repair claims, delivery to Build, a submission's dedupe key, and the
 * evidence expiry a later pass reads. Everything else an operation recorded — its runs, stages, test
 * reports, progress and client traffic — explains what happened, and nothing reads it once the window ends.
 * `source_retained` is not here: it names files, and a pass drops it once its attempt is recorded expired,
 * so a scan for retained evidence stays bounded by the window instead of growing with every submission ever.
 */
const LASTING_EVENTS: ReadonlySet<OperationEvent["type"]> = new Set<OperationEvent["type"]>([
  ...TERMINAL_EVENT_TYPES, "repository_policy", "landing_title", "submitted", "identity", "classified", "integrated", "publication_intent", "held",
  "integration_held", "integration_recovered", "integration_released", "boat_circuit", "machine_place", "boat_readiness", "verification_passed", "verification_skipped",
  "attempt_prepared", "attempt_invalidated", "audit_head", "audit_cause", "repair_claimed", "repair_released",
  "provenance", "build_admitted", "build_receipt", "evidence_expired", "submission_request",
  "batch_started", "batch_run", "batch_outcome", "batch_routed", "batch_unrouted"]);

/** The read of a metrics window (see `events`); exported so a test can prove its plan. */
export const metricsWindowSql = (repo: boolean): string => `SELECT seq, operation_id, at, data FROM events
  WHERE operation_id IN (
    SELECT operation_id FROM events WHERE type = 'submitted' AND at >= ?${repo ? " AND lower(json_extract(data, '$.repo')) = ?" : ""}
    UNION SELECT '${RUNNER_CONTROL_ID}'
    UNION SELECT operation_id FROM events WHERE type = 'client_operation' AND at >= ?${repo ? " AND lower(json_extract(data, '$.repo')) = ?" : ""}
    UNION SELECT operation_id FROM events WHERE type = 'client' AND at >= ?)
  AND seq > ? ORDER BY seq LIMIT ?`;

/** One ended release, deploy, audit or verification: its submission and terminal event, its newest batch outcome if it ran one, and the head an audit resolved. */
type EndingRow = { operation_id: string; repo: string; kind: string; environment: string | null; commit_id: string | null; submitted: number; seq: number;
  ending: string; batch: string | null; head: string | null };
/** One published landing: the commit it published and the base it published it on. */
type LandingRow = { operation_id: string; repo: string; commit_id: string; base: string };

/**
 * The ended operations that say what a repository's releases, deploys to each environment, audits and checks stand at
 * now, however old, so each reader answers as it did before a pass. Each history is kept from the newest operation that
 * settled it on: promotion and the release watchdog walk back to the newest release that shipped; `servedCommit`, the
 * staging green and the watchdog to the newest deploy that served and the newest that deployed; `auditSummary` to the
 * newest audit that ran green in full; the watchdog's batch health to the newest green check no red check named as its
 * shorter candidate, which resets what came before it. A history nothing has settled yet is kept whole, as its readers
 * walk it all. Beyond those, what a reader looks further back for:
 * - a promotion state's newest finished verifications, for a lookup naming the commit of one of them the newest finished
 *   ones of other commits, and the newest ordinary check to pass and to fail;
 * - the staging-green commits a promotion may still choose: every green staging deploy the recorded landings do not
 *   prove behind the newest shipped commit (all of them when nothing shipped), and the newest deploy of each of the
 *   newest `PROMOTION_GREEN_COMMITS` green commits;
 * - for each project an environment's deploys served, the newest deploy that served it and the newest that served it at a
 *   URL, which a deploy restores to when it rolls back;
 * - while an audit failure is open, the landings `auditSummary` names as its suspects, those on each failing head's
 *   recorded ancestry down to where it meets the last green audit's, and the green audit's ancestry down to there.
 * Readers list operations newest submitted first, and those rules read them in that order.
 */
function settledHistory(rows: readonly EndingRow[], landingRows: readonly LandingRow[]): Set<string> {
  const ended = rows.map((row) => ({ ...row, ending: JSON.parse(row.ending) as OperationEvent,
    batch: row.batch ? JSON.parse(row.batch) as Extract<OperationEvent, { type: "batch_outcome" }> : undefined }));
  type Ended = (typeof ended)[number];
  const kept = new Set<string>();
  const keep = (entry: Ended | undefined) => { if (entry) kept.add(entry.operation_id); };
  const shorter = new Set(ended.flatMap(({ repo, batch }) => batch?.outcome === "red" && batch.shorterCandidate ? [`${repo}\n${batch.shorterCandidate}`] : []));
  const recordOf = ({ ending }: Ended) => ending.type === "deployed" ? ending.record : ending.type === "failed" ? ending.deployment : undefined;
  // As `auditSummary` reads an audit green: it ran every declared command to a pass, none skipped or reused.
  const greenAudit = ({ ending }: Ended): boolean => ending.type === "audited" && Boolean(ending.commit) && ending.commands.length > 0
    && ending.passed.length === ending.commands.length && !ending.skipped.length && !ending.reused.length;
  // What settles each history; a deploy history has two, and keeps back to the older of the newest of each that happened.
  const settles = (entry: Ended): boolean[] => {
    const { kind, repo, ending, batch } = entry;
    if (kind === "release") return [ending.type === "released"];
    if (kind === "deploy") return [ending.type === "deployed", recordOf(entry)?.projects.some(servedDeploy) === true];
    if (kind === "audit") return [greenAudit(entry)];
    // As the watchdog reads a check green, which reads no check that was superseded or cancelled.
    return [(batch?.outcome === "green" || batch?.outcome === "flaky" && batch.verified === true) && !shorter.has(`${repo}\n${batch.head}`)
      && ending.type !== "superseded" && ending.type !== "cancelled"];
  };
  const histories = new Map<string, { entries: Ended[]; newest: (number | undefined)[] }>();
  // Each repository's operations of each kind (deploys per environment), newest submitted first, as the readers list them.
  const listed = new Map<string, Ended[]>();
  const list = (key: string) => { let entries = listed.get(key); if (!entries) listed.set(key, entries = []); return entries; };
  for (const row of ended) {
    const key = `${row.repo}\n${row.kind}\n${row.kind === "deploy" ? row.environment : ""}`;
    list(key).push(row);
    // Of the verifications, the watchdog walks back only through batch checks.
    if (row.kind === "verification" && !row.batch) continue;
    let history = histories.get(key);
    if (!history) histories.set(key, history = { entries: [], newest: [] });
    history.entries.push(row);
    settles(row).forEach((settling, index) => { if (settling && row.seq > (history.newest[index] ?? -1)) history.newest[index] = row.seq; });
  }
  for (const { entries, newest } of histories.values()) {
    const settledAt = newest.filter((seq) => seq !== undefined);
    const from = settledAt.length ? Math.min(...settledAt) : -1;
    for (const entry of entries) if (entry.seq >= from) keep(entry);
  }
  for (const entries of listed.values()) entries.sort((a, b) => b.submitted - a.submitted);
  const landings = new Map<string, Map<string, LandingRow>>();
  // A commit published once; a reland that found it already published repeats the landing, and the first stands.
  for (const row of landingRows) {
    let published = landings.get(row.repo);
    if (!published) landings.set(row.repo, published = new Map());
    if (!published.has(row.commit_id)) published.set(row.commit_id, row);
  }
  for (const [key, entries] of listed) {
    const [repo = "", kind, environment] = key.split("\n");
    const published = landings.get(repo) ?? new Map<string, LandingRow>();
    if (kind === "verification") {
      // A promotion lists the newest finished checks of commits it does not name: those of the newest, and for a lookup that
      // names one of them, the newest of the others.
      const finished = entries.filter((entry) => entry.ending.type === "verified" || entry.ending.type === "failed");
      const newest = finished.slice(0, PROMOTION_FINISHED_VERIFICATIONS);
      newest.forEach(keep);
      for (const commit of new Set(newest.map((entry) => entry.commit_id)))
        finished.filter((entry) => entry.commit_id !== commit).slice(0, PROMOTION_FINISHED_VERIFICATIONS).forEach(keep);
      for (const type of ["verified", "failed"]) keep(entries.find((entry) => !entry.batch && entry.ending.type === type));
    }
    if (kind === "deploy") {
      // `previousUrls`: per project, the newest deploy that served it, and the newest that served it at a URL.
      const served = new Set<string>(), located = new Set<string>();
      for (const entry of entries) for (const project of recordOf(entry)?.projects ?? []) {
        if (!servedDeploy(project)) continue;
        if (!served.has(project.name)) { served.add(project.name); keep(entry); }
        if (project.url && !located.has(project.name)) { located.add(project.name); keep(entry); }
      }
    }
    if (kind === "deploy" && environment === "staging") {
      // A promotion may choose any green commit not behind the newest shipped one: what the recorded landings do not prove
      // an ancestor of it stays, in whatever order staging deployed them.
      const green = entries.filter((entry) => entry.ending.type === "deployed");
      const shipped = listed.get(`${repo}\nrelease\n`)?.find((entry) => entry.ending.type === "released");
      const behind = new Set<string>();
      for (let commit = shipped?.commit_id ? published.get(shipped.commit_id)?.base : undefined; commit && !behind.has(commit);) {
        behind.add(commit);
        commit = published.get(commit)?.base;
      }
      for (const entry of green) if (!entry.commit_id || !behind.has(entry.commit_id)) keep(entry);
      // And the newest deploy of each of the commits a promotion lists by default, behind or not.
      const commits = new Set<string | null>();
      for (const entry of green) {
        if (commits.has(entry.commit_id)) continue;
        if (commits.size === PROMOTION_GREEN_COMMITS) break;
        commits.add(entry.commit_id);
        keep(entry);
      }
    }
    if (kind === "audit") {
      // The open failure: the failing verdicts after the newest green one, in the order `auditSummary` reads them.
      const verdicts = entries.filter((entry) => entry.ending.type === "audited" || entry.ending.type === "failed" && entry.ending.inconclusive !== true)
        .sort((a, b) => a.seq - b.seq);
      const green = verdicts.findLast(greenAudit);
      // Its suspects are the failing heads' ancestry less the green commit's. Each failing head's ancestry is kept down to
      // where it meets the green one, and the green one's down to the deepest such meeting point, so the difference is the
      // same whether what lies below that point is kept or not.
      const greenChain: LandingRow[] = [];
      const greenIndex = new Map<string, number>();
      for (let commit = green?.ending.type === "audited" ? green.ending.commit : null; commit && !greenIndex.has(commit);) {
        const landing = published.get(commit);
        if (!landing) break;
        greenIndex.set(commit, greenChain.push(landing) - 1);
        commit = landing.base;
      }
      let greenPrefix = 0;
      for (const failing of verdicts.slice(green ? verdicts.indexOf(green) + 1 : 0)) {
        const seen = new Set<string>();
        for (let commit = failing.ending.type === "audited" ? failing.ending.commit : failing.head; commit && !seen.has(commit);) {
          const met = greenIndex.get(commit);
          if (met !== undefined) { greenPrefix = Math.max(greenPrefix, met); break; }
          const landing = published.get(commit);
          if (!landing) break;
          seen.add(commit);
          kept.add(landing.operation_id);
          commit = landing.base;
        }
      }
      for (const landing of greenChain.slice(0, greenPrefix)) kept.add(landing.operation_id);
    }
  }
  return kept;
}

/** Pages one prune hands back, and the free bytes a pre-incremental ledger needs before a VACUUM converts it. */
const RECLAIM_PAGES_PER_PASS = 4096;
const CONVERT_FREE_BYTES = 64 * 1024 * 1024;

/**
 * Open the append-only ledger. `projections` are the interpretations its callers report: classification on
 * append, a landing's outcome, snapshot watch timing, Build's delivery state and short-landing classes. The
 * store imports none of them; a runner composes the ones it reports (see `runner-service`), and a caller that
 * reads only the ledger gets the bare facts.
 */
export function openOperationLog(path: string, { workers = RUNNER_DEFAULT_WORKERS, deployWorkers = RUNNER_DEFAULT_DEPLOY_WORKERS, separateDeploys = true, lane = (repo: string) => repo, depth = () => 1, shortLandingP90Ms }: OperationLogOptions = {}, projections: OperationLogProjections = {}): OperationLog {
  const db = new DatabaseSync(path);
  // Incremental auto-vacuum only takes effect on a database with no tables yet; an existing ledger converts in `pruneHistory`.
  if (Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count) === 0) db.exec("PRAGMA auto_vacuum = INCREMENTAL");
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL");
    // Another writer, such as a second runner or a client's repair, holds the write lock only briefly;
    // wait it out instead of failing an append, which fails the operation it was recording.
    db.exec("PRAGMA busy_timeout = 5000");
    // A checkpoint returns the WAL to the pages still in use, but only truncates it within this limit; without
    // one it stays at its high-water mark forever, which is how a 18 MB ledger carried a 105 MB journal.
    db.exec("PRAGMA journal_size_limit = 16777216");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS events_operation_id ON events(operation_id); CREATE INDEX IF NOT EXISTS events_type ON events(type); CREATE INDEX IF NOT EXISTS events_at ON events(at);
    -- The operations submitted since a time, which a metrics window reads instead of the whole ledger.
    CREATE INDEX IF NOT EXISTS events_type_at ON events(type, at);
    -- One event of one operation, such as the submission a landed event belongs to: keyed by operation alone, each lookup
    -- reads every event of the operation, test reports included, which made a repository's landings 0.3 s (SJ-200). Type
    -- first also answers a scan of one type's operations from the index alone.
    CREATE INDEX IF NOT EXISTS events_type_operation ON events(type, operation_id);
    CREATE UNIQUE INDEX IF NOT EXISTS events_submission_request ON events(json_extract(data, '$.repo'), json_extract(data, '$.requestId')) WHERE type = 'submission_request';
    -- Keyed by the fact each read looks up, not by repository: a repository-first key also matches the landings join's
    -- repository predicate, and SQLite then prefers it to the exact operation id, which is far slower.
    CREATE INDEX IF NOT EXISTS events_change_key ON events(json_extract(data, '$.changeId')) WHERE type = 'submitted';
    CREATE INDEX IF NOT EXISTS events_kind_key ON events(json_extract(data, '$.kind')) WHERE type = 'submitted';
    -- A receipt is settled by the build_receipt naming its key event's sequence; without this, every owed-receipt read
    -- scans an operation's events for one.
    CREATE INDEX IF NOT EXISTS events_receipt_settled ON events(json_extract(data, '$.sequence')) WHERE type = 'build_receipt';
    -- An integration, and the settlement that reconciles it, are matched by commit; without this the match is a scan, and
    -- an integrated event names no repository of its own.
    CREATE INDEX IF NOT EXISTS events_integration ON events(json_extract(data, '$.commitId'))
      WHERE type IN ('integrated', 'integration_held', 'integration_recovered', 'integration_released')`);
  const listeners = new Set<(event: StoredEvent) => void>();
  const insert = db.prepare("INSERT INTO events (operation_id, at, type, data) VALUES (?, ?, ?, ?)");
  // Separate statements: an `OR operation_id = ?` would hide the index and scan the whole ledger per operation.
  const select = db.prepare(`SELECT seq, operation_id, at, data FROM events
    WHERE seq > ? ORDER BY seq LIMIT ?`);
  const selectOperation = db.prepare(`SELECT seq, operation_id, at, data FROM events
    WHERE operation_id = ? AND seq > ? ORDER BY seq LIMIT ?`);
  // The highest sequence ever issued, which forgetting the newest events does not lower: a cursor once valid stays valid.
  const maxSeq = db.prepare(`SELECT MAX(COALESCE((SELECT MAX(seq) FROM events), 0),
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'events'), 0)) AS seq`);
  const latestSeq = () => Number((maxSeq.get() as { seq: number }).seq);
  // A window keeps whole operations: those submitted since `since` (of `repo`), the runner's own control operation, and the
  // clients' operations that began or reported since then, which a projection reads beside them. Every source is an index seek,
  // so the outer read seeks each operation rather than walking the ledger from its first row.
  const windowed = new Map<string, ReturnType<typeof db.prepare>>();
  const windowedSelect = (repo: boolean) => {
    let statement = windowed.get(repo ? "repo" : "all");
    if (!statement) { statement = db.prepare(metricsWindowSql(repo)); windowed.set(repo ? "repo" : "all", statement); }
    return statement;
  };
  const events: OperationLog["events"] = (options = {}) => {
    const after = options.afterSeq ?? 0, limit = options.limit ?? -1;
    const rows = options.operationId === undefined && options.since !== undefined
      ? options.repo === undefined ? windowedSelect(false).all(options.since, options.since, options.since, after, limit) : windowedSelect(true).all(options.since, options.repo.toLowerCase(), options.since, options.repo.toLowerCase(), options.since, after, limit)
      : options.operationId === undefined ? select.all(after, limit) : selectOperation.all(options.operationId, after, limit);
    return (rows as EventRow[]).map((row) => ({
      seq: row.seq, operationId: row.operation_id, at: row.at,
      event: JSON.parse(row.data) as OperationEvent,
    }));
  };
  const terminalTypes = `(${TERMINAL_EVENT_TYPES.map((type) => `'${type}'`).join(",")})`;
  // Projections read only the operations they need: open ones (the queue) or one change's.
  const openIds = db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
    AND operation_id NOT IN (SELECT operation_id FROM events WHERE type IN ${terminalTypes}) ORDER BY seq`);
  const changeIds = db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
    AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.changeId') = ? ORDER BY seq DESC`);
  const deployIds = db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
    AND json_extract(data, '$.kind') = 'deploy' AND json_extract(data, '$.repo') = ?
    AND (? IS NULL OR json_extract(data, '$.environment') = ?) ORDER BY seq DESC`);
  const kindIds = db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
    AND json_extract(data, '$.kind') = ? AND json_extract(data, '$.repo') = ? ORDER BY seq DESC`);
  const kindCommitIds = db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
    AND json_extract(data, '$.kind') = ? AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.commitId') = ? ORDER BY seq DESC`);
  const landed = db.prepare(`SELECT landed.at, landed.data FROM events landed
    JOIN events submitted ON submitted.operation_id = landed.operation_id AND submitted.type = 'submitted'
    WHERE landed.type = 'landed' AND json_extract(submitted.data, '$.repo') = ? ORDER BY landed.seq DESC LIMIT 1`);
  const landings = db.prepare(`SELECT landed.operation_id, landed.at, landed.data, json_extract(submitted.data, '$.changeId') AS change_id FROM events landed
    JOIN events submitted ON submitted.operation_id = landed.operation_id AND submitted.type = 'submitted'
    WHERE landed.type = 'landed' AND json_extract(submitted.data, '$.repo') = ? ORDER BY landed.seq`);
  const typeTip = db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = ?");
  /**
   * `read`, recomputed only when an event of one of `types` was appended since: a read across every operation that only
   * those events change. Each check is one index lookup per type; a forgetting pass drops every cached value.
   */
  const cached: Array<{ clear(): void }> = [];
  function readOnChange<T>(types: readonly string[], read: () => T): () => T {
    let value: { key: string; value: T } | undefined;
    cached.push({ clear: () => { value = undefined; } });
    return () => {
      const key = types.map((type) => (typeTip.get(type) as { seq: number | null }).seq ?? 0).join(",");
      if (value?.key !== key) value = { key, value: read() };
      return value.value;
    };
  }
  const gateCandidateRows = db.prepare("SELECT json_extract(data, '$.candidate') AS candidate FROM events WHERE type = ?");
  const gateCandidateSet = (type: "verification_passed" | "verification_skipped") => new Set((gateCandidateRows.all(type) as { candidate: string }[]).map((row) => row.candidate));
  // Read once per change of either, not once per repository on every snapshot (SJ-200).
  const gateCandidates = readOnChange(["verification_passed", "verification_skipped"], () => ({ passed: gateCandidateSet("verification_passed"), skipped: gateCandidateSet("verification_skipped") }));
  // A repository's landings change only when one lands or a gate verdict is recorded; the watch reads them per repository
  // after every stage event (SJ-200).
  const landingReads = new Map<string, () => PublishedLanding[]>();
  const publishedLandings = (repo: string): PublishedLanding[] => {
    let read = landingReads.get(repo);
    if (!read) landingReads.set(repo, read = readOnChange(["landed", "verification_passed", "verification_skipped"], () => readPublishedLandings(repo)));
    // A copy: a caller may reorder what it is given.
    return [...read()];
  };
  /** The commits a repository's landings published, each with whether the landing checks passed on it, or were skipped for a settings landing. */
  function readPublishedLandings(repo: string): PublishedLanding[] {
    const rows = landings.all(repo) as { operation_id: string; at: string; data: string; change_id: string }[];
    if (!rows.length) return [];
    const { passed, skipped } = gateCandidates();
    return rows.flatMap((row) => {
      const event = JSON.parse(row.data) as OperationEvent;
      if (event.type !== "landed") return [];
      return [{ operationId: row.operation_id, changeId: row.change_id, commitId: event.commitId, base: event.base, at: row.at,
        gate: skipped.has(event.commitId) ? "skipped" as const : passed.has(event.commitId) ? "green" as const : "none" as const }];
    });
  }
  const control = db.prepare(`SELECT seq, operation_id, at, data FROM events
    WHERE operation_id = ? AND type IN ('paused', 'resumed') ORDER BY seq DESC LIMIT 1`);
  function paused(): { by: string; at: string } | null {
    const row = control.get(RUNNER_CONTROL_ID) as EventRow | undefined;
    const event = row ? JSON.parse(row.data) as OperationEvent : undefined;
    return row && event?.type === "paused" ? { by: event.by, at: row.at } : null;
  }
  const boatRows = db.prepare(`SELECT data FROM events WHERE seq IN (SELECT MAX(seq) FROM events WHERE type = 'boat_circuit' GROUP BY json_extract(data, '$.repo'))`);
  const projectIds = (ids: string[]): Operation[] =>
    ids.flatMap((id) => { const operation = project(id, events({ operationId: id }), projections); return operation ? [operation] : []; });
  // Lanes in submission order: each repository lane's landings with its resets, its release
  // lane, and deploys. Queued work names the lane's running operation, or what else holds
  // it: a release publishing in its repository lane, and a release and a reset of one
  // repository, which never overlap. With none, the lane's first queued operation, while
  // every worker is busy, names the operations holding them.
  // Projected once per ledger revision: a read that asks per operation (retention, an outcome) would otherwise
  // re-read every open operation, and the whole ledger under them, once for each of them.
  let projection: { seq: number; open: Operation[] } | undefined;
  function queue(): Operation[] {
    const seq = latestSeq();
    if (projection?.seq === seq) return projection.open;
    const open = projectQueue();
    projection = { seq, open };
    return open;
  }
  function projectQueue(): Operation[] {
    const open = projectIds((openIds.all() as { operation_id: string }[]).map((row) => row.operation_id));
    const held = paused() !== null;
    // Until Build admits it, a Build-bound landing holds no place in any lane.
    for (const operation of open) if (operation.kind === "landing" && operation.admission === "pending" && operation.status === "queued") operation.waitingFor = operation.admissionUnavailable ? `Build admission: ${operation.admissionUnavailable.reason}` : "Build admission";
    // Nor does a candidate Build may yet replace with a newer one.
    const replaced = open.filter((operation) => awaitingReplacement(operation, open));
    for (const operation of replaced) operation.waitingFor = "Build admission of a newer candidate";
    if (open.some((op) => op.kind === "landing" && op.prioritized)) {
      // Reorder landing slots of the same repository, keeping running work ahead of queued landings.
      // A release, reset, audit or
      // recovery fences the whole execution lane, including other repositories sharing it.
      const segments = new Map<string, Map<string, number[]>>();
      const sortSlots = (slots: number[]) => {
        const landings = slots.map((index) => open[index] as LandingOperation);
        if (!landings.some((op) => op.prioritized)) return;
        const bypass = (op: LandingOperation) => Number(held && op.prioritized?.whilePaused === true);
        const seq = (op: LandingOperation) => op.prioritized?.seq ?? Number.MAX_SAFE_INTEGER;
        landings.sort((a, b) => a.status === "running" ? (b.status === "running" ? 0 : -1)
          : b.status === "running" ? 1 : bypass(b) - bypass(a) || seq(a) - seq(b));
        slots.forEach((index, i) => { open[index] = landings[i]!; });
      };
      const flush = (key: string) => {
        for (const slots of segments.get(key)?.values() ?? []) sortSlots(slots);
        segments.delete(key);
      };
      for (const [index, op] of open.entries()) {
        const key = lane(op.repo);
        if (op.kind !== "landing") {
          if (op.kind !== "deploy" && op.kind !== "verification") flush(key);
        } else if (op.admission !== "pending" && !replaced.includes(op)) {
          const repositories = segments.get(key) ?? new Map<string, number[]>();
          segments.set(key, repositories);
          const slots = repositories.get(op.repo) ?? [];
          repositories.set(op.repo, slots);
          slots.push(index);
        }
      }
      for (const key of segments.keys()) flush(key);
    }
    const serial = open.filter((operation) => operation.kind !== "deploy" && !(operation.kind === "landing" && operation.admission === "pending") && !replaced.includes(operation));
    const deploys = open.filter((operation) => operation.kind === "deploy");
    const runningDeploys = deploys.filter((operation) => operation.status === "running");
    const runningAudits = serial.filter((operation) => operation.kind === "audit" && operation.status === "running");
    const busy = (separateDeploys ? serial : open).filter((operation) => operation.status === "running");
    const admittedTo = (operation: Operation) => admissionLane(lane(operation.repo), operation.repo, operation.kind);
    const holding = (first: Operation | undefined) => first && first.kind !== "deploy" ? busy.find((operation) => lane(operation.repo) === lane(first.repo) && (
      first.kind === "release" || first.kind === "verification" ? operation.kind === "reset"
        : (operation.kind === "release" || operation.kind === "verification") && (first.kind === "reset" || operation.stage === "publishing" || operation.stage === "finalizing"))) : undefined;
    const lanes = [...new Set(serial.map(admittedTo))].map((key) => serial.filter((operation) => admittedTo(operation) === key));
    const shortPlace = shortLandingP90Ms !== undefined;
    const places = busy.map((operation) => ({ short: Boolean(operation.shortLanding) }));
    /** The queued operations the rule finds no place for. */
    const placeless = new Set<Operation>();
    // The places that keep `operation` from starting, by the queue's rule; none when it has one.
    const capacity = (operation: Operation, successor: boolean): string | undefined => {
      const short = shortPlace && operation.kind === "landing" && !successor && shortRepository(operation.repo);
      if (admits(short, places, workers, shortPlace)) return undefined;
      const long = busy.filter((entry) => !entry.shortLanding);
      return !short && long.length >= workers ? `a worker (${long.map(label).join(", ")})` : `every place (${busy.map(label).join(", ")})`;
    };
    for (const operation of deploys) {
      operation.position = deploys.indexOf(operation) + 1;
      if (operation.status !== "queued") continue;
      if (held) operation.stage = "paused";
      const same = runningDeploys.find((other) => repositoryKey(other.repo) === repositoryKey(operation.repo));
      // As the queue admits, no deploy starts beside a running audit.
      const blockers = same ? [same] : runningAudits.length ? runningAudits : runningDeploys.length >= deployWorkers ? runningDeploys : !separateDeploys ? busy : [];
      if (blockers.length) operation.waitingFor = blockers.map(label).join(", ");
    }
    for (const entries of lanes) {
      const running = entries.find((operation) => operation.status === "running") ?? holding(entries[0]);
      entries.forEach((operation, index) => {
        operation.position = index + 1;
        if (operation.status !== "queued") return;
        const bypass = operation.kind === "landing" && held && operation.prioritized?.whilePaused;
        if (held && !bypass) operation.stage = "paused";
        // A depth-two landing verifies beside the one landing its repository runs, when a place is free.
        const turn = index === 1 && running !== undefined && entries[0] === running && running.kind === "landing" && operation.kind === "landing" && depth(operation.repo) === 2;
        // As the queue does, an older reset, release or audit of its repository fences a depth-two head and successor.
        const fence = (bypass || turn || index === 0 && operation.kind === "landing" && depth(operation.repo) === 2) ? open.slice(0, open.indexOf(operation)).find((other) => lane(other.repo) === lane(operation.repo)
          && other.kind !== "landing" && other.kind !== "deploy" && other.kind !== "verification") : undefined;
        const successor = turn && !fence;
        if (fence) operation.waitingFor = label(fence);
        else if (running && !successor) operation.waitingFor = label(running);
        else if (operation.kind !== "deploy" && (index === 0 || successor)) {
          const places = capacity(operation, successor);
          if (places) placeless.add(operation);
          operation.waitingFor = places ?? (running ? label(running) : undefined);
        }
      });
    }
    // As the queue admits, an audit that could otherwise start waits for every running deploy, without holding its lane;
    // the queue reads its own admitted deploys, which this ledger shows as running once their first stage is recorded.
    for (const operation of serial) if (operation.kind === "audit" && operation.status === "queued" && operation.waitingFor === undefined && runningDeploys.length)
      operation.waitingFor = runningDeploys.map(label).join(", ");
    // Nothing passes older work of its repository lane that waits for a place, as the queue admits.
    const waitingForPlace = new Map<string, Operation>();
    for (const operation of serial) {
      if (operation.status !== "queued" || operation.kind === "verification") continue;
      const older = waitingForPlace.get(lane(operation.repo));
      if (older && (operation.waitingFor === undefined || placeless.has(operation))) operation.waitingFor = label(older);
      else if (placeless.has(operation)) waitingForPlace.set(lane(operation.repo), operation);
    }
    const boatHolds = new Map<string, string>();
    for (const row of boatRows.all() as { data: string }[]) {
      const event = JSON.parse(row.data) as Extract<OperationEvent, { type: "boat_circuit" }>;
      // A repository with a runner-host gate place still gates there while boat is held (SJ-189).
      if (event.state === "open") boatHolds.set(event.repo, event.hostPlace ? `${event.reason}; a free runner-host gate place still takes a gate` : event.reason);
      else boatHolds.delete(event.repo);
    }
    for (const operation of open) if (operation.kind === "landing" && operation.status === "queued" && boatHolds.has(operation.repo)) {
      operation.stage = "paused";
      operation.waitingFor = `boat: ${boatHolds.get(operation.repo)}`;
    }
    return open;
  }
  function lastLanded(repo: string): { commitId: string; at: string } | null {
    const row = landed.get(repo) as { at: string; data: string } | undefined;
    const event = row ? JSON.parse(row.data) as OperationEvent : undefined;
    return row && event?.type === "landed" ? { commitId: event.commitId, at: row.at } : null;
  }
  const eventsSince = db.prepare("SELECT seq, operation_id, at, data FROM events WHERE at >= ? ORDER BY seq");
  let shortClasses: { at: number; short: Set<string> } | undefined;
  function shortRepository(repo: string): boolean {
    if (shortLandingP90Ms === undefined || !projections.shortRepositories) return false;
    const now = Date.now();
    if (!shortClasses || now - shortClasses.at > SHORT_CLASS_REFRESH_MS) {
      // The window counts landings submitted in it, so no earlier event bears on it.
      const read = (since: Date): StoredEvent[] => (eventsSince.all(since.toISOString()) as EventRow[]).map((row) => ({
        seq: row.seq, operationId: row.operation_id, at: row.at, event: JSON.parse(row.data) as OperationEvent }));
      shortClasses = { at: now, short: new Set(projections.shortRepositories(read, new Date(now), shortLandingP90Ms)) };
    }
    return shortClasses.short.has(repositoryKey(repo));
  }
  /** The lane an operation queues in: its admission lane, or the deploys. */
  const laneOf = (operation: Operation) => queue().filter((entry) => entry.kind === "deploy" ? operation.kind === "deploy"
    : operation.kind !== "deploy" && admissionLane(lane(entry.repo), entry.repo, entry.kind) === admissionLane(lane(operation.repo), operation.repo, operation.kind));
  // An open operation carries its queue fields; a closed one is its bare projection.
  function placed<T extends Operation>(projected: T, open: Operation[]): T {
    return (open.find((entry) => entry.id === projected.id) as T | undefined) ?? projected;
  }
  // Projecting every one of a repository's operations of a kind parses each one's whole history; a read about one commit
  // projects only that commit's (SJ-200: a repository's 584 pre-verifications took 0.2 s per snapshot).
  function ofKind<K extends "release" | "verification" | "reset" | "audit">(repo: string, kind: K, commitId?: string): Extract<ReleaseOperation | VerificationOperation | ResetOperation | AuditOperation, { kind: K }>[] {
    const open = queue();
    const ids = commitId === undefined ? kindIds.all(kind, repo) : kindCommitIds.all(kind, repo, commitId);
    return projectIds((ids as { operation_id: string }[]).map((row) => row.operation_id))
      .filter((entry): entry is Extract<ReleaseOperation | VerificationOperation | ResetOperation | AuditOperation, { kind: K }> => entry.kind === kind)
      .map((entry) => placed(entry, open));
  }
  function operation(id: string): Operation | null {
    const projected = project(id, events({ operationId: id }), projections);
    return projected ? placed(projected, queue()) : null;
  }
  const snapshotRows = db.prepare(`SELECT seq, operation_id, at, data FROM events WHERE operation_id IN (
    SELECT operation_id FROM events WHERE type = 'submitted' ORDER BY seq DESC LIMIT 100
  ) OR operation_id IN (SELECT operation_id FROM events WHERE type = 'submitted'
    AND operation_id NOT IN (SELECT operation_id FROM events WHERE type IN ${terminalTypes})) ORDER BY seq`);
  const heldRows = db.prepare(`WITH latest AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY json_extract(data, '$.repo') ORDER BY seq DESC) AS rank
    FROM events WHERE type = 'integration_held'
  ) SELECT h.seq, h.at, h.data,
    (SELECT MAX(b.seq) FROM events b WHERE b.seq < h.seq
      AND b.type IN ('integration_held', 'integration_recovered', 'integration_released')
      AND json_extract(b.data, '$.repo') = json_extract(h.data, '$.repo')
      AND ((b.type = 'integration_held' AND json_extract(b.data, '$.commitId') != json_extract(h.data, '$.commitId')) OR (b.type != 'integration_held' AND json_extract(b.data, '$.commitId') = json_extract(h.data, '$.commitId')))) AS boundary
    FROM latest h WHERE h.rank = 1 AND NOT EXISTS (SELECT 1 FROM events r WHERE r.type IN ('integration_recovered', 'integration_released') AND r.seq > h.seq AND json_extract(r.data, '$.repo') = json_extract(h.data, '$.repo') AND json_extract(r.data, '$.commitId') = json_extract(h.data, '$.commitId'))`);
  const heldHistory = db.prepare(`SELECT MIN(at) AS since, COUNT(*) - 1 AS retries, MAX(CASE WHEN json_extract(data, '$.targetReached') = 0 THEN 0 ELSE 1 END) AS targetReached FROM events
    WHERE type = 'integration_held' AND seq > ? AND seq <= ?
    AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.commitId') = ?`);
  function held(): HeldIntegrationState[] {
    return (heldRows.all() as { seq: number; at: string; data: string; boundary: number | null }[]).map((row) => {
      const event = JSON.parse(row.data) as Extract<OperationEvent, { type: 'integration_held' }>;
      const history = heldHistory.get(row.boundary ?? 0, row.seq, event.repo, event.commitId) as { since: string; retries: number; targetReached: number };
      return { repo: event.repo, commitId: event.commitId, reason: event.reason, ...(event.branch ? { branch: event.branch } : {}), ...(event.remote ? { remote: event.remote } : {}), ...history, targetReached: history.targetReached !== 0 };
    });
  }
  function append(operationId: string, event: OperationEvent): StoredEvent {
      if (event.type === "integration_held" || event.type === "integration_recovered") {
        const history = events().filter((row) => (row.event.type === "integration_held" || row.event.type === "integration_recovered") && row.event.repo === event.repo && row.event.commitId === event.commitId);
        const boundary = history.findLastIndex((row) => row.event.type === "integration_recovered");
        const holds = history.slice(boundary + 1).filter((row) => row.event.type === "integration_held");
        const since = holds[0]?.at ?? new Date().toISOString();
        const retries = event.type === "integration_held" ? holds.length : Math.max(0, holds.length - 1) + (event.retried ? 1 : 0);
        append(operationId, { type: "held", repo: event.repo, commitId: event.commitId, retries, durationMs: Math.max(0, Date.now() - Date.parse(since)), published: event.type === "integration_recovered" });
      }
      if (event.type === "client") {
        const duplicate = events({ operationId }).find((row) => row.event.type === "client" && row.event.id === event.id);
        if (duplicate) return duplicate;
      }
      if (["failed", "declined", "cancelled", "superseded"].includes(event.type)) {
        const history = events({ operationId });
        const current = operation(operationId);
        const context = { paused: paused() !== null, held: history.some((row) => row.event.type === "integrated" || row.event.type === "integration_held") };
        // The caller's classifier derives the recorded cause from the event, its run context and the operation's history.
        const classification = projections.classify?.({ event: event as Extract<OperationEvent, { type: "failed" | "declined" | "cancelled" | "superseded" }>,
          operation: current, history, ...context });
        // A gate failure on a base that moved since an earlier passing attempt of the same commit names that interaction:
        // only this history knows it, so it stays with the store.
        if (classification && classification.cause === "gate" && current?.kind === "landing") {
          const base = history.findLast((row) => row.event.type === "verification_base")?.event;
          for (const earlier of projectIds((changeIds.all(current.repo, current.changeId) as { operation_id: string }[]).map((row) => row.operation_id))) {
            if (earlier.id === operationId || earlier.submittedAt > current.submittedAt) continue;
            const old = events({ operationId: earlier.id });
            const oldBase = old.findLast((row) => row.event.type === "verification_base")?.event;
            const passed = earlier.status === "landed" || old.some((row) => row.event.type === "verification_passed");
            if (passed && base?.type === "verification_base" && oldBase?.type === "verification_base" && base.base !== oldBase.base && earlier.commitId === current.commitId) {
              classification.interaction = { earlierOperation: earlier.id, fromBase: oldBase.base, toBase: base.base };
              classification.category = { kind: "moved_base", evidence: `passed earlier at ${oldBase.base.slice(0, 12)}, fails at ${base.base.slice(0, 12)} after ${earlier.id} moved the base` };
              break;
            }
          }
        }
        if (classification) append(operationId, classification);
      }
      const at = new Date().toISOString();
      const data = JSON.stringify(event);
      // The cached queue is stale only when this event could change an open operation or the placement of one;
      // a retention pass appends to closed operations while it reads, and must not pay for the queue each time.
      const touchesOpen = projection?.open.some((entry) => entry.id === operationId) ?? false;
      const result = insert.run(operationId, at, event.type, data);
      const stored = { seq: Number(result.lastInsertRowid), operationId, at, event: JSON.parse(data) as OperationEvent };
      // A finished operation may be a new verify sample.
      if ((TERMINAL_EVENT_TYPES as readonly string[]).includes(event.type)) shortClasses = undefined;
      if (projection && (touchesOpen || event.type === "submitted" || event.type === "paused" || event.type === "resumed" || event.type === "boat_circuit")) projection = undefined;
      for (const listener of [...listeners]) listener(stored);
      if (event.type === "submitted") {
        const current = operation(operationId)!;
        const lane = laneOf(current);
        append(operationId, { type: "queue_snapshot", position: current.position ?? 1, depth: lane.length, waitingFor: current.waitingFor ?? (lane.at(-2)?.id ?? null), paused: paused() !== null });
      }
      return stored;
  }
  // What a receipt's owed state is read from: submissions, admissions, receipts and their key and settlement events.
  const RECEIPT_STATE_TYPES = [...new Set(["submitted", "build_admitted", "build_receipt", "declined", "landed", "integrated",
    ...RECEIPT_KEY_EVENT_TYPES, ...RECEIPT_SETTLEMENT_EVENT_TYPES])];
  // Recomputed only when one of those is appended: a snapshot after a stage event, or a receipt pass after a progress line,
  // reuses the last answer instead of scanning every receipt and key event again (about 0.2 s, SJ-200).
  const unsettledReceipts = readOnChange(RECEIPT_STATE_TYPES, readUnsettledReceipts);
  const buildOpen = readOnChange(RECEIPT_STATE_TYPES, readBuildOpen);
  function readUnsettledReceipts(): Set<string> {
    const types = (list: readonly string[]) => list.map((type) => `'${type}'`).join(",");
    // Only a Build-bound attempt owes a receipt, and a receipt is identified by the attempt and the sequence it answers:
    // one of the attempt's own keys, or a settlement of the commit it integrated or held. These reads take columns only,
    // so a pass costs a scan of the key events rather than a parse of every payload behind them.
    const bound = new Set((db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
      AND (json_extract(data, '$.admission') IS NOT NULL OR json_extract(data, '$.chore') IS NOT NULL)`).all() as { operation_id: string }[])
      .map((row) => row.operation_id));
    const settled = (operation: string, sequence: number) => latest.get(`${operation}\n${sequence}`) === true;
    // The latest settlement of each receipt stands: one an operator requeued is owed again.
    const latest = new Map<string, boolean>();
    for (const row of db.prepare("SELECT operation_id, json_extract(data, '$.sequence') AS sequence, json_extract(data, '$.state') AS state FROM events WHERE type = 'build_receipt' ORDER BY seq").all() as
      { operation_id: string; sequence: number; state: string }[]) latest.set(`${row.operation_id}\n${row.sequence}`, row.state !== "requeued");
    const ids = new Set<string>();
    for (const row of db.prepare(`SELECT operation_id, seq FROM events WHERE type IN (${types(RECEIPT_KEY_EVENT_TYPES)})`).all() as { operation_id: string; seq: number }[])
      if (bound.has(row.operation_id) && !settled(row.operation_id, row.seq)) ids.add(row.operation_id);
    // A settlement is matched to the attempt it reconciles by commit — an `integrated` event names its commit, and its
    // repository only through the submission — and an index keeps that lookup off a scan.
    const attempts = db.prepare("SELECT DISTINCT operation_id FROM events WHERE type IN ('integrated', 'integration_held') AND json_extract(data, '$.commitId') = ?");
    for (const settlement of db.prepare(`SELECT seq, json_extract(data, '$.commitId') AS commitId FROM events WHERE type IN (${types(RECEIPT_SETTLEMENT_EVENT_TYPES)})`).all() as
      { seq: number; commitId: string }[])
      for (const row of attempts.all(settlement.commitId) as { operation_id: string }[])
        if (bound.has(row.operation_id) && !settled(row.operation_id, settlement.seq)) ids.add(row.operation_id);
    return ids;
  }
  /**
   * The Build-bound landings that may still owe Build something: an unanswered admission, an unsettled receipt, or a
   * parked one. Every other Build-bound landing is settled for good, so readers of what is owed need not parse its
   * history; on 3 Nov 2026 parsing all of them was 70% of each 1.2 s queue snapshot. Column reads only.
   */
  function readBuildOpen(): Set<string> {
    const latest = new Map<string, { operation: string; state: string }>();
    for (const row of db.prepare("SELECT operation_id, json_extract(data, '$.sequence') AS sequence, json_extract(data, '$.state') AS state FROM events WHERE type = 'build_receipt' ORDER BY seq").all() as
      { operation_id: string; sequence: number; state: string }[]) latest.set(`${row.operation_id}\n${row.sequence}`, { operation: row.operation_id, state: row.state });
    const delivered = new Set<string>(), parked = new Set<string>();
    for (const { operation, state } of latest.values()) (state === "parked" ? parked : state === "delivered" ? delivered : undefined)?.add(operation);
    // As owedReceipts: an admitted landing owes its attempt's receipts, a chore only its one publication, and a landing
    // Build never admitted owes none beyond its admission.
    const admitted = new Set((db.prepare("SELECT DISTINCT operation_id FROM events WHERE type = 'build_admitted'").all() as { operation_id: string }[]).map((row) => row.operation_id));
    // A chore owes its one publication only once it published, or integrated a commit a later recovery may confirm
    // published; a chore that failed before that owes nothing, and counting it kept every such chore open for good
    // (SJ-200: about 300 of them, parsed in full on every snapshot and receipt pass).
    const chores = new Set((db.prepare(`SELECT s.operation_id FROM events s WHERE s.type = 'submitted' AND json_extract(s.data, '$.chore') IS NOT NULL
      AND EXISTS (SELECT 1 FROM events e WHERE e.operation_id = s.operation_id AND e.type IN ('landed', 'integrated'))`).all() as { operation_id: string }[]).map((row) => row.operation_id));
    const open = new Set([...unsettledReceipts()].filter((id) => admitted.has(id) || chores.has(id) && !delivered.has(id)));
    for (const row of db.prepare(`SELECT s.operation_id FROM events s WHERE s.type = 'submitted' AND json_extract(s.data, '$.admission') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.operation_id = s.operation_id AND (e.type = 'build_admitted'
        OR e.type = 'declined' AND json_extract(e.data, '$.build') IS NOT NULL
        OR e.type = 'build_receipt' AND json_extract(e.data, '$.sequence') = s.seq))`).all() as { operation_id: string }[]) open.add(row.operation_id);
    for (const operation of parked) open.add(operation);
    return open;
  }

  /** What the watch and Build's export report per repository: release state, from the facts that can change it. */
  function reportedRepositories(now: Date): WatchRepository[] {
    if (!projections.repositories) return [];
    const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
    const reporting = (db.prepare(`SELECT seq, operation_id, at, data FROM events WHERE
      seq IN (SELECT MAX(seq) FROM events WHERE type = 'repository_policy' GROUP BY json_extract(data, '$.repo'))
      OR (type = 'failed' AND at >= ? AND json_extract(data, '$.stage') = 'screening')
      OR seq = (WITH tip AS (SELECT MAX(seq) AS seq FROM events WHERE type IN ('submitted', 'stage', 'landed', 'deployed', 'released', 'verified', 'audited',
        'failed', 'cancelled', 'superseded', 'yielded', 'audit_head', 'audit_cause', 'paused', 'resumed'))
        -- Only a refusal newer than that can be the newest; reading every progress line for one was 0.06-0.2 s (SJ-200).
        SELECT MAX(newest) FROM (SELECT seq AS newest FROM tip UNION ALL SELECT e.seq FROM events e, tip
          WHERE e.type = 'progress' AND e.seq > tip.seq AND json_extract(e.data, '$.line') LIKE 'Not promoting %')) ORDER BY seq`).all(midnight.toISOString()) as EventRow[])
      .map((row): StoredEvent => ({ seq: row.seq, operationId: row.operation_id, at: row.at, event: JSON.parse(row.data) as OperationEvent }));
    return projections.repositories(log, reporting, now);
  }

  /**
   * Give deleted pages back to the filesystem. An incremental-vacuum ledger frees a bounded slice per pass; a ledger created
   * before that mode has no way to shrink but a VACUUM, which converts it once it holds enough free pages to be worth one.
   */
  function reclaimSpace(): void {
    if (path === ":memory:") return;
    const pragma = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
    try {
      if (pragma("auto_vacuum") === 2) db.exec(`PRAGMA incremental_vacuum(${RECLAIM_PAGES_PER_PASS})`);
      else if (pragma("freelist_count") * pragma("page_size") >= CONVERT_FREE_BYTES) db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM");
    } catch { /* a reader or lock holds the file: the next pass retries */ }
  }

  const log: OperationLog = {
    append,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    latestSeq,
    retainedEvidence: () => (db.prepare("SELECT DISTINCT operation_id FROM events WHERE type = 'source_retained' OR type = 'run_finished' AND json_extract(data, '$.artifact.status') = 'retained'").all() as { operation_id: string }[])
      .map((row) => row.operation_id),
    checkpoint: () => {
      // A reader holding a snapshot keeps the WAL from truncating; the next pass gets it instead.
      try { db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } catch { /* left for the next pass */ }
    },
    unsettledReceipts: () => [...unsettledReceipts()],
    forgetHistory(now = new Date(), keep: ReadonlySet<string> = new Set()) {
      const lasting = [...LASTING_EVENTS].map((type) => `'${type}'`).join(",");
      // Each repository's newest landing is what a deploy, reset or audit reads, so it is never forgotten. A historic
      // `landed` may name no repository of its own, so the submission it belongs to names it.
      const newestLanding = new Map<string, { seq: number; operationId: string }>();
      for (const row of db.prepare(`SELECT landed.seq AS seq, landed.operation_id AS operation_id,
          COALESCE(json_extract(landed.data, '$.repo'), (SELECT json_extract(submitted.data, '$.repo') FROM events submitted
            WHERE submitted.operation_id = landed.operation_id AND submitted.type = 'submitted' LIMIT 1)) AS repo
        FROM events landed WHERE landed.type = 'landed'`).all() as { seq: number; operation_id: string; repo: string | null }[]) {
        if (row.repo === null) continue;
        const current = newestLanding.get(row.repo);
        if (!current || row.seq > current.seq) newestLanding.set(row.repo, { seq: row.seq, operationId: row.operation_id });
      }
      // So is what each repository's releases, deploys to each environment, audits and checks say now (see `settledHistory`).
      const settled = settledHistory(db.prepare(`SELECT submitted.operation_id AS operation_id, lower(json_extract(submitted.data, '$.repo')) AS repo,
          json_extract(submitted.data, '$.kind') AS kind, json_extract(submitted.data, '$.environment') AS environment,
          json_extract(submitted.data, '$.commitId') AS commit_id, submitted.seq AS submitted, ending.seq AS seq, ending.data AS ending,
          (SELECT batch.data FROM events batch WHERE batch.operation_id = submitted.operation_id AND batch.type = 'batch_outcome' ORDER BY batch.seq DESC LIMIT 1) AS batch,
          (SELECT json_extract(head.data, '$.commit') FROM events head WHERE head.operation_id = submitted.operation_id AND head.type = 'audit_head' ORDER BY head.seq DESC LIMIT 1) AS head
        FROM events submitted JOIN events ending ON ending.operation_id = submitted.operation_id AND ending.type IN ${terminalTypes}
        WHERE submitted.type = 'submitted' AND json_extract(submitted.data, '$.kind') IN ('release', 'deploy', 'audit', 'verification')`).all() as EndingRow[],
      db.prepare(`SELECT landed.operation_id AS operation_id, lower(json_extract(submitted.data, '$.repo')) AS repo,
          json_extract(landed.data, '$.commitId') AS commit_id, json_extract(landed.data, '$.base') AS base
        FROM events landed JOIN events submitted ON submitted.operation_id = landed.operation_id AND submitted.type = 'submitted'
        WHERE landed.type = 'landed' ORDER BY landed.seq`).all() as LandingRow[]);
      // An operation is whole while it is open, while any of it is inside the window, while its retained evidence is not yet
      // recorded as expired (a claim holding it open never expires, so its files are still there), and — for the facts, which
      // are what the horizon would take — while its caller names it or it is one of those above. Recording its evidence
      // expired, which a pass does weeks after the operation ended, is no activity of its own: counting it pushed every
      // operation's window from 31 days to as many as 61.
      const whole = `operation_id IN (SELECT operation_id FROM events WHERE type = 'submitted' AND at <= ?)
        AND operation_id NOT IN (SELECT operation_id FROM events WHERE type <> 'evidence_expired' AND at > ?)
        AND operation_id NOT IN (SELECT operation_id FROM events WHERE type = 'submitted' AND operation_id NOT IN (SELECT operation_id FROM events WHERE type IN ${terminalTypes}))
        AND operation_id NOT IN (SELECT operation_id FROM events WHERE type = 'source_retained' AND operation_id NOT IN (SELECT operation_id FROM events WHERE type = 'evidence_expired'))
        AND operation_id NOT IN (SELECT value FROM json_each(?))`;
      // Bound as one JSON array: what is kept may be thousands of operations, more than a statement takes as parameters.
      const kept = JSON.stringify([...keep]);
      const anchored = JSON.stringify([...keep, ...[...newestLanding.values()].map((entry) => entry.operationId), ...settled]);
      const remove = (where: string, ...bindings: (string | number)[]) => {
        const found = Number((db.prepare(`SELECT COUNT(*) AS count FROM events WHERE ${where}`).get(...bindings) as { count: number }).count);
        if (found) db.prepare(`DELETE FROM events WHERE ${where}`).run(...bindings);
        return found;
      };
      // What explained an operation goes once the window passes.
      const windowCutoff = new Date(now.getTime() - LEDGER_HISTORY_MS).toISOString();
      const trimWhere = `type NOT IN (${lasting}) AND ${whole}`;
      // The operations this pass changed, each counted once however many of its steps touched it.
      const touched = new Set<string>();
      const affected = (where: string, ...bindings: (string | number)[]) => {
        for (const row of db.prepare(`SELECT DISTINCT operation_id FROM events WHERE ${where}`).all(...bindings) as { operation_id: string }[]) touched.add(row.operation_id);
      };
      affected(trimWhere, windowCutoff, windowCutoff, kept);
      let events = remove(trimWhere, windowCutoff, windowCutoff, kept);
      // A client's own operation (a preflight, a follow) records only client traffic and is never submitted, so nothing above
      // ever closes it: once the window passes, all of it goes, as a submitted operation's client traffic does.
      const clientOnly = `operation_id <> '${RUNNER_CONTROL_ID}'
        AND operation_id IN (SELECT operation_id FROM events WHERE type = 'client_operation')
        AND operation_id NOT IN (SELECT operation_id FROM events WHERE type = 'submitted')
        AND operation_id NOT IN (SELECT operation_id FROM events WHERE at > ?)
        AND operation_id NOT IN (SELECT value FROM json_each(?))`;
      affected(clientOnly, windowCutoff, kept);
      events += remove(clientOnly, windowCutoff, kept);
      // Past the horizon the operation and its facts go too, unless another operation's surviving events still name one of its
      // commits: a hold, an integration and its settlement are read through the event that recorded them, and a commit is how
      // the two meet.
      const horizonCutoff = new Date(now.getTime() - LEDGER_FACT_MS).toISOString();
      const candidates = new Set((db.prepare(`SELECT DISTINCT operation_id FROM events WHERE ${whole}`)
        .all(horizonCutoff, horizonCutoff, anchored) as { operation_id: string }[]).map((row) => row.operation_id));
      // A candidate goes only if nothing that survives names one of its commits, and a candidate that survives protects what
      // it names in turn, until no more are protected; otherwise retries of one commit would keep each other forever while a
      // settlement a survivor still needs was taken. Which operations name which commits is read in one pass over the ledger:
      // asking per candidate scanned it once for each, which took a 40,000-operation horizon 14 minutes.
      const doomed = new Set(candidates);
      let naming: { operations: Map<string, string[]>; commits: Map<string, string[]> } | undefined;
      const names = () => {
        if (naming) return naming;
        naming = { operations: new Map(), commits: new Map() };
        for (const row of db.prepare(`SELECT DISTINCT operation_id, json_extract(data, '$.commitId') AS commitId FROM events
          WHERE json_extract(data, '$.commitId') IS NOT NULL`).all() as { operation_id: string; commitId: string }[]) {
          // Appended in place: copying each list per edge made 40,000 operations naming one commit quadratic.
          let operations = naming.operations.get(row.commitId);
          if (!operations) naming.operations.set(row.commitId, operations = []);
          operations.push(row.operation_id);
          let commits = naming.commits.get(row.operation_id);
          if (!commits) naming.commits.set(row.operation_id, commits = []);
          commits.push(row.commitId);
        }
        return naming;
      };
      if (doomed.size) {
        const { operations, commits } = names();
        const reached = new Set([...commits].flatMap(([operationId, named]) => doomed.has(operationId) ? [] : named));
        for (const commit of reached) for (const operationId of operations.get(commit) ?? [])
          if (doomed.delete(operationId)) for (const named of commits.get(operationId) ?? []) reached.add(named);
      }
      // Whether an operation other than the runner's own record, and not forgotten here, names `commit`.
      const survivorNames = (commit: string) => (names().operations.get(commit) ?? []).some((operationId) => operationId !== RUNNER_CONTROL_ID && !doomed.has(operationId));
      const forgotten = JSON.stringify([...doomed]);
      affected("operation_id IN (SELECT value FROM json_each(?))", forgotten);
      events += remove("operation_id IN (SELECT value FROM json_each(?))", forgotten);
      // The runner's own control events carry no submission: keep the newest pause, resume, delivery state and boat gate-VM
      // readiness, and forget the rest once the horizon passes, unless a surviving operation still names the commit they settled.
      const newestOfType = db.prepare("SELECT seq FROM events WHERE operation_id = ? AND type = ? ORDER BY seq DESC LIMIT 1");
      const pinned = new Set(["paused", "resumed", "build_delivery", "boat_readiness"].flatMap((type) => {
        const row = newestOfType.get(RUNNER_CONTROL_ID, type) as { seq: number } | undefined;
        return row ? [row.seq] : [];
      }));
      for (const row of db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = 'repository_policy' GROUP BY json_extract(data, '$.repo')").all() as { seq: number }[]) pinned.add(row.seq);
      // An open boat circuit and a machine place that is down are live state the queue reads back at start, however old the
      // event that recorded them.
      for (const row of db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = 'boat_circuit' GROUP BY json_extract(data, '$.repo')").all() as { seq: number }[]) pinned.add(row.seq);
      for (const row of db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = 'machine_place' GROUP BY json_extract(data, '$.name')").all() as { seq: number }[]) pinned.add(row.seq);
      for (const row of db.prepare("SELECT seq, json_extract(data, '$.commitId') AS commitId FROM events WHERE operation_id = ? AND at <= ?")
        .all(RUNNER_CONTROL_ID, horizonCutoff) as { seq: number; commitId: string | null }[]) {
        if (pinned.has(row.seq)) continue;
        // Only this settlement's own commit decides it: the control operation has recorded many, and one that a survivor
        // names must not keep every other settlement alive.
        if (row.commitId && survivorNames(row.commitId)) continue;
        events += remove("seq = ?", row.seq);
        touched.add(RUNNER_CONTROL_ID);
      }
      if (events) { projection = undefined; for (const entry of cached) entry.clear(); }
      reclaimSpace();
      return { events, operations: touched.size };
    },
    // Build's export sends only this, after every few events: it never needs the queue, its timing or the receipts (SJ-200).
    releaseState: (now = new Date()) => ({ observedAt: now.toISOString(), repositories: reportedRepositories(now) }),
    snapshot(runner, now = new Date()) {
      db.exec("BEGIN");
      try {
        const seq = latestSeq();
        const all = (snapshotRows.all() as EventRow[]).map((row): StoredEvent => ({ seq: row.seq, operationId: row.operation_id, at: row.at, event: JSON.parse(row.data) as OperationEvent }));
        const open = queue().map((op) => projections.watch ? projections.watch(op, all, now) : unwatched(op));
        const repos = (db.prepare("SELECT DISTINCT json_extract(data, '$.repo') AS repo FROM events WHERE type = 'submitted'").all() as { repo: string }[]).map((row) => row.repo);
        return { version: 1, runner, seq, observedAt: now.toISOString(),
          repositories: reportedRepositories(now),
          lanes: { serial: open.filter((op) => op.kind !== "deploy"), deploy: open.filter((op) => op.kind === "deploy") },
          paused: paused(), held: held(),
          recentReleases: projectIds((db.prepare("SELECT operation_id FROM events WHERE type = 'submitted' AND json_extract(data, '$.kind') = 'release' ORDER BY seq DESC LIMIT 10").all() as { operation_id: string }[]).map((row) => row.operation_id)).filter((op): op is ReleaseOperation => op.kind === "release").sort((a, b) => b.lastSeq - a.lastSeq).slice(0, 10).map(withoutRuns),
          recentProductionDeploys: projectIds((db.prepare("SELECT operation_id FROM events WHERE type = 'submitted' AND json_extract(data, '$.kind') = 'deploy' AND json_extract(data, '$.environment') = 'production' ORDER BY seq DESC LIMIT 10").all() as { operation_id: string }[]).map((row) => row.operation_id)).filter((op): op is DeployOperation => op.kind === "deploy").map(withoutRuns),
          lastStagingDeploys: repos.flatMap((repo) => { const latest = projectIds((db.prepare(`SELECT e.operation_id FROM events e WHERE e.type = 'submitted' AND json_extract(e.data, '$.kind') = 'deploy' AND json_extract(e.data, '$.repo') = ? AND json_extract(e.data, '$.environment') = 'staging' AND EXISTS (SELECT 1 FROM events d WHERE d.operation_id = e.operation_id AND d.type IN ${terminalTypes}) ORDER BY e.seq DESC LIMIT 1`).all(repo) as { operation_id: string }[]).map((row) => row.operation_id)).find((op) => op.kind === "deploy"); return latest?.kind === "deploy" ? [withoutRuns(latest)] : []; }),
          lastSuite: { status: "unavailable" }, build: projections.deliveryState ? projections.deliveryState(log) : null };
      } finally { db.exec("COMMIT"); }
    },
    events,
    operation,
    submission(repo, requestId) {
      const row = db.prepare("SELECT operation_id, data FROM events WHERE type = 'submission_request' AND json_extract(data, '$.repo') = ? AND json_extract(data, '$.requestId') = ? ORDER BY seq LIMIT 1").get(repo, requestId) as { operation_id: string; data: string } | undefined;
      if (!row) return null;
      const current = operation(row.operation_id);
      if (current?.kind !== "landing") throw new Error("Submission request lost its landing operation");
      return { operation: current, request: JSON.parse(row.data) as Extract<OperationEvent, { type: "submission_request" }> };
    },
    operationsForChange: (repo, changeId) => {
      const open = queue();
      return projectIds((changeIds.all(repo, changeId) as { operation_id: string }[]).map((row) => row.operation_id))
        .filter((entry): entry is LandingOperation => entry.kind === "landing")
        .map((entry) => placed(entry, open));
    },
    openOperations: (repo) => queue().filter((entry) => repo === undefined || entry.repo === repo),
    deployments: (repo, environment) => {
      const open = queue();
      return projectIds((deployIds.all(repo, environment ?? null, environment ?? null) as { operation_id: string }[]).map((row) => row.operation_id))
        .filter((entry): entry is DeployOperation => entry.kind === "deploy")
        .map((entry) => placed(entry, open));
    },
    releases: (repo, commitId) => ofKind(repo, "release", commitId),
    verifications: (repo, commitId) => ofKind(repo, "verification", commitId),
    resets: (repo) => ofKind(repo, "reset"),
    audits: (repo) => ofKind(repo, "audit"),
    landings: publishedLandings,
    lastLanded,
    shortRepository,
    paused,
    held,
    anyBuildBound: () => db.prepare(`SELECT 1 FROM events WHERE type = 'submitted'
      AND (json_extract(data, '$.admission') IS NOT NULL OR json_extract(data, '$.chore') IS NOT NULL) LIMIT 1`).get() != null,
    buildBound: () => { const open = buildOpen(); return (db.prepare(`SELECT operation_id FROM events WHERE type = 'submitted'
      AND (json_extract(data, '$.admission') IS NOT NULL OR json_extract(data, '$.chore') IS NOT NULL) ORDER BY seq`).all() as { operation_id: string }[])
      .filter(({ operation_id: id }) => open.has(id))
      .flatMap(({ operation_id: id }) => { const history = events({ operationId: id }); const operation = project(id, history, projections);
        return operation?.kind === "landing" ? [{ operation, history }] : []; }); },
    integrationSettlements: () => {
      const settlements = new Map<string, StoredEvent[]>();
      for (const row of db.prepare("SELECT seq, operation_id, at, data FROM events WHERE type IN ('integration_recovered', 'integration_released') ORDER BY seq").all() as EventRow[]) {
        const event = JSON.parse(row.data) as OperationEvent;
        if (event.type !== "integration_recovered" && event.type !== "integration_released") continue;
        const key = recoveryKey(event.repo, event.commitId);
        settlements.set(key, [...settlements.get(key) ?? [], { seq: row.seq, operationId: row.operation_id, at: row.at, event }]);
      }
      return settlements;
    },
    close: () => { listeners.clear(); db.close(); },
  };
  return log;
}

/** A snapshot lane for a log whose caller reports no watch timing: the operation as the ledger has it. */
const unwatched = (operation: Operation): WatchOperation => ({ ...operation,
  timing: { state: "unknown", medianMs: null, amberAfterMs: null, samples: 0, commandDeadlineAt: null },
  kill: { allowed: false, reason: "This log reports no watch timing" } });

/** A finished operation as the snapshot's history shows it: its result without its runs' evidence. */
const withoutRuns = <T extends Operation>({ runs: _runs, ...rest }: T): Omit<T, "runs"> => rest;

/** How a queued operation names the one running ahead of it. */
export const label = (operation: Operation): string =>
  operation.kind === "landing" ? `landing ${operation.changeId.slice(0, 12)}` : `${operation.kind} ${operation.commitId.slice(0, 12)}`;

function project(id: string, events: StoredEvent[], projections: OperationLogProjections): Operation | null {
  const submitted = events.find((stored) => stored.event.type === "submitted");
  if (!submitted || submitted.event.type !== "submitted")
    return null;
  const fields = {
    id, repo: submitted.event.repo, commitId: submitted.event.commitId, submittedBy: submitted.event.submittedBy,
    status: "queued" as const, stage: "queued" as const, submittedAt: submitted.at,
    runs: [], lastSeq: events.at(-1)!.seq,
  };
  const operation: Operation = submitted.event.kind === "release"
    ? { ...fields, kind: "release", migrationsReady: submitted.event.migrationsReady, ...submitted.event.automatic ? { automatic: submitted.event.automatic } : {} }
    : submitted.event.kind === "deploy"
      ? { ...fields, kind: "deploy", environment: submitted.event.environment, ...submitted.event.promotion ? { promotion: submitted.event.promotion } : {} }
      : submitted.event.kind === "reset" ? { ...fields, kind: "reset" }
      : submitted.event.kind === "recovery" ? { ...fields, kind: "recovery" }
      : submitted.event.kind === "verification" ? { ...fields, kind: "verification" }
      : submitted.event.kind === "audit" ? { ...fields, kind: "audit", slot: submitted.event.slot }
      : { ...fields, kind: "landing", changeId: submitted.event.changeId, bookmark: submitted.event.bookmark, ...submitted.event.admission ? { admission: "pending" } : {} };
  const runs = new Map<string, RunRecord>();
  for (const stored of events) {
    const event = stored.event;
    switch (event.type) {
      case "classified":
        if (operation.kind === "audit") operation.classification = event;
        break;
      case "stage":
        if (operation.kind === "audit" && event.health && (event.stage === "verifying" || event.stage === "screening")) operation.verifyLoad = { load1: event.health.load1, cpus: event.health.cpus };
        operation.stage = event.stage;
        if (event.shortLanding) operation.shortLanding = true;
        if (event.stage !== "queued") operation.startedAt ??= stored.at;
        if (event.stage !== "queued" && !operation.result)
          operation.status = "running";
        break;
      case "run_started": {
        const run: RunRecord = { runId: event.runId, command: event.command, host: event.host, startedAt: stored.at, ...(event.timeoutMs === undefined ? {} : { timeoutMs: event.timeoutMs }), ...(event.purpose ? { purpose: event.purpose } : {}), ...(event.attempt ? { attempt: event.attempt } : {}), ...(event.commandEvidence ? { commandEvidence: event.commandEvidence } : {}) };
        runs.set(event.runId, run);
        operation.runs.push(run);
        break;
      }
      case "run_finished": {
        const run = runs.get(event.runId);
        if (run) {
          const { type: _type, runId: _runId, ...details } = event;
          Object.assign(run, { finishedAt: stored.at, ...details });
        }
        break;
      }
      case "test_report": {
        const run = runs.get(event.runId);
        if (run) {
          const { type: _type, runId: _runId, ...report } = event;
          run.testReport = report;
        }
        break;
      }
      case "yielded":
        operation.status = "queued";
        operation.stage = "queued";
        break;
      case "prioritized":
        if (operation.kind === "landing") {
          const previous = operation.prioritized;
          const reason = event.reason ?? previous?.reason;
          operation.prioritized = { seq: previous?.seq ?? stored.seq, whilePaused: Boolean(previous?.whilePaused || event.whilePaused), ...reason ? { reason } : {} };
        }
        break;
      case "admission_unavailable":
        if (operation.kind === "landing" && operation.admission === "pending") operation.admissionUnavailable = { reason: event.reason, at: stored.at };
        break;
      case "build_admitted":
        if (operation.kind === "landing") {
          operation.admission = "admitted";
          delete operation.admissionUnavailable;
        }
        break;
      case "audit_head":
        if (operation.kind === "audit") operation.head = event.commit;
        break;
      case "audit_cause":
        if (operation.kind === "audit") operation.cause = { cause: event.cause, by: event.by, at: stored.at, ...event.note ? { note: event.note } : {} };
        break;
      case "landed":
      case "released":
      case "verified":
      case "deployed":
      case "reset":
      case "audited":
      case "failed":
      case "declined":
      case "superseded":
      case "cancelled":
        operation.status = event.type;
        operation.result = event;
        operation.finishedAt = stored.at;
        break;
      default:
        break;
    }
  }
  if (operation.kind === "landing" && projections.landingOutcome) operation.outcome = projections.landingOutcome(operation, events);
  return operation;
}

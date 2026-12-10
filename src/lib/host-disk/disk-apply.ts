/**
 * Executes a host disk plan's rows (SJ-226). Nothing here decides: the planner (disk-plan.ts) did, and a
 * row it kept stays kept. Removals and the ballast go through injected operations so tests run with fakes.
 */
import { spawn } from "node:child_process";
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { stateHome } from "../workspace/workspace-paths.ts";
import { archiveEvidence, evidenceInventory, RemovalStopped, removeInventoried, returnLabel, sameInventory } from "./disk-archive.ts";
import { markOverBudget, setAsideName, takenLabelPath } from "./disk-plan.ts";
import type { ArchiveSummary, Inventory } from "./disk-archive.ts";
import type { BallastPlan, ClassBudgets, DiskHost, DiskRow, EvidenceManifest, EvidenceVerdict, HostDiskPlan } from "./disk-plan.ts";

export type RowOutcome = "removed" | "archived" | "stamped" | "kept" | "failed";

export type RowResult = DiskRow & {
  outcome: RowOutcome;
  /** What became of the row, in words: the reason it was kept or why it failed. */
  detail: string;
  archive?: ArchiveSummary;
};

export type BallastResult = BallastPlan & { outcome: "released" | "created" | "kept" | "failed"; detail: string };

export type DiskOps = {
  remove(path: string): Promise<void>;
  allocate(path: string, bytes: number): Promise<void>;
  archive(directory: string, manifest: { issue: string; owner: string }, now: number): Promise<ArchiveSummary>;
  /** Runs the existing idle-workspace eviction and answers which checkouts it evicted (by root). */
  evictWorkspaces(idleMs: number, onlyPaths?: string[]): Promise<{ evicted: Set<string>; failed: Array<{ root: string; reason: string }>; freedBytes?: number }>;
  /** Whether a process holds the path right now (a fresh look, not the plan's): true also when that cannot be read. */
  held?(path: string): Promise<boolean>;
  readManifest: DiskHost["readManifest"];
  /**
   * The planner's verdict on a row, read afresh at the moment of acting (SJ-331): evidence is archived, a manifest
   * stamped and a cache over its budget removed only when the verdict still stands. Null when the path is gone.
   * `at` is where a run directory is while it is set aside for removal.
   */
  rejudge(row: DiskRow, at?: string): Promise<EvidenceVerdict | null>;
  /** Remove a run directory set aside for removal by removing exactly the files `listed`; without it, `remove` takes the whole directory. */
  removeEvidence?(directory: string, listed: Inventory): Promise<void>;
  /** Delete the ballast file: one file, never a tree. Without it, `remove`. */
  release?(path: string): Promise<void>;
  /** Where the ballast file really is now, and why it is left alone when that leads to run evidence: asked as the pass acts on it. */
  ballastPlace?(): Promise<{ real: string; refusal: string | null }>;
  /** Write an unlabelled run directory its manifest. `replacing` is the stamp of the manifest it may overwrite; without it only a directory still without one is written. */
  stamp?(directory: string, manifest: EvidenceManifest, replacing?: string): Promise<void>;
  readUsage?: () => Promise<{ freeBytes?: number } | null>;
  /** Archive source and retire through the existing fenced release path. null means retired. */
  retireWorkspace?: (path: string) => Promise<string | null>;
  retireSpare?: (repository: string, path: string) => Promise<string | null>;
};

const runCommand = (command: string, args: string[]): Promise<boolean> => new Promise((resolve) => {
  const child = spawn(command, args, { stdio: "ignore" });
  child.on("error", () => resolve(false));
  child.on("close", (code) => resolve(code === 0));
});

/**
 * A ballast of real blocks: `fallocate` where the host has it, else zeroes written in chunks. A sparse
 * file would hold no space to give back, so a file whose blocks are short of its size is refused.
 */
export async function allocateBallast(path: string, bytes: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const partial = `${path}.partial`;
  await rm(partial, { force: true });
  try {
    if (!await runCommand("fallocate", ["-l", String(bytes), partial])) {
      await rm(partial, { force: true });
      const handle = await open(partial, "w", 0o600);
      try {
        const chunk = Buffer.alloc(Math.min(bytes, 8 * 1024 * 1024));
        for (let written = 0; written < bytes; written += chunk.length) {
          await handle.write(chunk, 0, Math.min(chunk.length, bytes - written));
        }
        await handle.sync();
      } finally { await handle.close(); }
    }
    const info = await stat(partial);
    if (info.size !== bytes || info.blocks * 512 < bytes) throw new Error(`the ballast is sparse or short (${info.size} bytes, ${info.blocks * 512} allocated)`);
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * The manifest of a run directory nobody labelled (SJ-331). A first stamp is an exclusive create, so a manifest a
 * tool wrote in the meantime is never overwritten; moving a stamped directory's date on replaces only the pass's
 * own manifest, still carrying the stamp it was planned on.
 */
export async function writeStamp(directory: string, manifest: EvidenceManifest, replacing?: string): Promise<void> {
  const file = join(directory, "manifest.json");
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  if (replacing === undefined) { await writeFile(file, text, { flag: "wx" }); return; }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text);
  // Read last, with the replacement already written: nothing but the rename stands between this check and the swap.
  const current = await readFile(file, "utf8").then((found) => JSON.parse(found) as { issue?: unknown; stamped?: unknown; forgeNumber?: unknown; pin?: unknown }, () => null);
  if (!current || current.stamped !== replacing || current.issue !== basename(directory) || current.forgeNumber !== undefined || current.pin !== undefined) {
    await rm(temporary, { force: true });
    throw new Error("its manifest changed since it was planned");
  }
  await rename(temporary, file);
}

export const realOps = (host: Pick<DiskHost, "readManifest">, evictWorkspaces: DiskOps["evictWorkspaces"], rejudge: DiskOps["rejudge"]): DiskOps => ({
  remove: (path) => rm(path, { recursive: true, force: true }),
  removeEvidence: removeInventoried,
  release: (path) => rm(path, { force: true }),
  allocate: allocateBallast,
  archive: archiveEvidence,
  stamp: writeStamp,
  evictWorkspaces,
  readManifest: host.readManifest,
  rejudge,
});

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The rows as the pass left them: those that now hold evidence over its budget are the ones marked, whatever the plan expected to leave. */
const marked = (plan: HostDiskPlan, rows: RowResult[]): RowResult[] =>
  plan.budgets.evidence ? markOverBudget(rows, plan.budgets.evidence.budgetBytes, (row) => row.outcome === "archived") : rows;

/** Each budgeted class after the pass: what the rows removed or evicted leaves, and whether it is still over. */
function budgetsAfter(plan: HostDiskPlan, rows: RowResult[], freedWorkspaceBytes: number): ClassBudgets {
  const after: ClassBudgets = {};
  const { workspaces, evidence } = plan.budgets;
  if (workspaces) {
    const usedBytes = Math.max(0, workspaces.usedBytes - freedWorkspaceBytes);
    after.workspaces = { ...workspaces, usedBytes, over: usedBytes > workspaces.budgetBytes };
  }
  if (evidence) {
    const usedBytes = evidence.usedBytes - rows.filter((row) => row.class === "evidence" && row.outcome === "archived").reduce((sum, row) => sum + row.sizeBytes, 0);
    after.evidence = { ...evidence, usedBytes, over: usedBytes > evidence.budgetBytes };
  }
  return after;
}

export type ApplyResult = { rows: RowResult[]; ballast: BallastResult | null; failures: number; budgets: ClassBudgets };

/** Execute the plan. Failures never stop the rest; each is a `failed` outcome and counted. */
export async function applyHostDisk(plan: HostDiskPlan, ops: DiskOps, now: number): Promise<ApplyResult> {
  if (plan.floorPressure && ops.readUsage) return applyPressure(plan, ops, now);
  // The ballast is released first: at critical, headroom is the point.
  let ballast: BallastResult | null = plan.ballast?.action === "remove" ? await actOnBallast(plan.ballast, ops, `CRITICAL: ${plan.ballast.reason}`) : null;
  const rows: RowResult[] = [];
  let workspaces: Awaited<ReturnType<DiskOps["evictWorkspaces"]>> | null = null;
  const workspaceRows = plan.rows.filter((row) => row.class === "workspace");
  // On a healthy disk the plan still shows eviction's verdict, but `maintain`'s hourly pass does the evicting: this pass
  // runs every few minutes and must stay cheap.
  // du budgets are report-only: shared/cloned bytes cannot authorize earlier or extra eviction.
  const deferWorkspaces = !plan.maintenance && (plan.level === "ok" || plan.level === "warn");
  if (workspaceRows.length && !deferWorkspaces) {
    workspaces = await ops.evictWorkspaces(plan.workspaceIdleMs).catch((error: unknown) => ({ evicted: new Set<string>(), failed: [{ root: "", reason: message(error) }] }));
  }
  for (const row of plan.rows) {
    if (row.class === "workspace") {
      if (row.action !== "remove") rows.push({ ...row, outcome: "kept", detail: row.reason });
      else if (deferWorkspaces) rows.push({ ...row, outcome: "kept", detail: `${row.reason}; left to maintain's hourly eviction while the disk is healthy` });
      else if (workspaces?.evicted.has(row.path)) rows.push({ ...row, outcome: "removed", detail: row.reason });
      else {
        const failure = workspaces?.failed.find((entry) => entry.root === row.path);
        rows.push(failure ? { ...row, outcome: "failed", detail: failure.reason } : { ...row, outcome: "kept", detail: "in use or changed while evicting" });
      }
    } else if (row.action === "remove") {
      rows.push(await removeJudgedAgain(row, ops).then(
        (kept): RowResult => kept ?? { ...row, outcome: "removed", detail: row.reason },
        (error: unknown): RowResult => ({ ...row, outcome: "failed", detail: `${row.reason}; removal failed: ${message(error)}` }),
      ));
    } else if (row.action === "archive-and-prune") {
      rows.push(await archiveAndPrune(row, ops, now));
    } else if (row.action === "stamp") {
      rows.push(await stampRow(row, ops));
    } else rows.push({ ...row, outcome: "kept", detail: row.reason });
  }
  for (const failure of workspaces?.failed ?? []) {
    if (!rows.some((row) => row.path === failure.root)) {
      rows.push({ path: failure.root || "(workspaces)", class: "workspace", sizeBytes: 0, owner: null, action: "report", reason: failure.reason, outcome: "failed", detail: failure.reason });
    }
  }
  if (plan.ballast?.action === "create") ballast = await actOnBallast(plan.ballast, ops, plan.ballast.reason);
  else if (plan.ballast && !ballast) ballast = { ...plan.ballast, outcome: "kept", detail: plan.ballast.reason };
  const failures = rows.filter((row) => row.outcome === "failed").length + (ballast?.outcome === "failed" ? 1 : 0);
  const budgets = budgetsAfter(plan, rows, workspaces?.freedBytes ?? 0);
  return { rows: marked(plan, rows), ballast, failures, budgets };
}

/** Fixed pressure order. Every attempt is followed by df; cloned du sizes never predict reclaimed blocks. */
async function applyPressure(plan: HostDiskPlan, ops: DiskOps, now: number): Promise<ApplyResult> {
  const rows = new Map<string, RowResult>(plan.rows.map((row) => [row.path, { ...row, outcome: "kept", detail: row.reason }]));
  let free = plan.freeBytes ?? 0;
  const floor = plan.floorBytes ?? 0;
  let measurable = true;
  const refresh = async () => {
    const usage = await ops.readUsage!().catch(() => null);
    if (usage?.freeBytes === undefined) {
      measurable = false;
      plan.notes.push("CRITICAL: cannot re-read available disk blocks; pressure reclamation stopped");
    } else free = usage.freeBytes;
  };
  await refresh();
  const attempt = async (row: DiskRow, operation: () => Promise<string | null>) => {
    if (!measurable || free >= floor) return;
    const before = free;
    try {
      const refusal = await operation();
      await refresh();
      rows.set(row.path, { ...row, outcome: refusal ? "kept" : "removed", detail: refusal ?? `free space ${before} → ${free} bytes (df delta ${free - before})` });
    } catch (error) {
      await refresh();
      rows.set(row.path, { ...row, outcome: "failed", detail: message(error) });
    }
  };
  const retire = (row: DiskRow) => async () => {
    if (await ops.held?.(row.path)) return "held by a process or holders unreadable";
    return ops.retireWorkspace ? ops.retireWorkspace(row.path) : "retirement unavailable";
  };
  const workspaces = plan.rows.filter((row) => row.class === "workspace" && !row.integration);
  // The pool's configured allowance is the only spare policy. Its lock reserves each excess spare.
  for (const row of workspaces.filter((row) => row.spare)) await attempt(row, async () => {
    if (await ops.held?.(row.path)) return "held by a process or holders unreadable";
    return row.repository && ops.retireSpare ? ops.retireSpare(row.repository, row.path) : "spare retirement unavailable";
  });
  for (const row of plan.rows.filter((row) => row.class === "scratch" && row.action === "remove")) {
    await attempt(row, async () => (await removeJudgedAgain(row, ops))?.detail ?? null);
  }
  for (const row of workspaces.filter((row) => !row.spare && row.retirable).sort((a, b) => (a.idleSince ?? Infinity) - (b.idleSince ?? Infinity))) await attempt(row, retire(row));
  for (const row of workspaces.filter((row) => row.action === "remove" && rows.get(row.path)?.outcome !== "removed")) {
    await attempt(row, async () => {
      if (await ops.held?.(row.path)) return "held by a process or holders unreadable";
      const result = await ops.evictWorkspaces(plan.workspaceIdleMs, [row.path]);
      return result.evicted.has(row.path) ? null : result.failed[0]?.reason ?? "workspace changed or remains in use";
    });
  }
  // Regenerable caches and expired evidence retain their existing maintenance policy.
  for (const row of plan.rows.filter((row) => row.class === "regenerable" && row.action === "remove")) await attempt(row, async () => (await removeJudgedAgain(row, ops))?.detail ?? null);
  for (const row of plan.rows.filter((row) => row.action === "archive-and-prune")) rows.set(row.path, await archiveAndPrune(row, ops, now));
  for (const row of plan.rows.filter((row) => row.action === "stamp")) rows.set(row.path, await stampRow(row, ops));
  let ballast: BallastResult | null = plan.ballast ? { ...plan.ballast, outcome: "kept", detail: plan.ballast.reason } : null;
  if (plan.ballast?.action === "remove") { ballast = await actOnBallast(plan.ballast, ops, "critical: ballast released"); await refresh(); }
  const results = [...rows.values()];
  const freedWorkspaceBytes = results.filter((row) => row.class === "workspace" && row.outcome === "removed").reduce((sum, row) => sum + row.sizeBytes, 0);
  const budgets = budgetsAfter(plan, results, freedWorkspaceBytes);
  return { rows: marked(plan, results), ballast, failures: results.filter((row) => row.outcome === "failed").length + (ballast?.outcome === "failed" ? 1 : 0) + (measurable ? 0 : 1), budgets };
}

/**
 * Release or recreate the ballast where it really is now. The plan placed it, but a link on the way to it can be
 * pointed somewhere else since: one that now leads to run evidence is left alone, and the file acted on is the
 * place that was just looked at, not whatever the name leads to a moment later.
 */
async function actOnBallast(planned: BallastPlan, ops: DiskOps, done: string): Promise<BallastResult> {
  const releasing = planned.action === "remove";
  try {
    const place = await ops.ballastPlace?.() ?? { real: planned.path, refusal: null };
    if (place.refusal) return { ...planned, action: "keep", outcome: "kept", detail: `left alone, placed again as the pass acted: ${place.refusal}` };
    await (releasing ? (ops.release ?? ops.remove)(place.real) : ops.allocate(place.real, planned.bytes));
    return { ...planned, outcome: releasing ? "released" : "created", detail: done };
  } catch (error) {
    return { ...planned, outcome: "failed", detail: `could not ${releasing ? "release" : "recreate"} the ballast: ${message(error)}` };
  }
}

/**
 * Remove a cache or a scratch directory the plan removes, judged again at that moment: the plan may be minutes old
 * (a `du` can take two). Only the same verdict removes, and what goes is the place that verdict was reached on, so
 * a link retargeted since cannot send the removal somewhere else. Answers the kept row, or null once it is removed.
 */
async function removeJudgedAgain(row: DiskRow, ops: DiskOps): Promise<RowResult | null> {
  const verdict = await ops.rejudge(row);
  if (!verdict) return { ...row, action: "keep", outcome: "kept", detail: "kept: it is no longer there" };
  if (verdict.row.action !== "remove") return { ...verdict.row, outcome: "kept", detail: `kept, judged again at removal: ${verdict.row.reason}` };
  // Asked last, after the slow part of the verdict (its files are walked for recent writes): who is in it now. A
  // cache at shed goes whoever is using it, which is the plan's own rule; scratch never does.
  if (row.class === "scratch" && await ops.held?.(row.path)) return { ...row, action: "keep", outcome: "kept", detail: "kept: a process holds it now, or it cannot be told" };
  await ops.remove(verdict.realPath ?? row.path);
  return null;
}

/** Where a run directory waits, out of reach of its own path, while the pass makes sure of it. */
const asideOf = (directory: string): string => join(dirname(directory), setAsideName(basename(directory), process.pid));

/**
 * The directories this host's passes have set aside and not yet finished with, written before each is moved: the
 * proof that a pass moved it. A name alone proves nothing; anyone can make a directory called `.x.leaving-1`.
 */
type Leaving = { path: string; aside: string; dev: number; ino: number };
export const leavingPath = (): string => join(stateHome(), "disk-leaving.json");
const isLeaving = (entry: unknown): entry is Leaving => {
  const { path, aside, dev, ino } = (entry ?? {}) as Record<string, unknown>;
  return typeof path === "string" && typeof aside === "string" && typeof dev === "number" && typeof ino === "number";
};
/** The record as it stands; null when it is there and cannot be read as one. */
async function readLeaving(): Promise<Leaving[] | null> {
  const text = await readFile(leavingPath(), "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? "[]" : null);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) && parsed.every(isLeaving) ? parsed : null;
  } catch { return null; }
}
/** What a pass says when the record cannot be read: nothing is put back or set aside on a record nobody can read. */
export const UNREADABLE_LEAVING = "the record of run directories set aside for removal cannot be read";
async function writeLeaving(entries: Leaving[]): Promise<void> {
  if (!entries.length) return rm(leavingPath(), { force: true });
  await mkdir(dirname(leavingPath()), { recursive: true, mode: 0o700 });
  const temporary = `${leavingPath()}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(entries)}\n`, { mode: 0o600 });
  await rename(temporary, leavingPath());
}
const forget = async (aside: string): Promise<void> => writeLeaving((await readLeaving() ?? []).filter((entry) => entry.aside !== aside));

/** Whether a recorded directory is still where the pass moved it, and is the directory it moved. */
const stillAside = async (entry: Leaving): Promise<boolean> => {
  const info = await lstat(entry.aside).catch(() => null);
  return Boolean(info?.isDirectory() && info.dev === entry.dev && info.ino === entry.ino);
};
const sameDirectory = async (a: string, b: string): Promise<boolean> => {
  const [first, second] = await Promise.all([a, b].map((path) => stat(path).catch(() => null)));
  return Boolean(first && second && first.dev === second.dev && first.ino === second.ino);
};
/**
 * A record as this run root names it, and whether its directory is still set aside here; null when it is another
 * run root's. A run root has as many spellings as there are links to it, and the record was written under
 * whichever one the pass that died was given, so it is matched by the directory itself: the one in this run root
 * under the recorded name with the recorded inode is the one that pass moved. A record whose directory is not
 * here is this run root's only when the place it names is this one.
 */
async function here(runRoot: string, entry: Leaving): Promise<{ entry: Leaving; aside: boolean } | null> {
  const local = { ...entry, path: join(runRoot, basename(entry.path)), aside: join(runRoot, basename(entry.aside)) };
  if (await stillAside(local)) return { entry: local, aside: true };
  return await sameDirectory(dirname(entry.aside), runRoot) ? { entry: local, aside: false } : null;
}

/**
 * What a pass that died left set aside in this run root, and whether another directory has taken its name since.
 * Passes run one at a time, so none belongs to a living pass. Reads only. Null when the record cannot be read.
 */
export async function interruptedRemovals(runRoot: string): Promise<Array<Leaving & { taken: boolean }> | null> {
  const recorded = await readLeaving();
  if (recorded === null) return null;
  const found: Array<Leaving & { taken: boolean }> = [];
  for (const recordedEntry of recorded) {
    const left = await here(runRoot, recordedEntry);
    if (left?.aside) found.push({ ...left.entry, taken: await exists(left.entry.path) });
  }
  return found;
}
const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

/**
 * Give a directory left aside its label back, when the pass that died had already taken it (a removal begins by
 * taking the label out, see `removeInventoried`); a directory that has gone leaves a label with nothing to label.
 * False when the label is still out and could not be put back: the directory is then not yet fit to be judged.
 */
async function labelBack(entry: Leaving, aside: boolean): Promise<boolean> {
  const taken = takenLabelPath(entry.aside);
  if (!await exists(taken)) return true;
  if (aside) return returnLabel(entry.aside);
  // Only when the directory is known to have gone: one that cannot be looked at keeps its label beside it.
  if (await lstat(entry.aside).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT")) await rm(taken, { force: true }).catch(() => undefined);
  return true;
}

/**
 * Put back what a pass that died left aside, its label first, and answer the paths now back under their names. One
 * whose name has been taken since stays where it is and stays on record, so the pass that finds the name free
 * puts it back. Null when the record cannot be read: nothing is moved, and the pass removes no evidence until
 * someone has looked at it.
 */
export async function restoreInterruptedRemovals(runRoot: string): Promise<{ restored: string[]; taken: Leaving[]; unlabelled: Leaving[] } | null> {
  const recorded = await readLeaving();
  if (recorded === null) return null;
  const restored: string[] = [];
  const taken: Leaving[] = [];
  const unlabelled: Leaving[] = [];
  const waiting: Leaving[] = [];
  for (const recordedEntry of recorded) {
    // Another run root's is not this pass's to settle; one gone or replaced is settled already.
    const found = await here(runRoot, recordedEntry);
    if (!found) { waiting.push(recordedEntry); continue; }
    const { entry, aside } = found;
    const labelled = await labelBack(entry, aside);
    if (!aside) continue;
    if (!labelled) { unlabelled.push(entry); waiting.push(entry); continue; }
    if (await exists(entry.path)) { taken.push(entry); waiting.push(entry); continue; }
    if (await rename(entry.aside, entry.path).then(() => true, () => false)) restored.push(entry.path);
    else waiting.push(entry);
  }
  if (recorded.length) await writeLeaving(waiting);
  return { restored, taken, unlabelled };
}

/**
 * Archive a run directory and remove it, behind a fence (SJ-331). The verdict, the archive and the removal each
 * take time, and a directory can change between any two of them. So what it holds is read first; it is judged and
 * archived; then it is renamed aside, after which nothing reaches it by its path: no process can enter it, write
 * into it or relabel it. There its Issue is read once more, its holders are asked, and last of all it is read
 * again. Only a directory holding exactly what it held before it was judged, with no process in it, is removed,
 * and it is removed label first, then file by listed file: relabelled by then it keeps everything, and what was
 * not there to be judged is never deleted. Anything else goes back under its own name.
 */
async function archiveAndPrune(row: DiskRow, ops: DiskOps, now: number): Promise<RowResult> {
  if (await ops.held?.(row.path)) return { ...row, action: "report", outcome: "kept", detail: "kept: a process holds it now, or it cannot be told" };
  const before = await evidenceInventory(row.path).catch(() => null);
  // Judged again at the moment of removal, by the rules that planned it: a pin or a Forge number added, taken away
  // or changed, a date moved, a manifest rewritten, a file written into it since. Only the same verdict removes.
  const verdict = await ops.rejudge(row);
  if (!verdict) return { ...row, action: "report", outcome: "kept", detail: "kept: it is no longer there" };
  if (verdict.row.action === "stamp") return stampVerdict(verdict, ops);
  if (verdict.row.action !== "archive-and-prune" || !verdict.manifest) return { ...verdict.row, outcome: "kept", detail: `kept, judged again at removal: ${verdict.row.reason}` };
  if (before === null) return { ...row, action: "report", outcome: "kept", detail: "kept: its files could not be read" };
  const leaving = await readLeaving();
  if (leaving === null) return { ...row, action: "report", outcome: "kept", detail: `kept: ${UNREADABLE_LEAVING}` };
  let archive: ArchiveSummary;
  try { archive = await ops.archive(row.path, verdict.manifest, now); }
  catch (error) { return { ...row, action: "report", outcome: "kept", detail: `kept everything: ${message(error)}` }; }
  const aside = asideOf(row.path);
  const unarchive = () => rm(archive.directory, { recursive: true, force: true }).catch(() => undefined);
  try {
    // Recorded before it is moved, so a pass that dies from here on leaves proof of which directory it moved.
    const { dev, ino } = await lstat(row.path);
    await writeLeaving([...leaving.filter((entry) => entry.aside !== aside), { path: row.path, aside, dev, ino }]);
    await rename(row.path, aside);
  } catch (error) { await forget(aside).catch(() => undefined); await unarchive(); return { ...row, action: "report", outcome: "kept", detail: `kept everything: it could not be set aside for removal: ${message(error)}` }; }
  // Three questions, in the order that leaves nothing unasked. Its Issue first: Forge is the one thing the verdict
  // rests on that setting it aside cannot hold still, the copy took time, and the answer takes time too. Then who
  // is in it: nobody can enter it now, so a process found here was in it all along, and one that has left has
  // already written whatever it wrote. Then, last of all and with nothing after it but the removal, what it
  // holds: every write by a process that was in it is in that reading, or that process is still here to be found.
  let changed: string | null = null;
  if (verdict.manifest.forgeNumber !== undefined) {
    const last = await ops.rejudge(row, aside).catch(() => null);
    if (last?.row.action !== "archive-and-prune") changed = `judged again once it was archived: ${last?.row.reason ?? "its verdict could not be read"}`;
  }
  if (!changed && await ops.held?.(aside)) changed = "a process entered it while it was being archived, or that cannot be told";
  changed ??= await evidenceInventory(aside).then(
    (after) => sameInventory(after, before) ? null : "it changed while it was being judged and archived",
    (error: unknown) => `its files could not be read again: ${message(error)}`,
  );
  if (changed) {
    // Back under its own name, with the copy just made of it withdrawn: the next pass judges it as it then is.
    try { await rename(aside, row.path); }
    catch (error) { return { ...row, action: "report", outcome: "failed", archive, detail: `${changed}, and it could not be put back: it is at ${aside} (${message(error)})` }; }
    await forget(aside).catch(() => undefined);
    await unarchive();
    return { ...row, action: "report", outcome: "kept", detail: `kept everything: ${changed}` };
  }
  try { await (ops.removeEvidence ? ops.removeEvidence(aside, before) : ops.remove(aside)); }
  catch (error) {
    // What is left goes back under its name, so the next pass finds it where its manifest says it is. With its
    // label still out it is not what its manifest says: it stays aside and on record, for the next pass to put back.
    const back = await exists(takenLabelPath(aside)) ? `; its label could not be put back, so what is left stays at ${aside} until the next pass puts both back`
      : await rename(aside, row.path).then(() => "", () => `; what is left is at ${aside}`);
    if (!back) await forget(aside).catch(() => undefined);
    // Stopped before anything had gone, it is whole: kept as any other that changed, the copy withdrawn.
    if (!back && error instanceof RemovalStopped && error.removed === 0) { await unarchive(); return { ...row, action: "report", outcome: "kept", detail: `kept everything: ${error.message}` }; }
    return { ...row, outcome: "failed", archive, detail: `archived to ${archive.directory} but removal failed: ${message(error)}${back}` };
  }
  await forget(aside).catch(() => undefined);
  return {
    ...row, outcome: "archived", archive,
    detail: `archived to ${archive.directory}: kept ${archive.keptFiles} files (${archive.keptBytes} bytes), dropped ${archive.droppedFiles} files (${archive.droppedBytes} bytes)`,
  };
}

/** Label a run directory that has no manifest, or move a stamped one's date on. Nothing is removed either way. */
async function stampRow(planned: DiskRow, ops: DiskOps): Promise<RowResult> {
  // Judged again at the moment of writing: a manifest that appeared, or changed, since the plan is its owner's.
  const verdict = await ops.rejudge(planned);
  return verdict ? stampVerdict(verdict, ops) : { ...planned, action: "report", outcome: "kept", detail: "kept: it is no longer there" };
}

async function stampVerdict(verdict: EvidenceVerdict, ops: DiskOps): Promise<RowResult> {
  const row = verdict.row;
  if (row.action !== "stamp" || !row.stamp) return { ...row, action: "report", outcome: "kept", detail: `kept as it is, judged again at the stamp: ${row.reason}` };
  const manifest: EvidenceManifest = verdict.manifest ? { ...verdict.manifest, expires: row.stamp.expires }
    : { issue: basename(row.path), owner: userInfo().username, created: row.stamp.stamped, expires: row.stamp.expires, stamped: row.stamp.stamped };
  // A directory the pass cannot write stays unlabelled and reported: that is a keep, not a failed removal.
  try { await (ops.stamp ?? writeStamp)(row.path, manifest, verdict.manifest ? row.stamp.stamped : undefined); }
  catch (error) { return { ...row, action: "report", outcome: "kept", detail: `kept unlabelled: its manifest could not be written: ${message(error)}` }; }
  return { ...row, outcome: "stamped", detail: row.reason };
}

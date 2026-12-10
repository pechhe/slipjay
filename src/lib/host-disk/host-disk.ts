/**
 * The host disk pass (SJ-226), shared by `slipjay disk` and `slipjay maintain`: read the policy and the
 * usage of the disk SlipJay's state lives on, plan every managed directory, and (unless planning) apply the
 * plan under the host-wide `host-disk` lock. Every reader is injectable; the defaults read the real host.
 */
import { operationStoreReports } from "./operation-stores.ts";
import type { OperationStoreReport } from "./operation-stores.ts";
import { freeSpaceFloor, belowFloor } from "./disk-floor.ts";
import { readHeartbeatWarning, writeDiskHeartbeat } from "./disk-heartbeat.ts";
import { randomUUID } from "node:crypto";
import { retireExcessSpares } from "../workspace/workspace-pool.ts";
import { releaseWorkspace } from "../workspace/workspace-release.ts";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { run, workspaceContext } from "../infra/workspace-jj.ts";
import { withWorkspaceTransaction } from "../infra/workspace-transaction.ts";
import { evidenceItemState, trackerIsBuild, trackerOf } from "../build/tracker.ts";
import type { BuildReader } from "../build/tracker.ts";
import type { EvictionOutcome } from "../workspace/workspace-eviction.ts";
import { workspaceMetadata } from "../workspace/workspace-state.ts";
import { evictIdleWorkspaces } from "../workspace/workspace-eviction.ts";
import { processWorkingDirectories, workspaceHolders } from "../workspace/workspace-holders.ts";
import { holdersOfOpenFiles, openPathsByProcess } from "./disk-holders.ts";
import type { OpenPaths } from "./disk-holders.ts";
import type { ProcessWorkingDirectory } from "../workspace/workspace-holders.ts";
import { evidenceHome, machineConfigPath, metadataHome, stateHome } from "../workspace/workspace-paths.ts";
import { archivesHome, shareArchivePayloads, unsharedArchivePayloads } from "../workspace/workspace-archive.ts";
import { growthOf, readSizeDays, recordSizes } from "./disk-growth.ts";
import type { Growth } from "./disk-growth.ts";
import { lastKnownTouch } from "../workspace/workspace-idle.ts";
import { applyHostDisk, interruptedRemovals, leavingPath, realOps, restoreInterruptedRemovals, UNREADABLE_LEAVING } from "./disk-apply.ts";
import type { ApplyResult, DiskOps } from "./disk-apply.ts";
import { readDockerVolumes, readLoopImages } from "./disk-readers.ts";
import { readDiskConfig } from "./disk-config.ts";
import type { DiskConfig } from "./disk-config.ts";
import { ballastPlace, globRegex, HOUR_MS, planHostDisk, protectedPlace, protectedPlaces, rejudgedRow } from "./disk-plan.ts";
import { takenLabelPath } from "./disk-plan.ts";
import type { DiskHost, DiskRow, HostDiskPlan, ManifestRead } from "./disk-plan.ts";
import { cachedSizeOf } from "./size-cache.ts";
import { readHostUsage, usagePath } from "./disk-usage.ts";
import type { DiskUsageReader } from "./disk-usage.ts";

/** What one applying pass reads to fold duplicate archive payloads together: the rest waits for the next pass. */
const SHARE_READ_LIMIT_BYTES = 16 * 1024 ** 3;

/** The idle threshold below the physical free-space floor: one hour. */
export const SHED_IDLE_MS: number = HOUR_MS;

export type HostDiskOptions = {
  plan?: boolean;
  maintain?: boolean;
  cwd?: string;
  now?: number;
  config?: DiskConfig;
  readUsage?: DiskUsageReader;
  host?: Partial<DiskHost>;
  ops?: Partial<DiskOps>;
  /** Reads Build for an Issue's state in a Build-tracked repository, as `prune --empty` does. */
  readBuild?: BuildReader;
  /** The integration roots with a registered workspace; defaults to those named in `~/.slipjay/state/workspaces/*.json`. */
  integrationRoots?: () => Promise<string[]>;
  /** How long to wait for another pass before giving up (default 2s). */
  lockWaitMs?: number;
};

export type HostDiskOutcome =
  | { state: "busy"; reason: string }
  | ({ state: "planned" | "applied"; applied: boolean } & HostDiskPlan & {
    results: ApplyResult["rows"]; ballastResult: ApplyResult["ballast"]; failures: number; operationStores?: OperationStoreReport[]; evictions?: EvictionOutcome; rescueEnvError?: string;
    /** SJ-331: the rows that grew most since the last day recorded before today. */
    growth: Growth[];
  });

/** The distinct `integrationRoot` of every registered workspace, as `maintain.sh` finds the roots to maintain. */
export async function registeredIntegrationRoots(): Promise<string[]> {
  const roots = new Set<string>();
  for (const name of await readdir(metadataHome()).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const root = await readFile(join(metadataHome(), name), "utf8").then((text) => (JSON.parse(text) as { integrationRoot?: unknown }).integrationRoot, () => undefined);
    if (typeof root === "string" && root && existsSync(root)) roots.add(root);
  }
  return [...roots].sort();
}

/** A whole tree the host named (a cache, another tool's state) is far larger than a workspace or a run: it gets minutes, not seconds. */
const SLOW_SIZE_TIMEOUT_MS = 120_000;

/**
 * A directory's size. `du` that could not read part of the tree still prints a total of the rest: good enough to
 * say where space is, and no reading at all for `whole`, which is what a removal is decided on.
 */
async function directorySize(path: string, timeoutMs: number = 2000, whole: boolean = false): Promise<number | null> {
  const result = await run("du", ["-sk", path], { timeoutMs }).catch(() => null);
  const kilobytes = result && (!whole || result.code === 0) ? Number.parseInt(result.stdout, 10) : NaN;
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : null;
}

async function readManifest(directory: string): Promise<ManifestRead> {
  let parsed: unknown;
  // A label is a file in the directory it labels. One reached through a link is kept somewhere else, where setting
  // the directory aside holds nothing still: it could be pinned as the directory goes. Such a directory is kept.
  const info = await lstat(join(directory, "manifest.json")).catch(() => null);
  if (info && !info.isFile()) return { problem: info.isSymbolicLink() ? "it is a link, and a label has to be a file in the directory it labels" : "not a file" };
  // The same file under a second name is the same label somewhere else: a hard link reaches it from outside as a link does.
  if (info && info.nlink > 1) return { problem: "it has a second name (a hard link), and a label has to be a file only the directory it labels holds" };
  try { parsed = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")); }
  catch (error) { return { problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable or not JSON" }; }
  const manifest = parsed as Record<string, unknown> | null;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return { problem: "not a JSON object" };
  const { issue, owner, created, expires, pin, forgeNumber, stamped } = manifest;
  if (typeof issue !== "string" || !issue || typeof owner !== "string" || typeof created !== "string") return { problem: "issue, owner and created must be strings" };
  if (expires !== undefined && typeof expires !== "string") return { problem: "expires must be a date string" };
  if (pin !== undefined && typeof pin !== "boolean") return { problem: "pin must be true or false" };
  if (forgeNumber !== undefined && (typeof forgeNumber !== "number" || !Number.isInteger(forgeNumber) || forgeNumber <= 0)) return { problem: "forgeNumber must be a positive integer" };
  if (stamped !== undefined && (typeof stamped !== "string" || !Number.isFinite(Date.parse(stamped)))) return { problem: "stamped must be a date string" };
  return { manifest: { issue, owner, created, ...forgeNumber === undefined ? {} : { forgeNumber: forgeNumber as number }, ...expires === undefined ? {} : { expires }, ...pin === true ? { pin: true } : {}, ...stamped === undefined ? {} : { stamped } } };
}

/** When a file or directory last changed: its contents, or the entry itself. A file copied in with its old modification time still arrived now. */
const changeTime = (info: { mtimeMs: number; ctimeMs: number }): number => Math.max(info.mtimeMs, info.ctimeMs);

/** The newest change under a directory, its own `manifest.json` and itself apart; null when the walk fails or runs out of time. */
export async function lastChange(root: string, deadline: number = Date.now() + 60_000, timeOf: (info: { mtimeMs: number; ctimeMs: number }) => number = changeTime): Promise<number | null> {
  let newest = 0;
  const walk = async (directory: string): Promise<boolean> => {
    if (Date.now() > deadline) return false;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (directory === root && entry.name === "manifest.json") continue;
      newest = Math.max(newest, timeOf(await lstat(path)));
      if (entry.isDirectory() && !await walk(path)) return false;
    }
    return true;
  };
  // An empty directory last changed when it was made or emptied: its own time is all there is.
  return await walk(root).then(async (complete) => complete ? newest || timeOf(await lstat(root)) : null, () => null);
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

const damagedNote = (count: number): string => `workspace archives: ${count} ${count === 1 ? "payload no longer matches its record and has" : "payloads no longer match their records and have"} no stored copy to restore from; a resume from one is refused`;

function realHost(options: HostDiskOptions, config: DiskConfig, evictions: EvictionOutcome): DiskHost & { measure: DiskHost["sizeOf"] } {
  let processes: Promise<ProcessWorkingDirectory[] | null> | undefined;
  let openFiles: Promise<OpenPaths | null> | undefined;
  const roots = options.integrationRoots ?? registeredIntegrationRoots;
  const slow = [...config.regenerable, ...config.measure].map(globRegex);
  const timeoutOf = (path: string) => slow.some((pattern) => pattern.test(path)) ? SLOW_SIZE_TIMEOUT_MS : undefined;
  const measure = (path: string) => directorySize(path, timeoutOf(path));
  const sizes = cachedSizeOf(measure, join(stateHome(), "disk-sizes.json"), { readOnly: options.plan });
  return {
    readDir: listDirectory,
    stat: pathStat,
    sizeOf: sizes,
    // Working directories and open or mapped files both count; either unreadable keeps the path.
    holders: async (path) => holdersAmong(path, await (processes ??= processWorkingDirectories().catch(() => null)), await (openFiles ??= openPathsByProcess().catch(() => null))),
    recentlyModified: async (path, minutes) => {
      if (minutes <= 0) return false;
      const found = await run("find", [path, "-xdev", "-type", "f", "-mmin", `-${minutes}`, "-print", "-quit"], { timeoutMs: 60_000 }).catch(() => null);
      if (!found) return null;
      if (found.stdout.trim()) return true;
      return found.code === 0 ? false : null;
    },
    readManifest,
    // One read of Forge per item for the plan.
    ...forgeItems(options, roots),
    lastChange: (path) => lastChange(path),
    stores: () => [
      { path: archivesHome(), reason: "workspace archives: what a released checkout held outside history; never removed" },
      { path: evidenceHome(), reason: "archived run evidence: the small files of pruned run directories; never removed" },
    ],
    uid: process.getuid?.() ?? -1,
    ballast: async (path) => {
      const info = await stat(path).catch(() => null);
      return { present: Boolean(info?.isFile()), sizeBytes: info?.size ?? 0 };
    },
    workspaceRows: async (idleMs) => {
      const rows: DiskRow[] = [];
      for (const root of await roots()) {
        try {
          const planned = await evictIdleWorkspaces(root, { idleMs, plan: true, sizeOf: sizes, inspectRetirement: Boolean(options.maintain) });
          // Retirement diagnostics belong to the hourly pass, even when there are no dependencies to evict.
          evictions.unretirable.push(...planned.outcome.unretirable);
          for (const plan of planned.plans) {
            rows.push({
              path: plan.root, class: "workspace", sizeBytes: plan.sizeBytes ?? 0, owner: plan.name,
              action: plan.action === "evict" ? "remove" : "keep", reason: plan.reason,
              spare: plan.spare, idleSince: plan.idleSince, retirable: plan.retirable, repository: root,
              ...resolve(plan.root) === resolve(root) ? { integration: true as const } : {},
            });
          }
        } catch (error) {
          if (options.maintain) throw error;
          rows.push({ path: root, class: "workspace", sizeBytes: 0, owner: null, action: "report", reason: `cannot plan its eviction: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      return rows;
    },
    dockerVolumes: readDockerVolumes,
    loopImages: readLoopImages,
    ...options.host,
    // What the applier judges a removal on: the size now, past the cache, and read in full or not at all.
    measure: options.host?.sizeOf ?? ((path) => directorySize(path, timeoutOf(path), true)),
  };
}

/**
 * Whether a Forge item is closed for run evidence, and when it closed: one read of Forge per item, shared by the
 * two questions, for as long as the answer is held. The plan holds one for the pass; a row judged again as the
 * pass applies asks with a new one, so an Issue reopened since the plan is read as it now is.
 */
function forgeItems(options: HostDiskOptions, roots: () => Promise<string[]>): Pick<DiskHost, "issueClosed" | "issueClosedAt"> {
  const items = new Map<number, ReturnType<typeof evidenceItemState>>();
  const itemState = (number: number) => {
    const known = items.get(number);
    if (known) return known;
    const read = (async () => {
      for (const root of [options.cwd ?? process.cwd(), ...await roots()]) {
        const context = await workspaceContext(root).catch(() => null);
        // Forge numbers are Forge-wide, so any Forge-tracked repository on the host can answer for any Issue. A GitHub
        // number belongs to one repository and the manifest does not name it: such a tracker never answers, and an
        // Issue nobody can read is kept.
        if (context && trackerIsBuild(trackerOf(context.configuration))) return evidenceItemState(options.readBuild, number);
      }
      return null;
    })();
    items.set(number, read);
    return read;
  };
  return {
    issueClosed: async (number) => (await itemState(number))?.closed ?? null,
    issueClosedAt: async (number) => (await itemState(number))?.closedAt ?? null,
  };
}

/** Evict every registered root's idle workspaces: the existing eviction, at the plan's idle time. */
function evictAllRoots(roots: () => Promise<string[]>, collected: EvictionOutcome): DiskOps["evictWorkspaces"] {
  return async (idleMs, onlyPaths) => {
    const evicted = new Set<string>();
    const failed: Array<{ root: string; reason: string }> = [];
    let freedBytes = 0;
    for (const root of await roots()) {
      try {
        const { outcome } = await evictIdleWorkspaces(root, { idleMs, onlyPaths, inspectRetirement: false });
        collected.results.push(...outcome.results);
        collected.skipped.push(...outcome.skipped);
        collected.unretirable.push(...outcome.unretirable);
        for (const result of outcome.results) {
          if (result.evicted) evicted.add(result.root);
          freedBytes += result.freedBytes ?? 0;
          if (result.failedPaths.length) failed.push({ root: result.root, reason: `could not remove ${result.failedPaths.join(", ")}` });
        }
      } catch (error) {
        failed.push({ root, reason: `eviction failed: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    return { evicted, failed, freedBytes };
  };
}

/**
 * The processes working in a path or holding a file in it open, out of one reading of the host's; null when either
 * list could not be read. The host names a process's directory and files by where they really are, so a path
 * reached through a link (a run root that is one) is asked about under that name as well as its own.
 */
async function holdersAmong(path: string, processes: ProcessWorkingDirectory[] | null, open: OpenPaths | null): Promise<ProcessWorkingDirectory[] | null> {
  if (processes === null || open === null) return null;
  const names = [...new Set([path, await realpath(path).catch(() => path)])];
  const found: ProcessWorkingDirectory[] = [];
  for (const name of names) {
    const working = await workspaceHolders(name, { processes }).catch(() => null);
    if (working === null) return null;
    found.push(...working, ...holdersOfOpenFiles(name, open));
  }
  return found;
}

/** A fresh look at who holds a path, never the plan's cached scan; null when that cannot be read. */
const freshHolders = async (path: string): Promise<ProcessWorkingDirectory[] | null> =>
  holdersAmong(path, await processWorkingDirectories().catch(() => null), await openPathsByProcess().catch(() => null));

/** True when anything holds the path now, or when that cannot be read. */
const freshlyHeld = async (path: string): Promise<boolean> => (await freshHolders(path))?.length !== 0;

/**
 * Who holds a path, for a directory about to be labelled: one look at the host's processes serves the rows judged
 * within the next two seconds, so a first pass stamping a few hundred directories does not read /proc for each.
 * A stamp removes nothing; whatever is removed is asked about afresh.
 */
function recentHolders(): (path: string) => Promise<ProcessWorkingDirectory[] | null> {
  let looked: { at: number; processes: Promise<ProcessWorkingDirectory[] | null>; open: Promise<OpenPaths | null> } | undefined;
  return async (path) => {
    if (!looked || Date.now() - looked.at > 2000) looked = { at: Date.now(), processes: processWorkingDirectories().catch(() => null), open: openPathsByProcess().catch(() => null) };
    return holdersAmong(path, await looked.processes, await looked.open);
  };
}

/** Where a path really is, links on the way to it followed; one that is not there is placed by the nearest directory above it that is. */
const resolved = async (path: string): Promise<string> => realpath(path).catch(async () => path === dirname(path) ? path : join(await resolved(dirname(path)), basename(path)));
const listDirectory: DiskHost["readDir"] = async (path) => readdir(path).then((names) => names, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : null);
const pathStat: DiskHost["stat"] = async (path) => {
  const info = await lstat(path).catch(() => null);
  if (!info) return null;
  return { mtimeMs: info.mtimeMs, uid: info.uid, isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink(), realPath: await realpath(path).catch(() => path) };
};

/**
 * The shell rescue (scripts/disk-rescue.sh) cannot read this config, so every applying pass writes the values it needs,
 * from this one policy, to `disk-rescue.env` beside it: the two cannot drift. Paths with whitespace cannot be listed
 * in a shell word list and are left out.
 */
export async function writeRescueEnv(config: DiskConfig): Promise<void> {
  const file = join(dirname(machineConfigPath()), "disk-rescue.env");
  // The rescue resolves each path itself before it deletes; a copy installed before it learned to is given no path
  // that leads to run evidence, SlipJay's own directory, the home directory or the filesystem root to begin with.
  const places = await protectedPlaces(config, { stat: pathStat, readDir: listDirectory });
  const protectedPath = async (path: string, ballast: boolean = false): Promise<boolean> => protectedPlace(await resolved(path), places, ballast) !== null;
  const regenerable = (await Promise.all(config.regenerable.filter((path) => !/\s/.test(path)).map(async (path) => await protectedPath(path) ? [] : [path]))).flat().join(" ");
  const ballast = await protectedPath(config.ballast.path, true) ? "" : config.ballast.path;
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const text = [
    "# Written by `slipjay disk` from the machine config's `disk` key; do not edit.",
    `SLIPJAY_RESCUE_SHED_PERCENT=${config.thresholds.shedPercent}`,
    `SLIPJAY_RESCUE_CRITICAL_PERCENT=${config.thresholds.criticalPercent}`,
    // Empty, the rescue falls back to the default ballast path under ~/.slipjay.
    `SLIPJAY_RESCUE_BALLAST=${quote(ballast)}`,
    // The filesystem this pass measured, so the rescue on a host without one cannot measure a different one instead.
    `SLIPJAY_RESCUE_ROOT=${quote(usagePath())}`,
    `SLIPJAY_RESCUE_REGENERABLE=${quote(regenerable)}`,
    // The rescue removes nothing that leads here, by whatever name: it resolves each path itself before it deletes.
    `SLIPJAY_RESCUE_RUN_ROOT=${quote(config.runRoot)}`,
    "",
  ].join("\n");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file);
}

/**
 * Plan the host's disk, and apply the plan unless `plan`. A plan changes nothing on disk. An applying pass
 * runs under the `host-disk` lock and answers `busy` when another pass holds it.
 */
export async function hostDisk(options: HostDiskOptions = {}): Promise<HostDiskOutcome> {
  const config = options.config ?? readDiskConfig();
  const evictions: EvictionOutcome = { results: [], skipped: [], unretirable: [] };
  const host = realHost(options, config, evictions);
  const now = options.now ?? Date.now();
  const pass = async (): Promise<HostDiskOutcome> => {
    const usage = await (options.readUsage ?? readHostUsage)();
    if (!usage) throw new Error(`cannot read the usage of ${usagePath()}'s filesystem`);
    // A run directory a pass that died had set aside for removal goes back under its name before anything is planned.
    const putBack = options.plan ? { restored: [], taken: [], unlabelled: [] } : await restoreInterruptedRemovals(config.runRoot);
    const plan = { ...await planHostDisk({ config, usage, now, host, plan: options.plan, maintain: options.maintain }), maintenance: options.maintain };
    const operationStores = await operationStoreReports(await (options.integrationRoots ?? registeredIntegrationRoots)(), host.sizeOf);
    for (const store of operationStores) if (store.warning) plan.notes.push(store.warning);
    const leftAside = options.plan ? await interruptedRemovals(config.runRoot) : [];
    // A record nobody can read stops only what rests on it: no run directory is put back or archived and removed, and every other row is cleaned as planned.
    if (putBack === null || leftAside === null) plan.notes.push(`WARNING: ${UNREADABLE_LEAVING} (${leavingPath()}): no run directory is archived and removed until it is mended or deleted; a directory left as .<name>.leaving-<n> under ${config.runRoot} is one an interrupted pass set aside`);
    for (const path of putBack?.restored ?? []) plan.notes.push(`WARNING: ${path} was left set aside by an interrupted pass and is back under its name`);
    const nameTaken = (left: { path: string; aside: string }) => `WARNING: ${left.aside} was left set aside by an interrupted pass and cannot go back while another directory has its name, ${left.path}; it is put back once that name is free`;
    for (const left of putBack?.taken ?? []) plan.notes.push(nameTaken(left));
    for (const left of putBack?.unlabelled ?? []) plan.notes.push(`WARNING: ${left.aside} was left set aside by an interrupted pass with its manifest taken out, and the manifest (${takenLabelPath(left.aside)}) could not be put back in it; both stay where they are until it can`);
    for (const left of leftAside ?? []) plan.notes.push(left.taken ? nameTaken(left) : `WARNING: ${left.aside} was left set aside by an interrupted pass; an applying pass puts it back as ${left.path}`);
    const warning = await readHeartbeatWarning(now);
    if (warning) plan.notes.push(warning);
    const sizeDays = await readSizeDays().catch(() => ({}));
    if (options.plan) {
      const payloads = await unsharedArchivePayloads();
      if (payloads.unchecked) plan.notes.push(`workspace archives: ${payloads.unchecked} ${payloads.unchecked === 1 ? "payload is" : "payloads are"} not yet checked for duplicates; an applying pass stores each distinct one once`);
      if (payloads.damaged) plan.notes.push(damagedNote(payloads.damaged));
      return { state: "planned", applied: false, ...plan, operationStores, growth: growthOf(sizeDays, plan.rows, now), results: plan.rows.map((row) => ({ ...row, outcome: "kept" as const, detail: row.reason })), ballastResult: null, failures: 0 };
    }
    // Asked again at the moment of acting: the manifest, the Issue and the holders as they are now, and a fresh size where one decides.
    const stampHolders = recentHolders();
    const itemRoots = options.integrationRoots ?? registeredIntegrationRoots;
    const rejudge: DiskOps["rejudge"] = (row, at) => rejudgedRow(row, { config, level: plan.level, now, measure: host.measure, pressure: plan.floorPressure, at, host: {
      ...host, ...forgeItems(options, itemRoots),
      ...options.host?.issueClosed ? { issueClosed: options.host.issueClosed } : {}, ...options.host?.issueClosedAt ? { issueClosedAt: options.host.issueClosedAt } : {},
      holders: options.host?.holders ?? (row.action === "stamp" ? stampHolders : freshHolders), readManifest: (path) => ops.readManifest(path),
    } });
    const ops: DiskOps = { ...realOps(host, evictAllRoots(options.integrationRoots ?? registeredIntegrationRoots, evictions), rejudge), held: freshlyHeld,
      ballastPlace: () => ballastPlace(config, host),
      readUsage: options.readUsage ?? readHostUsage,
      retireSpare: async (repository, path) => {
        if (await freshlyHeld(path)) return "held by a process or holders unreadable";
        const name = plan.rows.find((entry) => entry.path === path)?.owner;
        const removed = await retireExcessSpares(repository, { onlyPath: path });
        return name && removed.includes(name) ? null : "spare is within its configured allowance, held or changed";
      },
      retireWorkspace: async (path) => {
        if (await freshlyHeld(path)) return "held by a process or holders unreadable";
        const row = plan.rows.find((entry) => entry.path === path);
        const metadata = await workspaceMetadata(row?.owner ?? basename(path));
        if (!metadata) return "workspace metadata unreadable at retirement";
        if (!metadata.spare) {
          const activity = lastKnownTouch(metadata);
          if (activity === null || now - activity < plan.workspaceIdleMs) return "workspace resumed or idle clock unreadable at retirement";
        }
        const result = await releaseWorkspace(path, { operationId: `disk-${randomUUID()}`, now });
        return result.state === "retired" ? null : result.reason;
      }, ...options.ops };
    const applied = await applyHostDisk(plan, ops, now);
    // Archives written before each distinct payload was stored once: folded together, a bounded read at a time.
    const shared = await shareArchivePayloads({ limitBytes: SHARE_READ_LIMIT_BYTES }).catch(() => null);
    if (shared?.linked) plan.notes.push(`workspace archives: ${shared.linked} duplicate ${shared.linked === 1 ? "payload" : "payloads"} now stored once, freeing ${shared.freedBytes} bytes${shared.pending ? `; ${shared.pending} more wait for the next pass` : ""}`);
    if (shared?.repaired) plan.notes.push(`workspace archives: ${shared.repaired} damaged ${shared.repaired === 1 ? "payload" : "payloads"} restored from the stored copy`);
    if (shared?.damaged) plan.notes.push(`WARNING: ${damagedNote(shared.damaged)}`);
    // What is still on disk, at the size it was planned on: the day's record a later report measures growth against.
    // A row judged again at removal is a new row: another name for a directory is still another name for it.
    const aliasOf = new Map(plan.rows.flatMap((row) => row.aliasOf === undefined ? [] : [[row.path, row.aliasOf] as const]));
    const remaining = applied.rows.filter((row) => row.outcome !== "removed" && row.outcome !== "archived").map((row) => aliasOf.has(row.path) ? { ...row, aliasOf: aliasOf.get(row.path) } : row);
    const growth = growthOf(sizeDays, remaining, now);
    await recordSizes(remaining, now, { reportOnlyRead: plan.reportOnlyRead }).catch(() => undefined);
    const after = await (options.readUsage ?? readHostUsage)();
    const heartbeatError = await writeDiskHeartbeat({ at: now, operationStores, freeBytes: after?.freeBytes, floorBytes: freeSpaceFloor(config, after ?? usage), level: after && belowFloor(config, after) ? "critical" : plan.level, failures: applied.failures, growth }).then(() => undefined, (error: unknown) => message(error));
    if (after && belowFloor(config, after)) plan.notes.push(`CRITICAL: free space ${after.freeBytes} bytes remains below floor ${freeSpaceFloor(config, after)} bytes; safe reclaimable material exhausted or held`);
    if (heartbeatError) plan.notes.push(`WARNING: heartbeat could not be written: ${heartbeatError}`);
    // A rescue env that could not be written leaves the rescue on stale values: say so, and count it as a failure.
    const rescueEnvError = await writeRescueEnv(config).then(() => undefined, (error: unknown) => message(error));
    return { state: "applied", applied: true, ...plan, operationStores, evictions, growth, budgets: applied.budgets, results: applied.rows, ballastResult: applied.ballast, failures: applied.failures + (rescueEnvError === undefined ? 0 : 1) + (heartbeatError === undefined ? 0 : 1), ...rescueEnvError === undefined ? {} : { rescueEnvError } };
  };
  if (options.plan) return pass();
  try {
    return await withWorkspaceTransaction("host-disk", pass, { waitMs: options.lockWaitMs ?? 2000 });
  } catch (error) {
    if ((error as { code?: string } | null | undefined)?.code === "ELOCKED") return { state: "busy", reason: "another host-disk pass is running" };
    throw error;
  }
}

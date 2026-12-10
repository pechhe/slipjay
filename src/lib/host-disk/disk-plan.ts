/**
 * The host disk planner (SJ-226): a pure function of the policy, the filesystem usage and what the
 * host reports about each managed directory. Everything that touches the clock, the disk or a process
 * is injected, so a test plans with fakes and the command plans with the real readers. The applier
 * (disk-apply.ts) executes exactly the rows this returns, so `--plan` and a real pass cannot disagree.
 */
import { belowFloor, freeSpaceFloor } from "./disk-floor.ts";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EVICTION_IDLE_MS } from "../workspace/workspace-eviction.ts";
import { describeHolders, within } from "../workspace/workspace-holders.ts";
import { legacyHome, slipjayHome } from "../workspace/workspace-paths.ts";
import type { ProcessWorkingDirectory } from "../workspace/workspace-holders.ts";
import type { DiskConfig, DiskThresholds } from "./disk-config.ts";
import type { DockerVolume, LoopImage } from "./disk-readers.ts";

export type DiskLevel = "ok" | "warn" | "shed" | "refill-stop" | "critical";
/** `archive`, `measured`, `docker-volume`, `loop-image` and `unexplained` rows are report-only: apply never acts on them. */
export type RowClass = "regenerable" | "scratch" | "evidence" | "workspace" | "archive" | "measured" | "docker-volume" | "loop-image" | "unexplained";
/** `stamp` writes an unlabelled run directory its manifest, or moves a stamped one's date on: it removes nothing. */
export type RowAction = "keep" | "remove" | "archive-and-prune" | "report" | "stamp";

export type DiskRow = {
  path: string;
  class: RowClass;
  sizeBytes: number;
  owner: string | null;
  action: RowAction;
  reason: string;
  /** SJ-235: set on an evidence row that stays while its class is still over budget. */
  keepsOverBudget?: true;
  /** SJ-331: when an `archive-and-prune` row fell due. Expired evidence leaves oldest first. */
  dueAt?: number;
  /** SJ-331: pinned with no Forge number: a shared asset nothing releases. */
  standingKeep?: true;
  /** SJ-331: another row's path, when this row is another name for the same directory: that row speaks for its size. */
  aliasOf?: string;
  /** SJ-331: the manifest a `stamp` row writes: the pass's own mark and the date the directory expires. */
  stamp?: { stamped: string; expires: string };
  /** SJ-235: the integration (primary) checkout: reported, but not part of the workspace budget. */
  integration?: true;
  spare?: boolean;
  idleSince?: number;
  retirable?: boolean;
  repository?: string;
};

/** SJ-235: a budgeted class's budget and use. For workspaces, `usedBytes` is the directory-size estimate for all non-integration checkouts, including spares (not physical bytes). */
export type ClassBudget = { budgetBytes: number; usedBytes: number; over: boolean };
export type ClassBudgets = { workspaces?: ClassBudget; evidence?: ClassBudget };

export type OverCapFlag = { issue: string; sizeBytes: number; owner: string | null };

export type BallastPlan = { path: string; bytes: number; present: boolean; sizeBytes: number; action: "keep" | "remove" | "create"; reason: string };

export type DiskUsage = { percent: number; totalBytes?: number; freeBytes?: number; usedBytes?: number };

/** An evidence directory's `manifest.json`. `forgeNumber` is the Forge-wide number of the Issue it belongs to: the directory name is only a label, and a ref's digits are not a number in every repository. */
export type EvidenceManifest = {
  issue: string; owner: string; created: string; forgeNumber?: number; expires?: string; pin?: true;
  /** SJ-331: when the disk pass wrote this manifest, for a directory that had none. Nobody else sets it. */
  stamped?: string;
};

export type ManifestRead = { manifest: EvidenceManifest } | { problem: string };

export type PathStat = { mtimeMs: number; uid: number; isDirectory: boolean; isSymlink: boolean; realPath: string };

/** What the planner asks of the host. Each answer may be null: unknown always keeps. */
export type DiskHost = {
  /** Names of the direct children of a directory, or null when it cannot be read (a missing root is `[]`). */
  readDir(path: string): Promise<string[] | null>;
  stat(path: string): Promise<PathStat | null>;
  sizeOf(path: string): Promise<number | null>;
  /** Live processes working inside the path; null when they cannot be read. */
  holders(path: string): Promise<ProcessWorkingDirectory[] | null>;
  /** Whether any file under the path changed within the last `minutes`; null when it cannot be told. */
  recentlyModified(path: string, minutes: number): Promise<boolean | null>;
  readManifest(path: string): Promise<ManifestRead>;
  /** Whether the Forge item with this number is closed for run evidence (a landed item is not); null when unknown. */
  issueClosed(forgeNumber: number): Promise<boolean | null>;
  /** When Forge closed that item; null when it names no date. */
  issueClosedAt?(forgeNumber: number): Promise<number | null>;
  /** The newest modification time of anything under the path but its own `manifest.json`; null when it cannot be told. */
  lastChange(path: string): Promise<number | null>;
  /** SlipJay's own stores that only grow (workspace archives, archived evidence): reported, never acted on. */
  stores?(): Array<{ path: string; reason: string }>;
  /** The uid of the host user. */
  uid: number;
  ballast(path: string): Promise<{ present: boolean; sizeBytes: number }>;
  /** The existing idle-workspace eviction plan, at this idle time, of every registered integration root. */
  workspaceRows(idleMs: number): Promise<DiskRow[]>;
  /** Report-only (SJ-235): Docker volumes with the containers using them; null when Docker cannot be read. */
  dockerVolumes?(): Promise<DockerVolume[] | null>;
  /** Report-only (SJ-235): loop-mounted images; null or empty where there are none. */
  loopImages?(): Promise<LoopImage[] | null>;
};

export type HostDiskPlan = {
  usagePercent: number;
  freeBytes?: number;
  floorBytes?: number;
  floorPressure?: boolean;
  maintenance?: boolean;
  level: DiskLevel;
  rows: DiskRow[];
  flags: OverCapFlag[];
  ballast: BallastPlan | null;
  /** One hour only below the df-based floor; otherwise eviction's normal 24-hour window. */
  workspaceIdleMs: number;
  /** One entry per budgeted class (SJ-235). */
  budgets: ClassBudgets;
  /** Lines about what could not be read, e.g. "Docker was not read". */
  notes: string[];
  /** SJ-331: the share of used space the named rows account for; absent when the totals or the report-only rows were not read. */
  explainedPercent?: number;
  /** SJ-331: whether this pass read the report-only rows (a routine pass on a healthy disk does not). */
  reportOnlyRead: boolean;
};

export const HOUR_MS = 60 * 60_000;
export const DAY_MS: number = 24 * HOUR_MS;
/** SJ-331: an unlabelled run directory expires this long after its last change, and no sooner than the second after its stamp. */
export const UNLABELLED_IDLE_MS: number = 30 * DAY_MS;
export const STAMP_NOTICE_MS: number = 14 * DAY_MS;
/** SJ-331: run evidence with no expiry of its own leaves this long after Forge closed its Issue. */
export const CLOSED_GRACE_MS: number = 14 * DAY_MS;
export const MIB = 1024 * 1024;

export function diskLevel(percent: number, thresholds: DiskThresholds): DiskLevel {
  if (percent >= thresholds.criticalPercent) return "critical";
  if (percent >= thresholds.refillPercent) return "refill-stop";
  if (percent >= thresholds.shedPercent) return "shed";
  return percent >= thresholds.warnPercent ? "warn" : "ok";
}

/** Whether the level is `shed` or worse. */
export const shedding = (level: DiskLevel): boolean => level !== "ok" && level !== "warn";

/** Classes that only say where space is: apply never acts on one, and a routine pass on a healthy disk does not read them. */
export const REPORT_ONLY_CLASSES: ReadonlySet<RowClass> = new Set(["archive", "measured", "docker-volume", "loop-image", "unexplained"]);

/** Rows whose keep is routine, not a guard: a command prints these only under `--plan`. */
export const ROUTINE_KEEP = /^(younger than|removed only at|within )/;

export function globRegex(glob: string): RegExp {
  const source = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`);
}

/** `inner` is `outer` or lies in it; the filesystem root holds every path. */
const inside = (inner: string, outer: string): boolean => inner === outer || outer === "/" || inner.startsWith(`${outer}/`);
const overlaps = (a: string, b: string): boolean => inside(a, b) || inside(b, a);

/**
 * Why a place is never removed as a cache, as scratch or as the ballast, by whatever name the config reached it:
 * the config refuses these paths as they are written, and a link on the way to one can lead to them all the same.
 * `real` is where the path really is.
 */
export const protectedPlace = (real: string, places: Protected, ballast: boolean = false): string | null =>
  places.homes.some((home) => inside(home, real)) ? `resolves to ${real}, which is the home directory or holds it: never removed`
    : overlaps(real, places.runRoot) ? `resolves to ${real}, which is the run root, in it or around it: only the evidence rules remove evidence`
    // SlipJay's own directory holds its archives, its state and every workspace. The one thing of this policy's in it is the ballast, under its own name.
    : !(ballast && real === places.ownBallast) && places.own.some((own) => overlaps(real, own)) ? `resolves to ${real}, which is SlipJay's own directory, in it or around it: only SlipJay's own rules remove what it keeps` : null;

/**
 * The places nothing but their own rules may remove, each where it really is: the run root, the home directory by
 * its name and through its links, and SlipJay's own directories (archives, archived evidence, state, workspaces).
 * A store kept on another volume is a link in SlipJay's directory or in its state: where each leads is SlipJay's too.
 * `ownBallast` is where the default config puts the ballast, the one file there this policy may remove.
 */
export type Protected = { runRoot: string; homes: string[]; own: string[]; ownBallast: string };
export async function protectedPlaces(config: DiskConfig, host: Pick<DiskHost, "stat" | "readDir">): Promise<Protected> {
  const real = resolver(host);
  const own = [slipjayHome(), legacyHome(), join(homedir(), ".pi", "workspaces")];
  for (const directory of [slipjayHome(), join(slipjayHome(), "state")]) {
    for (const name of await host.readDir(directory) ?? []) if ((await host.stat(join(directory, name)))?.isSymlink) own.push(join(directory, name));
  }
  return {
    runRoot: await real(config.runRoot), homes: [...new Set([homedir(), await real(homedir())])],
    own: [...new Set(await Promise.all(own.map(real)))], ownBallast: join(await real(slipjayHome()), "disk-ballast"),
  };
}

/** A row's verdict, with where its path really was when it was judged: what is removed is that place, not the name. */
type Judged = { row: DiskRow; realPath: string };

/** One regenerable path's verdict; null when it is not there. */
async function plannedRegenerableRow(config: DiskConfig, path: string, level: DiskLevel, host: DiskHost, places: Protected): Promise<Judged | null> {
  const stat = await host.stat(path);
  if (!stat) return null;
  const size = await host.sizeOf(path);
  const base = { path, class: "regenerable" as const, sizeBytes: size ?? 0, owner: String(stat.uid) };
  const judged = (action: "keep" | "remove", reason: string): Judged => ({ row: { ...base, action, reason }, realPath: stat.realPath });
  // Evidence, the home directory and the filesystem root are never removed as a cache, whatever name the config reaches them by.
  const refusal = protectedPlace(stat.realPath, places);
  if (refusal) return judged("keep", refusal);
  const budget = config.regenerableBudgets[path];
  if (shedding(level)) return judged("remove", `regenerable cache, host at ${level}`);
  // A size that could not be read in full is no reading: it never puts a cache over its budget.
  if (budget !== undefined && size === null) return judged("keep", `removed only at shed or worse (host is ${level}): its size could not be read against its ${budget}-byte budget`);
  if (budget === undefined || base.sizeBytes <= budget) return judged("keep", `removed only at shed or worse (host is ${level})${budget === undefined ? "" : `, or over its ${budget}-byte budget`}`);
  // Over its own budget on a healthy disk there is no hurry, so a process working in it keeps it this pass.
  const holders = await host.holders(path);
  return holders === null ? judged("keep", `over its ${budget}-byte budget, but the processes using it cannot be read`)
    : holders.length ? judged("keep", `over its ${budget}-byte budget, but held by a live process: ${describeHolders(holders)}`)
    : judged("remove", `regenerable cache over its ${budget}-byte budget`);
}

async function plannedRegenerable(config: DiskConfig, level: DiskLevel, host: DiskHost, places: Protected): Promise<DiskRow[]> {
  const rows: DiskRow[] = [];
  for (const path of config.regenerable) {
    const judged = await plannedRegenerableRow(config, path, level, host, places);
    if (judged) rows.push(judged.row);
  }
  return rows;
}

/**
 * Where each path really is, asked once: two names for one directory are one directory. A path that cannot be
 * read (a Docker volume's, as an ordinary user) is placed by the nearest directory above it that can.
 */
function resolver(host: Pick<DiskHost, "stat">): (path: string) => Promise<string> {
  const known = new Map<string, Promise<string>>();
  const real = (path: string): Promise<string> => {
    let found = known.get(path);
    if (!found) {
      known.set(path, found = !path.startsWith("/") || path === "/" ? Promise.resolve(path) : host.stat(path).then((stat) => stat?.realPath, () => undefined)
        .then(async (resolved) => resolved ?? join(await real(dirname(path)), basename(path))));
    }
    return found;
  };
  return real;
}

type Placed = { row: DiskRow; at: string };

/**
 * The rows a total may add up without naming a byte twice: one for each place, and none that lies inside another.
 * Two config names for one cache are one cache, and a cache inside a checkout is already in the checkout's size.
 */
async function outermost(rows: DiskRow[], real: (path: string) => Promise<string>): Promise<Placed[]> {
  const placed = await Promise.all(rows.filter((row) => row.sizeBytes > 0 && row.path.startsWith("/")).map(async (row) => ({ row, at: await real(row.path) })));
  return placed.filter(({ at }, index) => !placed.some((other, otherIndex) => otherIndex !== index && (at === other.at ? otherIndex < index : inside(at, other.at))));
}

/** The paths a pattern names: itself, or one per directory a `*` segment matches. */
async function expandMeasured(pattern: string, host: DiskHost): Promise<string[]> {
  let found = ["/"];
  for (const segment of pattern.split("/").filter(Boolean)) {
    const next: string[] = [];
    for (const parent of found) {
      if (!segment.includes("*")) { next.push(join(parent, segment)); continue; }
      const matcher = globRegex(segment);
      for (const name of (await host.readDir(parent) ?? []).filter((entry) => matcher.test(entry)).sort()) next.push(join(parent, name));
    }
    found = next;
  }
  return found;
}

/**
 * Rows that only say where space is (SJ-331): SlipJay's own stores that nothing prunes, and the paths the host
 * named to measure. No byte is named twice: a path that is a row already counted, or lies in one, is not measured,
 * and one that holds rows already counted is given what is left of it once they are taken away.
 */
async function plannedMeasured(config: DiskConfig, counted: DiskRow[], host: DiskHost, real: (path: string) => Promise<string>): Promise<DiskRow[]> {
  const rows: DiskRow[] = [];
  // What each measured row holds in all, before the rows inside it were taken away: what a row around it takes away in turn.
  const whole = new Map<DiskRow, number>();
  const wanted = [
    ...(host.stores?.() ?? []).map((store) => ({ ...store, class: "archive" as const })),
    ...(await Promise.all(config.measure.map((pattern) => expandMeasured(pattern, host)))).flat().map((path) => ({ path, class: "measured" as const, reason: "measured for the report; never acted on" })),
  ];
  for (const entry of wanted) {
    const stat = await host.stat(entry.path);
    if (!stat) continue;
    const base = { path: entry.path, class: entry.class, owner: String(stat.uid), action: "report" as const };
    const target = await real(entry.path);
    const already = await outermost([...counted, ...rows], real);
    const holder = already.find(({ at }) => inside(target, at));
    if (holder) { rows.push({ ...base, sizeBytes: 0, reason: `not measured: it is ${holder.row.path}, or lies in it, which is already counted` }); continue; }
    const held = already.filter(({ at }) => inside(at, target));
    const sizeBytes = await host.sizeOf(entry.path);
    if (sizeBytes === null) { rows.push({ ...base, sizeBytes: 0, reason: `${entry.reason}; its size could not be read` }); continue; }
    const taken = held.reduce((sum, { row }) => sum + (whole.get(row) ?? row.sizeBytes), 0);
    const row: DiskRow = { ...base, sizeBytes: Math.max(0, sizeBytes - taken), reason: held.length ? `${entry.reason}; ${sizeBytes} bytes in all, less ${taken} counted in ${held.length === 1 ? held[0]!.row.path : `${held.length} rows inside it`}` : entry.reason };
    whole.set(row, sizeBytes);
    rows.push(row);
  }
  return rows;
}

type ScratchRoot = DiskConfig["scratchRoots"][number];

/** Why nothing under a scratch root is removed, when the root itself forbids it; else null. */
const scratchRootRefusal = (rootStat: PathStat | null, places: Protected): string | null => rootStat ? protectedPlace(rootStat.realPath, places) : null;

/** One scratch directory's verdict; null when it is not there. */
async function plannedScratchRow(root: ScratchRoot, path: string, rootStat: PathStat | null, now: number, host: DiskHost): Promise<Judged | null> {
  const stat = await host.stat(path);
  if (!stat) return null;
  const base = { path, class: "scratch" as const, sizeBytes: (await host.sizeOf(path)) ?? 0, owner: String(stat.uid) };
  const keep = (reason: string): Judged => ({ row: { ...base, action: "keep", reason }, realPath: stat.realPath });
  // Guards first: each fails closed, and a keep says which one held.
  if (stat.isSymlink || !rootStat || !within(stat.realPath, rootStat.realPath) || stat.realPath === rootStat.realPath) return keep("lies outside the declared scratch root");
  if (stat.uid !== host.uid) return keep(`not owned by the host user (uid ${stat.uid})`);
  const holders = await host.holders(path);
  if (holders === null) return keep("cannot read the processes using it");
  if (holders.length) return keep(`held by a live process: ${describeHolders(holders)}`);
  const ageMs = now - stat.mtimeMs;
  if (ageMs < root.ttlHours * HOUR_MS) return keep(`younger than ${root.ttlHours}h (${Math.max(0, Math.floor(ageMs / HOUR_MS))}h old)`);
  // A directory's own time moves only when its direct children do: a build writing deeper looks idle.
  const written = await host.recentlyModified(path, Math.ceil(root.ttlHours * 60));
  if (written === null) return keep("cannot tell whether files in it are still being written");
  if (written) return keep(`a file in it changed within ${root.ttlHours}h`);
  return { row: { ...base, action: "remove", reason: `scratch idle ${Math.floor(ageMs / HOUR_MS)}h, past ${root.ttlHours}h` }, realPath: stat.realPath };
}

/** Under pressure a scratch root's idle time is never shorter than 72 hours. */
const scratchRootAt = (configured: ScratchRoot, pressure: boolean): ScratchRoot => ({ ...configured, ttlHours: pressure ? Math.max(72, configured.ttlHours) : configured.ttlHours });

async function plannedScratch(config: DiskConfig, now: number, host: DiskHost, places: Protected, pressure = false): Promise<DiskRow[]> {
  const rows: DiskRow[] = [];
  for (const configured of config.scratchRoots) {
    const root = scratchRootAt(configured, pressure);
    const names = await host.readDir(root.path);
    if (names === null) { rows.push({ path: root.path, class: "scratch", sizeBytes: 0, owner: null, action: "keep", reason: "cannot read the scratch root" }); continue; }
    const matchers = root.match.map(globRegex);
    const rootStat = await host.stat(root.path);
    const refusal = scratchRootRefusal(rootStat, places);
    if (refusal) { rows.push({ path: root.path, class: "scratch", sizeBytes: 0, owner: null, action: "keep", reason: refusal }); continue; }
    for (const name of names.filter((entry) => matchers.some((matcher) => matcher.test(entry))).sort()) {
      const judged = await plannedScratchRow(root, join(root.path, name), rootStat, now, host);
      if (judged) rows.push(judged.row);
    }
  }
  return rows;
}

const sumBytes = (rows: DiskRow[]): number => rows.reduce((sum, row) => sum + row.sizeBytes, 0);

const isoDay = (time: number): string => new Date(time).toISOString().slice(0, 10);

/**
 * A run directory with no manifest (SJ-331): stamped by an applying pass, with the date it expires. One the pass
 * stamped earlier leaves at that date unless something in it changed, which moves the date on. The directory is
 * walked for changes only here, when it is stamped and when it falls due, never on a routine pass.
 */
async function plannedUnlabelled(base: Pick<DiskRow, "path" | "class" | "sizeBytes" | "owner">, stamped: { at: number; text: string; expires: string | undefined } | null, now: number, host: DiskHost, at: string): Promise<DiskRow> {
  const report = (reason: string): DiskRow => ({ ...base, action: "report", reason });
  const what = stamped ? "stamped by the pass" : "no manifest.json";
  if (stamped) {
    const expires = stamped.expires === undefined ? NaN : Date.parse(stamped.expires);
    if (!Number.isFinite(expires)) return report(`${what}; expires is not a date: ${stamped.expires ?? "none recorded"}`);
    if (expires > now) return report(`${what}; not expired until ${stamped.expires}`);
  }
  const holders = await host.holders(at);
  if (holders === null) return report(`${what}; cannot read the processes using it`);
  if (holders.length) return report(`${what}; held by a live process: ${describeHolders(holders)}`);
  const changed = await host.lastChange(at);
  if (changed === null) return report(`${what}; cannot tell when its files last changed`);
  const due = Math.max(changed + UNLABELLED_IDLE_MS, (stamped?.at ?? now) + STAMP_NOTICE_MS);
  const stamp = { stamped: stamped?.text ?? new Date(now).toISOString(), expires: new Date(due).toISOString() };
  if (!stamped) return { ...base, action: "stamp", stamp, reason: `no manifest.json: stamped to expire ${isoDay(due)} (last changed ${isoDay(changed)}; 30 days after that, and no sooner than 14 days from the stamp)` };
  if (due > now) return { ...base, action: "stamp", stamp, reason: `${what}; it changed ${isoDay(changed)}, so its expiry moves to ${isoDay(due)}` };
  return { ...base, action: "archive-and-prune", dueAt: due, reason: `${what} and unchanged since ${isoDay(changed)}; expired ${stamped.expires}` };
}

/** `realPath` is where a cache or a scratch directory really was when it was judged: that place is what is removed. */
export type EvidenceVerdict = { row: DiskRow; manifest: EvidenceManifest | null; realPath?: string };

/**
 * One run directory's verdict, and the manifest it was read from. The plan asks once for every directory; the
 * applier asks again at the moment it acts, so nothing is removed on a verdict the directory has since outgrown.
 * `at` is where the directory is to be read, when the applier has set it aside from `path`.
 */
/**
 * Where a directory's label is kept while the directory is removed: beside it, under the directory's own name, so
 * a pass that dies in between leaves it where the next one finds it and puts it back.
 */
export const takenLabelPath = (directory: string): string => `${directory}.label`;
/** The name a run directory waits under while a pass makes sure of it: `.<name>.leaving-<pid>`. */
export const setAsideName = (name: string, pid: number): string => `.${name}.leaving-${pid}`;
const SET_ASIDE = /^\..+\.leaving-\d+$/;

export async function plannedEvidenceRow(path: string, now: number, host: DiskHost, at: string = path): Promise<EvidenceVerdict | null> {
  const name = basename(path);
  const stat = await host.stat(at);
  if (!stat) return null;
  if (!stat.isDirectory || stat.isSymlink) return { manifest: null, row: { path, class: "evidence", sizeBytes: 0, owner: String(stat.uid), action: "report", reason: "a link or file, not an evidence directory: not managed" } };
  const sizeBytes = (await host.sizeOf(at)) ?? 0;
  const read = await host.readManifest(at);
  const manifest = "manifest" in read ? read.manifest : null;
  const base = { path, class: "evidence" as const, sizeBytes, owner: manifest?.owner ?? null };
  const report = (reason: string): EvidenceVerdict => ({ manifest, row: { ...base, action: "report", reason } });
  // A label taken out of it is its label still, whatever the pass can or cannot tell of how it came to be there:
  // with that beside it the directory is not unlabelled, and is not stamped, archived or removed as it stands.
  // Only a directory under a set-aside name has one: a file that happens to be called `<run>.label` is nobody's label.
  if (SET_ASIDE.test(basename(at)) && await host.stat(takenLabelPath(at))) return report(`its manifest is out of it, at ${takenLabelPath(at)}, where an interrupted pass left it: nothing is done with it until the manifest is back in it`);
  // Only a missing manifest is stamped: one that cannot be read is somebody's, and is kept as it is.
  if (!manifest) return "problem" in read && read.problem === "missing" ? { manifest, row: await plannedUnlabelled(base, null, now, host, at) } : report(`no usable manifest.json: ${"problem" in read ? read.problem : "missing"}`);
  if (manifest.issue !== name) return report(`manifest names issue ${manifest.issue}, not ${name}`);
  const pinned = manifest.pin === true;
  // A pin with no Forge number has no Spec to close: a shared asset, kept until someone unpins it.
  if (pinned && manifest.forgeNumber === undefined) return { manifest, row: { ...base, action: "report", reason: "pinned with no Forge number: a standing keep", standingKeep: true } };
  // The pass's own stamp carries its own rule; a Forge number or a pin added since makes it an ordinary manifest.
  if (manifest.stamped !== undefined && manifest.forgeNumber === undefined) {
    return { manifest, row: await plannedUnlabelled(base, { at: Date.parse(manifest.stamped), text: manifest.stamped, expires: manifest.expires }, now, host, at) };
  }
  const pin = pinned ? "pinned; " : "";
  const expires = manifest.expires === undefined ? NaN : Date.parse(manifest.expires);
  if (manifest.expires !== undefined && !Number.isFinite(expires)) return report(`${pin}expires is not a date: ${manifest.expires}`);
  // Unexpired, it stays whether or not a pin holds it, so Forge is not asked.
  if (expires > now) return report(`${pin}not expired until ${manifest.expires}`);
  if (manifest.forgeNumber === undefined) return report("the manifest names no Forge number, so the Issue's state cannot be read");
  const closed = await host.issueClosed(manifest.forgeNumber).catch(() => null);
  if (closed === null) return report(`${pin}the Issue's state cannot be read`);
  // A pin holds while its Issue is open, and a landed Issue is open: its acceptance may need this evidence.
  if (!closed) return report(pinned ? "pinned, and its Issue is not closed" : "the Issue is not closed");
  let due = expires;
  if (manifest.expires === undefined) {
    const closedAt = await host.issueClosedAt?.(manifest.forgeNumber).catch(() => null) ?? null;
    if (closedAt === null) return report(`${pin}no expiry recorded, and Forge names no date its Issue closed`);
    due = closedAt + CLOSED_GRACE_MS;
    if (due > now) return report(`${pin}no expiry recorded: it leaves ${isoDay(due)}, 14 days after its Issue closed`);
  }
  const holders = await host.holders(at);
  if (holders === null) return report("cannot read the processes using it");
  if (holders.length) return report(`held by a live process: ${describeHolders(holders)}`);
  return { manifest, row: { ...base, action: "archive-and-prune", dueAt: due, reason: `${pinned ? "its pin released, " : ""}Issue closed and expired ${manifest.expires ?? `${isoDay(due)}, 14 days after it closed`}` } };
}

/**
 * A row's verdict read afresh, for the applier (SJ-331). The plan may be minutes old (a `du` can take two), and what
 * it read may have changed: a pin, a Forge number, a date, a file written, a cache that shrank. `measure` reads a
 * size past the cache; it is asked only where the size decides, for a regenerable path over its budget.
 */
export async function rejudgedRow(row: DiskRow, input: { config: DiskConfig; level: DiskLevel; now: number; host: DiskHost; measure: DiskHost["sizeOf"]; pressure?: boolean; at?: string }): Promise<EvidenceVerdict | null> {
  const { config, level, now, host } = input;
  const planned = async (): Promise<number> => row.sizeBytes;
  if (row.class === "evidence") return plannedEvidenceRow(row.path, now, { ...host, sizeOf: planned }, input.at);
  if (row.class === "scratch") {
    // The root it was found under, and where that root leads now: a link retargeted since the plan is read again.
    const configured = config.scratchRoots.find((root) => root.path === dirname(row.path));
    if (!configured) return { row: { ...row, action: "keep", reason: "its scratch root is no longer configured" }, manifest: null };
    const rootStat = await host.stat(configured.path);
    const refusal = scratchRootRefusal(rootStat, await protectedPlaces(config, host));
    if (refusal) return { row: { ...row, action: "keep", reason: refusal }, manifest: null };
    const fresh = await plannedScratchRow(scratchRootAt(configured, Boolean(input.pressure)), row.path, rootStat, now, { ...host, sizeOf: planned });
    return fresh ? { ...fresh, manifest: null } : null;
  }
  if (row.class !== "regenerable") return { row, manifest: null };
  const sized = !shedding(level) && config.regenerableBudgets[row.path] !== undefined;
  const fresh = await plannedRegenerableRow(config, row.path, level, { ...host, sizeOf: sized ? input.measure : planned }, await protectedPlaces(config, host));
  return fresh ? { ...fresh, manifest: null } : null;
}

/**
 * Mark the evidence rows that hold their class over its budget: those that stay, when what stays is over, and
 * are large enough to matter (under 1% of the budget, a directory cannot bring the class under it).
 */
export function markOverBudget<Row extends DiskRow>(rows: Row[], budgetBytes: number, leaves: (row: Row) => boolean): Row[] {
  const staying = rows.filter((row) => row.class === "evidence" && !leaves(row));
  const over = sumBytes(staying) > budgetBytes;
  return rows.map((row) => {
    const { keepsOverBudget: _was, ...rest } = row;
    return over && staying.includes(row) && row.sizeBytes * 100 >= budgetBytes ? { ...rest, keepsOverBudget: true } as Row : rest as Row;
  });
}

async function plannedEvidence(config: DiskConfig, now: number, host: DiskHost): Promise<{ rows: DiskRow[]; flags: OverCapFlag[]; budget?: ClassBudget }> {
  const flags: OverCapFlag[] = [];
  const names = await host.readDir(config.runRoot);
  if (names === null) return { rows: [{ path: config.runRoot, class: "evidence", sizeBytes: 0, owner: null, action: "report", reason: "cannot read the run root" }], flags };
  const leaving: DiskRow[] = [];
  const staying: DiskRow[] = [];
  for (const name of [...names].sort()) {
    const verdict = await plannedEvidenceRow(join(config.runRoot, name), now, host);
    if (!verdict) continue;
    const { row, manifest } = verdict;
    if (row.sizeBytes > config.issueCapBytes) flags.push({ issue: manifest?.issue ?? name, sizeBytes: row.sizeBytes, owner: row.owner });
    (row.action === "archive-and-prune" ? leaving : staying).push(row);
  }
  // What has expired leaves first, oldest first; the rest follows by name.
  const rows = [...leaving.sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0) || a.path.localeCompare(b.path)), ...staying];
  const budgetBytes = config.budgets.evidenceBytes;
  if (budgetBytes === undefined) return { rows, flags };
  // A budget removes nothing (SJ-331): what has expired leaves under its own rule, and the overrun that remains is reported.
  const usedBytes = sumBytes(rows);
  return { rows: markOverBudget(rows, budgetBytes, (row) => row.action === "archive-and-prune"), flags, budget: { budgetBytes, usedBytes, over: usedBytes > budgetBytes } };
}

/** Rows that only report (SJ-235): Docker volumes, loop-mounted images, and the used space no row explains. */
async function plannedReportOnly(usage: DiskUsage, rows: DiskRow[], ballast: BallastPlan | null, host: DiskHost, real: (path: string) => Promise<string>): Promise<{ rows: DiskRow[]; notes: string[] }> {
  const out: DiskRow[] = [];
  const notes: string[] = [];
  const volumes = host.dockerVolumes ? await host.dockerVolumes().catch(() => null) : null;
  if (volumes === null) notes.push("Docker was not read");
  // No byte is named twice: a volume or an image inside a row already counted (a measured Docker directory) is
  // listed with its size in words, and adds nothing to the total.
  const sized = await outermost(rows, real);
  const counted = async (path: string | null | undefined, sizeBytes: number): Promise<{ sizeBytes: number; within: string }> => {
    const target = path ? await real(path) : null;
    const clash = target === null ? undefined : sized.find(({ at }) => overlaps(at, target));
    return clash ? { sizeBytes: 0, within: `; its ${sizeBytes} bytes are counted in ${clash.row.path}` } : { sizeBytes, within: "" };
  };
  for (const volume of volumes ?? []) {
    const { sizeBytes, within } = await counted(volume.path, volume.sizeBytes);
    out.push({ path: `docker volume ${volume.name}`, class: "docker-volume", sizeBytes, owner: volume.containers.join(",") || null, action: "report", reason: `${volume.containers.length ? `Docker volume used by container ${volume.containers.join(", ")}` : "Docker volume used by no container"}; report only${within}` });
  }
  for (const image of (host.loopImages ? await host.loopImages().catch(() => null) : null) ?? []) {
    const { sizeBytes, within } = await counted(image.backingFile, image.hostBytes);
    out.push({ path: image.backingFile, class: "loop-image", sizeBytes, owner: image.mount, action: "report", reason: `loop-mounted image holding ${image.hostBytes} bytes on the host${image.filesystemBytes === null ? "" : `, its filesystem uses ${image.filesystemBytes} bytes`}; report only${within}` });
  }
  if (usage.usedBytes !== undefined) {
    // Each place once: two names for one directory, or a row inside another, explain its bytes a single time. The
    // measured rows are already what is left of each once the rows inside it are taken away.
    const acted = (await outermost(rows.filter((row) => !REPORT_ONLY_CLASSES.has(row.class)), real)).map(({ row }) => row);
    const unexplained = usage.usedBytes - sumBytes([...acted, ...rows.filter((row) => REPORT_ONLY_CLASSES.has(row.class)), ...out]) - (ballast?.present ? ballast.sizeBytes : 0);
    if (unexplained > 0) out.push({ path: "(unexplained)", class: "unexplained", sizeBytes: unexplained, owner: null, action: "report", reason: "used space no managed row explains; report only" });
  }
  return { rows: out, notes };
}

/**
 * The ballast file where it really is, and why it is left alone when that is no place for one: a link on the way
 * to it must not make the ballast a name for evidence. Asked by the plan, and again as the pass acts on it.
 */
export async function ballastPlace(config: DiskConfig, host: DiskHost): Promise<{ real: string; refusal: string | null }> {
  const { path } = config.ballast;
  // Through every link on the way, the directories not yet made placed by the nearest one above them that is.
  const place = resolver(host);
  const real = join(await place(dirname(path)), basename(path));
  const refusal = protectedPlace(real, await protectedPlaces(config, host), true);
  if (refusal) return { real, refusal: `${refusal}; left alone` };
  const own = await host.stat(path);
  // Written through, a link would fill whatever it names; a directory is no ballast at all.
  return { real, refusal: own?.isSymlink ? "it is a link, not a file: left alone" : own?.isDirectory ? "it is a directory, not a file: left alone" : null };
}

async function plannedBallast(config: DiskConfig, usage: DiskUsage, level: DiskLevel, host: DiskHost): Promise<BallastPlan | null> {
  const { path, bytes } = config.ballast;
  if (bytes <= 0) return null;
  const { present, sizeBytes } = await host.ballast(path);
  const { refusal } = await ballastPlace(config, host);
  if (refusal) return { path, bytes, present, sizeBytes, action: "keep", reason: refusal };
  if (level === "critical") {
    return present
      ? { path, bytes, present, sizeBytes, action: "remove", reason: `disk at ${usage.percent}% (critical ${config.thresholds.criticalPercent}%): releasing the ballast` }
      : { path, bytes, present, sizeBytes, action: "keep", reason: `disk is critical and the ballast is already released` };
  }
  if (present) return { path, bytes, present, sizeBytes, action: "keep", reason: "ballast in place" };
  if (usage.freeBytes !== undefined && usage.freeBytes - bytes < freeSpaceFloor(config, usage)) return { path, bytes, present, sizeBytes, action: "keep", reason: "recreating ballast would breach the free-space floor" };
  if (usage.percent >= config.thresholds.ballastRecreatePercent) {
    return { path, bytes, present, sizeBytes, action: "keep", reason: `absent; recreated only below ${config.thresholds.ballastRecreatePercent}% (disk at ${usage.percent}%)` };
  }
  // Never recreate a ballast that would itself push the disk past the recreate threshold.
  if (usage.totalBytes && ((usage.percent / 100) * usage.totalBytes + bytes) / usage.totalBytes * 100 >= config.thresholds.ballastRecreatePercent) {
    return { path, bytes, present, sizeBytes, action: "keep", reason: `absent; recreating ${bytes} bytes would take the disk past ${config.thresholds.ballastRecreatePercent}%` };
  }
  return { path, bytes, present, sizeBytes, action: "create", reason: `absent and disk at ${usage.percent}% (below ${config.thresholds.ballastRecreatePercent}%)` };
}

/** What the host disk policy would do now, changing nothing. */
export async function planHostDisk(input: { config: DiskConfig; usage: DiskUsage; now: number; host: DiskHost; plan?: boolean; maintain?: boolean }): Promise<HostDiskPlan> {
  const { config, usage, now, host } = input;
  const floorPressure = belowFloor(config, usage);
  const percentLevel = diskLevel(usage.percent, config.thresholds);
  const level = floorPressure && !shedding(percentLevel) ? "shed" : percentLevel;
  const evidence = await plannedEvidence(config, now, host);
  // The existing eviction's own plan, unchanged, at eviction's own idle time unless the host is shedding.
  // Only physical free-space pressure shortens idleness. du class budgets are report-only.
  const workspaceRows = await host.workspaceRows(floorPressure ? HOUR_MS : EVICTION_IDLE_MS);
  const workspaceBytes = sumBytes(workspaceRows.filter((row) => !row.integration));
  const workspaceBudget = config.budgets.workspacesBytes;
  const workspacesOver = workspaceBudget !== undefined && workspaceBytes > workspaceBudget;
  const budgets: ClassBudgets = {
    ...workspaceBudget === undefined ? {} : { workspaces: { budgetBytes: workspaceBudget, usedBytes: workspaceBytes, over: workspacesOver } },
    ...evidence.budget ? { evidence: evidence.budget } : {},
  };
  const places = await protectedPlaces(config, host);
  const ballast = await plannedBallast(config, usage, level, host);
  const managed = [
    ...await plannedRegenerable(config, level, host, places),
    ...await plannedScratch(config, now, host, places, floorPressure),
    ...evidence.rows,
    ...workspaceRows,
  ];
  // Two rows for one place are one directory, and no second one to the ranking of what grew. The row that read
  // the most of it speaks for it (a name that is itself a link reads as nothing); every other is marked as its alias.
  const real = resolver(host);
  const named = new Map<string, number[]>();
  for (const [index, row] of managed.entries()) {
    const at = await real(row.path);
    named.set(at, [...named.get(at) ?? [], index]);
  }
  for (const indexes of named.values()) {
    const speaker = indexes.reduce((best, index) => managed[index]!.sizeBytes > managed[best]!.sizeBytes ? index : best);
    for (const index of indexes) if (index !== speaker) managed[index] = { ...managed[index]!, aliasOf: managed[speaker]!.path };
  }
  // The routine timer pass at `ok` must not size whole trees or run docker, losetup or findmnt: the report-only readers
  // run for a plan, past ok, and in the hourly pass, which keeps their sizes by day.
  const reporting = input.plan || input.maintain || level !== "ok";
  // The ballast is counted on its own line of the sum, so a measured directory that holds it gives it up as well.
  const held: DiskRow[] = ballast?.present ? [{ path: ballast.path, class: "measured", sizeBytes: ballast.sizeBytes, owner: null, action: "keep", reason: "the ballast" }] : [];
  const rows = reporting ? [...managed, ...await plannedMeasured(config, [...managed, ...held], host, real)] : managed;
  const reportOnly = reporting ? await plannedReportOnly(usage, rows, ballast, host, real) : { rows: [], notes: [] };
  const standing = evidence.rows.filter((row) => row.standingKeep);
  if (input.plan && standing.length) reportOnly.notes.push(`standing keeps: ${standing.length} pinned run ${standing.length === 1 ? "directory" : "directories"} with no Forge number, ${(sumBytes(standing) / MIB).toFixed(1)} MB, never released`);
  const unexplained = reportOnly.rows.find((row) => row.class === "unexplained")?.sizeBytes ?? 0;
  return {
    usagePercent: usage.percent, freeBytes: usage.freeBytes, floorBytes: freeSpaceFloor(config, usage), floorPressure, level, rows: [...rows, ...reportOnly.rows], flags: evidence.flags, ballast,
    workspaceIdleMs: floorPressure ? HOUR_MS : EVICTION_IDLE_MS, budgets, notes: reportOnly.notes, reportOnlyRead: Boolean(reporting),
    ...reporting && usage.usedBytes ? { explainedPercent: Math.round((usage.usedBytes - unexplained) / usage.usedBytes * 1000) / 10 } : {},
  };
}

import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { run, workspaceContext } from "../infra/workspace-jj.ts";
import { jj } from "../infra/workspace-jj.ts";
import { withWorkspaceTransaction, writeWorkspaceJson } from "../infra/workspace-transaction.ts";
import { stateHome, workspaceHome } from "./workspace-paths.ts";
import { readIntegrationPolicy } from "../policy/execution-policy.ts";
import { generatedPathMatchers } from "../policy/execution-policy.ts";
import { uniqueUntrackedMaterial, unsnapshottedEdits } from "./workspace-lifecycle.ts";
import { listWorkspaces, recordedWorkspaceBase, workspaceMetadata } from "./workspace-state.ts";

/**
 * Archive and restore: the half of workspace hygiene that eviction cannot do.
 *
 * Eviction keeps the checkout because a thread may still resume it. An archive keeps
 * what a person wrote — the commits, the tracked source and the files no history
 * vouches for — and lets the checkout itself go. Nothing is removed here: archiving
 * is preservation, and the caller decides whether the checkout follows.
 *
 * The commits survive in the repository's own store; the archive holds a bookmark
 * naming them, so collection cannot take them, and every file outside history goes
 * into a payload tarball beside a manifest that names it. A restore recreates a
 * workspace at the archived commit and unpacks the payload.
 */
export const ARCHIVE_VERSION: number = 1;
/** An archive larger than this is refused, so a stray build tree cannot become a "backup". */
export const ARCHIVE_LIMIT_BYTES: number = 512 * 1024 * 1024;
export const ARCHIVE_LIMIT_FILES: number = 20_000;

export type WorkspaceArchive = {
  version: number;
  id: string;
  workspaceName: string;
  workspacePath: string;
  repository: string;
  commitId: string;
  changeId: string;
  baseCommitId: string;
  createdAt: string;
  reason: string;
  /** Files outside history, repository-relative. */
  inventory: string[];
  /** What each of those files was: bytes, mode and link target, hashed. */
  inventoryDigests: Record<string, string>;
  payload: { file: string; sha256: string; bytes: number } | null;
  bookmark: string;
};

export type ArchiveRefusal = { refusal: string } | null;

export const archivesHome = (): string => join(stateHome(), "archives");
/** One name per distinct payload, by its SHA-256: every archive holding those bytes is a hard link to it. */
const payloadStore = () => join(archivesHome(), "by-sha256");

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Make `file` another name for the stored bytes, swapped in whole: a reader sees the old file or the new, never half of one. */
async function linkInPlace(shared: string, file: string): Promise<void> {
  const temporary = `${file}.${process.pid}.link`;
  await rm(temporary, { force: true });
  await link(shared, temporary);
  await rename(temporary, file);
}

/**
 * Store a payload once (SJ-331). The first archive with these bytes gives them a name under `by-sha256`; a later
 * one becomes another link to the same file, swapped in whole, so its record still names a payload of its own
 * that restores, and removing one record's file never takes another's. Stored bytes are shared, so they are made
 * read-only: nothing rewrites a payload in place. A filesystem without hard links leaves the archive with the
 * copy it wrote. The caller has just hashed `file` to `sha256`.
 */
async function sharePayload(file: string, sha256: string, verified: Set<string> = new Set()): Promise<"first" | "linked" | "own"> {
  const shared = join(payloadStore(), sha256);
  try {
    await mkdir(payloadStore(), { recursive: true, mode: 0o700 });
    try { await link(file, shared); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "own";
      if (verified.has(sha256) || await fileSha256(shared) === sha256) {
        verified.add(sha256);
        await linkInPlace(shared, file);
        return "linked";
      }
      // The stored copy was damaged: this one, just hashed, takes the name. The archives still linked to the
      // damaged bytes are given the stored copy by the pass that next reads them.
      await linkInPlace(file, shared);
    }
    verified.add(sha256);
    await chmod(shared, 0o400).catch(() => undefined);
    return "first";
  } catch { return "own"; }
}

/**
 * A file holding exactly the bytes a record names: its own payload or, when that is lost or altered, the stored
 * copy of the same bytes. Null when neither is whole.
 */
async function wholePayloadOf(payload: { file: string; sha256: string }): Promise<string | null> {
  for (const file of [payload.file, join(payloadStore(), payload.sha256)]) {
    if (await fileSha256(file).catch(() => null) === payload.sha256) return file;
  }
  return null;
}

type PayloadFacts = { ino: number; size: number; mtimeMs: number };
const factsOf = (info: { ino: number; size: number; mtimeMs: number }): PayloadFacts => ({ ino: info.ino, size: info.size, mtimeMs: info.mtimeMs });
const sameFacts = (a: PayloadFacts | undefined, b: PayloadFacts): boolean => a !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
/** The name a stored copy is remembered under when it is the one found damaged. */
const storedKey = (sha256: string): string => `by-sha256/${sha256}`;
/**
 * The payloads a pass read and found not to match their records, as they were then: not read again until they
 * change. A stored copy found damaged is remembered the same way, under `by-sha256/<hash>`.
 */
const damagedPayloadsPath = () => join(payloadStore(), "damaged.json");
const readDamagedPayloads = (): Promise<Record<string, PayloadFacts>> => readFile(damagedPayloadsPath(), "utf8").then((text) => {
  const parsed = JSON.parse(text) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, PayloadFacts> : {};
}, () => ({})).catch(() => ({}));

/**
 * Fold the duplicate payloads already on disk into one copy each (SJ-331): before this, every archive wrote its
 * own, and one unchanged workspace released again and again left hundreds of identical files. A payload is
 * linked only after it hashes to what its own record says, so a record restores exactly what it did before. One
 * that does not match is given the stored copy of the bytes its record names when there is a whole one, and is
 * otherwise left as it is, remembered, and not read again until it changes: a damaged payload never holds up the
 * rest. `limitBytes` bounds what one call reads; the rest waits for the next.
 */
export async function shareArchivePayloads(options: { limitBytes?: number } = {}): Promise<{ linked: number; freedBytes: number; pending: number; repaired: number; damaged: number }> {
  const outcome = { linked: 0, freedBytes: 0, pending: 0, repaired: 0, damaged: 0 };
  const verified = new Set<string>();
  const unusable = new Set<string>();
  const known = await readDamagedPayloads();
  const damaged: Record<string, PayloadFacts> = {};
  const limit = options.limitBytes ?? Infinity;
  let read = 0;
  const hashOf = (path: string, bytes: number): Promise<string | null> => { read += bytes; return fileSha256(path).catch(() => null); };
  for (const entry of (await readdir(archivesHome()).catch(() => [] as string[])).sort()) {
    if (!entry.endsWith(".tar.gz")) continue;
    const file = join(archivesHome(), entry);
    const facts = await lstat(file).catch(() => null);
    if (!facts?.isFile()) continue;
    const recorded = (await readArchive(entry.slice(0, -".tar.gz".length)))?.payload;
    if (!recorded || resolve(recorded.file) !== file) continue;
    const shared = join(payloadStore(), recorded.sha256);
    const stored = await lstat(shared).catch(() => null);
    // The same file under both names: it already is the stored copy.
    if (stored && stored.ino === facts.ino && stored.dev === facts.dev) continue;
    const now = factsOf(facts);
    const knownDamaged = sameFacts(known[entry], now);
    // A stored copy an earlier pass read and found damaged is not read again while it is the same file.
    if (stored && sameFacts(known[storedKey(recorded.sha256)], factsOf(stored))) { unusable.add(recorded.sha256); damaged[storedKey(recorded.sha256)] = factsOf(stored); }
    const restorable = stored !== null && !unusable.has(recorded.sha256);
    if (knownDamaged && !restorable) { damaged[entry] = now; continue; }
    const toRead = knownDamaged ? (verified.has(recorded.sha256) ? 0 : stored!.size) : facts.size;
    if (read > 0 && read + toRead > limit) { outcome.pending += 1; if (knownDamaged) damaged[entry] = now; continue; }
    if (!knownDamaged && facts.size === recorded.bytes && await hashOf(file, facts.size) === recorded.sha256) {
      const how = await sharePayload(file, recorded.sha256, verified);
      if (how === "linked") { outcome.linked += 1; outcome.freedBytes += facts.size; }
      // These bytes, whole, took a damaged stored copy's name: it is usable again.
      if (how === "first") { unusable.delete(recorded.sha256); delete damaged[storedKey(recorded.sha256)]; }
      continue;
    }
    // Its bytes are not what its record names. A whole stored copy of those bytes takes their place.
    if (restorable && !verified.has(recorded.sha256)) {
      if (await hashOf(shared, stored.size) === recorded.sha256) verified.add(recorded.sha256);
      else { unusable.add(recorded.sha256); damaged[storedKey(recorded.sha256)] = factsOf(stored); }
    }
    if (verified.has(recorded.sha256) && await linkInPlace(shared, file).then(() => true, () => false)) { outcome.repaired += 1; continue; }
    damaged[entry] = now;
  }
  outcome.damaged = Object.keys(damaged).filter((entry) => entry.endsWith(".tar.gz")).length;
  if (Object.keys(damaged).length || Object.keys(known).length) {
    await mkdir(payloadStore(), { recursive: true, mode: 0o700 });
    const temporary = `${damagedPayloadsPath()}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(damaged));
    await rename(temporary, damagedPayloadsPath());
  }
  if (outcome.linked || outcome.repaired) syncPath(archivesHome());
  return outcome;
}

/** How many payloads have not yet been checked against the store, and how many were and do not match their record: a plan says so without reading one. */
export async function unsharedArchivePayloads(): Promise<{ unchecked: number; damaged: number }> {
  const known = await readDamagedPayloads();
  const counts = { unchecked: 0, damaged: 0 };
  for (const entry of await readdir(archivesHome()).catch(() => [] as string[])) {
    if (!entry.endsWith(".tar.gz")) continue;
    if (known[entry]) counts.damaged += 1;
    else if ((await lstat(join(archivesHome(), entry)).catch(() => null))?.nlink === 1) counts.unchecked += 1;
  }
  return counts;
}

/**
 * Whether the checkout still is what the archive holds: the same commit, and the same
 * bytes, modes and links for every file outside history. Names alone would call a
 * rewritten `.env` unchanged, and a release would then delete what it never kept.
 */
export function stillArchivedState(
  archive: { commitId: string; inventory: string[]; inventoryDigests?: Record<string, string> },
  current: { commitId: string; inventory: string[]; inventoryDigests?: Record<string, string> },
): boolean {
  if (archive.commitId !== current.commitId) return false;
  const archived = new Set(archive.inventory);
  const now = new Set(current.inventory);
  if (archived.size !== now.size) return false;
  for (const path of archived) if (!now.has(path)) return false;
  // Names alone cannot prove the bytes are the ones preserved: fail closed instead.
  if (!archive.inventoryDigests || !current.inventoryDigests) return false;
  for (const path of archived) {
    if (archive.inventoryDigests[path] !== current.inventoryDigests[path]) return false;
  }
  return true;
}

/**
 * The archive this checkout already has, when it still is exactly what that archive holds (SJ-331): the same
 * commit under the same retention bookmark, the same files outside history, and a payload that still hashes to
 * its record, in its own file or in the stored copy a restore would take. A release that archives and then cannot retire is retried every pass; without this each retry
 * wrote the same archive again.
 */
async function currentArchiveOf(root: string, integrationRoot: string, workspaceName: string, commitId: string, inventory: string[]): Promise<WorkspaceArchive | null> {
  const absolute = resolve(root);
  // The newest archive of this checkout, whatever it holds: an older one that matches is not what a resume restores.
  const latest = (await listArchives()).filter((archive) => resolve(archive.workspacePath) === absolute).at(-1);
  if (!latest || resolve(latest.repository) !== integrationRoot || latest.workspaceName !== workspaceName || latest.commitId !== commitId) return null;
  if (!stillArchivedState(latest, { commitId, inventory, inventoryDigests: await materialDigests(absolute, inventory) })) return null;
  const kept = await run("jj", ["--color=never", "--ignore-working-copy", "log", "-r", latest.bookmark, "--no-graph", "-T", "commit_id"], { cwd: integrationRoot });
  if (kept.code !== 0 || kept.stdout.trim() !== commitId) return null;
  // Whole where a restore would read it: its own file, or the stored copy of the same bytes.
  if (latest.inventory.length && (!latest.payload || await wholePayloadOf(latest.payload) === null)) return null;
  return latest;
}

/**
 * Flush a file or directory entry to disk. A host that cannot sync gets a refusal
 * rather than an "archived" that a crash could take back.
 */
export function syncPath(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
export const archivePath = (id: string) => join(archivesHome(), `${id}.json`);
export const archivePayloadPath = (id: string) => join(archivesHome(), `${id}.tar.gz`);

/**
 * Why this checkout cannot be archived, or null when it can. Every unknown refuses:
 * a checkout SlipJay cannot describe completely is never called preserved.
 */
export async function archiveRefusal(root: string, integrationRoot: string, options: {
  limitBytes?: number; limitFiles?: number; readOnly?: boolean;
} = {}): Promise<ArchiveRefusal> {
  const absolute = resolve(root);
  if (!existsSync(absolute)) return { refusal: "the checkout is not on disk" };
  if (absolute === resolve(integrationRoot)) return { refusal: "the integration checkout is not a workspace to archive" };
  const context = await workspaceContext(absolute).catch(() => null);
  if (!context) return { refusal: "not a SlipJay workspace (no Jujutsu identity)" };
  if (resolve(context.integration.root) !== resolve(integrationRoot)) {
    return { refusal: "the checkout belongs to a different repository" };
  }
  // A reporting pass judges the last snapshot, so it never turns an on-disk edit into a commit.
  const jjFlags = ["--color=never", ...options.readOnly ? ["--ignore-working-copy"] : []];
  // `jj resolve --list` exits non-zero when there is nothing to list: that is clean, not an error.
  const conflicts = await run("jj", [...jjFlags, "resolve", "--list"], { cwd: absolute });
  const conflictsText = `${conflicts.stdout}\n${conflicts.stderr}`.trim();
  if (conflicts.code !== 0 && !/no conflicts found/i.test(conflictsText)) {
    return { refusal: `its conflicts cannot be read: ${conflictsText.split("\n").slice(-1)[0] ?? "unknown error"}` };
  }
  // A conflict inherited from the base is not this checkout's own work: the commits it owns
  // record the same conflicted tree as the base, so preserving them invents no source. An empty
  // `@` alone proves nothing — an agent may have committed a conflict and then `jj new` left
  // `@` empty on top — so every owned commit since its recorded start base must be empty too.
  if (conflicts.stdout.trim()) {
    const base = await workspaceMetadata(context.current.name).then((metadata) => recordedWorkspaceBase(absolute, metadata)).catch(() => null);
    // A read-only judgement does not snapshot, so an edit on disk is still this checkout's own.
    const unsnapshotted = options.readOnly && (await unsnapshottedEdits(absolute, integrationRoot, 1).catch(() => [])).length > 0;
    if (!await conflictIsInherited(absolute, base, jjFlags) || unsnapshotted) {
      return { refusal: "it has unresolved conflicts, which an archive would record as source" };
    }
  }
  const nested = await nestedRepositories(absolute, integrationRoot);
  if (nested.length) return { refusal: `it holds a nested repository (${nested.slice(0, 3).join(", ")}), whose own history an archive cannot keep` };
  const inventory = await inventoryOf(absolute, integrationRoot).catch(() => null);
  if (inventory === null) return { refusal: "its files outside history cannot be read" };
  if (inventory.length > (options.limitFiles ?? ARCHIVE_LIMIT_FILES)) {
    return { refusal: `it holds ${inventory.length} files outside history, over the ${options.limitFiles ?? ARCHIVE_LIMIT_FILES} this archive keeps` };
  }
  const bytes = await bytesOf(absolute, inventory);
  if (bytes > (options.limitBytes ?? ARCHIVE_LIMIT_BYTES)) {
    return { refusal: `its files outside history are ${(bytes / 1024 / 1024).toFixed(0)} MB, over the ${((options.limitBytes ?? ARCHIVE_LIMIT_BYTES) / 1024 / 1024).toFixed(0)} MB an archive keeps` };
  }
  return null;
}

/**
 * Whether every commit the checkout owns, from its recorded start base up to `@`, is empty, so
 * the conflict can only come from that base. One revset, no walk: a non-empty owned commit, or a
 * base that is no longer an ancestor of `@` (a rewritten or diverged base proves nothing), answers
 * no and the archive refuses. A checkout with no recorded base cannot prove where its conflict
 * came from, so it refuses too.
 */
async function conflictIsInherited(root: string, base: string | null, jjFlags: string[]): Promise<boolean> {
  if (base === null) return false;
  const owned = await run("jj", [...jjFlags, "log", "-r", `(${base}..@ & ~empty()) | (${base} & ~::@)`, "--no-graph", "-T", "commit_id"], { cwd: root });
  return owned.code === 0 && owned.stdout.trim() === "";
}

/**
 * Nested `.git`/`.jj` markers below the root, as directories *or* files: a worktree or a
 * submodule points at its parent with a `.git` file, and its own history would not survive
 * this archive. The walk is unbounded: ordinary source trees nest as deeply as their
 * language does, so any fixed depth would refuse a checkout that holds no nested
 * repository at all. Dependencies are the one tree too large to walk and never hold
 * source a checkout owns.
 */
async function nestedRepositories(root: string, integrationRoot: string, limit: number = 5): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (found.length >= limit) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.name === ".jj" || entry.name === ".git") {
        if (depth > 0) found.push(path);
        continue;
      }
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      if (resolve(path) === resolve(integrationRoot)) continue;
      await walk(path, depth + 1);
      if (found.length >= limit) return;
    }
  };
  await walk(root, 0);
  return found;
}

export async function inventoryOf(root: string, integrationRoot: string): Promise<string[]> {
  // The repository's own `generatedPaths` say what it can rebuild, and the Spec keeps
  // those out of an archive. No primary root, though: a link pointing into the
  // integration checkout is still this workspace's own material, and skipping it would
  // lose it.
  const { generated } = await declaredPaths(integrationRoot);
  return await uniqueUntrackedMaterial(root, ARCHIVE_LIMIT_FILES + 1, generated, null);
}

const declaredPathsRead = new Map<string, { at: number; paths: Promise<{ generated: RegExp[] }> }>();
const DECLARED_PATHS_TTL_MS = 60_000;

/** The repository's `generatedPaths`, from the policy on its integration bookmark, briefly cached. */
function declaredPaths(integrationRoot: string): Promise<{ generated: RegExp[] }> {
  const cached = declaredPathsRead.get(integrationRoot);
  if (cached && Date.now() - cached.at < DECLARED_PATHS_TTL_MS) return cached.paths;
  const paths = readIntegrationPolicy(integrationRoot, { hintRoot: integrationRoot })
    .then(({ policy }) => ({ generated: generatedPathMatchers(policy?.generatedPaths) }))
    .catch(() => ({ generated: [] as RegExp[] }));
  declaredPathsRead.set(integrationRoot, { at: Date.now(), paths });
  return paths;
}

async function bytesOf(root: string, inventory: string[]): Promise<number> {
  let total = 0;
  for (const path of inventory) {
    const facts = await stat(join(root, path)).catch(() => null);
    if (facts?.isFile()) total += facts.size;
  }
  return total;
}

/** Preserve a checkout: its commit, a bookmark that keeps it, and every file outside history. */
export async function archiveWorkspace(root: string, options: {
  reason?: string; now?: number; limitBytes?: number; limitFiles?: number;
} = {}): Promise<{ archive: WorkspaceArchive } | { refusal: string }> {
  const context = await workspaceContext(root).catch(() => null);
  if (!context) return { refusal: "not a SlipJay workspace (no Jujutsu identity)" };
  const integrationRoot = resolve(context.integration.root);
  const refusal = await archiveRefusal(root, integrationRoot, options);
  if (refusal) return refusal;

  const [name] = (await listWorkspaces(integrationRoot)).filter((workspace) => workspace.root && resolve(workspace.root) === resolve(root)).map((workspace) => workspace.name);
  const workspaceName = name ?? context.current.name;
  const createdAt = new Date(options.now ?? Date.now());
  const commitId = (await jj(root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "commit_id"])).trim();
  const changeId = (await jj(root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "change_id"])).trim();
  const baseCommitId = (await jj(root, ["--ignore-working-copy", "log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim();
  const inventory = await inventoryOf(root, integrationRoot);
  // Unchanged since its last archive: that archive is the answer, and nothing more is written.
  const current = await currentArchiveOf(root, integrationRoot, workspaceName, commitId, inventory).catch(() => null);
  if (current) return { archive: current };
  // Digests are taken after packing, below: a file rewritten during the pack would
  // otherwise leave transient bytes in the payload and the final bytes in the manifest.
  const id = createHash("sha256").update(`${integrationRoot}\n${workspaceName}\n${commitId}\n${createdAt.toISOString()}`).digest("hex").slice(0, 16);
  const bookmark = `slipjay-archive-${id}`;

  // The bookmark is what keeps the commits: without it the store may collect them.
  await jj(integrationRoot, ["bookmark", "create", bookmark, "-r", commitId]);

  let payload: WorkspaceArchive["payload"] = null;
  let inventoryDigests: Record<string, string> = {};
  if (inventory.length) {
    await mkdir(archivesHome(), { recursive: true, mode: 0o700 });
    const file = archivePayloadPath(id);
    // `./` before every entry: a file someone named `--exclude=*` is a name, never an option.
    const listing = inventory.map((path) => `./${path}`).join("\n");
    const packed = await run("tar", ["-czf", file, "--files-from", "-"], { cwd: root, input: listing });
    if (packed.code !== 0) {
      await rm(file, { force: true });
      await jj(integrationRoot, ["bookmark", "delete", bookmark]).catch(() => undefined);
      return { refusal: `its files outside history could not be packed: ${packed.stderr.trim().split("\n").slice(-1)[0] ?? "unknown error"}` };
    }
    // The payload must hold exactly what the inventory names: a packer that quietly dropped
    // entries would otherwise produce an archive whose manifest promises bytes it lacks.
    const listed = await run("tar", ["-tzf", file], { cwd: root });
    const packedFiles = new Set(listed.stdout.split("\n").map((entry) => entry.replace(/^\.\//, "")).filter((entry) => entry && !entry.endsWith("/")));
    const missing = inventory.filter((path) => !packedFiles.has(path));
    if (listed.code !== 0 || missing.length) {
      await rm(file, { force: true });
      await jj(integrationRoot, ["bookmark", "delete", bookmark]).catch(() => undefined);
      return { refusal: `its payload does not hold every file its inventory names (missing ${missing.slice(0, 3).join(", ") || "members unreadable"})` };
    }
    const bytes = readFileSync(file);
    syncPath(file);
    payload = { file, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
    // The payload is the authority: describe what it holds, not the checkout it came from.
    // A file rewritten while tar read it would otherwise leave old bytes in the payload and
    // new bytes in the manifest, and a restore would hand back the old ones.
    const extracted = await mkdtemp(join(tmpdir(), "slipjay-archive-"));
    try {
      const unpacked = await run("tar", ["-xpzf", file, "-C", extracted], { cwd: root });
      if (unpacked.code !== 0) {
        await rm(file, { force: true });
        await jj(integrationRoot, ["bookmark", "delete", bookmark]).catch(() => undefined);
        return { refusal: `its payload could not be read back to describe it: ${unpacked.stderr.trim().split("\n").slice(-1)[0] ?? "unknown error"}` };
      }
      inventoryDigests = await materialDigests(extracted, inventory);
    } finally {
      await rm(extracted, { recursive: true, force: true });
    }
    // Bytes another archive already holds are stored once; this record keeps its own name for them.
    await sharePayload(file, payload.sha256);
  }

  const archive: WorkspaceArchive = {
    version: ARCHIVE_VERSION, id, workspaceName, workspacePath: resolve(root), repository: integrationRoot,
    commitId, changeId, baseCommitId, createdAt: createdAt.toISOString(),
    reason: options.reason ?? "archived", inventory, inventoryDigests, payload, bookmark,
  };
  await mkdir(archivesHome(), { recursive: true, mode: 0o700 });
  // The manifest is written last: an archive a reader can find is one whose payload is complete.
  await writeWorkspaceJson(archivePath(id), archive);
  // Durably on disk before anyone may remove the checkout this archive stands for.
  syncPath(archivePath(id));
  syncPath(archivesHome());
  return { archive };
}

/**
 * What a set of files outside history actually is: their bytes, their mode and, for a
 * link, where it points. An archive that recorded only names could not tell a changed
 * file from the one it holds, and a release would then delete material it never kept.
 */
export async function materialDigests(root: string, inventory: string[]): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const path of inventory) {
    const facts = await lstat(join(root, path)).catch(() => null);
    if (!facts) continue;
    const hash = createHash("sha256");
    if (facts.isSymbolicLink()) {
      hash.update(`link:${await readlink(join(root, path)).catch(() => "unreadable")}`);
    } else if (facts.isFile()) {
      // Raw bytes, not a decoded string: two different byte sequences must never hash alike.
      const bytes = await readFile(join(root, path)).catch(() => null);
      if (bytes === null) {
        // Unreadable is not empty: record something no archive of a real file can match.
        digests[path] = "unreadable";
        continue;
      }
      hash.update(`file:${(facts.mode & 0o777).toString(8)}:`);
      hash.update(bytes);
    } else hash.update(`other:${(facts.mode & 0o777).toString(8)}`);
    digests[path] = hash.digest("hex");
  }
  return digests;
}

export async function readArchive(id: string): Promise<WorkspaceArchive | null> {
  try {
    return JSON.parse(await readFile(archivePath(id), "utf8")) as WorkspaceArchive;
  } catch {
    return null;
  }
}

export async function listArchives(): Promise<WorkspaceArchive[]> {
  const entries = await readdir(archivesHome()).catch(() => [] as string[]);
  const archives: WorkspaceArchive[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const archive = await readArchive(entry.slice(0, -".json".length));
    if (archive) archives.push(archive);
  }
  return archives.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Recreate a workspace from an archive: a fresh checkout at the archived commit,
 * with the payload unpacked on top. Dependencies are not archived; the first use
 * installs them, exactly as for a claimed spare.
 */
/**
 * The newest archive made for a checkout path. A harness resuming a released thread
 * knows the path, not which attempt archived it, so this is how it finds what to
 * restore without having to have kept the operation id.
 */
export async function latestArchiveFor(workspacePath: string): Promise<WorkspaceArchive | null> {
  const absolute = resolve(workspacePath);
  const archives = (await listArchives()).filter((archive) => resolve(archive.workspacePath) === absolute);
  for (const archive of archives.slice().reverse()) {
    // Its own payload file, or the stored copy of the same bytes: either restores it.
    if (archive.payload === null || existsSync(archive.payload.file) || existsSync(join(payloadStore(), archive.payload.sha256))) return archive;
  }
  return null;
}

export async function restoreArchive(id: string, options: { name?: string; path?: string } = {}): Promise<{ workspacePath: string; workspaceName: string; archive: WorkspaceArchive } | { refusal: string }> {
  const archive = await readArchive(id);
  if (!archive) return { refusal: `no archive ${id}` };
  if (!existsSync(archive.repository)) return { refusal: `the repository ${archive.repository} is not on this machine` };
  const name = options.name ?? `${archive.workspaceName}-restored`;
  const path = options.path ?? join(workspaceHome(), name);
  if (existsSync(path)) return { refusal: `${path} already exists` };
  // The files outside history are the only copy of what a person wrote there, so a
  // missing or altered payload is a refusal, never a quietly incomplete restore.
  // Bytes stored once are stored under their own name too: when the record's file is lost or altered, that copy restores.
  let payloadFile = archive.payload?.file;
  if (archive.inventory.length) {
    if (!archive.payload) return { refusal: `archive ${id} names files outside history but holds no payload` };
    const whole = await wholePayloadOf(archive.payload);
    if (!whole) return { refusal: existsSync(archive.payload.file) ? `archive ${id} has a payload that no longer matches its manifest` : `archive ${id} has lost its payload (${archive.payload.file})` };
    payloadFile = whole;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // The lock covers the whole restore, unpack included: a release that acquires it after the
  // registration exists but before the payload lands would see an empty checkout and retire it.
  const failure = await withWorkspaceTransaction(`allocate:${archive.repository}`, async (): Promise<string | null> => {
    await jj(archive.repository, ["workspace", "add", "--name", name, "--revision", archive.commitId, path]);
    if (!payloadFile) return null;
    const unpacked = await run("tar", ["-xpzf", payloadFile], { cwd: path });
    return unpacked.code === 0 ? null : `restored ${path}, but its files outside history did not unpack: ${unpacked.stderr.trim().split("\n").slice(-1)[0] ?? "unknown error"}`;
  }, { waitMs: 120_000 });
  if (failure) return { refusal: failure };
  // The pass's own record says a workspace came back, not only that one went away.
  await mkdir(stateHome(), { recursive: true, mode: 0o700 }).catch(() => undefined);
  await appendFile(archiveOutcomesPath(), `${JSON.stringify({
    requestId: archive.id, workspacePath: path, at: new Date().toISOString(),
    outcome: "restored", reason: `restored from ${archive.id}`, archiveId: archive.id,
  } satisfies ArchiveOutcome)}\n`).catch(() => undefined);
  return { workspacePath: path, workspaceName: name, archive };
}

/**
 * A release request: the harness holding a thread's binding says this workspace may
 * go, naming the workspace it means. SlipJay archives first and retires second, and
 * a request that cannot be honoured stays on disk to be retried, never acted on
 * half-way. Ownership arrives this way — pushed, with its own identity — rather than
 * by SlipJay reading another application's state.
 */
export type ArchiveRequest = {
  id: string;
  workspacePath: string;
  reason?: string;
  /** Remove the checkout once its archive is durable. */
  retire?: boolean;
  /** The binding the request came from; recorded now so a later generation can be told apart. */
  thread?: string;
  generation?: number;
  requestedAt: string;
  /** The archive already made for this request, so a waiting pass does not make another. */
  archiveId?: string;
  attempts?: number;
  lastError?: string | null;
};

export type ArchiveOutcome = {
  requestId: string;
  workspacePath: string;
  at: string;
  outcome: "archived" | "retired" | "restored" | "failed" | "skipped";
  reason: string;
  archiveId?: string;
};

export const archiveRequestsHome = (): string => join(stateHome(), "archive-requests");
export const archiveOutcomesPath = (): string => join(stateHome(), "archive-outcomes.jsonl");

/**
 * The requests a pass can honour, and the failures recorded for the ones it cannot read:
 * a caller reporting the pass has to name those too, not only the requests it processed.
 */
async function readRequests(): Promise<{
  requests: Array<{ file: string; request: ArchiveRequest }>;
  failures: ArchiveOutcome[];
}> {
  const entries = await readdir(archiveRequestsHome()).catch(() => [] as string[]);
  const requests: Array<{ file: string; request: ArchiveRequest }> = [];
  const failures: ArchiveOutcome[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const file = join(archiveRequestsHome(), entry);
    try {
      requests.push({ file, request: JSON.parse(await readFile(file, "utf8")) as ArchiveRequest });
    } catch (error) {
      // An unreadable request is reported and left in place: dropping it silently is the
      // failure the retry exists to prevent.
      const failure: ArchiveOutcome = {
        requestId: entry.slice(0, -".json".length), workspacePath: "", at: new Date().toISOString(),
        outcome: "failed", reason: `the request file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
      await appendFile(archiveOutcomesPath(), `${JSON.stringify(failure)}\n`).catch(() => undefined);
      failures.push(failure);
    }
  }
  return { requests, failures };
}

/**
 * Process every pending release request: archive it, retire it when the request asks
 * and the checkout is not in use, or record why not and keep the request for the next
 * pass. Every outcome is appended to one record, so the hourly pass can be inspected; one
 * for a request file that could not be read is returned with them, not only written.
 */
export async function processArchiveRequests(options: { now?: number; retire?: boolean } = {}): Promise<ArchiveOutcome[]> {
  const now = options.now ?? Date.now();
  // An unreadable request is recorded as it is met, so it needs no record here, but it is
  // still something this pass did and the caller reports it with the outcomes it processed.
  const { requests, failures } = await readRequests();
  const outcomes: ArchiveOutcome[] = [...failures];
  const record = async (outcome: ArchiveOutcome) => {
    outcomes.push(outcome);
    await mkdir(stateHome(), { recursive: true, mode: 0o700 });
    await appendFile(archiveOutcomesPath(), `${JSON.stringify(outcome)}\n`);
  };
  for (const { file, request } of requests) {
    const base = { requestId: request.id, workspacePath: request.workspacePath, at: new Date(now).toISOString() };
    try {
      if (!existsSync(request.workspacePath)) {
        await record({ ...base, outcome: "skipped", reason: "the checkout is already gone" });
        await rm(file, { force: true });
        continue;
      }
      // A null context is ambiguous: the checkout may have left SlipJay, or Jujutsu may have
      // failed for a moment. Dropping the request on the second reading would lose it, so it
      // is retried and reported instead.
      const context = await workspaceContext(request.workspacePath).catch(() => null);
      if (!context) {
        const reason = "its Jujutsu identity could not be read this pass; retrying next pass";
        await record({ ...base, outcome: "failed", reason });
        await writeRequestRetry(file, request, reason, now);
        continue;
      }
      // A request waiting for ownership keeps the archive it already made: re-archiving every
      // pass would mint a new id and a new retention bookmark each time.
      const existing = request.archiveId ? await readArchive(request.archiveId) : null;
      let archived = existing ? { archive: existing } : await archiveWorkspace(request.workspacePath, { reason: request.reason ?? "release request", now });
      if ("refusal" in archived) {
        await record({ ...base, outcome: "failed", reason: archived.refusal });
        await writeRequestRetry(file, request, archived.refusal, now);
        continue;
      }
      const archiveId = archived.archive.id;
      // Retirement waits for an ownership claim that can be validated against a resume: the
      // request names a thread and generation, but nothing here can prove they are still
      // current, and an idle thread holds no process to check.
      if (options.retire ?? request.retire) {
        await record({ ...base, outcome: "archived", reason: "archived; kept, because retirement needs an ownership claim this pass cannot validate", archiveId });
        await writeRequestRetry(file, { ...request, archiveId }, "archived; retirement waits for a validated ownership claim", now);
        continue;
      }
      // Recorded before the request is cleared: an interruption leaves one or the other, never neither.
      await record({ ...base, outcome: "archived", reason: "archived", archiveId });
      await rm(file, { force: true });
    } catch (error) {
      const reason = `the pass could not honour it: ${error instanceof Error ? error.message : String(error)}`;
      await record({ ...base, outcome: "failed", reason }).catch(() => undefined);
      await writeRequestRetry(file, request, reason, now).catch(() => undefined);
    }
  }
  return outcomes;
}

async function writeRequestRetry(file: string, request: ArchiveRequest, reason: string, now: number): Promise<void> {
  await writeWorkspaceJson(file, { ...request, attempts: (request.attempts ?? 0) + 1, lastError: reason, lastAttemptAt: new Date(now).toISOString() });
}

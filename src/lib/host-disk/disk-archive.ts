/**
 * Archiving a closed, expired Issue's run evidence before its directory is removed (SJ-226): every file of
 * at most 1 MiB (reports, logs, configs, the manifest) is copied into
 * `~/.slipjay/state/evidence/<issue>-<time>/files/` with a `provenance.json` naming each file's path,
 * size and SHA-256, following the convention of `preserveWorkspaceEvidence` (written as `<name>.partial`,
 * renamed once complete). Bigger files are the bulk being freed and are dropped, and counted. Small
 * files over 64 MiB in total, a copy that fails, or a directory that changes during the copy keep
 * everything: this throws, and the caller removes nothing.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { evidenceHome } from "../workspace/workspace-paths.ts";
import { MIB, takenLabelPath } from "./disk-plan.ts";

export const SMALL_FILE_BYTES: number = MIB;
export const MAX_ARCHIVE_BYTES: number = 64 * MIB;

export type ArchiveSummary = {
  directory: string;
  keptFiles: number;
  keptBytes: number;
  droppedFiles: number;
  droppedBytes: number;
  skipped: string[];
};

const LABEL = "manifest.json";

export type Inventory = {
  /** `ctimeMs` moves when a file is written or arrives, even with its modification time set back. */
  files: Array<{ path: string; bytes: number; mtimeMs: number; ctimeMs: number }>;
  links: Array<{ path: string; target: string }>;
  skipped: string[];
  /** What its `manifest.json` says, as a digest of the file; null when it has none that is a file. */
  label: string | null;
};

async function inventory(root: string): Promise<Inventory> {
  const found: Inventory = { files: [], links: [], skipped: [], label: null };
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, path);
      else if (entry.isSymbolicLink()) found.links.push({ path, target: await readlink(absolute) });
      else if (entry.isFile()) { const { size, mtimeMs, ctimeMs } = await lstat(absolute); found.files.push({ path, bytes: size, mtimeMs, ctimeMs }); }
      else found.skipped.push(path);
    }
  };
  await walk(root, "");
  if (found.files.some((file) => file.path === LABEL)) found.label = await sha256(join(root, LABEL)).catch(() => null);
  return found;
}

/**
 * What a run directory holds (SJ-331): every file's path, size and times, every link's target. Two readings are
 * equal only when nothing in it was written, added, removed or relabelled between them; moving the directory
 * itself changes none of it.
 */
export const evidenceInventory = inventory;
export const sameInventory = (a: Inventory, b: Inventory): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A removal that stopped at something it was not given to remove; `removed` is how many listed entries had gone by then. */
export class RemovalStopped extends Error {
  readonly removed: number;
  constructor(message: string, removed: number) { super(message); this.removed = removed; }
}

/**
 * Take a directory's label out of it, and answer how to put it back. This is the moment a removal begins, and it
 * is one step, a rename: whatever is the label at that step is what is taken, the file itself and not a copy, and
 * it is still on disk under a name of its own. Then it is read, and it must say exactly what the label said when
 * the removal was decided. A label written or replaced before that, by whatever means (a file its writer opened
 * long before the directory was set aside included), does not, and the removal stops with nothing gone. One
 * written after it is a write to a directory whose removal has begun, as late as one written once it has gone.
 */
async function takeLabel(directory: string, decided: string | null, changed: () => Error): Promise<void> {
  const to = takenLabelPath(directory);
  // One left by a pass that died is the next pass's to put back, never this one's to write over.
  if (decided === null || await there(to)) throw changed();
  await rename(join(directory, LABEL), to).catch(() => { throw changed(); });
  const said = await open(to, constants.O_RDONLY | constants.O_NOFOLLOW).then(async (handle) => {
    try {
      const info = await handle.stat();
      // Under a second name it is a label somewhere else as well: it is the directory's alone, or nothing goes.
      return info.isFile() && info.nlink === 1 ? digest(await handle.readFile()) : null;
    } finally { await handle.close(); }
  }, () => null);
  if (said !== decided) { await returnLabel(directory); throw changed(); }
}

const there = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

/**
 * Put a taken label back in its directory. False when it is still out: it could not be moved, or the directory
 * has been given another since, which is not this pass's to write over.
 */
export async function returnLabel(directory: string): Promise<boolean> {
  const label = join(directory, LABEL);
  return !await there(label) && rename(takenLabelPath(directory), label).then(() => true, () => false);
}

/**
 * Remove a run directory by removing exactly what an inventory of it lists, and nothing else (SJ-331). Its label
 * is taken first (see `takeLabel`): relabelled since the inventory was read, it keeps every file. Then each file
 * is looked at once more as it goes and must still be the file listed; directories are removed empty or not at
 * all. So a file written into it after the inventory was read is never deleted: it stops the removal, which
 * throws with the rest still in place and the label back in it, so what is left is still labelled. The label goes
 * last of all, once the directory has.
 */
export async function removeInventoried(directory: string, listed: Inventory): Promise<void> {
  // A file with a second name in the same directory changes when its first name goes: that change is this removal's own.
  const gone = new Set<string>();
  let removed = 0;
  const changed = (path: string) => new RemovalStopped(`${path} changed as the directory was being removed`, removed);
  const removeFile = async (file: Inventory["files"][number]): Promise<void> => {
    const path = join(directory, file.path);
    const info = await lstat(path);
    const known = gone.has(`${info.dev}:${info.ino}`);
    if (!info.isFile() || info.size !== file.bytes || info.mtimeMs !== file.mtimeMs || (!known && info.ctimeMs !== file.ctimeMs)) throw changed(file.path);
    await unlink(path);
    removed += 1;
    gone.add(`${info.dev}:${info.ino}`);
  };
  const removeLink = async (link: Inventory["links"][number]): Promise<void> => {
    const path = join(directory, link.path);
    if (await readlink(path) !== link.target) throw changed(link.path);
    await unlink(path);
    removed += 1;
  };
  const label = (entry: { path: string }) => entry.path === LABEL;
  // A label that is a link is kept somewhere this cannot hold still: such a directory is never given to be removed.
  if (listed.links.some(label)) throw changed(LABEL);
  const labelled = listed.files.some(label);
  if (labelled) await takeLabel(directory, listed.label, () => changed(LABEL));
  try {
    for (const file of listed.files) if (!label(file)) await removeFile(file);
    for (const link of listed.links) await removeLink(link);
    for (const name of listed.skipped) {
      const info = await lstat(join(directory, name));
      if (info.isFile() || info.isDirectory() || info.isSymbolicLink()) throw changed(name);
      await unlink(join(directory, name));
      removed += 1;
    }
    // What is left is directories, now empty. Anything else arrived after the inventory was read.
    const emptied = async (current: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (!entry.isDirectory()) throw new RemovalStopped(`${name} arrived as the directory was being removed`, removed);
        await emptied(join(current, entry.name), name);
        await rmdir(join(current, entry.name));
      }
    };
    await emptied(directory, "");
    await rmdir(directory);
  } catch (error) {
    // Left where it was taken to, it is put back by the next pass: the caller leaves the directory aside for it.
    if (labelled) await returnLabel(directory);
    throw error;
  }
  if (labelled) await unlink(takenLabelPath(directory));
}

const digest = (content: Buffer): string => createHash("sha256").update(content).digest("hex");
const sha256 = async (path: string): Promise<string> => digest(await readFile(path));
const safe = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, "_");

/** Copy the small files of `directory` into the evidence home; the directory itself is not touched. */
export async function archiveEvidence(directory: string, manifest: { issue: string; owner: string }, now: number = Date.now()): Promise<ArchiveSummary> {
  const before = await inventory(directory);
  const small = before.files.filter((file) => file.bytes <= SMALL_FILE_BYTES);
  const dropped = before.files.filter((file) => file.bytes > SMALL_FILE_BYTES);
  const total = small.reduce((sum, file) => sum + file.bytes, 0);
  if (total > MAX_ARCHIVE_BYTES) {
    throw new Error(`its small files total ${Math.ceil(total / MIB)} MiB, more than the ${MAX_ARCHIVE_BYTES / MIB} MiB an archive keeps`);
  }
  const target = join(evidenceHome(), `${safe(manifest.issue)}-${new Date(now).toISOString().replace(/[:.]/g, "-")}`);
  const partial = `${target}.partial`;
  try {
    await rm(partial, { recursive: true, force: true });
    const recorded: Array<{ path: string; bytes: number; sha256: string }> = [];
    for (const file of small) {
      const destination = join(partial, "files", file.path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      const digest = await sha256(join(directory, file.path));
      await copyFile(join(directory, file.path), destination);
      if (await sha256(destination) !== digest) throw new Error(`the copy of ${file.path} does not match it`);
      recorded.push({ path: file.path, bytes: file.bytes, sha256: digest });
    }
    // A directory still being written is not finished evidence: compare before the copy is kept.
    const after = await inventory(directory);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error("it changed while it was being archived");
    await mkdir(partial, { recursive: true, mode: 0o700 });
    await writeFile(join(partial, "provenance.json"), `${JSON.stringify({
      version: 1, kind: "run-evidence", issue: manifest.issue, owner: manifest.owner, source: directory,
      preservedAt: new Date(now).toISOString(), files: recorded, links: before.links, skipped: before.skipped,
      dropped: dropped.map(({ path, bytes }) => ({ path, bytes })),
    }, null, 2)}\n`, { mode: 0o600 });
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    directory: target, keptFiles: small.length, keptBytes: total, droppedFiles: dropped.length,
    droppedBytes: dropped.reduce((sum, file) => sum + file.bytes, 0), skipped: before.skipped,
  };
}

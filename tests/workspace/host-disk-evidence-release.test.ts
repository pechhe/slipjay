import assert from "node:assert/strict";
import { closeSync, existsSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { cp, link, lstat, mkdir, open, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { diskLines } from "../../src/launcher/disk-command.ts";
import { BuildRefusal } from "../../src/lib/build/tracker.ts";
import type { BuildReader } from "../../src/lib/build/tracker.ts";
import { readDiskConfig } from "../../src/lib/host-disk/disk-config.ts";
import type { DiskConfig } from "../../src/lib/host-disk/disk-config.ts";
import { writeDiskHeartbeat } from "../../src/lib/host-disk/disk-heartbeat.ts";
import { archiveEvidence, evidenceInventory, RemovalStopped, removeInventoried } from "../../src/lib/host-disk/disk-archive.ts";
import { hostDisk, lastChange } from "../../src/lib/host-disk/host-disk.ts";
import type { HostDiskOptions } from "../../src/lib/host-disk/host-disk.ts";
import { evidenceHome, stateHome } from "../../src/lib/workspace/workspace-paths.ts";
import { project } from "../support/workspace-project.ts";

/** SJ-331: when run evidence is released. Pins hold while their Spec is open; a directory nobody labelled is stamped, then expires. */
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const iso = (time: number) => new Date(time).toISOString();

let base: string;
let config: DiskConfig;
beforeEach(async () => {
  for (const path of [evidenceHome(), join(stateHome(), "disk-leaving.json")]) await rm(path, { recursive: true, force: true });
  base = await mkdtemp(join(tmpdir(), "slipjay-evidence-release-"));
  await mkdir(join(base, "runs"));
  await writeDiskHeartbeat({ at: NOW, floorBytes: 0, level: "ok", failures: 0 });
  config = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, ballast: { path: join(base, "ballast"), bytes: 0 }, runRoot: join(base, "runs"), scratchRoots: [], regenerable: [] } });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

/** A fixture can date a file's contents but not the moment it arrived, so these cases read the walk by contents alone; the cases about arrival use the real one. */
const changedByContents = (path: string) => lastChange(path, undefined, (info) => info.mtimeMs);
const pass = (options: HostDiskOptions = {}, now: number = NOW) => hostDisk({
  config, now, readUsage: async () => ({ percent: 50, totalBytes: 1000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }), integrationRoots: async () => [], ...options,
  host: { holders: async () => [], issueClosed: async () => true, lastChange: changedByContents, dockerVolumes: async () => [], loopImages: async () => [], ...options.host },
  ops: { held: async () => false, ...options.ops },
});
const rowFor = (outcome: Awaited<ReturnType<typeof hostDisk>>, path: string) => {
  assert.ok(outcome.state !== "busy");
  return outcome.results.find((row) => row.path === path)!;
};

/** A run directory, its files last changed `changedDaysAgo` days before NOW. */
async function runDirectory(name: string, manifest: Record<string, unknown> | null, changedDaysAgo: number = 0): Promise<string> {
  const dir = join(base, "runs", name);
  await mkdir(join(dir, "cells"), { recursive: true });
  await writeFile(join(dir, "cells", "result.json"), "{}");
  if (manifest) await writeFile(join(dir, "manifest.json"), JSON.stringify({ issue: name, owner: "henry", created: "2026-10-01T00:00:00Z", ...manifest }));
  const changed = new Date(NOW - changedDaysAgo * DAY);
  for (const path of [join(dir, "cells", "result.json"), join(dir, "cells")]) await utimes(path, changed, changed);
  return dir;
}

test("a pinned directory whose Spec is closed leaves at its expiry, or 14 days after Forge closed the Spec", async () => {
  const expired = await runDirectory("expired", { pin: true, forgeNumber: 1, expires: "2026-12-01" });
  const unexpired = await runDirectory("unexpired", { pin: true, forgeNumber: 2, expires: "2027-01-01" });
  const closedLongAgo = await runDirectory("closed-long-ago", { pin: true, forgeNumber: 3 });
  const closedLately = await runDirectory("closed-lately", { pin: true, forgeNumber: 4 });
  const undated = await runDirectory("undated", { pin: true, forgeNumber: 5 });
  const closedAt: Record<number, number | null> = { 1: NOW - 2 * DAY, 2: NOW - 60 * DAY, 3: NOW - 15 * DAY, 4: NOW - 13 * DAY, 5: null };
  const host = { issueClosedAt: async (number: number) => closedAt[number] ?? null };

  const planned = await pass({ plan: true, host });
  assert.deepEqual([expired, unexpired, closedLongAgo, closedLately, undated].map((path) => rowFor(planned, path).action), ["archive-and-prune", "report", "archive-and-prune", "report", "report"]);
  assert.match(rowFor(planned, expired).reason, /its pin released, Issue closed and expired 2026-12-01/);
  assert.match(rowFor(planned, closedLongAgo).reason, /expired 2026-12-09, 14 days after it closed/);
  assert.match(rowFor(planned, closedLately).reason, /pinned; no expiry recorded: it leaves 2026-12-11, 14 days after its Issue closed/);
  assert.match(rowFor(planned, undated).reason, /Forge names no date its Issue closed/);
  assert.match(rowFor(planned, unexpired).reason, /pinned; not expired until 2027-01-01/);

  const applied = await pass({ host });
  assert.deepEqual([expired, closedLongAgo].map((path) => rowFor(applied, path).outcome), ["archived", "archived"]);
  assert.deepEqual([expired, unexpired, closedLongAgo, closedLately, undated].map((path) => existsSync(path)), [false, true, false, true, true]);
  // The day after its fourteen are up, the recently closed one goes too.
  const later = await pass({ host }, NOW + 2 * DAY);
  assert.equal(rowFor(later, closedLately).outcome, "archived");
});

test("a pinned directory whose Spec is landed, open or unreadable is kept, however long ago it expired", async () => {
  const open = await runDirectory("open", { pin: true, forgeNumber: 1, expires: "2026-01-01" });
  const unreadable = await runDirectory("unreadable", { pin: true, forgeNumber: 2, expires: "2026-01-01" });
  const outcome = await pass({ host: { issueClosed: async (number: number) => number === 1 ? false : null } });
  assert.match(rowFor(outcome, open).reason, /pinned, and its Issue is not closed/);
  assert.match(rowFor(outcome, unreadable).reason, /pinned; the Issue's state cannot be read/);
  assert.equal(existsSync(open) && existsSync(unreadable), true);
});

test("a pin, a Forge number or a date changed between the plan and the removal is judged again, by the rules that planned it", async () => {
  // Each was planned to leave: pinned to a closed Spec, expired. Before the pass applies, its owner changes the manifest.
  const label = (name: string, extra: Record<string, unknown>) => ({ issue: name, owner: "henry", created: "2026-10-01T00:00:00Z", ...extra });
  const changes: Record<string, Record<string, unknown>> = {
    "made-standing": { pin: true, expires: "2026-12-01" },
    "moved-to-open": { pin: true, forgeNumber: 2, expires: "2026-12-01" },
    "closed-lately": { pin: true, forgeNumber: 3 },
    "still-closed": { pin: true, forgeNumber: 1, expires: "2026-11-01" },
    "unpinned-open": { forgeNumber: 2, expires: "2026-12-01" },
  };
  const dirs: Record<string, string> = {};
  for (const name of Object.keys(changes)) dirs[name] = await runDirectory(name, name === "closed-lately" ? { pin: true, forgeNumber: 1 } : { pin: true, forgeNumber: 1, expires: "2026-12-01" });
  const host = { issueClosed: async (number: number) => number !== 2, issueClosedAt: async (number: number) => number === 3 ? NOW - 2 * DAY : NOW - 30 * DAY };
  const planned = await pass({ plan: true, host });
  assert.deepEqual(Object.values(dirs).map((path) => rowFor(planned, path).action), Array.from({ length: 5 }, () => "archive-and-prune"));

  let changed = false;
  const outcome = await pass({ host, ops: { held: async () => {
    if (!changed) { changed = true; for (const [name, extra] of Object.entries(changes)) await writeFile(join(dirs[name]!, "manifest.json"), JSON.stringify(label(name, extra))); }
    return false;
  } } });
  const detail = (name: string) => rowFor(outcome, dirs[name]!).detail;
  assert.match(detail("made-standing"), /judged again at removal: pinned with no Forge number: a standing keep/);
  assert.match(detail("moved-to-open"), /judged again at removal: pinned, and its Issue is not closed/);
  assert.match(detail("closed-lately"), /judged again at removal: pinned; no expiry recorded: it leaves 2026-12-22, 14 days after its Issue closed/, "the date is worked out from the Issue it names now");
  assert.match(detail("unpinned-open"), /judged again at removal: the Issue is not closed/);
  assert.equal(rowFor(outcome, dirs["still-closed"]!).outcome, "archived", "a change that leaves it expired and closed does not keep it");
  assert.deepEqual(Object.keys(changes).map((name) => existsSync(dirs[name]!)), [true, true, true, false, true]);
});

test("a pin with no Forge number is a standing keep: never released, and listed with its size", async () => {
  const asset = await runDirectory("travel-store", { pin: true, expires: "2026-01-01" });
  const planned = await pass({ plan: true, host: { sizeOf: async () => 5 * 1024 * 1024 } });
  assert.ok(planned.state === "planned");
  assert.equal(rowFor(planned, asset).action, "report");
  assert.equal(rowFor(planned, asset).standingKeep, true);
  const lines = diskLines(planned, true);
  assert.ok(lines.some((line) => line === `report\tevidence\t5.0 MB\thenry\t${asset}\tpinned with no Forge number: a standing keep`), lines.join("\n"));
  assert.ok(lines.includes("disk\tstanding keeps: 1 pinned run directory with no Forge number, 5.0 MB, never released"));
  // A year on, with its date long past, it is still there.
  await pass({}, NOW + 365 * DAY);
  assert.equal(existsSync(asset), true);
});

test("a manifest with no expiry and no pin follows the same 14 days once its Issue is closed", async () => {
  const closed = await runDirectory("closed", { forgeNumber: 1 });
  const outcome = await pass({ host: { issueClosedAt: async () => NOW - 20 * DAY } });
  assert.equal(rowFor(outcome, closed).outcome, "archived");
});

test("--plan lists a run directory with no manifest and writes nothing; an applying pass stamps it at least 14 days out", async () => {
  const idle = await runDirectory("idle", null, 90);
  const recent = await runDirectory("recent", null, 2);
  const planned = await pass({ plan: true });
  assert.deepEqual([idle, recent].map((path) => rowFor(planned, path).action), ["stamp", "stamp"]);
  assert.match(rowFor(planned, idle).reason, /stamped to expire 2026-12-24 \(last changed 2026-09-11/);
  assert.match(rowFor(planned, recent).reason, /stamped to expire 2027-01-07 \(last changed 2026-12-08/);
  assert.equal(existsSync(join(idle, "manifest.json")) || existsSync(join(recent, "manifest.json")), false, "--plan writes nothing");

  const applied = await pass();
  assert.deepEqual([idle, recent].map((path) => rowFor(applied, path).outcome), ["stamped", "stamped"]);
  const stamp = JSON.parse(await readFile(join(idle, "manifest.json"), "utf8"));
  assert.deepEqual([stamp.issue, stamp.stamped, stamp.created, stamp.expires], ["idle", iso(NOW), iso(NOW), iso(NOW + 14 * DAY)]);
  assert.equal(stamp.forgeNumber ?? stamp.pin, undefined);
  assert.equal(JSON.parse(await readFile(join(recent, "manifest.json"), "utf8")).expires, iso(NOW - 2 * DAY + 30 * DAY), "30 days after its last change, when that is later");
  // Until its date, later passes neither walk it again nor touch it.
  const walked: string[] = [];
  const waiting = await pass({ host: { lastChange: async (path: string) => { walked.push(path); return 0; } } }, NOW + 13 * DAY);
  assert.match(rowFor(waiting, idle).reason, /stamped by the pass; not expired until/);
  assert.deepEqual(walked, []);
  assert.equal(existsSync(idle), true);
});

test("a stamped directory is archived and removed at its date, unless a file changed after the stamp or a process holds it", async () => {
  const untouched = await runDirectory("untouched", null, 90);
  const edited = await runDirectory("edited", null, 90);
  const held = await runDirectory("held", null, 90);
  await pass();
  const stampedExpiry = JSON.parse(await readFile(join(edited, "manifest.json"), "utf8")).expires;
  // Five days after the stamp, someone writes into one of them.
  const touched = new Date(NOW + 5 * DAY);
  await writeFile(join(edited, "cells", "late.json"), "{}");
  await utimes(join(edited, "cells", "late.json"), touched, touched);
  await utimes(join(edited, "cells"), touched, touched);

  const due = NOW + 15 * DAY;
  const holders = async (path: string) => path === held ? [{ pid: 7, command: "python", cwd: held }] : [];
  const planned = await pass({ plan: true, host: { holders } }, due);
  assert.deepEqual([untouched, edited, held].map((path) => rowFor(planned, path).action), ["archive-and-prune", "stamp", "report"]);
  assert.match(rowFor(planned, edited).reason, /it changed 2026-12-15, so its expiry moves to 2027-01-14/);
  assert.match(rowFor(planned, held).reason, /held by a live process: pid 7/);
  assert.equal(JSON.parse(await readFile(join(edited, "manifest.json"), "utf8")).expires, stampedExpiry, "--plan moves no date");

  const applied = await pass({ host: { holders } }, due);
  assert.deepEqual([untouched, edited, held].map((path) => rowFor(applied, path).outcome), ["archived", "stamped", "kept"]);
  assert.deepEqual([untouched, edited, held].map((path) => existsSync(path)), [false, true, true]);
  const moved = JSON.parse(await readFile(join(edited, "manifest.json"), "utf8"));
  assert.deepEqual([moved.stamped, moved.expires], [iso(NOW), iso(NOW + 35 * DAY)], "the stamp stays; the date moves to 30 days after the change");
  // With nothing further written, it goes when the moved date passes.
  const final = await pass({}, NOW + 36 * DAY);
  assert.equal(rowFor(final, edited).outcome, "archived");
  assert.equal(existsSync(edited), false);
});

test("a manifest written by its owner after the plan is never overwritten by the stamp", async () => {
  const dir = await runDirectory("late-label", null, 90);
  const own = JSON.stringify({ issue: "late-label", owner: "henry", created: "2026-12-10T00:00:00Z", forgeNumber: 9, pin: true });
  let written = false;
  const outcome = await pass({ ops: { readManifest: async () => {
    // The plan saw no manifest; the run's tool writes one before the pass applies.
    if (!written) { written = true; await writeFile(join(dir, "manifest.json"), own); }
    return { manifest: JSON.parse(own) };
  } } });
  assert.equal(rowFor(outcome, dir).outcome, "kept");
  assert.equal(await readFile(join(dir, "manifest.json"), "utf8"), own);
});

test("a stamped manifest that comes to name another issue is somebody's: its date is not moved and it is not removed", async () => {
  const moving = await runDirectory("moving", null, 90);
  const due = await runDirectory("due", null, 90);
  await pass();
  // Both fall due; one has a late write, so the plan would move its date on.
  await writeFile(join(moving, "cells", "late.json"), "{}");
  for (const path of [join(moving, "cells", "late.json"), join(moving, "cells")]) await utimes(path, new Date(NOW + 5 * DAY), new Date(NOW + 5 * DAY));
  const later = NOW + 15 * DAY;
  const planned = await pass({ plan: true }, later);
  assert.deepEqual([moving, due].map((path) => rowFor(planned, path).action), ["stamp", "archive-and-prune"]);
  // Before the pass applies, each is renamed in its manifest, the stamp left as it was.
  const renamed: Record<string, string> = {};
  for (const dir of [moving, due]) {
    renamed[dir] = JSON.stringify({ ...JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")), issue: "YS-1" });
  }
  let changed = false;
  const outcome = await pass({ ops: { held: async () => {
    if (!changed) { changed = true; for (const dir of [moving, due]) await writeFile(join(dir, "manifest.json"), renamed[dir]!); }
    return false;
  }, readManifest: async (path: string) => {
    // A stamp row asks no holder, so the change is made here too, whichever is asked first.
    if (!changed) { changed = true; for (const dir of [moving, due]) await writeFile(join(dir, "manifest.json"), renamed[dir]!); }
    return { manifest: JSON.parse(await readFile(join(path, "manifest.json"), "utf8")) };
  } } }, later);
  for (const dir of [moving, due]) {
    assert.equal(rowFor(outcome, dir).outcome, "kept");
    assert.match(rowFor(outcome, dir).detail, /manifest names issue YS-1, not/);
    assert.equal(await readFile(join(dir, "manifest.json"), "utf8"), renamed[dir], "left exactly as its owner wrote it");
  }
});

test("a file written, or copied in with its old date, after the plan keeps a stamped directory that had fallen due", async () => {
  const written = await runDirectory("written", null, 90);
  const copied = await runDirectory("copied", null, 90);
  const quiet = await runDirectory("quiet", null, 90);
  await pass();
  const due = NOW + 15 * DAY;
  // The fixture's files arrived a moment ago, so the plan is read by contents; the removal is judged by the real walk
  // from a moment before it, as a pass that planned minutes earlier would.
  let applying = false;
  let started = 0;
  const host = { lastChange: async (path: string) => {
    if (!applying) return changedByContents(path);
    const real = await lastChange(path);
    return real !== null && real >= started ? due : NOW - 90 * DAY;
  } };
  const outcome = await pass({ host, ops: { held: async () => {
    if (!applying) {
      applying = true;
      started = Date.now();
      await writeFile(join(written, "cells", "late.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
      // `cp -p` beside the manifest: the copy carries a modification time ninety days old, and the directory's own
      // time, which the stamp itself moves, says nothing.
      await cp(join(copied, "cells", "result.json"), join(copied, "restored.json"), { preserveTimestamps: true });
    }
    return false;
  } } }, due);
  assert.deepEqual([written, copied, quiet].map((path) => rowFor(outcome, path).outcome), ["stamped", "stamped", "archived"]);
  assert.match(rowFor(outcome, copied).detail, /it changed 2026-12-25, so its expiry moves to 2027-01-24/);
  assert.deepEqual([existsSync(join(written, "cells", "late.bin")), existsSync(join(copied, "restored.json")), existsSync(quiet)], [true, true, false]);
});

test("through the real Forge reader a landed Spec keeps its evidence and an accepted one releases it", async () => {
  const f = await project({ policy: { tracker: "forge" } });
  try {
    const landed = await runDirectory("landed", { pin: true, forgeNumber: 11, expires: "2026-12-01" });
    const accepted = await runDirectory("accepted", { pin: true, forgeNumber: 12 });
    const missing = await runDirectory("missing", { pin: true, forgeNumber: 13, expires: "2026-12-01" });
    const items: Record<number, Record<string, unknown>> = {
      11: { id: "a", number: 11, kind: "spec", status: "landed", parentId: null, title: "Landed", closedAt: null, timeline: [] },
      12: { id: "b", number: 12, kind: "spec", status: "accepted", parentId: null, title: "Accepted", closedAt: null, timeline: [
        { kind: "status_changed", occurredAt: iso(NOW - 40 * DAY), detail: JSON.stringify({ from: "ready", to: "landed" }) },
        { kind: "status_changed", occurredAt: iso(NOW - 20 * DAY), detail: JSON.stringify({ from: "landed", to: "accepted" }) },
      ] },
    };
    const reads: number[] = [];
    const readBuild: BuildReader = async (_action, input) => {
      reads.push(input.number as number);
      const found = items[input.number as number];
      if (!found) throw new BuildRefusal("read", "build_item_unavailable");
      return found;
    };
    const outcome = await hostDisk({ config, now: NOW, cwd: f.repo, readBuild, integrationRoots: async () => [],
      readUsage: async () => ({ percent: 50, totalBytes: 1000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }),
      host: { holders: async () => [], dockerVolumes: async () => [], loopImages: async () => [] }, ops: { held: async () => false } });
    assert.match(rowFor(outcome, landed).reason, /pinned, and its Issue is not closed/);
    assert.equal(rowFor(outcome, accepted).outcome, "archived", rowFor(outcome, accepted).detail);
    assert.match(rowFor(outcome, accepted).reason, /expired 2026-12-04, 14 days after it closed/);
    assert.match(rowFor(outcome, missing).reason, /state cannot be read/);
    assert.deepEqual([landed, accepted, missing].map((path) => existsSync(path)), [true, false, true]);
    assert.deepEqual(reads.sort(), [11, 12, 12, 12, 13], "Forge is read once for each item to plan, and for the one a removal turns on again before it is archived and once more after");
  } finally { await f.dispose(); }
});

test("an Issue reopened between the plan and the removal keeps its evidence: Forge is read again, not remembered", async () => {
  const reopened = await runDirectory("reopened", { pin: true, forgeNumber: 21, expires: "2026-12-01" });
  const f = await project({ policy: { tracker: "forge" } });
  try {
    const item = (status: string) => ({ id: "r", number: 21, kind: "spec", status, parentId: null, title: "Reopened", closedAt: null, timeline: [{ kind: "status_changed", occurredAt: iso(NOW - 20 * DAY), detail: JSON.stringify({ from: "landed", to: "accepted" }) }] });
    let reads = 0;
    // Accepted when the plan reads it; back at landed, its acceptance withdrawn, by the time the pass removes.
    const readBuild: BuildReader = async () => item(reads++ === 0 ? "accepted" : "landed");
    const outcome = await hostDisk({ config, now: NOW, cwd: f.repo, readBuild, integrationRoots: async () => [],
      readUsage: async () => ({ percent: 50, totalBytes: 1000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }),
      host: { holders: async () => [], dockerVolumes: async () => [], loopImages: async () => [] }, ops: { held: async () => false } });
    assert.equal(rowFor(outcome, reopened).outcome, "kept");
    assert.match(rowFor(outcome, reopened).detail, /judged again at removal: pinned, and its Issue is not closed/);
    assert.equal(existsSync(join(reopened, "cells", "result.json")), true);
    assert.equal(reads, 2);
  } finally { await f.dispose(); }
});

test("an Issue reopened while its evidence is being archived keeps it: Forge is asked once more behind the fence", async () => {
  const reopened = await runDirectory("reopened-late", { pin: true, forgeNumber: 22, expires: "2026-12-01" });
  const f = await project({ policy: { tracker: "forge" } });
  try {
    const item = (status: string) => ({ id: "r", number: 22, kind: "spec", status, parentId: null, title: "Reopened late", closedAt: null, timeline: [{ kind: "status_changed", occurredAt: iso(NOW - 20 * DAY), detail: JSON.stringify({ from: "landed", to: "accepted" }) }] });
    let status = "accepted";
    let reads = 0;
    const readBuild: BuildReader = async () => { reads += 1; return item(status); };
    const outcome = await hostDisk({ config, now: NOW, cwd: f.repo, readBuild, integrationRoots: async () => [],
      readUsage: async () => ({ percent: 50, totalBytes: 1000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }),
      host: { holders: async () => [], dockerVolumes: async () => [], loopImages: async () => [] },
      // Its acceptance is withdrawn while the copy is being made: after the verdict the removal was begun on.
      ops: { held: async () => false, archive: async (...args) => { const made = await archiveEvidence(...args); status = "landed"; return made; } } });
    assert.equal(rowFor(outcome, reopened).outcome, "kept");
    assert.match(rowFor(outcome, reopened).detail, /kept everything: judged again once it was archived: pinned, and its Issue is not closed/);
    assert.equal(existsSync(join(reopened, "cells", "result.json")), true);
    assert.equal(reads, 3);
    // The copy made of it is withdrawn, and nothing is left aside or recorded as leaving.
    assert.deepEqual(await readdir(evidenceHome()).catch(() => []), []);
    assert.deepEqual(await readdir(join(base, "runs")), ["reopened-late"]);
    assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
  } finally { await f.dispose(); }
});

// The wait below reads /proc for the moment the process has the file open.
test.skipIf(process.platform !== "linux")("a run root reached through a link still sees who holds a file open in it", async () => {
  const held = await runDirectory("held-open", { forgeNumber: 1, expires: "2026-12-01" });
  const free = await runDirectory("free", { forgeNumber: 2, expires: "2026-12-01" });
  await symlink(join(base, "runs"), join(base, "runs-link"));
  const linked = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, ballast: { path: join(base, "ballast"), bytes: 0 }, runRoot: join(base, "runs-link"), scratchRoots: [], regenerable: [] } });
  // Working somewhere else, with one artifact of the run open: the host names that file by where it really is.
  const descriptor = openSync(join(held, "cells", "result.json"), "r");
  const child = spawn("sleep", ["60"], { cwd: tmpdir(), stdio: [descriptor, "ignore", "ignore"] });
  closeSync(descriptor);
  try {
    const there = join(await realpath(held), "cells", "result.json");
    while (await readlink(`/proc/${child.pid}/fd/0`).catch(() => "") !== there) await new Promise((resolve) => setTimeout(resolve, 5));
    // The real readers of who holds what: nothing here is told.
    const outcome = await hostDisk({ config: linked, now: NOW, readUsage: async () => ({ percent: 50, totalBytes: 1000 * 1024 ** 3, freeBytes: 500 * 1024 ** 3 }), integrationRoots: async () => [],
      host: { issueClosed: async () => true, dockerVolumes: async () => [], loopImages: async () => [] } });
    assert.match(rowFor(outcome, join(base, "runs-link", "held-open")).reason, /held by a live process: pid \d+ \(sleep\)/);
    assert.equal(rowFor(outcome, join(base, "runs-link", "free")).outcome, "archived", rowFor(outcome, join(base, "runs-link", "free")).detail);
    assert.deepEqual([existsSync(join(held, "cells", "result.json")), existsSync(free)], [true, false]);
  } finally { child.kill(); }
});

test("what happens to a directory while it is being archived keeps it: a process entering it, a pin, a late file", async () => {
  const entered = await runDirectory("entered", { forgeNumber: 1, expires: "2026-12-01" });
  const pinned = await runDirectory("pinned", { forgeNumber: 2, expires: "2026-12-01" });
  const written = await runDirectory("written", { forgeNumber: 3, expires: "2026-12-01" });
  const quiet = await runDirectory("quiet", { forgeNumber: 4, expires: "2026-12-01" });
  const standing = JSON.stringify({ issue: "pinned", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  const asked: string[] = [];
  const recorded: Array<{ path: string; aside: string; ino: number }> = [];
  const outcome = await pass({ ops: {
    // The archive is complete, and judged on what was there: each change comes after it and before the removal.
    archive: async (directory, manifest, now) => {
      const summary = await archiveEvidence(directory, manifest, now);
      if (directory === pinned) await writeFile(join(pinned, "manifest.json"), standing);
      if (directory === written) await cp(join(written, "cells", "result.json"), join(written, "cells", "late.json"), { preserveTimestamps: true });
      return summary;
    },
    // Nobody is in it when the pass first asks; a process is by the time it has been archived.
    held: async (path) => {
      asked.push(path);
      // While it waits aside, the pass has it on record: the proof a later pass needs to put it back if this one dies.
      if (path.includes(".leaving-")) recorded.push(...JSON.parse(await readFile(join(stateHome(), "disk-leaving.json"), "utf8")) as typeof recorded);
      return path !== entered && path.includes("entered");
    },
  } });
  assert.deepEqual([entered, pinned, written, quiet].map((path) => rowFor(outcome, path).outcome), ["kept", "kept", "kept", "archived"]);
  assert.match(rowFor(outcome, entered).detail, /a process entered it while it was being archived/);
  assert.match(rowFor(outcome, pinned).detail, /judged again once it was archived: pinned with no Forge number: a standing keep/);
  assert.match(rowFor(outcome, written).detail, /it changed while it was being judged and archived/);
  // Each is back under its own name, whole, with what was done to it; nothing is left set aside, and no copy of a kept one is kept.
  assert.deepEqual((await readdir(join(base, "runs"))).sort(), ["entered", "pinned", "written"]);
  assert.equal(await readFile(join(pinned, "manifest.json"), "utf8"), standing);
  assert.deepEqual([existsSync(join(entered, "cells", "result.json")), existsSync(join(written, "cells", "late.json"))], [true, true]);
  assert.deepEqual((await readdir(evidenceHome())).map((name) => name.split("-")[0]), ["quiet"]);
  // The second question is asked of the directory where it waits, out of reach of its own path.
  assert.ok(asked.some((path) => /\/\.entered\.leaving-\d+$/.test(path)), asked.join(" "));
  assert.deepEqual(recorded.map((entry) => [entry.path, entry.aside === asked.find((path) => path.includes(`.${entry.path.split("/").at(-1)}.leaving-`))]).sort(), [[entered, true], [quiet, true], [written, true]]);
  assert.equal(recorded.find((entry) => entry.path === entered)!.ino, (await lstat(entered)).ino);
  assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
  // The pinned one is now a standing keep, and says so on the next pass.
  assert.match(rowFor(await pass(), pinned).reason, /standing keep/);
});

test("a file written into a directory once it is set aside, while Forge or its holders are asked, keeps the whole directory", async () => {
  const during = await runDirectory("during", { forgeNumber: 1, expires: "2026-12-01" });
  const after = await runDirectory("after", { forgeNumber: 2, expires: "2026-12-01" });
  // Neither has a file small enough to matter: what the archive drops is gone for good if the directory goes.
  for (const dir of [during, after]) await writeFile(join(dir, "cells", "bulk.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
  const aside = async (name: string) => join(base, "runs", (await readdir(join(base, "runs"))).find((entry) => entry.startsWith(`.${name}.leaving-`))!);
  const outcome = await pass({
    // Forge takes its time over the last question: a process that kept the directory open writes a log and closes it.
    host: { issueClosed: async (number) => {
      if (number === 1 && !existsSync(during)) await writeFile(join(await aside("during"), "late-log.txt"), "written while Forge was asked");
      return true;
    } },
    // The other is written into as its holders are asked: the last question before the directory is read the last time.
    ops: { held: async (path) => {
      if (path.includes(".after.leaving-")) await writeFile(join(path, "cells", "late-log.txt"), "written while holders were asked");
      return false;
    } },
  });
  for (const dir of [during, after]) {
    assert.equal(rowFor(outcome, dir).outcome, "kept");
    assert.match(rowFor(outcome, dir).detail, /it changed while it was being judged and archived/);
    assert.deepEqual([existsSync(join(dir, "manifest.json")), existsSync(join(dir, "cells", "result.json")), existsSync(join(dir, "cells", "bulk.bin"))], [true, true, true]);
  }
  assert.equal(await readFile(join(during, "late-log.txt"), "utf8"), "written while Forge was asked");
  assert.equal(await readFile(join(after, "cells", "late-log.txt"), "utf8"), "written while holders were asked");
  assert.deepEqual((await readdir(join(base, "runs"))).sort(), ["after", "during"]);
  assert.deepEqual(await readdir(evidenceHome()).catch(() => []), [], "the copy made of each is withdrawn");
  assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
});

test("the removal takes only what was listed: a file that arrived or changed after the last reading is left, with the manifest", async () => {
  const arrived = await runDirectory("arrived", { forgeNumber: 1 });
  const edited = await runDirectory("edited", { forgeNumber: 2 });
  const listed = { arrived: await evidenceInventory(arrived), edited: await evidenceInventory(edited) };
  await writeFile(join(arrived, "cells", "late.json"), "{}");
  await writeFile(join(edited, "cells", "result.json"), '{"rewritten":true}');
  const label = await readFile(join(arrived, "manifest.json"), "utf8");
  await assert.rejects(removeInventoried(arrived, listed.arrived), /cells\/late\.json arrived as the directory was being removed/);
  assert.deepEqual([(await readdir(arrived)).sort(), await readdir(join(arrived, "cells"))], [["cells", "manifest.json"], ["late.json"]]);
  // What is left is labelled as it was: the label is taken first, and put back as it was read.
  assert.equal(await readFile(join(arrived, "manifest.json"), "utf8"), label);
  await assert.rejects(removeInventoried(edited, listed.edited), /cells\/result\.json changed as the directory was being removed/);
  assert.equal(await readFile(join(edited, "cells", "result.json"), "utf8"), '{"rewritten":true}');
  assert.equal(existsSync(join(edited, "manifest.json")), true);
  // Unchanged, it goes whole.
  const whole = await runDirectory("whole", { forgeNumber: 3 });
  // A label a pass that died left beside it is the next pass's to put back: nothing is taken over it.
  const wholeListed = await evidenceInventory(whole);
  await writeFile(`${whole}.label`, "left by a pass that died");
  await assert.rejects(removeInventoried(whole, wholeListed), (error: unknown) => error instanceof RemovalStopped && error.removed === 0);
  assert.equal(await readFile(`${whole}.label`, "utf8"), "left by a pass that died");
  assert.equal(existsSync(join(whole, "manifest.json")), true);
  await rm(`${whole}.label`);
  await removeInventoried(whole, wholeListed);
  assert.deepEqual((await readdir(join(base, "runs"))).filter((name) => name.startsWith("whole")), []);
});

test("a manifest with a second name outside the directory keeps it: a label has to be the directory's alone", async () => {
  // Stamped and long past its date: with a label of its own, it would be released.
  const dir = await runDirectory("shared-label", { stamped: "2026-10-01T00:00:00Z", expires: "2026-12-01" });
  await link(join(dir, "manifest.json"), join(base, "shared-label.json"));
  for (const outcome of [await pass({ plan: true }), await pass()]) {
    assert.equal(rowFor(outcome, dir).action, "report");
    assert.match(rowFor(outcome, dir).reason, /no usable manifest\.json: it has a second name \(a hard link\), and a label has to be a file only the directory it labels holds/);
  }
  assert.equal(existsSync(join(dir, "cells", "result.json")), true);
  // The removal asks it again itself, before anything goes: a second name given since the last reading removes nothing.
  const late = await runDirectory("late-name", { forgeNumber: 1 });
  const listed = await evidenceInventory(late);
  await link(join(late, "manifest.json"), join(base, "late-name.json"));
  await assert.rejects(removeInventoried(late, listed), (error: unknown) => error instanceof RemovalStopped && error.removed === 0 && /manifest\.json changed/.test(error.message));
  assert.equal(existsSync(join(late, "manifest.json")), true);
  assert.equal(existsSync(join(late, "cells", "result.json")), true);
});

test("a directory relabelled after its last reading keeps every file: the label is taken before anything goes", async () => {
  const dir = await runDirectory("relabelled", { forgeNumber: 1, expires: "2026-12-01" });
  const standing = JSON.stringify({ issue: "relabelled", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  // A writer that opened the label before the directory was set aside, and needs no name to reach it afterwards.
  const held = await open(join(dir, "manifest.json"), "r+");
  let aside = "";
  const outcome = await pass({ ops: { removeEvidence: async (path, inventory) => {
    // After the last reading, before the removal.
    aside = path;
    await held.truncate(0);
    await held.write(standing, 0);
    await removeInventoried(path, inventory);
  } } }).finally(() => held.close());
  const row = rowFor(outcome, dir);
  assert.equal(row.outcome, "kept");
  assert.match(row.detail!, /kept everything: manifest\.json changed as the directory was being removed/);
  assert.equal(existsSync(aside), false);
  assert.equal(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).pin, true);
  assert.equal(existsSync(join(dir, "cells", "result.json")), true);
  // Whole, it has no use for the copy made of it, and nothing is on record as set aside.
  assert.deepEqual(await readdir(evidenceHome()).catch(() => []), []);
  assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
  // The next pass finds a standing keep.
  assert.match(rowFor(await pass(), dir).reason, /pinned/);
});

test("a label rewritten or replaced just before the removal keeps every file, however quietly: what it says is what is compared", async () => {
  // The same size and the same modification time as the label the removal was decided on: only what it says differs.
  const quiet = await runDirectory("quiet-pin", { forgeNumber: 1, expires: "2026-12-01", pin: false });
  const replaced = await runDirectory("replaced-label", { forgeNumber: 2, expires: "2026-12-01", pin: false });
  // (Times a clock in whole milliseconds can put back exactly.)
  for (const dir of [quiet, replaced]) await utimes(join(dir, "manifest.json"), new Date(NOW - DAY), new Date(NOW - DAY));
  const held = await open(join(quiet, "manifest.json"), "r+");
  const outcome = await pass({ ops: { removeEvidence: async (path, inventory) => {
    const label = join(path, "manifest.json");
    const before = await lstat(label);
    const pinned = (await readFile(label, "utf8")).replace('"pin":false', '"pin":true ');
    if (path.includes(".quiet-pin.")) {
      // Through a file opened before the directory was set aside, with its times put back.
      await held.write(pinned, 0);
      await held.utimes(before.atime, before.mtime);
    } else {
      // A new file moved over it in one step.
      await writeFile(`${label}.new`, pinned);
      await utimes(`${label}.new`, before.atime, before.mtime);
      await rename(`${label}.new`, label);
    }
    const after = await lstat(label);
    assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
    await removeInventoried(path, inventory);
  } } }).finally(() => held.close());
  for (const dir of [quiet, replaced]) {
    assert.equal(rowFor(outcome, dir).outcome, "kept");
    assert.match(rowFor(outcome, dir).detail!, /kept everything: manifest\.json changed as the directory was being removed/);
    assert.equal(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).pin, true);
    assert.equal(existsSync(join(dir, "cells", "result.json")), true);
  }
  // Nothing of the removal is left beside them.
  assert.deepEqual((await readdir(join(base, "runs"))).sort(), ["quiet-pin", "replaced-label"]);
});

test("a pass that died with a label taken out puts it back first: the directory is judged by its own label, never as unlabelled", async () => {
  // As a pass leaves them when it dies as the removal begins: set aside, on record, the label beside it.
  const died = async (name: string, manifest: Record<string, unknown>) => {
    const dir = await runDirectory(name, manifest);
    const aside = join(base, "runs", `.${name}.leaving-4242`);
    await rename(dir, aside);
    await rename(join(aside, "manifest.json"), `${aside}.label`);
    const { dev, ino } = await lstat(aside);
    return { path: dir, aside, dev, ino };
  };
  const pinned = await died("pinned-when-it-died", { pin: true, forgeNumber: 1, expires: "2026-12-01" });
  // One whose directory had gone already: its label labels nothing.
  const gone = await died("gone-when-it-died", { forgeNumber: 2, expires: "2026-12-01" });
  await rm(gone.aside, { recursive: true });
  // And one somebody has labelled again where it stands: neither label is the pass's to choose.
  const relabelled = await died("relabelled-aside", { forgeNumber: 3, expires: "2026-12-01" });
  await writeFile(join(relabelled.aside, "manifest.json"), "{}");
  await writeFile(join(stateHome(), "disk-leaving.json"), JSON.stringify([pinned, gone, relabelled]));
  // A plan moves nothing, and plans nothing for a directory that stands there without its label.
  const planned = await pass({ plan: true });
  assert.equal(rowFor(planned, pinned.aside).action, "report");
  assert.match(rowFor(planned, pinned.aside).reason, /its manifest is out of it, at .*\.pinned-when-it-died\.leaving-4242\.label, where an interrupted pass left it: nothing is done with it until the manifest is back in it/);
  assert.equal(existsSync(`${pinned.aside}.label`), true);
  // Its Spec has been reopened since: unlabelled it would be stamped, and removed a month on.
  const outcome = await pass({ host: { issueClosed: async () => false } });
  assert.ok(outcome.state === "applied");
  assert.equal(JSON.parse(await readFile(join(pinned.path, "manifest.json"), "utf8")).forgeNumber, 1);
  assert.match(rowFor(outcome, pinned.path).reason, /pinned/);
  assert.doesNotMatch(rowFor(outcome, pinned.path).reason, /no usable manifest/);
  assert.equal(existsSync(`${pinned.aside}.label`), false);
  assert.equal(existsSync(`${gone.aside}.label`), false);
  assert.match(outcome.notes.join("\n"), /\.relabelled-aside\.leaving-4242 was left set aside by an interrupted pass with its manifest taken out, and the manifest \(.*\.relabelled-aside\.leaving-4242\.label\) could not be put back in it/);
  assert.equal(existsSync(`${relabelled.aside}.label`), true);
  assert.deepEqual(JSON.parse(await readFile(join(stateHome(), "disk-leaving.json"), "utf8")).map((entry: { aside: string }) => entry.aside), [relabelled.aside]);
});

test("a directory a dead pass set aside is found whatever the run root is called now, and is never stamped with its label beside it", async () => {
  const runs = join(base, "runs");
  await symlink(runs, join(base, "runs-link"));
  // As a pass leaves one when it dies as the removal begins, recorded under the spelling it was given.
  const died = async (name: string, recordedUnder: string) => {
    await runDirectory(name, { pin: true, forgeNumber: 1, expires: "2026-12-01" });
    const aside = join(runs, `.${name}.leaving-4242`);
    await rename(join(runs, name), aside);
    await rename(join(aside, "manifest.json"), `${aside}.label`);
    const { dev, ino } = await lstat(aside);
    return { path: join(recordedUnder, name), aside: join(recordedUnder, `.${name}.leaving-4242`), dev, ino };
  };
  const through = await died("recorded-through-the-link", join(base, "runs-link"));
  // Under a spelling that is no more: the record cannot say where, the directory itself can.
  const lost = await died("recorded-under-a-name-now-gone", join(base, "runs-once"));
  // And one with no record of it at all: its label is beside it, and that is enough to leave it be.
  const unrecorded = await died("no-record", runs);
  await writeFile(join(stateHome(), "disk-leaving.json"), JSON.stringify([through, lost]));
  const open = { host: { issueClosed: async () => false } };
  const planned = await pass({ plan: true, ...open });
  assert.ok(planned.state !== "busy");
  for (const name of ["recorded-through-the-link", "recorded-under-a-name-now-gone"]) {
    const aside = join(runs, `.${name}.leaving-4242`);
    assert.match(planned.notes.join("\n"), new RegExp(`WARNING: ${aside.replaceAll(".", "\\.")} was left set aside by an interrupted pass; an applying pass puts it back as ${join(runs, name).replaceAll(".", "\\.")}`));
    assert.equal(rowFor(planned, aside).action, "report");
  }
  // A month on, its Spec open again: stamped as unlabelled, it would have gone by now.
  const later = await pass(open, NOW + 31 * DAY);
  for (const name of ["recorded-through-the-link", "recorded-under-a-name-now-gone"]) {
    const dir = join(runs, name);
    assert.deepEqual([JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).pin, existsSync(join(dir, "cells", "result.json"))], [true, true]);
    assert.match(rowFor(later, dir).reason, /pinned, and its Issue is not closed/);
  }
  const left = join(runs, ".no-record.leaving-4242");
  assert.equal(rowFor(later, left).action, "report");
  assert.match(rowFor(later, left).reason, /its manifest is out of it, at .*\.no-record\.leaving-4242\.label, where an interrupted pass left it/);
  assert.deepEqual([existsSync(join(left, "manifest.json")), existsSync(join(left, "cells", "result.json")), JSON.parse(await readFile(`${left}.label`, "utf8")).pin], [false, true, true]);
  // Only a set-aside name has a taken label: a file called `<run>.label` beside an ordinary directory is nobody's.
  const standing = await runDirectory("standing", { pin: true });
  await mkdir(join(runs, "ordinary"));
  for (const name of ["standing", "ordinary"]) await writeFile(join(runs, `${name}.label`), "somebody's notes");
  const beside = await pass(open);
  assert.equal(rowFor(beside, standing).standingKeep, true);
  assert.equal(rowFor(beside, join(runs, "ordinary")).outcome, "stamped");
  assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
});

test("a record of another run root's directory is left for a pass over that run root", async () => {
  const elsewhere = join(base, "other-runs");
  await mkdir(join(elsewhere, ".theirs.leaving-4242"), { recursive: true });
  const { dev, ino } = await lstat(join(elsewhere, ".theirs.leaving-4242"));
  const record = [{ path: join(elsewhere, "theirs"), aside: join(elsewhere, ".theirs.leaving-4242"), dev, ino }];
  await writeFile(join(stateHome(), "disk-leaving.json"), JSON.stringify(record));
  await mkdir(join(base, "runs"), { recursive: true });
  const outcome = await pass();
  assert.ok(outcome.state === "applied");
  assert.doesNotMatch(outcome.notes.join("\n"), /interrupted pass/);
  assert.deepEqual(JSON.parse(await readFile(join(stateHome(), "disk-leaving.json"), "utf8")), record);
  assert.equal(existsSync(join(elsewhere, ".theirs.leaving-4242")), true);
});

test("a removal that stops with the label still out leaves the directory aside and on record, and the next pass puts both back", async () => {
  const dir = await runDirectory("label-stuck", { forgeNumber: 1, expires: "2026-12-01" });
  let aside = "";
  const outcome = await pass({ ops: { removeEvidence: async (path) => {
    // As a removal that took the label, stopped, and could not put it back.
    aside = path;
    await rename(join(path, "manifest.json"), `${path}.label`);
    throw new Error("stopped");
  } } });
  assert.equal(rowFor(outcome, dir).outcome, "failed");
  assert.match(rowFor(outcome, dir).detail!, /stopped; its label could not be put back, so what is left stays at .*\.label-stuck\.leaving-\d+ until the next pass puts both back/);
  // Not back under its name without its label: there it would be stamped as unlabelled.
  assert.equal(existsSync(dir), false);
  assert.deepEqual(JSON.parse(await readFile(join(stateHome(), "disk-leaving.json"), "utf8")).map((entry: { aside: string }) => entry.aside), [aside]);
  const next = await pass({ host: { issueClosed: async () => false } });
  assert.equal(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).forgeNumber, 1);
  assert.doesNotMatch(rowFor(next, dir).reason, /no usable manifest/);
  assert.deepEqual(await readdir(join(base, "runs")), ["label-stuck"]);
});

test("a directory whose manifest is a link is kept: its label is somewhere the pass cannot hold still", async () => {
  // The label it leads to is stamped and long past its date: as a file in the directory, it would release it.
  const dir = await runDirectory("linked-label", null, 90);
  await mkdir(join(base, "labels"));
  const label = join(base, "labels", "linked-label.json");
  await writeFile(label, JSON.stringify({ issue: "linked-label", owner: "henry", created: "2026-10-01T00:00:00Z", stamped: "2026-10-01T00:00:00Z", expires: "2026-12-01T00:00:00Z" }));
  await symlink(label, join(dir, "manifest.json"));
  const dangling = await runDirectory("dangling-label", null, 90);
  await symlink(join(base, "labels", "not-there.json"), join(dangling, "manifest.json"));
  for (const outcome of [await pass({ plan: true }), await pass()]) {
    for (const path of [dir, dangling]) {
      assert.equal(rowFor(outcome, path).action, "report");
      assert.match(rowFor(outcome, path).reason, /no usable manifest\.json: it is a link, and a label has to be a file in the directory it labels/);
    }
  }
  assert.deepEqual([existsSync(join(dir, "cells", "result.json")), existsSync(join(dangling, "cells", "result.json")), existsSync(join(base, "labels", "not-there.json"))], [true, true, false]);
});

test("a record of set-aside directories that cannot be read stops evidence removal and nothing else", async () => {
  const due = await runDirectory("due", { forgeNumber: 1, expires: "2026-12-01" });
  await mkdir(join(base, "cache"));
  await writeFile(join(base, "cache", "artifact"), "x");
  config = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, ballast: { path: join(base, "ballast"), bytes: 0 }, runRoot: join(base, "runs"), scratchRoots: [], regenerable: [join(base, "cache")] } });
  await mkdir(stateHome(), { recursive: true });
  await writeFile(join(stateHome(), "disk-leaving.json"), '[{"path":\n');
  const full = async () => ({ percent: 97, totalBytes: 1000 * 1024 ** 3, freeBytes: 30 * 1024 ** 3 });
  const planned = await pass({ plan: true, readUsage: full });
  assert.ok(planned.state === "planned" && planned.notes.some((note) => /WARNING: the record of run directories set aside for removal cannot be read/.test(note)));
  const applied = await pass({ readUsage: full });
  assert.ok(applied.state === "applied" && applied.notes.some((note) => /cannot be read .*disk-leaving\.json/.test(note)));
  assert.equal(rowFor(applied, join(base, "cache")).outcome, "removed");
  assert.equal(existsSync(join(base, "cache")), false);
  assert.equal(rowFor(applied, due).outcome, "kept");
  assert.match(rowFor(applied, due).detail, /kept: the record of run directories set aside for removal cannot be read/);
  assert.equal(existsSync(join(due, "cells", "result.json")), true);
  assert.equal(await readFile(join(stateHome(), "disk-leaving.json"), "utf8"), '[{"path":\n', "the record is left for someone to read");
});

test("a directory a pass that died left set aside goes back under its name, and is judged as any other; a name alone proves nothing", async () => {
  const interrupted = await runDirectory("interrupted", { forgeNumber: 1, expires: "2027-06-01" });
  const taken = await runDirectory("taken", { forgeNumber: 2, expires: "2027-06-01" });
  // Closed and long expired: put under its name, it would be archived and removed.
  const lookalike = await runDirectory("lookalike", { forgeNumber: 3, expires: "2026-11-01" });
  const aside = (name: string) => join(base, "runs", `.${name}.leaving-4242`);
  // As a pass that died mid-removal leaves them: each recorded, then moved.
  const moved = async (path: string, name: string) => { const { dev, ino } = await lstat(path); return { path: join(base, "runs", name), aside: aside(name), dev, ino }; };
  await rename(interrupted, aside("interrupted"));
  await cp(taken, aside("taken"), { recursive: true });
  // Nobody's pass moved these: somebody gave one the name, and the other stands where a pass once recorded moving
  // a different directory.
  await rename(lookalike, aside("lookalike"));
  const replaced = await runDirectory("replaced", { forgeNumber: 4, expires: "2026-11-01" });
  await rename(replaced, aside("replaced"));
  await writeFile(join(stateHome(), "disk-leaving.json"), JSON.stringify([await moved(aside("interrupted"), "interrupted"), await moved(aside("taken"), "taken"), { ...await moved(aside("taken"), "replaced") }]));
  // A plan writes nothing: it reports the one set aside as it finds it, and says what an applying pass will do.
  const planned = await pass({ plan: true });
  assert.ok(planned.state === "planned");
  assert.equal(existsSync(interrupted), false);
  assert.match(rowFor(planned, aside("interrupted")).reason, /manifest names issue interrupted, not/);
  assert.match(planned.notes.join("\n"), /\.interrupted\.leaving-4242 was left set aside by an interrupted pass; an applying pass puts it back as .*runs\/interrupted/);
  assert.match(planned.notes.join("\n"), /\.taken\.leaving-4242 was left set aside by an interrupted pass and cannot go back while another directory has its name, .*runs\/taken; it is put back once that name is free/);
  assert.doesNotMatch(planned.notes.join("\n"), /lookalike|replaced/);
  const outcome = await pass();
  assert.ok(outcome.state === "applied");
  assert.match(rowFor(outcome, interrupted).reason, /not expired until 2027-06-01/);
  assert.match(outcome.notes.join("\n"), /interrupted was left set aside by an interrupted pass and is back under its name/);
  // A name taken since is not overwritten: the one aside stays, reported.
  assert.match(rowFor(outcome, aside("taken")).reason, /manifest names issue taken, not/);
  // The one only named like it is what the plan said it was: a directory its manifest does not name, kept where it is.
  for (const name of ["lookalike", "replaced"]) assert.match(rowFor(outcome, aside(name)).reason, new RegExp(`manifest names issue ${name}, not`));
  assert.deepEqual((await readdir(join(base, "runs"))).sort(), [".lookalike.leaving-4242", ".replaced.leaving-4242", ".taken.leaving-4242", "interrupted", "taken"]);
  // It stays on record, and said, so it goes back by itself the day its name is free.
  assert.match(outcome.notes.join("\n"), /\.taken\.leaving-4242 was left set aside by an interrupted pass and cannot go back while another directory has its name/);
  assert.deepEqual(JSON.parse(await readFile(join(stateHome(), "disk-leaving.json"), "utf8")).map((entry: { aside: string }) => entry.aside), [aside("taken")]);
  await rename(taken, join(base, "elsewhere"));
  const later = await pass();
  assert.ok(later.state === "applied");
  assert.match(later.notes.join("\n"), /runs\/taken was left set aside by an interrupted pass and is back under its name/);
  assert.equal(existsSync(aside("taken")), false);
  assert.match(rowFor(later, taken).reason, /not expired until 2027-06-01/);
  assert.equal(existsSync(join(stateHome(), "disk-leaving.json")), false);
});

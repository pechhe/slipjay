import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { evidenceHome, slipjayHome, stateHome } from "../../src/lib/workspace/workspace-paths.ts";
import { readDiskConfig } from "../../src/lib/host-disk/disk-config.ts";
import type { DiskConfig } from "../../src/lib/host-disk/disk-config.ts";
import { writeDiskHeartbeat } from "../../src/lib/host-disk/disk-heartbeat.ts";
import { hostDisk } from "../../src/lib/host-disk/host-disk.ts";
import type { HostDiskOptions } from "../../src/lib/host-disk/host-disk.ts";

const HOUR = 60 * 60_000;
const MIB = 1024 * 1024;
const NOW = Date.parse("2026-11-10T12:00:00Z");

let base: string;
let config: DiskConfig;
beforeEach(async () => {
  await rm(evidenceHome(), { recursive: true, force: true });
  base = await mkdtemp(join(tmpdir(), "slipjay-host-disk-"));
  await mkdir(join(base, "scratch"));
  await mkdir(join(base, "runs"));
  await writeDiskHeartbeat({ at: NOW, floorBytes: 0, level: "ok", failures: 0 });
  config = readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, // These cases isolate the legacy percentage policy.
    ballast: { path: join(base, "ballast"), bytes: 4 * MIB },
    runRoot: join(base, "runs"),
    scratchRoots: [{ path: join(base, "scratch"), match: ["*-scratch"], ttlHours: 72 }],
    regenerable: [join(base, "cache")],
    issueCapBytes: 3 * MIB,
  } });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const usage = (percent: number) => async () => ({ percent, totalBytes: 1000 * 1024 ** 3, freeBytes: (100 - percent) / 100 * 1000 * 1024 ** 3 });
const age = (path: string, hours: number) => utimes(path, new Date(NOW - hours * HOUR), new Date(NOW - hours * HOUR));
const pass = (percent: number, options: HostDiskOptions = {}) => hostDisk({
  config, now: NOW, readUsage: usage(percent), integrationRoots: async () => [], ...options,
  // No Docker or loop devices: the report-only readers would otherwise list this machine's own.
  host: { holders: async () => [], recentlyModified: async () => false, issueClosed: async () => true, dockerVolumes: async () => [], loopImages: async () => [], ...options.host },
  ops: { held: async () => false, ...options.ops },
});
const rowFor = (outcome: Awaited<ReturnType<typeof hostDisk>>, path: string) => {
  assert.ok(outcome.state !== "busy");
  return outcome.results.find((row) => row.path === path)!;
};

async function scratch(name: string, hours: number): Promise<string> {
  const path = join(base, "scratch", name);
  await mkdir(path);
  await writeFile(join(path, "file"), "x");
  await age(path, hours);
  return path;
}

async function evidence(issue: string, manifest: Record<string, unknown> | null, files: Record<string, string | Buffer> = { "report.md": "report" }): Promise<string> {
  const dir = join(base, "runs", issue);
  await mkdir(dir, { recursive: true });
  if (manifest) await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}
const manifest = (issue: string, extra: Record<string, unknown> = {}) => ({ issue, owner: "henry", created: "2026-10-01T00:00:00Z", forgeNumber: Number(issue), ...extra });

test("shed removes regenerable caches and old scratch, and keeps young scratch and all evidence", async () => {
  const cache = join(base, "cache");
  await mkdir(cache);
  await writeFile(join(cache, "x"), "x");
  const old = await scratch("old-scratch", 100);
  const young = await scratch("young-scratch", 1);
  const unmatched = await scratch("other", 100);
  const open = await evidence("1", manifest("1"));
  const outcome = await pass(90);
  assert.equal(outcome.state === "applied" && outcome.level, "shed");
  assert.equal(existsSync(cache), false);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(young), true);
  assert.equal(existsSync(unmatched), true, "a name outside the declared match is never a row");
  assert.equal(existsSync(open), true);
  assert.equal(rowFor(outcome, open).action, "report");
});

test("below shed a regenerable cache stays, with the reason", async () => {
  const cache = join(base, "cache");
  await mkdir(cache);
  const outcome = await pass(85);
  assert.equal(existsSync(cache), true);
  assert.match(rowFor(outcome, cache).reason, /only at shed/);
});

test("scratch guards keep a held, unreadable-holder, foreign-owned or escaping directory", async () => {
  const held = await scratch("held-scratch", 100);
  const blind = await scratch("blind-scratch", 100);
  const foreign = await scratch("foreign-scratch", 100);
  const outside = await mkdtemp(join(tmpdir(), "slipjay-host-disk-outside-"));
  await age(outside, 100);
  const link = join(base, "scratch", "link-scratch");
  await (await import("node:fs/promises")).symlink(outside, link);
  const outcome = await pass(50, { host: {
    holders: async (path) => path === held ? [{ pid: 7, command: "node", cwd: held }] : path === blind ? null : [],
    stat: async (path) => {
      const info = statSync(path, { throwIfNoEntry: false });
      if (!info) return null;
      const real = await (await import("node:fs/promises")).realpath(path);
      return { mtimeMs: info.mtimeMs, uid: path === foreign ? info.uid + 1 : info.uid, isDirectory: info.isDirectory(), isSymlink: path === link, realPath: real };
    },
  } });
  try {
    assert.match(rowFor(outcome, held).reason, /held by a live process: pid 7/);
    assert.match(rowFor(outcome, blind).reason, /cannot read the processes/);
    assert.match(rowFor(outcome, foreign).reason, /not owned by the host user/);
    assert.match(rowFor(outcome, link).reason, /outside the declared scratch root/);
    for (const path of [held, blind, foreign, outside]) assert.equal(existsSync(path), true, path);
    for (const path of [held, blind, foreign, link]) assert.equal(rowFor(outcome, path).action, "keep");
  } finally { await rm(outside, { recursive: true, force: true }); }
});

test("evidence with an unusable manifest, unexpired, not closed or unreadable is reported and kept", async () => {
  const cases: Record<string, [Record<string, unknown> | string, boolean | null, RegExp]> = {
    "10": ["{not json", true, /no usable manifest\.json: unreadable/],
    "11": [manifest("11", { pin: true, expires: "2027-01-01" }), true, /pinned; not expired/],
    "12": [manifest("12", { expires: "2027-01-01" }), true, /not expired/],
    "13": [manifest("13", { expires: "2026-01-01" }), false, /not closed/],
    "14": [manifest("14", { expires: "2026-01-01" }), null, /cannot be read/],
    "15": [manifest("15"), true, /no expiry recorded, and Forge names no date/],
    "16": [{ issue: "16", owner: "henry", created: "2026-10-01T00:00:00Z", expires: "2026-01-01" }, true, /no Forge number/],
    "17": [manifest("other", { forgeNumber: 17, expires: "2026-01-01" }), true, /names issue other, not 17/],
  };
  const dirs: Record<string, string> = {};
  for (const [issue, [m]] of Object.entries(cases)) {
    dirs[issue] = await evidence(issue, null);
    await writeFile(join(dirs[issue]!, "manifest.json"), typeof m === "string" ? m : JSON.stringify(m));
  }
  const before = Object.fromEntries(await Promise.all(Object.entries(dirs).map(async ([issue, dir]) => [issue, await readFile(join(dir, "manifest.json"), "utf8")])));
  const outcome = await pass(97, { host: { issueClosed: async (number) => cases[String(number)]![1] } });
  for (const [issue, [, , reason]] of Object.entries(cases)) {
    assert.equal(existsSync(dirs[issue]!), true, issue);
    assert.equal(rowFor(outcome, dirs[issue]!).action, "report");
    assert.match(rowFor(outcome, dirs[issue]!).reason, reason, issue);
    // A manifest that cannot be read, or that names another issue, is somebody's: never stamped over.
    assert.equal(await readFile(join(dirs[issue]!, "manifest.json"), "utf8"), before[issue], issue);
  }
});

test("an expiry extended or made unreadable, or an issue renamed, after the plan keeps the evidence at removal", async () => {
  const extended = await evidence("30", manifest("30", { expires: "2026-01-01" }));
  const renamed = await evidence("31", manifest("31", { expires: "2026-01-01" }));
  const undated = await evidence("32", manifest("32", { expires: "2026-01-01" }));
  let changed = false;
  const outcome = await pass(50, { ops: { held: async () => {
    // The plan is made first; the manifests change before the pass applies it.
    if (!changed) {
      changed = true;
      await writeFile(join(extended, "manifest.json"), JSON.stringify(manifest("30", { expires: "2027-01-01" })));
      await writeFile(join(renamed, "manifest.json"), JSON.stringify(manifest("99", { forgeNumber: 31, expires: "2026-01-01" })));
      await writeFile(join(undated, "manifest.json"), JSON.stringify(manifest("32", { expires: "next spring" })));
    }
    return false;
  } } });
  assert.deepEqual([extended, renamed, undated].map((path) => [existsSync(path), rowFor(outcome, path).outcome]), [[true, "kept"], [true, "kept"], [true, "kept"]]);
  assert.match(rowFor(outcome, extended).detail, /judged again at removal: not expired until 2027-01-01/);
  assert.match(rowFor(outcome, renamed).detail, /judged again at removal: manifest names issue 99, not 31/);
  assert.match(rowFor(outcome, undated).detail, /judged again at removal: expires is not a date: next spring/);
});

test("a regenerable path, scratch root or ballast that reaches the run root through a link removes no evidence", async () => {
  // The config compares the paths as written: a link above one of them can still lead into the run root.
  const keep = await evidence("travel-store", { issue: "travel-store", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  const stale = await evidence("old-scratch", null);
  await age(stale, 100);
  await symlink(join(base, "runs"), join(base, "alias"));
  const aliased = join(base, "alias", "travel-store");
  const disk = (regenerable: unknown) => readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(aliased, "report.md"), bytes: 4 * MIB },
    scratchRoots: [{ path: join(base, "alias"), match: ["*"], ttlHours: 72 }], regenerable: [regenerable],
  } });
  // Over its own budget on a healthy disk, then at critical, where a cache, idle scratch and the ballast all go.
  for (const [percent, regenerable] of [[50, { path: aliased, budgetBytes: 1 }], [97, aliased]] as const) {
    config = disk(regenerable);
    const outcome = await pass(percent, { host: { sizeOf: async () => 10 * MIB } });
    assert.ok(outcome.state === "applied");
    assert.deepEqual([existsSync(join(keep, "report.md")), existsSync(join(keep, "manifest.json")), existsSync(stale)], [true, true, true], `at ${percent}%`);
    assert.match(rowFor(outcome, aliased).detail, /which is the run root, in it or around it: only the evidence rules remove evidence/);
    assert.deepEqual(outcome.results.filter((row) => row.outcome === "removed").map((row) => row.path), []);
    assert.equal(outcome.ballastResult?.outcome, "kept");
    assert.equal(rowFor(outcome, keep).standingKeep, true);
  }
});

test("a regenerable path or scratch root that reaches the filesystem root or the home directory through a link removes nothing", async () => {
  // The config refuses both as they are written; a link somewhere else can still lead to either.
  await symlink("/", join(base, "to-root"));
  await symlink(homedir(), join(base, "to-home"));
  for (const link of [join(base, "to-root"), join(base, "to-home")]) {
    config = readDiskConfig({ disk: {
      floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "ballast"), bytes: 4 * MIB },
      scratchRoots: [{ path: link, match: ["*"], ttlHours: 1 }], regenerable: [link],
    } });
    const asked: string[] = [];
    const outcome = await pass(97, { host: { sizeOf: async () => 10 * MIB }, ops: { remove: async (path) => { asked.push(path); } } });
    assert.ok(outcome.state === "applied");
    assert.deepEqual(asked, [], `through ${link}`);
    const rows = outcome.results.filter((row) => row.path === link);
    assert.deepEqual(rows.map((row) => [row.class, row.outcome]), [["regenerable", "kept"], ["scratch", "kept"]]);
    for (const row of rows) assert.match(row.detail, /which is the home directory or holds it: never removed/);
  }
});

test("a regenerable path, scratch root or ballast that reaches SlipJay's own directory removes nothing of it; the ballast under its own name there is the ballast", async () => {
  // What SlipJay keeps for itself: an archive only its own record can restore.
  const store = join(stateHome(), "archives");
  await mkdir(join(store, "one"), { recursive: true });
  await writeFile(join(store, "one", "payload.tar"), "the only copy");
  // By its own name, by a link to it, and by a link to the directory above it.
  await symlink(store, join(base, "tool-cache"));
  await symlink(slipjayHome(), join(base, "tool-home"));
  // And a directory that holds one of its stores without being the home: removing it would remove the store.
  await mkdir(join(homedir(), ".pi", "workspaces", "one"), { recursive: true });
  for (const path of [store, join(base, "tool-cache"), join(base, "tool-home", "state", "archives"), join(base, "tool-home"), join(homedir(), ".pi")]) {
    const ballast = join(path, path.endsWith(".pi") ? "workspaces" : "", "ballast");
    config = readDiskConfig({ disk: {
      floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: ballast, bytes: 4 * MIB },
      scratchRoots: [{ path, match: ["*"], ttlHours: 1 }], regenerable: [path],
    } });
    const outcome = await pass(97, { host: { sizeOf: async () => 10 * MIB } });
    assert.ok(outcome.state === "applied");
    assert.equal(await readFile(join(store, "one", "payload.tar"), "utf8"), "the only copy", `through ${path}`);
    assert.equal(existsSync(join(homedir(), ".pi", "workspaces", "one")), true);
    // (Under its own name the store has its own row as well: reported, as ever.)
    const rows = outcome.results.filter((row) => row.path === path && row.class !== "archive");
    assert.deepEqual(rows.map((row) => [row.class, row.outcome]), [["regenerable", "kept"], ["scratch", "kept"]]);
    for (const row of rows) assert.match(row.detail, /which is SlipJay's own directory, in it or around it: only SlipJay's own rules remove what it keeps/);
    // A ballast somewhere else in it is not written there either.
    assert.match(outcome.ballastResult!.detail, /SlipJay's own directory.*left alone/);
    assert.equal(existsSync(ballast), false);
    // The settings the rescue acts on carry none of it.
    const env = await readFile(join(slipjayHome(), "disk-rescue.env"), "utf8");
    assert.match(env, /SLIPJAY_RESCUE_REGENERABLE=''/);
    assert.match(env, /SLIPJAY_RESCUE_BALLAST=''/);
  }
  // Where the default config puts it, the ballast is made and released as anywhere else.
  const own = join(slipjayHome(), "disk-ballast");
  config = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: own, bytes: 4 * MIB }, scratchRoots: [], regenerable: [] } });
  await pass(50);
  assert.equal(statSync(own).size, 4 * MIB);
  assert.match(await readFile(join(slipjayHome(), "disk-rescue.env"), "utf8"), new RegExp(`SLIPJAY_RESCUE_BALLAST='${own}'`));
  const critical = await pass(97);
  assert.ok(critical.state === "applied" && critical.ballastResult?.outcome === "released");
  assert.equal(existsSync(own), false);
  for (const path of [store, join(homedir(), ".pi")]) await rm(path, { recursive: true, force: true });
});

test("a store SlipJay keeps on another volume, behind a link in its directory or its state, is its own there too", async () => {
  // Where the stores really are: one behind a link in the state directory, one behind a link in SlipJay's directory.
  const volume = join(base, "volume");
  const links: Array<[string, string]> = [[join(stateHome(), "archives"), join(volume, "archives")], [join(slipjayHome(), "cold"), join(volume, "cold")]];
  for (const [link, target] of links) {
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "payload.tar"), "the only copy");
    await rm(link, { recursive: true, force: true });
    await symlink(target, link);
  }
  try {
    // Named as they really are, with no link in the name; and the directory holding them both.
    for (const path of [join(volume, "archives"), join(volume, "cold"), volume]) {
      config = readDiskConfig({ disk: {
        floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(path === volume ? join(volume, "archives") : path, "ballast"), bytes: 4 * MIB },
        scratchRoots: [{ path, match: ["*"], ttlHours: 1 }], regenerable: [path],
      } });
      const outcome = await pass(97, { host: { sizeOf: async () => 10 * MIB } });
      assert.ok(outcome.state === "applied");
      for (const [, target] of links) assert.equal(await readFile(join(target, "payload.tar"), "utf8"), "the only copy", `through ${path}`);
      const rows = outcome.results.filter((row) => row.path === path && row.class !== "archive");
      assert.deepEqual(rows.map((row) => [row.class, row.outcome]), [["regenerable", "kept"], ["scratch", "kept"]]);
      for (const row of rows) assert.match(row.detail, /which is SlipJay's own directory, in it or around it/);
      assert.match(outcome.ballastResult!.detail, /SlipJay's own directory.*left alone/);
      const env = await readFile(join(slipjayHome(), "disk-rescue.env"), "utf8");
      for (const setting of ["REGENERABLE", "BALLAST"]) assert.match(env, new RegExp(`^SLIPJAY_RESCUE_${setting}=''$`, "m"));
    }
  } finally { for (const [link] of links) await rm(link, { force: true }); }
});

test("a scratch root's link retargeted into the run root after the plan removes no evidence, and a removal goes where it was judged", async () => {
  await mkdir(join(base, "real-scratch"));
  await symlink(join(base, "real-scratch"), join(base, "tmp"));
  config = readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "ballast"), bytes: 0 },
    scratchRoots: [{ path: join(base, "tmp"), match: ["*-scratch"], ttlHours: 72 }], regenerable: [],
  } });
  const make = async (name: string) => { const path = join(base, "real-scratch", name); await mkdir(path); await writeFile(join(path, "file"), "x"); await age(path, 100); return path; };
  const first = await make("a-scratch");
  const second = await make("keep-scratch");
  // A standing keep that happens to carry a scratch name, where the link will soon lead.
  const keep = await evidence("keep-scratch", { issue: "keep-scratch", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  await age(keep, 100);
  const planned = await pass(50, { plan: true });
  assert.deepEqual([join(base, "tmp", "a-scratch"), join(base, "tmp", "keep-scratch")].map((path) => rowFor(planned, path).action), ["remove", "remove"]);
  const removed: string[] = [];
  const outcome = await pass(50, { ops: { remove: async (path) => {
    removed.push(path);
    // As the first goes, the link is pointed at the run root: the second name now leads to the standing keep.
    await rm(join(base, "tmp"));
    await symlink(join(base, "runs"), join(base, "tmp"));
    await rm(path, { recursive: true, force: true });
  } } });
  // The first was removed where it really was, not through the name; the second is judged again and kept.
  assert.deepEqual(removed, [await realpath(join(base, "real-scratch")).then((root) => join(root, "a-scratch"))]);
  assert.equal(existsSync(first), false);
  assert.equal(rowFor(outcome, join(base, "tmp", "keep-scratch")).outcome, "kept");
  assert.match(rowFor(outcome, join(base, "tmp", "keep-scratch")).detail, /which is the run root, in it or around it: only the evidence rules remove evidence/);
  assert.deepEqual([existsSync(join(keep, "report.md")), existsSync(join(keep, "manifest.json")), existsSync(second)], [true, true, true]);
});

test("the rescue, run on the settings a pass wrote, removes no evidence a regenerable path or the ballast leads to", async () => {
  const { writeRescueEnv } = await import("../../src/lib/host-disk/host-disk.ts");
  const { machineConfigPath } = await import("../../src/lib/workspace/workspace-paths.ts");
  const keep = await evidence("travel-store", { issue: "travel-store", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  await symlink(join(base, "runs"), join(base, "alias"));
  await mkdir(join(base, "cache"));
  config = readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "alias", "travel-store", "report.md"), bytes: 4 * MIB },
    scratchRoots: [], regenerable: [join(base, "alias", "travel-store"), join(base, "alias"), join(base, "alias", "not-there-yet"), join(base, "to-root"), join(base, "to-home"), join(base, "cache")],
  } });
  // Nor is a name for the filesystem root or the home directory.
  await symlink("/", join(base, "to-root"));
  await symlink(homedir(), join(base, "to-home"));
  await writeRescueEnv(config);
  // What leads to the run root is not handed to the rescue at all: a copy installed before it checked for itself is safe too.
  const text = await readFile(join(machineConfigPath(), "..", "disk-rescue.env"), "utf8");
  assert.match(text, new RegExp(`^SLIPJAY_RESCUE_REGENERABLE='${join(base, "cache")}'$`, "m"));
  assert.match(text, /^SLIPJAY_RESCUE_BALLAST=''$/m);
  assert.match(text, new RegExp(`^SLIPJAY_RESCUE_RUN_ROOT='${join(base, "runs")}'$`, "m"));
  const rescue = spawnSync("sh", [join(import.meta.dirname, "..", "..", "scripts", "disk-rescue.sh")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homedir(), SLIPJAY_RESCUE_USAGE_PERCENT: "97" } });
  assert.equal(rescue.status, 0, rescue.stderr);
  assert.deepEqual([existsSync(join(base, "cache")), existsSync(join(keep, "report.md")), existsSync(join(keep, "manifest.json")), existsSync(join(base, "alias"))], [false, true, true, true]);
});

// The wait below reads /proc for the moment the process is in the directory.
test.skipIf(process.platform !== "linux")("a cache is asked about afresh as it is removed: a process that starts in the second while the first goes keeps it", async () => {
  const caches = [join(base, "cache-a"), join(base, "cache-b")];
  for (const path of caches) { await mkdir(path); await writeFile(join(path, "blob"), Buffer.alloc(2 * MIB, 1)); }
  config = readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "ballast"), bytes: 0 },
    scratchRoots: [], regenerable: caches.map((path) => ({ path, budgetBytes: MIB })),
  } });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    // The real readers of who holds what: nothing here is told who is where.
    const outcome = await hostDisk({ config, now: NOW, readUsage: usage(50), integrationRoots: async () => [],
      host: { dockerVolumes: async () => [], loopImages: async () => [] },
      ops: { remove: async (path) => {
        child = spawn("sleep", ["60"], { cwd: caches[1], stdio: "ignore" });
        const there = await realpath(caches[1]!);
        // Wait on the condition, not the clock: the process is in the directory once the kernel says so.
        while (await readlink(`/proc/${child.pid}/cwd`).catch(() => "") !== there) await new Promise((resolve) => setTimeout(resolve, 5));
        await rm(path, { recursive: true, force: true });
      } } });
    assert.deepEqual(caches.map((path) => rowFor(outcome, path).outcome), ["removed", "kept"]);
    assert.match(rowFor(outcome, caches[1]!).detail, /a process holds it now|held by a live process/);
    assert.equal(existsSync(join(caches[1]!, "blob")), true);
  } finally { child?.kill(); }
});

test("a cache whose size cannot be read in full is not removed for being over its budget", async () => {
  const cache = join(base, "cache");
  await mkdir(join(cache, "locked"), { recursive: true });
  await writeFile(join(cache, "blob"), Buffer.alloc(2 * MIB, 1));
  await writeFile(join(cache, "locked", "blob"), "x");
  await chmod(join(cache, "locked"), 0o000);
  config = readDiskConfig({ disk: {
    floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "ballast"), bytes: 0 },
    scratchRoots: [], regenerable: [{ path: cache, budgetBytes: MIB }],
  } });
  try {
    // `du` reads what it can, prints that total and fails: over the budget on what was read, and no reading of the whole.
    const outcome = await pass(50);
    // Root reads through any mode, so there the size is whole and the cache is rightly removed.
    if (process.getuid?.() === 0) return;
    assert.equal(rowFor(outcome, cache).outcome, "kept");
    assert.match(rowFor(outcome, cache).detail, /its size could not be read against its 1048576-byte budget/);
    assert.equal(existsSync(join(cache, "blob")), true);
  } finally { await chmod(join(cache, "locked"), 0o700).catch(() => undefined); }
});

test("closed and expired evidence is archived, small files first, then removed", async () => {
  const big = Buffer.alloc(2 * MIB, 1);
  const dir = await evidence("20", manifest("20", { expires: "2026-01-01" }), { "report.md": "report", "log.txt": "log line", "dump.bin": big });
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", "config.json"), "{}");
  const outcome = await pass(50);
  const row = rowFor(outcome, dir);
  assert.equal(row.outcome, "archived");
  assert.equal(existsSync(dir), false);
  assert.deepEqual([row.archive!.keptFiles, row.archive!.droppedFiles, row.archive!.droppedBytes], [4, 1, 2 * MIB]);
  assert.match(row.detail, /kept 4 files/);
  const [archived] = await readdir(evidenceHome());
  assert.match(archived!, /^20-\d{4}-\d{2}-\d{2}T/);
  const root = join(evidenceHome(), archived!);
  const provenance = JSON.parse(await readFile(join(root, "provenance.json"), "utf8"));
  assert.deepEqual(provenance.files.map((file: { path: string }) => file.path).sort(), ["log.txt", "manifest.json", "report.md", "sub/config.json"]);
  for (const file of provenance.files) {
    const copy = await readFile(join(root, "files", file.path));
    assert.equal(copy.length, file.bytes);
    assert.equal(createHash("sha256").update(copy).digest("hex"), file.sha256);
  }
  assert.deepEqual(provenance.dropped, [{ path: "dump.bin", bytes: 2 * MIB }]);
  assert.equal(existsSync(join(root, "files", "dump.bin")), false);
});

test("an archive that cannot be made keeps the whole directory", async () => {
  const dir = await evidence("21", manifest("21", { expires: "2026-01-01" }));
  const outcome = await pass(50, { ops: { archive: async () => { throw new Error("disk full"); } } });
  assert.equal(existsSync(dir), true);
  assert.equal(rowFor(outcome, dir).outcome, "kept");
  assert.match(rowFor(outcome, dir).detail, /kept everything: disk full/);
});

test("small files beyond 64 MiB keep the directory and report", async () => {
  const files: Record<string, Buffer> = {};
  for (let index = 0; index < 65; index += 1) files[`f${index}`] = Buffer.alloc(MIB, 2);
  const dir = await evidence("22", manifest("22", { expires: "2026-01-01" }), files);
  const outcome = await pass(50);
  assert.equal(existsSync(dir), true);
  assert.match(rowFor(outcome, dir).detail, /64 MiB/);
  assert.deepEqual(await readdir(evidenceHome()).catch(() => []), []);
});

test("an Issue directory over the cap is flagged and not deleted for that alone", async () => {
  const dir = await evidence("30", manifest("30", { pin: true }), { "big.bin": Buffer.alloc(4 * MIB, 3) });
  const outcome = await pass(97);
  assert.ok(outcome.state !== "busy");
  assert.deepEqual(outcome.flags.map((flag) => [flag.issue, flag.owner]), [["30", "henry"]]);
  assert.ok(outcome.flags[0]!.sizeBytes > 3 * MIB);
  assert.equal(existsSync(dir), true);
});

test("a ballast whose path is pointed into the run root after the plan is neither released nor recreated there", async () => {
  const keep = await evidence("travel-store", { issue: "travel-store", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true }, { ballast: "evidence that happens to be called ballast" });
  await mkdir(join(base, "state-real"));
  await symlink(join(base, "state-real"), join(base, "state"));
  const real = join(base, "state-real", "ballast");
  config = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "state", "ballast"), bytes: 4 * MIB }, scratchRoots: [], regenerable: [] } });
  const retarget = async () => { await rm(join(base, "state")); await symlink(keep, join(base, "state")); return []; };
  const back = async () => { await rm(join(base, "state")); await symlink(join(base, "state-real"), join(base, "state")); };
  // Critical, the ballast in place: the plan releases it. Past ok the plan reads Docker after placing the ballast,
  // which is when the link on the way to it is pointed at the standing keep.
  await writeFile(real, Buffer.alloc(4 * MIB, 1));
  const critical = await pass(97, { host: { dockerVolumes: retarget } });
  assert.ok(critical.state === "applied");
  assert.equal(critical.ballastResult?.outcome, "kept", critical.ballastResult?.detail);
  assert.match(critical.ballastResult!.detail, /placed again as the pass acted: resolves to .*travel-store\/ballast, which is the run root, in it or around it/);
  assert.equal(await readFile(join(keep, "ballast"), "utf8"), "evidence that happens to be called ballast");
  assert.equal(existsSync(real), true);
  // Healthy, the ballast gone: the plan recreates it, and the same turn of the link would write it into the keep.
  await back();
  await rm(real);
  const healthy = await pass(40, { plan: false, maintain: true, host: { dockerVolumes: retarget } });
  assert.ok(healthy.state === "applied");
  assert.equal(healthy.ballastResult?.outcome, "kept", healthy.ballastResult?.detail);
  assert.equal(await readFile(join(keep, "ballast"), "utf8"), "evidence that happens to be called ballast");
  assert.deepEqual((await readdir(keep)).sort(), ["ballast", "manifest.json"]);
});

test("a ballast path that leads into a standing keep through a link, its last directories not yet made, is never written there", async () => {
  const keep = await evidence("travel-store", { issue: "travel-store", owner: "henry", created: "2026-10-01T00:00:00Z", pin: true });
  await symlink(keep, join(base, "state"));
  // Two directories short: the ballast's own directory cannot be resolved, so where it leads is read from the nearest one that can.
  config = readDiskConfig({ disk: { floor: { bytes: 0, percent: 0 }, runRoot: join(base, "runs"), ballast: { path: join(base, "state", "absent", "child", "ballast"), bytes: 4 * MIB }, scratchRoots: [], regenerable: [] } });
  const planned = await pass(40, { plan: true });
  assert.ok(planned.state === "planned");
  assert.match(planned.ballast!.reason, /travel-store\/absent\/child\/ballast, which is the run root, in it or around it/);
  const healthy = await pass(40, { maintain: true });
  assert.ok(healthy.state === "applied");
  assert.notEqual(healthy.ballastResult?.outcome, "recreated", healthy.ballastResult?.detail);
  assert.deepEqual((await readdir(keep)).sort(), ["manifest.json", "report.md"]);
});

test("the ballast is released at critical and recreated, with real blocks, below the recreate threshold", async () => {
  const ballast = config.ballast.path;
  assert.equal((await pass(50)).state === "applied", true);
  assert.equal(statSync(ballast).size, 4 * MIB);
  assert.ok(statSync(ballast).blocks * 512 >= 4 * MIB, "allocated, not sparse");
  const critical = await pass(97);
  assert.equal(existsSync(ballast), false);
  assert.ok(critical.state === "applied" && critical.ballastResult?.outcome === "released");
  assert.match(critical.ballastResult!.detail, /CRITICAL/);
  await pass(90);
  assert.equal(existsSync(ballast), false, "not recreated at 90%");
  await pass(84);
  assert.equal(existsSync(ballast), true);
  assert.equal(existsSync(`${ballast}.partial`), false);
});

test("a plan changes nothing and lists every managed directory", async () => {
  const cache = join(base, "cache");
  await mkdir(cache);
  const old = await scratch("old-scratch", 100);
  const closed = await evidence("40", manifest("40", { expires: "2026-01-01" }));
  const outcome = await pass(97, { plan: true });
  assert.ok(outcome.state === "planned" && !outcome.applied);
  assert.deepEqual(outcome.rows.map((row) => [row.class, row.path, row.action]).sort(), [
    ["evidence", closed, "archive-and-prune"], ["regenerable", cache, "remove"], ["scratch", old, "remove"],
  ].sort());
  for (const row of outcome.rows) assert.ok(row.reason && typeof row.sizeBytes === "number" && "owner" in row);
  assert.equal(outcome.ballast?.action, "keep");
  assert.equal(existsSync(cache) && existsSync(old) && existsSync(closed), true);
  assert.equal(existsSync(config.ballast.path), false, "no ballast written");
  assert.equal(await readdir(evidenceHome()).then((names) => names.length, () => 0), 0, "nothing archived");
});

test("workspace idle time shortens only below the physical free-space floor",  async () => {
  const row = { path: "/w/a", class: "workspace" as const, sizeBytes: 5, owner: "a", action: "remove" as const, reason: "idle 3h" };
  const idle: number[] = [];
  const host = { workspaceRows: async (idleMs: number) => { idle.push(idleMs); return [row]; } };
  const below = await pass(85, { plan: true, host });
  assert.ok(below.state !== "busy" && below.rows.some((entry) => entry.path === "/w/a") && below.workspaceIdleMs === 24 * HOUR);
  const shed = await pass(90, { plan: true, host });
  assert.deepEqual(idle, [24 * HOUR, 24 * HOUR]);
  const pressured = await pass(90, { plan: true, host, config: { ...config, floor: { bytes: 1000 * 1024 ** 3, percent: 0 } } });
  assert.ok(pressured.state !== "busy" && pressured.workspaceIdleMs === HOUR);
  assert.deepEqual(idle, [24 * HOUR, 24 * HOUR, HOUR]);
  assert.ok(shed.state !== "busy" && shed.rows.some((entry) => entry.path === "/w/a" && entry.action === "remove"));
  const evicted = await pass(90, { host, integrationRoots: async () => [], ops: { evictWorkspaces: async () => ({ evicted: new Set(["/w/a"]), failed: [] }) } });
  assert.equal(rowFor(evicted, "/w/a").outcome, "removed");
  // On a healthy disk the pass leaves the evicting to `maintain`, and never calls it.
  let called = false;
  const healthy = await pass(50, { host, ops: { evictWorkspaces: async () => { called = true; return { evicted: new Set(["/w/a"]), failed: [] }; } } });
  assert.equal(called, false);
  assert.equal(rowFor(healthy, "/w/a").outcome, "kept");
  assert.match(rowFor(healthy, "/w/a").detail, /left to maintain/);
});

test("a failed removal is counted", async () => {
  await scratch("old-scratch", 100);
  const outcome = await pass(50, { ops: { remove: async () => { throw new Error("busy"); } } });
  assert.ok(outcome.state === "applied" && outcome.failures === 1);
});

test("a second pass that cannot get the host lock reports it and changes nothing", async () => {
  const { withWorkspaceTransaction } = await import("../../src/lib/infra/workspace-transaction.ts");
  const old = await scratch("old-scratch", 100);
  const outcome = await withWorkspaceTransaction("host-disk", () => pass(50, { lockWaitMs: 100 }));
  assert.equal(outcome.state, "busy");
  assert.equal(existsSync(old), true);
});

test("scratch with a recent write deep inside, or that cannot be checked for one, is kept", async () => {
  const busy = await scratch("busy-scratch", 100);
  const unknown = await scratch("unknown-scratch", 100);
  const outcome = await pass(50, { host: { recentlyModified: async (path: string) => path === busy ? true : path === unknown ? null : false } });
  assert.equal(rowFor(outcome, busy).action, "keep");
  assert.match(rowFor(outcome, busy).reason, /changed within 72h/);
  assert.match(rowFor(outcome, unknown).reason, /cannot tell/);
  assert.equal(existsSync(busy) && existsSync(unknown), true);
});

test("a holder that appears between the plan and the removal keeps the scratch", async () => {
  const old = await scratch("late-scratch", 100);
  const outcome = await pass(50, { ops: { held: async () => true } });
  assert.equal(rowFor(outcome, old).outcome, "kept");
  assert.equal(existsSync(old), true);
});

test("a link or file under the run root is listed, not managed", async () => {
  await writeFile(join(base, "runs", "stray-file"), "x");
  const outcome = await pass(50, { plan: true });
  assert.ok(outcome.state !== "busy");
  const row = outcome.rows.find((entry) => entry.path === join(base, "runs", "stray-file"))!;
  assert.equal(row.action, "report");
  assert.match(row.reason, /not managed/);
});

test("an applying pass writes the rescue's settings from the policy; a plan does not", async () => {
  const { writeRescueEnv } = await import("../../src/lib/host-disk/host-disk.ts");
  const { machineConfigPath } = await import("../../src/lib/workspace/workspace-paths.ts");
  const file = join(machineConfigPath(), "..", "disk-rescue.env");
  await rm(file, { force: true });
  await pass(50, { plan: true });
  assert.equal(existsSync(file), false);
  await writeRescueEnv(config);
  const text = await readFile(file, "utf8");
  assert.match(text, /^SLIPJAY_RESCUE_SHED_PERCENT=88$/m);
  assert.match(text, /^SLIPJAY_RESCUE_CRITICAL_PERCENT=96$/m);
  assert.match(text, new RegExp(`^SLIPJAY_RESCUE_BALLAST='${config.ballast.path}'$`, "m"));
  assert.match(text, new RegExp(`^SLIPJAY_RESCUE_REGENERABLE='${join(base, "cache")}'$`, "m"));
  // The rescue reads the same filesystem this pass measured, never `/`.
  assert.match(text, new RegExp(`^SLIPJAY_RESCUE_ROOT='${homedir()}(/\\.slipjay)?'$`, "m"));
});

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { diskLines } from "../../src/launcher/disk-command.ts";
import { readDiskConfig } from "../../src/lib/host-disk/disk-config.ts";
import { growthOf, readSizeDays, recordSizes, sizeDaysPath } from "../../src/lib/host-disk/disk-growth.ts";
import { diskHeartbeatPath, writeDiskHeartbeat } from "../../src/lib/host-disk/disk-heartbeat.ts";
import { hostDisk } from "../../src/lib/host-disk/host-disk.ts";
import type { HostDiskOptions } from "../../src/lib/host-disk/host-disk.ts";
import { archivesHome } from "../../src/lib/workspace/workspace-archive.ts";
import { evidenceHome, stateHome } from "../../src/lib/workspace/workspace-paths.ts";

/** SJ-331: the report says where the space is and what grew, and a regenerable path can carry its own budget. */
const MIB = 1024 * 1024;
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-10T12:00:00Z");

let base: string;
beforeEach(async () => {
  for (const path of [evidenceHome(), archivesHome(), sizeDaysPath(), join(stateHome(), "disk-sizes.json")]) await rm(path, { recursive: true, force: true });
  base = await mkdtemp(join(tmpdir(), "slipjay-disk-report-"));
  await mkdir(join(base, "runs"));
  await writeDiskHeartbeat({ at: NOW, floorBytes: 0, level: "ok", failures: 0 });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const configWith = (disk: Record<string, unknown>) => readDiskConfig({ disk: {
  floor: { bytes: 0, percent: 0 }, ballast: { path: join(base, "ballast"), bytes: 0 }, runRoot: join(base, "runs"), scratchRoots: [], regenerable: [], ...disk,
} });
const pass = (disk: Record<string, unknown>, options: HostDiskOptions = {}, extra: { percent?: number; usedBytes?: number; now?: number } = {}) => hostDisk({
  config: configWith(disk), now: extra.now ?? NOW, integrationRoots: async () => [], ...options,
  readUsage: async () => ({ percent: extra.percent ?? 50, totalBytes: 1000 * MIB, freeBytes: 500 * MIB, ...extra.usedBytes === undefined ? {} : { usedBytes: extra.usedBytes } }),
  host: { holders: async () => [], issueClosed: async () => true, dockerVolumes: async () => [], loopImages: async () => [], ...options.host },
  ops: { held: async () => false, ...options.ops },
});
const sizes = (table: Record<string, number>) => async (path: string) => table[path] ?? 0;
async function directory(...parts: string[]): Promise<string> {
  const path = join(base, ...parts);
  await mkdir(path, { recursive: true });
  return path;
}

test("named paths are measured and reported, a * matching one directory each, and nothing is counted twice", async () => {
  const state = await directory("tool-state");
  const [one, two] = [await directory("projects", "one", "target"), await directory("projects", "two", "target")];
  await directory("projects", "three");
  const run = await directory("runs", "7");
  const projects = join(base, "projects");
  const disk = { measure: [state, join(projects, "*", "target"), join(base, "absent"), join(base, "runs", "7"), join(state, "inner"), projects] };
  await directory("tool-state", "inner");
  const host = { sizeOf: sizes({ [state]: 300 * MIB, [one]: 40 * MIB, [two]: 10 * MIB, [run]: 20 * MIB, [join(state, "inner")]: 5 * MIB, [projects]: 60 * MIB }) };
  const planned = await pass(disk, { plan: true, host }, { usedBytes: 400 * MIB });
  assert.ok(planned.state === "planned");
  const measured = planned.rows.filter((row) => row.class === "measured");
  // A path that is a counted row, or lies in one, adds nothing; one that holds counted rows adds what is left of it.
  assert.deepEqual(measured.map((row) => [row.path, row.sizeBytes, row.action]), [[state, 300 * MIB, "report"], [one, 40 * MIB, "report"], [two, 10 * MIB, "report"], [run, 0, "report"], [join(state, "inner"), 0, "report"], [projects, 10 * MIB, "report"]]);
  assert.match(measured[3]!.reason, /not measured: it is .*runs\/7, or lies in it, which is already counted/);
  assert.match(measured[4]!.reason, /not measured: it is .*tool-state, or lies in it, which is already counted/);
  assert.match(measured[5]!.reason, new RegExp(`${60 * MIB} bytes in all, less ${50 * MIB} counted in 2 rows inside it`));
  // 400 MiB used; the run, the three measured paths and the rest of the projects explain 380 of them.
  assert.equal(planned.rows.find((row) => row.class === "unexplained")!.sizeBytes, 20 * MIB);
  assert.equal(planned.explainedPercent, 95);
  const lines = diskLines(planned, true);
  assert.ok(lines.includes("disk\tnamed rows explain 95% of used space"), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith(`report\tmeasured\t300.0 MB\t`) && line.includes(state)));

  // Measured paths are never acted on, even at critical.
  const applied = await pass(disk, { host }, { percent: 97 });
  assert.ok(applied.state === "applied" && applied.results.filter((row) => row.class === "measured").every((row) => row.outcome === "kept"));
  assert.equal(existsSync(state) && existsSync(one) && existsSync(two), true);
});

test("a routine pass on a healthy disk sizes no measured path; a plan, the hourly pass and a pass past ok do", async () => {
  const state = await directory("tool-state");
  const sized: string[] = [];
  const host = { sizeOf: async (path: string) => { sized.push(path); return MIB; } };
  await pass({ measure: [state] }, { host });
  assert.deepEqual(sized, []);
  await pass({ measure: [state] }, { host, maintain: true });
  await pass({ measure: [state] }, { host, plan: true });
  await pass({ measure: [state] }, { host }, { percent: 85 });
  assert.deepEqual(sized, [state, state, state]);
});

test("SlipJay's own archives are a reported row, with what they hold, and are never removed", async () => {
  await mkdir(archivesHome(), { recursive: true });
  await writeFile(join(archivesHome(), "abc.tar.gz"), "payload");
  const outcome = await pass({}, { host: { sizeOf: sizes({ [archivesHome()]: 7 * MIB }) } }, { percent: 97 });
  assert.ok(outcome.state === "applied");
  const row = outcome.results.find((entry) => entry.class === "archive")!;
  assert.deepEqual([row.path, row.sizeBytes, row.action, row.outcome], [archivesHome(), 7 * MIB, "report", "kept"]);
  assert.match(row.reason, /workspace archives.*never removed/);
  assert.equal(existsSync(join(archivesHome(), "abc.tar.gz")), true);
});

test("a regenerable path over its own budget is cleared on a healthy disk, unless a process works in it", async () => {
  const cache = await directory("cache");
  const plain = await directory("plain");
  await writeFile(join(cache, "blob"), "x");
  const disk = { regenerable: [plain, { path: cache, budgetBytes: 10 * MIB }] };
  const under = await pass(disk, { host: { sizeOf: sizes({ [cache]: 10 * MIB, [plain]: 900 * MIB }) } });
  assert.ok(under.state === "applied");
  assert.deepEqual(under.results.filter((row) => row.class === "regenerable").map((row) => row.outcome), ["kept", "kept"]);
  assert.match(under.results.find((row) => row.path === cache)!.reason, /only at shed or worse \(host is ok\), or over its 10485760-byte budget/);

  const over = { sizeOf: sizes({ [cache]: 11 * MIB, [plain]: 900 * MIB }) };
  const held = await pass(disk, { host: { ...over, holders: async (path: string) => path === cache ? [{ pid: 4, command: "bun", cwd: cache }] : [] } });
  assert.ok(held.state === "applied");
  assert.match(held.results.find((row) => row.path === cache)!.reason, /over its 10485760-byte budget, but held by a live process: pid 4/);
  assert.equal(existsSync(cache), true);
  const unreadable = await pass(disk, { plan: true, host: { ...over, holders: async () => null } });
  assert.ok(unreadable.state === "planned" && unreadable.rows.find((row) => row.path === cache)!.action === "keep");

  const cleared = await pass(disk, { host: over });
  assert.ok(cleared.state === "applied");
  assert.equal(cleared.results.find((row) => row.path === cache)!.outcome, "removed");
  assert.deepEqual([existsSync(cache), existsSync(plain)], [false, true], "a path with no budget still goes only at shed");
});

test("applying passes keep each row's size by day, and the plan and heartbeat name the rows that grew most since the day before", async () => {
  const names = ["a", "b", "c", "d", "e"];
  const paths: Record<string, string> = {};
  for (const name of names) paths[name] = await directory("measured", name);
  const disk = { measure: names.map((name) => paths[name]!) };
  const at = (table: Record<string, number>) => ({ sizeOf: sizes(Object.fromEntries(Object.entries(table).map(([name, mib]) => [paths[name]!, mib * MIB]))) });
  const yesterday = NOW - DAY;
  const first = await pass(disk, { maintain: true, host: at({ a: 10, b: 10, c: 10, d: 10 }) }, { now: yesterday });
  assert.ok(first.state === "applied");
  assert.deepEqual(first.growth, [], "with no earlier day there is nothing to compare with");
  // A plan records nothing: only an applying pass writes the day's sizes.
  await pass(disk, { plan: true, host: at({ a: 999 }) }, { now: yesterday });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(sizeDaysPath(), "utf8"))), ["2026-12-09"]);

  // Today: a grew by 5, b by 50, c shrank, d did not move, and e is new.
  const today = at({ a: 15, b: 60, c: 4, d: 10, e: 20 });
  const planned = await pass(disk, { plan: true, host: today });
  assert.ok(planned.state === "planned");
  assert.deepEqual(planned.growth.map((row) => [row.path, row.grewBytes, row.since]), [[paths.b, 50 * MIB, "2026-12-09"], [paths.e, 20 * MIB, "2026-12-09"], [paths.a, 5 * MIB, "2026-12-09"]]);
  assert.deepEqual(diskLines(planned, true).filter((line) => line.startsWith("grew\t")), [
    `grew\tmeasured\t+50.0 MB since 2026-12-09\t${paths.b}`, `grew\tmeasured\t+20.0 MB since 2026-12-09\t${paths.e}`, `grew\tmeasured\t+5.0 MB since 2026-12-09\t${paths.a}`,
  ]);
  const applied = await pass(disk, { maintain: true, host: today });
  assert.ok(applied.state === "applied");
  assert.deepEqual(applied.growth.map((row) => row.path), [paths.b, paths.e, paths.a]);
  const heartbeat = JSON.parse(await readFile(diskHeartbeatPath(), "utf8")) as { growth: Array<{ path: string; grewBytes: number }> };
  assert.deepEqual(heartbeat.growth.map((row) => [row.path, row.grewBytes]), [[paths.b, 50 * MIB], [paths.e, 20 * MIB], [paths.a, 5 * MIB]]);
  // A later pass the same day still measures against yesterday, not against this morning.
  const again = await pass(disk, { plan: true, host: at({ a: 15, b: 61, c: 4, d: 10, e: 20 }) });
  assert.ok(again.state === "planned" && again.growth[0]!.grewBytes === 51 * MIB);
});

test("the day record keeps a week, drops a row that has gone, and carries a report-only row through a pass that did not read it", async () => {
  const sized = (sizeBytes: number) => ({ sizeBytes, class: "measured" as const });
  const days = Object.fromEntries(Array.from({ length: 3 }, (_, index) => [`2026-12-0${index + 6}`, { "/x": sized((index + 1) * MIB) }]));
  assert.deepEqual(growthOf(days, [{ path: "/x", class: "measured", sizeBytes: 10 * MIB }], NOW).map((row) => [row.grewBytes, row.since]), [[7 * MIB, "2026-12-08"]]);
  assert.deepEqual(growthOf({ "2026-12-10": { "/x": sized(MIB) } }, [{ path: "/x", class: "measured", sizeBytes: 10 * MIB }], NOW), [], "today's own record is not a day before");

  const file = join(base, "by-day.json");
  const today = async () => Object.fromEntries(Object.entries((await readSizeDays(file))["2026-12-10"]!).map(([path, entry]) => [path, entry.sizeBytes]));
  const run = { path: "/runs/1", class: "evidence" as const, sizeBytes: 5 * MIB };
  const tool = { path: "/tool", class: "measured" as const, sizeBytes: 9 * MIB };
  await recordSizes([run, tool], NOW, { reportOnlyRead: true, file });
  // The next pass removed the run directory, and being routine read no report-only row.
  await recordSizes([], NOW + 5 * 60_000, { reportOnlyRead: false, file });
  assert.deepEqual(await today(), { "/tool": 9 * MIB }, "the removed row is gone from the day; the measured one keeps its last reading");
  // A pass that read the report-only rows and no longer found one drops that too.
  await recordSizes([], NOW + 65 * 60_000, { reportOnlyRead: true, file });
  assert.deepEqual(await today(), {});
  // Made again tomorrow, the run directory is new: it is not measured against the size of the one removed.
  assert.deepEqual(growthOf(await readSizeDays(file), [{ ...run, sizeBytes: MIB }], NOW + DAY).map((row) => row.grewBytes), [MIB]);
  for (let day = 1; day <= 9; day += 1) await recordSizes([tool], NOW + day * DAY, { reportOnlyRead: true, file });
  assert.equal(Object.keys(await readSizeDays(file)).length, 8);
});

test("space no row explains is never one of the three rows named as grown: it is listed after them", () => {
  const before = Object.fromEntries([["/a", 1], ["/b", 1], ["/c", 1], ["/d", 1]].map(([path, mib]) => [path, { sizeBytes: (mib as number) * MIB, class: "measured" as const }]));
  const rows = [
    { path: "(unexplained)", class: "unexplained" as const, sizeBytes: 900 * MIB },
    ...[["/a", 5], ["/b", 4], ["/c", 3], ["/d", 2]].map(([path, mib]) => ({ path: path as string, class: "measured" as const, sizeBytes: (mib as number) * MIB })),
  ];
  // With no earlier reading of the remainder, nothing says it grew.
  assert.deepEqual(growthOf({ "2026-12-09": before }, rows, NOW).map((row) => row.path), ["/a", "/b", "/c"]);
  const withRemainder = { "2026-12-09": { ...before, "(unexplained)": { sizeBytes: 100 * MIB, class: "unexplained" as const } } };
  assert.deepEqual(growthOf(withRemainder, rows, NOW).map((row) => [row.path, row.grewBytes]), [["/a", 4 * MIB], ["/b", 3 * MIB], ["/c", 2 * MIB], ["(unexplained)", 800 * MIB]]);
});

test("a cache named twice, once through a link, is one row that grew: the third name is the third directory", async () => {
  const real = await directory("real");
  await symlink(real, join(base, "alias"));
  const [one, two, three] = [await directory("real", "one"), await directory("real", "two"), await directory("real", "three")];
  const disk = { regenerable: [one, join(base, "alias", "one"), two, three] };
  const at = (mib: [number, number, number]) => ({ sizeOf: async (path: string) => (path.endsWith("/one") ? mib[0] : path.endsWith("/two") ? mib[1] : path.endsWith("/three") ? mib[2] : 0) * MIB });
  await pass(disk, { maintain: true, host: at([1, 1, 1]) }, { now: NOW - DAY });
  const planned = await pass(disk, { plan: true, host: at([4, 3, 2]) });
  assert.ok(planned.state === "planned");
  assert.deepEqual(planned.growth.map((row) => [row.path, row.grewBytes]), [[one, 3 * MIB], [two, 2 * MIB], [three, MIB]]);
  const applied = await pass(disk, { maintain: true, host: at([4, 3, 2]) });
  assert.ok(applied.state === "applied");
  assert.deepEqual(applied.growth.map((row) => row.path), [one, two, three]);
  // Named first by the link itself, which reads as nothing: the name that read the directory speaks for it.
  const linkFirst = { regenerable: [join(base, "alias"), real] };
  const measured = (mib: number) => ({ sizeOf: async (path: string) => path === real ? mib * MIB : 0 });
  const tomorrow = await pass(linkFirst, { plan: true, host: measured(20) }, { now: NOW + DAY });
  assert.ok(tomorrow.state === "planned");
  assert.deepEqual(tomorrow.growth.map((row) => [row.path, row.grewBytes]), [[real, 20 * MIB]]);
});

test("a volume or loop image inside a measured directory is listed, and its bytes are counted once", async () => {
  const docker = await directory("docker");
  const host = {
    sizeOf: sizes({ [docker]: 25 * MIB }),
    dockerVolumes: async () => [
      { name: "inside", sizeBytes: 20 * MIB, containers: ["db"], path: join(docker, "volumes", "inside", "_data") },
      { name: "elsewhere", sizeBytes: 5 * MIB, containers: [], path: join(base, "other", "_data") },
      { name: "unplaced", sizeBytes: MIB, containers: [], path: null },
    ],
    loopImages: async () => [{ backingFile: join(docker, "gate.img"), mount: "/mnt/gate", hostBytes: 4 * MIB, filesystemBytes: null }],
  };
  const planned = await pass({ measure: [docker] }, { plan: true, host }, { usedBytes: 50 * MIB });
  assert.ok(planned.state === "planned");
  const row = (path: string) => planned.rows.find((entry) => entry.path === path)!;
  assert.deepEqual(["docker volume inside", "docker volume elsewhere", "docker volume unplaced", join(docker, "gate.img")].map((path) => row(path).sizeBytes), [0, 5 * MIB, MIB, 0]);
  assert.match(row("docker volume inside").reason, new RegExp(`used by container db; report only; its ${20 * MIB} bytes are counted in ${docker}$`));
  assert.match(row(join(docker, "gate.img")).reason, new RegExp(`its ${4 * MIB} bytes are counted in ${docker}$`));
  // 25 measured + 5 + 1 named of 50 used: 62%, not the 100% the same bytes named twice would claim.
  assert.equal(row("(unexplained)").sizeBytes, 19 * MIB);
  assert.equal(planned.explainedPercent, 62);
});

test("one directory named twice, once through a link, is counted once", async () => {
  const tool = await directory("tool-state");
  await writeFile(join(tool, "blob"), Buffer.alloc(25 * MIB, 1));
  await symlink(tool, join(base, "tool-alias"));
  await symlink(base, join(base, "base-alias"));
  const volume = { name: "inside", sizeBytes: 20 * MIB, containers: [], path: join(base, "base-alias", "tool-state", "volumes") };
  // The real measure: each name would be sized at the same 25 MiB.
  const planned = await pass({ measure: [tool, join(base, "tool-alias"), join(base, "base-alias", "tool-state")] }, { plan: true, host: { dockerVolumes: async () => [volume] } }, { usedBytes: 50 * MIB });
  assert.ok(planned.state === "planned");
  const row = (path: string) => planned.rows.find((entry) => entry.path === path)!;
  assert.ok(row(tool).sizeBytes >= 25 * MIB && row(tool).sizeBytes < 26 * MIB);
  for (const alias of [join(base, "tool-alias"), join(base, "base-alias", "tool-state")]) {
    assert.equal(row(alias).sizeBytes, 0);
    assert.match(row(alias).reason, new RegExp(`not measured: it is ${tool}, or lies in it, which is already counted`));
  }
  assert.equal(row("docker volume inside").sizeBytes, 0);
  // 25 of 50 used, not the 100% three readings of one directory would claim.
  assert.ok(planned.explainedPercent! >= 50 && planned.explainedPercent! < 52, String(planned.explainedPercent));
});

test("a measured directory that holds a cache gives the cache up, and a cache named twice is one cache", async () => {
  const tool = await directory("tool-state");
  await writeFile(join(tool, "blob"), Buffer.alloc(24 * MIB, 1));
  const cache = await directory("tool-state", "cache");
  await writeFile(join(cache, "blob"), Buffer.alloc(MIB, 1));
  await symlink(base, join(base, "base-alias"));
  const alias = join(base, "base-alias", "tool-state", "cache");
  const ballast = join(tool, "ballast");
  await writeFile(ballast, Buffer.alloc(2 * MIB, 1));
  // The real measure throughout: the tool tree is about 27 MiB, a MiB of it the cache and two the ballast.
  const planned = await hostDisk({ config: configWith({ measure: [tool], regenerable: [cache, alias], ballast: { path: ballast, bytes: 2 * MIB } }), now: NOW, plan: true, integrationRoots: async () => [],
    readUsage: async () => ({ percent: 50, totalBytes: 1000 * MIB, freeBytes: 500 * MIB, usedBytes: 54 * MIB }),
    host: { holders: async () => [], dockerVolumes: async () => [], loopImages: async () => [] } });
  assert.ok(planned.state === "planned");
  const row = (path: string) => planned.rows.find((entry) => entry.path === path)!;
  const near = (bytes: number, mib: number) => bytes >= mib * MIB && bytes < (mib + 0.5) * MIB;
  // Each cache row keeps its own size: that is what its budget is judged on.
  assert.ok(near(row(cache).sizeBytes, 1) && near(row(alias).sizeBytes, 1));
  assert.ok(near(row(tool).sizeBytes, 24), String(row(tool).sizeBytes));
  assert.match(row(tool).reason, /bytes in all, less \d+ counted in 2 rows inside it/);
  // 27 of 54 explained: the tree once, not the cache twice over nor the tree short of what the cache did not hold.
  assert.ok(planned.explainedPercent! >= 50 && planned.explainedPercent! < 51.5, String(planned.explainedPercent));
});

test("--plan writes nothing under SlipJay's state, on a host no pass has measured", async () => {
  const run = await directory("runs", "unlabelled");
  await writeFile(join(run, "result.bin"), Buffer.alloc(MIB, 1));
  const tool = await directory("tool-state");
  await writeFile(join(tool, "blob"), "x");
  await mkdir(archivesHome(), { recursive: true });
  await writeFile(join(archivesHome(), "abc.tar.gz"), "payload");
  const snapshot = async () => {
    const seen: string[] = [];
    for (const root of [stateHome(), run]) for (const name of (await readdir(root, { recursive: true })).sort()) {
      const info = await stat(join(root, name));
      seen.push(`${root}/${name}\t${info.isFile() ? `${info.size}\t${info.mtimeMs}` : "dir"}`);
    }
    return seen;
  };
  const before = await snapshot();
  // No injected sizes: the real measure, through the real cache.
  const planned = await pass({ measure: [tool], regenerable: [{ path: await directory("cache"), budgetBytes: MIB }] }, { plan: true }, { usedBytes: 400 * MIB });
  assert.ok(planned.state === "planned" && planned.rows.find((row) => row.path === run)!.action === "stamp");
  assert.ok(planned.rows.find((row) => row.path === run)!.sizeBytes >= MIB, "it did measure");
  assert.deepEqual(await snapshot(), before);
});

test("a cache that shrank under its budget after it was sized is not removed on the earlier size", async () => {
  // Through the real size cache: the last pass measured it over its budget, and a process then held it.
  const cache = await directory("cache");
  await writeFile(join(cache, "blob"), Buffer.alloc(3 * MIB, 1));
  const disk = { regenerable: [{ path: cache, budgetBytes: 2 * MIB }] };
  const held = await pass(disk, { host: { holders: async () => [{ pid: 4, command: "bun", cwd: cache }] } });
  assert.ok(held.state === "applied" && /over its 2097152-byte budget, but held/.test(held.results.find((row) => row.path === cache)!.reason));
  // Its owner trims it. The plan still reads the cached size, and says remove; the removal measures it again.
  await truncate(join(cache, "blob"), 1024);
  const planned = await pass(disk, { plan: true });
  assert.ok(planned.state === "planned" && planned.rows.find((row) => row.path === cache)!.action === "remove", "the cached size is what the plan reads");
  const applied = await pass(disk);
  assert.ok(applied.state === "applied");
  const row = applied.results.find((entry) => entry.path === cache)!;
  assert.equal(row.outcome, "kept");
  assert.match(row.detail, /kept, judged again at removal: removed only at shed or worse \(host is ok\), or over its 2097152-byte budget/);
  assert.equal(existsSync(join(cache, "blob")), true);
  // Still over when it is measured again, it goes.
  await writeFile(join(cache, "blob"), Buffer.alloc(3 * MIB, 1));
  assert.equal((await pass(disk)).state === "applied" && existsSync(cache), false);
});

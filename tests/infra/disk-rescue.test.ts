import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "vite-plus/test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const rescue = join(repoRoot, "scripts", "disk-rescue.sh");

let home: string;
let cache: string;
let ballast: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "disk-rescue-"));
  cache = join(home, "node-compile-cache");
  ballast = join(home, "ballast");
  mkdirSync(cache);
  writeFileSync(join(cache, "entry"), "x");
  writeFileSync(ballast, "y");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Run the rescue with a stated usage, so the result never depends on this machine's disk. */
function run(usage: number, extra: Record<string, string> = {}) {
  return spawnSync("sh", [rescue], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      SLIPJAY_RESCUE_USAGE_PERCENT: String(usage),
      SLIPJAY_RESCUE_REGENERABLE: cache,
      SLIPJAY_RESCUE_BALLAST: ballast,
      ...extra,
    },
  });
}

test("below the shed line the rescue removes nothing", () => {
  const result = run(60);
  assert.equal(result.status, 0);
  assert.ok(existsSync(cache));
  assert.ok(existsSync(ballast));
});

test("at the shed line it frees the regenerable paths and keeps the ballast", () => {
  const result = run(90);
  assert.equal(result.status, 0);
  assert.equal(existsSync(cache), false);
  assert.ok(existsSync(ballast));
});

test("when the disk is nearly full it also releases the ballast", () => {
  const result = run(97);
  assert.equal(result.status, 0);
  assert.equal(existsSync(cache), false);
  assert.equal(existsSync(ballast), false);
});

test("it needs no SlipJay, Node or jj and never blocks a start", () => {
  // An empty PATH apart from the shell's own basics: the script may call only POSIX tools.
  const result = run(97, { PATH: "/usr/bin:/bin" });
  assert.equal(result.status, 0);
  const unreadable = run(0, { SLIPJAY_RESCUE_USAGE_PERCENT: "not-a-number" });
  assert.equal(unreadable.status, 0);
});

test("it measures the filesystem holding the home it manages, not the sealed system volume", () => {
  // A `df` that records which path it was asked about and answers as macOS's Data volume does.
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "df"), [
    "#!/bin/sh",
    "for last; do :; done",
    `printf '%s\\n' "$last" > ${JSON.stringify(join(home, "df-asked-about"))}`,
    "printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk3s1 482443008 431584716 20462480 96% /System/Volumes/Data\\n'",
  ].join("\n"), { mode: 0o755 });
  const result = spawnSync("sh", [rescue], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SLIPJAY_RESCUE_REGENERABLE: cache, SLIPJAY_RESCUE_BALLAST: ballast },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(home, "df-asked-about"), "utf8").trim(), home, "never /");
  assert.equal(existsSync(cache), false, "96% sheds");
  assert.equal(existsSync(ballast), false, "96% also releases the ballast");
});

test("a path that leads to run evidence, by whatever name, is never removed", () => {
  // The run root, a directory in it, and a file in it, each reached through a link; and the directory holding it.
  const runs = join(home, "runs");
  mkdirSync(join(runs, "travel-store"), { recursive: true });
  writeFileSync(join(runs, "travel-store", "matrix.bin"), "evidence");
  symlinkSync(runs, join(home, "alias"));
  const result = run(97, {
    SLIPJAY_RESCUE_RUN_ROOT: runs,
    SLIPJAY_RESCUE_REGENERABLE: [join(home, "alias", "travel-store"), join(home, "alias"), runs, home, cache].join(" "),
    SLIPJAY_RESCUE_BALLAST: join(home, "alias", "travel-store", "matrix.bin"),
  });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(runs, "travel-store", "matrix.bin"), "utf8"), "evidence");
  assert.ok(existsSync(join(home, "alias")));
  assert.equal(result.stdout.match(/kept .* it leads to run evidence/g)?.length, 5, result.stdout);
  // What is only a cache still goes.
  assert.equal(existsSync(cache), false);
  // With no run root configured, the default is ~/runs.
  mkdirSync(cache);
  assert.match(run(97, { SLIPJAY_RESCUE_REGENERABLE: `${join(home, "alias", "travel-store")} ${cache}` }).stdout, /kept .*travel-store: it leads to run evidence/);
  assert.equal(readFileSync(join(runs, "travel-store", "matrix.bin"), "utf8"), "evidence");
});

test("what is removed is the place that was judged, not the name: a link pointed at run evidence in between removes none", () => {
  const runs = join(home, "runs");
  mkdirSync(join(runs, "standing"), { recursive: true });
  writeFileSync(join(runs, "standing", "matrix.bin"), "evidence");
  const caches = join(home, "caches");
  mkdirSync(join(caches, "standing"), { recursive: true });
  writeFileSync(join(caches, "standing", "entry"), "x");
  symlinkSync(caches, join(home, "alias"));
  // An `rm` that points the link at the run root the moment it is called, then removes what it was asked to.
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "rm"), ["#!/bin/sh", `/bin/rm -- ${JSON.stringify(join(home, "alias"))}`, `ln -s -- ${JSON.stringify(runs)} ${JSON.stringify(join(home, "alias"))}`, 'exec /bin/rm "$@"'].join("\n"), { mode: 0o755 });
  const result = run(97, { PATH: `${bin}:/usr/bin:/bin`, SLIPJAY_RESCUE_RUN_ROOT: runs, SLIPJAY_RESCUE_REGENERABLE: join(home, "alias", "standing") });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(runs, "standing", "matrix.bin"), "utf8"), "evidence");
  assert.equal(existsSync(join(caches, "standing")), false, "the cache that was judged is what went");
});

test("a path that leads to the home directory or one holding it, by whatever name, is never removed", () => {
  // Run evidence is kept somewhere else on this host, so nothing about it protects the home.
  const outside = mkdtempSync(join(tmpdir(), "slipjay-rescue-runs-"));
  const user = join(home, "users", "henry");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "kept.txt"), "everything the user has");
  // The home by another name, and the directory holding it by another name.
  symlinkSync(join(home, "users"), join(home, "people"));
  symlinkSync(home, join(home, "self"));
  const result = run(97, { HOME: user, SLIPJAY_RESCUE_RUN_ROOT: outside, SLIPJAY_RESCUE_REGENERABLE: [join(home, "people", "henry"), join(home, "self", "users"), user, cache].join(" ") });
  rmSync(outside, { recursive: true, force: true });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(user, "kept.txt"), "utf8"), "everything the user has");
  assert.equal(result.stdout.match(/kept .* it leads to the home directory/g)?.length, 3, result.stdout);
  assert.equal(existsSync(cache), false);
});

test("nothing in SlipJay's own directory is removed but the ballast under its own name there", () => {
  // The only copy of an archived workspace, reached by its name, by a link to it and by a link to the directory above it.
  const store = join(home, ".slipjay", "state", "archives");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "payload.tar"), "the only copy");
  symlinkSync(store, join(home, "tool-cache"));
  symlinkSync(join(home, ".slipjay"), join(home, "tool-home"));
  const own = join(home, ".slipjay", "disk-ballast");
  writeFileSync(own, "y");
  // And a directory that holds one of its stores without being the home: removing it would remove the store.
  mkdirSync(join(home, ".pi", "workspaces", "one"), { recursive: true });
  const named = [store, join(home, "tool-cache"), join(home, "tool-home", "state"), join(home, "tool-home"), join(home, ".pi")];
  const result = run(97, { SLIPJAY_RESCUE_REGENERABLE: [...named, cache].join(" "), SLIPJAY_RESCUE_BALLAST: own });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(store, "payload.tar"), "utf8"), "the only copy");
  assert.equal(existsSync(join(home, ".pi", "workspaces", "one")), true);
  assert.equal(result.stdout.match(/kept .* it leads to SlipJay's own directory/g)?.length, named.length, result.stdout);
  assert.equal(existsSync(cache), false);
  // Its own ballast is the one thing of the rescue's there; a ballast named anywhere else in it is not.
  assert.equal(existsSync(own), false);
  const result2 = run(97, { SLIPJAY_RESCUE_BALLAST: join(home, "tool-cache", "payload.tar") });
  assert.match(result2.stdout, /kept .*payload\.tar: it leads to SlipJay's own directory/);
  assert.equal(readFileSync(join(store, "payload.tar"), "utf8"), "the only copy");
});

test("a store SlipJay keeps on another volume, behind a link in its directory or its state, is not removed there either", () => {
  // The state directory is a link to another volume, and in it the evidence store is a link to a third.
  const state = join(home, "volume", "state");
  const evidence = join(home, "cold", "evidence");
  for (const store of [join(state, "archives"), evidence]) {
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "payload.tar"), "the only copy");
  }
  mkdirSync(join(home, ".slipjay"));
  symlinkSync(state, join(home, ".slipjay", "state"));
  symlinkSync(evidence, join(state, "evidence"));
  // Named as they really are, with no link in the name; and a directory holding one.
  const named = [join(state, "archives"), evidence, join(home, "volume")];
  const result = run(97, { SLIPJAY_RESCUE_REGENERABLE: [...named, cache].join(" "), SLIPJAY_RESCUE_BALLAST: join(evidence, "payload.tar") });
  assert.equal(result.status, 0);
  for (const store of [join(state, "archives"), evidence]) assert.equal(readFileSync(join(store, "payload.tar"), "utf8"), "the only copy");
  assert.equal(result.stdout.match(/kept .* it leads to SlipJay's own directory/g)?.length, named.length + 1, result.stdout);
  assert.equal(existsSync(cache), false);
});

test("settings can come from ~/.slipjay/disk-rescue.env", () => {
  mkdirSync(join(home, ".slipjay"));
  writeFileSync(join(home, ".slipjay", "disk-rescue.env"), "SLIPJAY_RESCUE_SHED_PERCENT=50\n");
  const result = run(60, {});
  assert.equal(result.status, 0);
  assert.equal(existsSync(cache), false);
});

test("an empty configured list removes nothing, and glob characters are not expanded", () => {
  const result = run(90, { SLIPJAY_RESCUE_REGENERABLE: "" });
  assert.equal(result.status, 0);
  assert.ok(existsSync(cache), "an empty list is not the default list");
  const literal = join(home, "star*");
  mkdirSync(literal);
  const sibling = join(home, "starfish");
  mkdirSync(sibling);
  run(90, { SLIPJAY_RESCUE_REGENERABLE: literal });
  assert.equal(existsSync(literal), false);
  assert.ok(existsSync(sibling), "the glob did not expand to its neighbours");
});

test("the runner unit retries for ever and runs the rescue before each start", () => {
  const setup = readFileSync(join(repoRoot, "scripts", "setup-runner.sh"), "utf8");
  assert.match(setup, /^StartLimitIntervalSec=0$/m);
  assert.match(setup, /^ExecStartPre=-\$HOME\/\.local\/bin\/slipjay-disk-rescue$/m);
});

test("the pressure timer's unit can find the interpreter slipjay needs", () => {
  // A stand-in `slipjay` that, like the real one, needs `bun` on PATH, and no-op systemd tools.
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "slipjay"), "#!/bin/sh\n", { mode: 0o755 });
  const installed = spawnSync("bash", [join(repoRoot, "scripts", "install-disk-guard.sh")], {
    encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
  });
  assert.equal(installed.status, 0, installed.stderr);
  const unit = readFileSync(join(home, ".config/systemd/user/slipjay-disk.service"), "utf8");
  // The unit's PATH is the installing shell's, so it includes the directory slipjay (and so bun) was found in.
  assert.match(unit, new RegExp(`^Environment=PATH=.*${bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"));
  assert.ok(existsSync(join(home, ".local/bin/slipjay-disk-rescue")));
});

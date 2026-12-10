import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "vite-plus/test";
import { project } from "../support/workspace-project.ts";
import { createWorkspace } from "../../src/lib/workspace/workspace-create.ts";
import { archiveOutcomesPath, archivePath, archiveRefusal, archiveRequestsHome, archivesHome, archiveWorkspace, latestArchiveFor, listArchives, processArchiveRequests, restoreArchive, shareArchivePayloads, unsharedArchivePayloads } from "../../src/lib/workspace/workspace-archive.ts";
import { mkdir as makeDir, writeFile as write } from "node:fs/promises";

/** Overwrite a stored payload where it is, past its read-only mode: what a failing disk or a careless root would do. */
async function damage(file: string, bytes: string | Buffer) {
  await chmod(file, 0o600);
  await writeFile(file, bytes);
}

async function request(entry: Record<string, unknown>) {
  await makeDir(archiveRequestsHome(), { recursive: true });
  await write(join(archiveRequestsHome(), `${entry.id as string}.json`), JSON.stringify({ requestedAt: new Date().toISOString(), ...entry }));
}
import { jj } from "../../src/lib/infra/workspace-jj.ts";

/**
 * What a person wrote has to survive the checkout: bytes, an executable bit, a
 * symlink and a file git was told to ignore. The archive is the only copy once the
 * checkout goes, so this proof is the reason it may go.
 */
async function checkoutWithMaterial(f: Awaited<ReturnType<typeof project>>, task: string) {
  const workspace = await createWorkspace(task, f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\nbuild/\n");
  await writeFile(join(root, "notes.md"), "written by hand\n");
  await writeFile(join(root, ".env"), "TOKEN=keep-me\n");
  await writeFile(join(root, "blob.bin"), Buffer.from([0, 1, 2, 255, 254, 0, 7]));
  await writeFile(join(root, "run.sh"), "#!/bin/sh\necho hi\n");
  await chmod(join(root, "run.sh"), 0o755);
  await mkdir(join(root, "build"), { recursive: true });
  await writeFile(join(root, "build", "output.js"), "ignored build output\n");
  await writeFile(join(root, "target.txt"), "the symlink points here\n");
  await import("node:fs/promises").then(({ symlink }) => symlink("target.txt", join(root, "link.txt")));
  // jj snapshots the working copy as it goes, so the commit to expect is the one after the writes.
  const commit = (await jj(root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "commit_id"])).trim();
  return { name: workspace.current.name, root, commit };
}

test("an archive keeps commits, bytes, modes, links and ignored files, and restores them", async () => {
  const f = await project();
  const workspace = await checkoutWithMaterial(f, "archive-restores");

  assert.equal(await archiveRefusal(workspace.root, f.repo), null);
  const archived = await archiveWorkspace(workspace.root, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  const { archive } = archived;
  assert.ok(archive.inventory.includes(".env"), "an ignored file outside history is inventoried");
  assert.ok(!archive.inventory.some((path) => path.startsWith("build/")), "generated output is not archived");
  assert.ok(archive.payload, "the files outside history are packed");

  // The checkout goes, exactly as retirement would take it.
  await jj(f.repo, ["workspace", "forget", workspace.name]);
  await rm(workspace.root, { recursive: true, force: true });

  const restored = await restoreArchive(archive.id, { name: `${workspace.name}-restored` });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  const root = restored.workspacePath;

  assert.equal((await readFile(join(root, "notes.md"), "utf8")), "written by hand\n");
  assert.deepEqual([...(await readFile(join(root, "blob.bin")))], [0, 1, 2, 255, 254, 0, 7]);
  assert.equal((await stat(join(root, "run.sh"))).mode & 0o777, 0o755, "the executable bit survives");
  assert.equal((await lstat(join(root, "link.txt"))).isSymbolicLink(), true, "the symlink survives as a link");
  assert.equal(await readlink(join(root, "link.txt")), "target.txt");
  assert.equal((await readFile(join(root, ".env"), "utf8")), "TOKEN=keep-me\n", "the ignored file survives");
  assert.equal(existsSync(join(root, "build", "output.js")), false, "generated output is not restored");
  assert.equal((await jj(root, ["--ignore-working-copy", "log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim(), archive.commitId, "the restored checkout sits on the archived commit");
  assert.ok((await listArchives()).some((entry) => entry.id === archive.id));
});

/**
 * A conflict that lives in history: two divergent edits of one file are merged into the
 * integration head before a checkout starts, so the checkout inherits it from its base and
 * owns no commit of its own.
 */
async function conflictOnIntegrationHead(f: Awaited<ReturnType<typeof project>>) {
  await writeFile(join(f.repo, "f.txt"), "one\n");
  await jj(f.repo, ["new", "main", "-m", "one"]);
  await writeFile(join(f.repo, "f.txt"), "one\n");
  await jj(f.repo, ["commit", "-m", "one"]);
  const one = (await jj(f.repo, ["log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim();
  await jj(f.repo, ["new", "main", "-m", "two"]);
  await writeFile(join(f.repo, "f.txt"), "two\n");
  await jj(f.repo, ["commit", "-m", "two"]);
  const two = (await jj(f.repo, ["log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim();
  await jj(f.repo, ["new", one, two, "-m", "base conflict"]);
  await jj(f.repo, ["bookmark", "set", "main", "-r", "@"]);
}

async function inheritedConflict(f: Awaited<ReturnType<typeof project>>, task: string) {
  await conflictOnIntegrationHead(f);
  const workspace = await createWorkspace(task, f.repo);
  return { ...workspace, root: workspace.workspacePath, name: workspace.current.name };
}

test("a conflict inherited from its base does not stop an archive", async () => {
  const f = await project();
  const workspace = await inheritedConflict(f, "archive-inherited-conflict");
  assert.match(await jj(workspace.root, ["resolve", "--list"]), /f\.txt/);

  assert.equal(await archiveRefusal(workspace.root, f.repo), null, "an empty change owns no conflicted source");
  assert.equal(await archiveRefusal(workspace.root, f.repo, { readOnly: true }), null, "and a read-only judgement agrees");

  const archived = await archiveWorkspace(workspace.root, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  assert.equal(archived.archive.commitId, (await jj(workspace.root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "commit_id"])).trim());
});

test("a conflicted commit of its own at @- with an empty @ is still refused", async () => {
  const f = await project();
  const workspace = await inheritedConflict(f, "archive-own-conflicted-commit");
  // The agent commits its own change on top of the inherited conflict, then `jj new` leaves an
  // empty `@`: `@` being empty says nothing about the commit the checkout owns below it.
  await writeFile(join(workspace.root, "notes.md"), "mine\n");
  await jj(workspace.root, ["commit", "-m", "own conflicted commit"]);
  assert.equal((await jj(workspace.root, ["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "empty"])).trim(), "true");
  assert.match(await jj(workspace.root, ["resolve", "--list"]), /f\.txt/);

  const refusal = await archiveRefusal(workspace.root, f.repo);
  assert.match(refusal?.refusal ?? "", /unresolved conflicts/);
  assert.equal(await archiveRefusal(workspace.root, f.repo, { readOnly: true }).then((r) => r?.refusal ?? ""), refusal?.refusal,
    "a read-only judgement reaches the same answer");
});

test("a checkout that has a conflict and its own change is still refused", async () => {
  const f = await project();
  const workspace = await inheritedConflict(f, "archive-own-conflict");
  await writeFile(join(workspace.root, "notes.md"), "mine\n");

  const refusal = await archiveRefusal(workspace.root, f.repo);
  assert.match(refusal?.refusal ?? "", /unresolved conflicts/);
  assert.equal(existsSync(join(workspace.root, "notes.md")), true, "a refusal leaves the checkout untouched");
});

test("a nested repository is refused, leaving the checkout untouched", async () => {
  const f = await project();
  const workspace = await createWorkspace("archive-refuses", f.repo);
  await mkdir(join(workspace.workspacePath, "vendor", "inner", ".git"), { recursive: true });
  const refusal = await archiveRefusal(workspace.workspacePath, f.repo);
  assert.match(refusal?.refusal ?? "", /nested repository/);
  assert.equal(existsSync(join(workspace.workspacePath, "vendor", "inner", ".git")), true);
});

test("ordinary deep source archives, while a repository nested that deep is still refused", async () => {
  const f = await project();
  const workspace = await createWorkspace("archive-deep-source", f.repo);
  const deep = join(workspace.workspacePath, ...Array.from({ length: 12 }, (_, level) => `level-${level}`));
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, "Source.kt"), "class Source\n");

  assert.equal(await archiveRefusal(workspace.workspacePath, f.repo), null, "a deep source tree is not a nested repository");

  await mkdir(join(deep, ".git"), { recursive: true });
  const refusal = await archiveRefusal(workspace.workspacePath, f.repo);
  assert.match(refusal?.refusal ?? "", /nested repository/);
});

test("an archive over its size limit is refused, and says how big it is", async () => {
  const f = await project();
  const workspace = await createWorkspace("archive-too-big", f.repo);
  await writeFile(join(workspace.workspacePath, "big.bin"), Buffer.alloc(2 * 1024 * 1024));
  const refusal = await archiveRefusal(workspace.workspacePath, f.repo, { limitBytes: 1024 });
  assert.match(refusal?.refusal ?? "", /over the .* MB an archive keeps/);
});

test("restoring an archive that is not there refuses", async () => {
  const outcome = await restoreArchive("0000000000000000");
  assert.match(("refusal" in outcome && outcome.refusal) || "", /no archive/);
});

test("a release request archives its workspace and records the outcome", async () => {
  const f = await project();
  const workspace = await createWorkspace("release-request", f.repo);
  await writeFile(join(workspace.workspacePath, "notes.md"), "kept\n");
  await request({ id: "req-1", workspacePath: workspace.workspacePath, reason: "thread ended" });

  const outcomes = await processArchiveRequests();
  const archived = outcomes.find((entry) => entry.requestId === "req-1");

  assert.equal(archived?.outcome, "archived");
  assert.ok(archived?.archiveId, "the outcome names the archive it wrote");
  assert.equal(existsSync(workspace.workspacePath), true, "the checkout stays unless the request asks to retire it");
  const recorded = await readFile(archiveOutcomesPath(), "utf8");
  assert.match(recorded, /"req-1"/);
  assert.equal(existsSync(join(archiveRequestsHome(), "req-1.json")), false, "a honoured request is cleared");
});

test("a request asking to retire archives, then waits for an ownership claim rather than deleting", async () => {
  const f = await project();
  const workspace = await createWorkspace("release-retire", f.repo);
  await writeFile(join(workspace.workspacePath, "notes.md"), "kept\n");
  await request({ id: "req-3", workspacePath: workspace.workspacePath, retire: true, thread: "t-1", generation: 4 });

  const outcomes = await processArchiveRequests();
  const entry = outcomes.find((outcome) => outcome.requestId === "req-3");

  assert.equal(entry?.outcome, "archived");
  assert.match(entry?.reason ?? "", /ownership claim/);
  assert.equal(existsSync(workspace.workspacePath), true, "the checkout is never removed without a validated claim");
  assert.equal(existsSync(join(archiveRequestsHome(), "req-3.json")), true, "the request stays for the pass that can honour it");
});

test("a file named like an option is archived, and a payload missing an entry is refused", async () => {
  const f = await project();
  const created = await createWorkspace("option-named", f.repo);
  const workspace = { name: created.current.name, root: created.workspacePath };
  await writeFile(join(workspace.root, ".gitignore"), ".env\n--exclude=*\n");
  await writeFile(join(workspace.root, "--exclude=*"), "not an option\n");
  await writeFile(join(workspace.root, "notes.txt"), "kept\n");

  const archived = await archiveWorkspace(workspace.root, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  assert.ok(archived.archive.inventory.includes("--exclude=*"), "the option-shaped name is inventoried");
  assert.ok((archived.archive.payload?.bytes ?? 0) > 0);

  const restored = await restoreArchive(archived.archive.id, { name: `${workspace.name}-restored` });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, "--exclude=*"), "utf8"), "not an option\n");
  assert.equal(await readFile(join(restored.workspacePath, "notes.txt"), "utf8"), "kept\n");
});

test("a request whose identity cannot be read is retried rather than dropped", async () => {
  const f = await project();
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const notAWorkspace = await mkdtemp(join(tmpdir(), "slipjay-not-a-repo-"));
  await writeFile(join(notAWorkspace, "loose.txt"), "no history here\n");
  await request({ id: "req-4", workspacePath: notAWorkspace });

  const outcomes = await processArchiveRequests();
  const entry = outcomes.find((outcome) => outcome.requestId === "req-4");
  assert.equal(entry?.outcome, "failed");
  assert.match(entry?.reason ?? "", /could not be read this pass/);
  assert.equal(existsSync(join(archiveRequestsHome(), "req-4.json")), true, "the request survives for the next pass");
});

test("a request that cannot be archived is kept for the next pass, with its attempt", async () => {
  const f = await project();
  const workspace = await createWorkspace("release-refused", f.repo);
  await mkdir(join(workspace.workspacePath, "vendor", ".git"), { recursive: true });
  await request({ id: "req-2", workspacePath: workspace.workspacePath });

  const outcomes = await processArchiveRequests();
  assert.equal(outcomes.find((entry) => entry.requestId === "req-2")?.outcome, "failed");
  const kept = JSON.parse(await readFile(join(archiveRequestsHome(), "req-2.json"), "utf8"));
  assert.equal(kept.attempts, 1);
  assert.match(kept.lastError, /nested repository/);
  assert.equal(existsSync(workspace.workspacePath), true);
});

test("an archive whose payload no longer matches is refused rather than restored incomplete", async () => {
  const f = await project();
  const workspace = await createWorkspace("tampered", f.repo);
  await writeFile(join(workspace.workspacePath, ".gitignore"), ".env\n");
  await writeFile(join(workspace.workspacePath, ".env"), "TOKEN=one\n");
  const archived = await archiveWorkspace(workspace.workspacePath, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  // Stored bytes may be shared by other archives, so nothing rewrites them in place; forced, the archive is refused.
  await assert.rejects(writeFile(archived.archive.payload!.file, "not the same bytes"), /EACCES/);
  await damage(archived.archive.payload!.file, "not the same bytes");

  const restored = await restoreArchive(archived.archive.id);
  assert.match(("refusal" in restored && restored.refusal) || "", /no longer matches its manifest/);
});

test("restoring at a chosen name and path puts the checkout where a resume expects it", async () => {
  const f = await project();
  const workspace = await createWorkspace("restore-in-place", f.repo);
  await writeFile(join(workspace.workspacePath, "notes.md"), "in place\n");
  const archived = await archiveWorkspace(workspace.workspacePath, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));

  const target = join(tmpdir(), `slipjay-restored-${Date.now()}`);
  const restored = await restoreArchive(archived.archive.id, { name: "t3-resume-check", path: target });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(restored.workspacePath, target);
  assert.equal(await readFile(join(target, "notes.md"), "utf8"), "in place\n");
  await rm(target, { recursive: true, force: true });
});

test("the newest archive of a path is the one a resume restores", async () => {
  const f = await project();
  const workspace = await createWorkspace("resume-latest", f.repo);
  await writeFile(join(workspace.workspacePath, "notes.md"), "first\n");
  const first = await archiveWorkspace(workspace.workspacePath, { reason: "first" });
  assert.ok("archive" in first);
  await writeFile(join(workspace.workspacePath, "notes.md"), "second\n");
  const second = await archiveWorkspace(workspace.workspacePath, { reason: "second" });
  assert.ok("archive" in second);

  const newest = await latestArchiveFor(workspace.workspacePath);
  assert.equal(newest?.id, second.archive.id, "the newest archive of that path wins");
  assert.equal(await latestArchiveFor("/nowhere/at/all"), null);
});

test("a group-writable ignored file keeps its mode through archive and restore", async () => {
  const f = await project();
  const workspace = await createWorkspace("mode-preserved", f.repo);
  await writeFile(join(workspace.workspacePath, ".gitignore"), ".env\n");
  await writeFile(join(workspace.workspacePath, ".env"), "TOKEN=one\n");
  await chmod(join(workspace.workspacePath, ".env"), 0o664);
  const archived = await archiveWorkspace(workspace.workspacePath, { reason: "modes" });
  assert.ok("archive" in archived, JSON.stringify(archived));

  const target = join(tmpdir(), `slipjay-modes-${Date.now()}`);
  const restored = await restoreArchive(archived.archive.id, { name: "mode-preserved-restored", path: target });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  const mode = (await stat(join(target, ".env"))).mode & 0o777;
  assert.equal(mode, 0o664, "the restored file carries the mode it had, not the umask's");
  await rm(target, { recursive: true, force: true });
});

/** SJ-331: one unchanged workspace, released again and again, used to write the same archive each time. */
test("an unchanged workspace is archived once; a change to a commit, a file's bytes or the kept payload writes a new one", async () => {
  const f = await project();
  const workspace = await createWorkspace("archive-once", f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\n");
  await writeFile(join(root, ".env"), "TOKEN=one\n");
  const mine = async () => (await listArchives()).filter((archive) => archive.workspacePath === root);
  const archive = async (reason: string) => {
    const outcome = await archiveWorkspace(root, { reason });
    assert.ok("archive" in outcome, JSON.stringify(outcome));
    return outcome.archive;
  };
  const first = await archive("first");
  const bookmarks = async () => (await jj(f.repo, ["bookmark", "list"])).split("\n").filter((line) => line.startsWith("slipjay-archive-")).length;
  const kept = await bookmarks();
  for (const reason of ["again", "and again"]) assert.equal((await archive(reason)).id, first.id);
  assert.equal((await mine()).length, 1, "no second record");
  assert.equal(await bookmarks(), kept, "no second retention bookmark");

  // The same names with other bytes are not the same checkout.
  await writeFile(join(root, ".env"), "TOKEN=two\n");
  const second = await archive("bytes changed");
  assert.notEqual(second.id, first.id);
  assert.equal((await archive("unchanged again")).id, second.id);
  // Back to the first bytes: the newest archive is what a resume restores, so the older match does not stand in.
  await writeFile(join(root, ".env"), "TOKEN=one\n");
  const third = await archive("bytes back");
  assert.ok(third.id !== first.id && third.id !== second.id);
  // A new commit.
  await writeFile(join(root, "notes.md"), "tracked\n");
  await jj(root, ["status"]);
  const fourth = await archive("commit changed");
  assert.notEqual(fourth.id, third.id);
  // An archive whose payload is damaged or gone no longer holds the checkout: it is archived afresh.
  await damage(fourth.payload!.file, "damaged");
  const fifth = await archive("payload damaged");
  assert.notEqual(fifth.id, fourth.id);
  // The damaged bytes were the stored copy too: the fresh payload takes the store's name, so sharing goes on.
  assert.equal((await stat(fifth.payload!.file)).nlink, 2);
  // Its own file lost, the stored copy of the same bytes is what a restore takes: the archive still holds the
  // checkout, so no second record is written.
  await rm(fifth.payload!.file);
  assert.equal((await archive("own payload file gone")).id, fifth.id);
  // The stored copy gone as well, nothing holds it.
  await rm(join(archivesHome(), "by-sha256", fifth.payload!.sha256));
  const sixth = await archive("payload gone");
  assert.notEqual(sixth.id, fifth.id);
  assert.equal((await stat(sixth.payload!.file)).nlink, 2);
  const restored = await restoreArchive((await latestArchiveFor(root))!.id, { name: "archive-once-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=one\n");
});

test("identical payloads are stored once, each archive still restores, and removing one leaves the others", async () => {
  const f = await project();
  const workspace = await createWorkspace("payload-once", f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\n");
  const stamp = new Date("2026-12-01T00:00:00Z");
  const env = async (text: string) => { await writeFile(join(root, ".env"), text); await utimes(join(root, ".env"), stamp, stamp); };
  const archive = async () => {
    const outcome = await archiveWorkspace(root, { reason: "test" });
    assert.ok("archive" in outcome, JSON.stringify(outcome));
    return outcome.archive;
  };
  await env("TOKEN=one\n");
  const first = await archive();
  await env("TOKEN=two\n");
  const other = await archive();
  await env("TOKEN=one\n");
  const again = await archive();
  assert.equal(again.payload!.sha256, first.payload!.sha256, "the same files pack to the same bytes");
  assert.notEqual(again.id, first.id);
  const inode = async (file: string) => (await stat(file)).ino;
  assert.equal(await inode(again.payload!.file), await inode(first.payload!.file), "one copy on disk");
  assert.notEqual(await inode(other.payload!.file), await inode(first.payload!.file));
  assert.equal((await stat(first.payload!.file)).nlink, 3, "two archives and the store's own name");

  // Each record names a payload of its own: removing the first archive's leaves the later one whole.
  await rm(first.payload!.file);
  const restored = await restoreArchive(again.id, { name: "payload-once-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=one\n");
});

test("one stored payload damaged in place: every archive sharing it restores again once a whole copy is stored", async () => {
  // Earlier cases leave damaged payloads of their own in the one archive home: these counts are of this case's.
  await rm(archivesHome(), { recursive: true, force: true });
  const f = await project();
  const workspace = await createWorkspace("payload-damaged-shared", f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\n");
  const stamp = new Date("2026-12-01T00:00:00Z");
  const env = async (text: string) => { await writeFile(join(root, ".env"), text); await utimes(join(root, ".env"), stamp, stamp); };
  const archive = async () => {
    const outcome = await archiveWorkspace(root, { reason: "test" });
    assert.ok("archive" in outcome, JSON.stringify(outcome));
    return outcome.archive;
  };
  const restores = async (id: string, name: string) => {
    const restored = await restoreArchive(id, { name });
    return "workspacePath" in restored ? readFile(join(restored.workspacePath, ".env"), "utf8") : restored.refusal;
  };
  await env("TOKEN=one\n");
  const first = await archive();
  await env("TOKEN=two\n");
  await archive();
  await env("TOKEN=one\n");
  const second = await archive();
  const stored = join(archivesHome(), "by-sha256", first.payload!.sha256);
  const inode = async (file: string) => (await stat(file)).ino;
  assert.deepEqual([await inode(second.payload!.file), await inode(stored)], [await inode(first.payload!.file), await inode(first.payload!.file)], "one file, three names");
  // An ordinary write cannot reach it.
  await assert.rejects(writeFile(first.payload!.file, "oops"), /EACCES/);
  assert.equal(await restores(second.id, "shared-untouched"), "TOKEN=one\n");

  // Forced, the one file both archives share is gone: both are refused, not restored wrong.
  await damage(first.payload!.file, Buffer.alloc(first.payload!.bytes, 7));
  for (const id of [first.id, second.id]) assert.match(await restores(id, `shared-refused-${id}`), /no longer matches its manifest/);
  assert.deepEqual(await shareArchivePayloads(), { linked: 0, freedBytes: 0, pending: 0, repaired: 0, damaged: 0 }, "a pass does not read a shared payload again, so it cannot tell");

  // The checkout is archived again: the same bytes, whole, take the store's name.
  await env("TOKEN=two\n");
  await archive();
  await env("TOKEN=one\n");
  const third = await archive();
  assert.equal(third.payload!.sha256, first.payload!.sha256);
  assert.notEqual(await inode(stored), await inode(first.payload!.file));
  // Both earlier archives restore at once, from the stored copy, and the next pass makes their own files whole.
  assert.equal(await restores(first.id, "shared-from-store"), "TOKEN=one\n");
  const repaired = await shareArchivePayloads();
  assert.deepEqual([repaired.repaired, repaired.damaged], [2, 0]);
  assert.deepEqual([await inode(first.payload!.file), await inode(second.payload!.file)], [await inode(stored), await inode(stored)]);
  assert.equal(await restores(second.id, "shared-repaired"), "TOKEN=one\n");
});

test("duplicate payloads written before payloads were shared are folded into one copy, restorably; a damaged one is made whole from it, or left and remembered", async () => {
  await rm(archivesHome(), { recursive: true, force: true });
  const f = await project();
  const workspace = await createWorkspace("payload-legacy", f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\n");
  await writeFile(join(root, ".env"), "TOKEN=legacy\n");
  const archived = await archiveWorkspace(root, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  const original = archived.archive;
  // As an older SlipJay left them: every record with a file of its own, and no store.
  await rm(join(archivesHome(), "by-sha256"), { recursive: true, force: true });
  const legacy = async (id: string, bytes?: string, sha256: string = original.payload!.sha256) => {
    const file = join(archivesHome(), `${id}.tar.gz`);
    if (bytes === undefined) await copyFile(original.payload!.file, file); else await writeFile(file, bytes.padEnd(original.payload!.bytes, "x").slice(0, original.payload!.bytes));
    await writeFile(archivePath(id), JSON.stringify({ ...original, id, createdAt: new Date(Date.parse(original.createdAt) + 1000).toISOString(), payload: { ...original.payload!, sha256, file } }));
    return file;
  };
  const copies = [await legacy("legacy-copy-1"), await legacy("legacy-copy-2")];
  const damaged = await legacy("legacy-damaged", "not the archived bytes");
  // Bytes nothing else holds: there is no copy to make this one whole from.
  const lost = await legacy("legacy-lost", "not what its record names", "f".repeat(64));
  const mine = [original.payload!.file, ...copies, damaged, lost];
  const links = async () => Promise.all(mine.map(async (file) => (await stat(file)).nlink));
  assert.deepEqual(await links(), [1, 1, 1, 1, 1]);
  assert.deepEqual(await unsharedArchivePayloads(), { unchecked: 5, damaged: 0 });

  assert.deepEqual(await shareArchivePayloads(), { linked: 2, freedBytes: 2 * original.payload!.bytes, pending: 0, repaired: 1, damaged: 1 });
  // The good copies and the one made whole are one file under five names, the store's among them; the lost one keeps its own bytes.
  assert.deepEqual(await links(), [5, 5, 5, 5, 1]);
  assert.equal(new Set(await Promise.all(mine.slice(0, 4).map(async (file) => (await stat(file)).ino))).size, 1);
  assert.equal((await readFile(lost, "utf8")).startsWith("not what its record names"), true);
  assert.ok((await readdir(join(archivesHome(), "by-sha256"))).includes(original.payload!.sha256));
  assert.deepEqual(await unsharedArchivePayloads(), { unchecked: 0, damaged: 1 });
  // A second call has nothing left to do, and reads none of the shared payloads again.
  assert.deepEqual(await shareArchivePayloads(), { linked: 0, freedBytes: 0, pending: 0, repaired: 0, damaged: 1 });

  for (const id of ["legacy-copy-2", "legacy-damaged"]) {
    const restored = await restoreArchive(id, { name: `payload-${id}-restored` });
    assert.ok("workspacePath" in restored, JSON.stringify(restored));
    assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=legacy\n");
  }
  const refused = await restoreArchive("legacy-lost", { name: "payload-legacy-lost" });
  assert.match(("refusal" in refused && refused.refusal) || "", /no longer matches its manifest/);
});

test("a pass that may read only so much folds what it can and leaves the rest for the next; a damaged payload read once does not hold the others up", async () => {
  const f = await project();
  const workspace = await createWorkspace("payload-bounded", f.repo);
  await writeFile(join(workspace.workspacePath, ".gitignore"), ".env\n");
  await writeFile(join(workspace.workspacePath, ".env"), "TOKEN=bounded\n");
  const archived = await archiveWorkspace(workspace.workspacePath, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  const { payload } = archived.archive;
  const bytes = await readFile(payload!.file);
  // Only these records, as an older SlipJay left them: the first read is damaged, at the size its record gives.
  await rm(archivesHome(), { recursive: true, force: true });
  await mkdir(archivesHome(), { recursive: true });
  for (const id of ["a-damaged", "b-whole-1", "b-whole-2", "b-whole-3"]) {
    await writeFile(join(archivesHome(), `${id}.tar.gz`), id === "a-damaged" ? Buffer.alloc(bytes.byteLength, 7) : bytes);
    await writeFile(archivePath(id), JSON.stringify({ ...archived.archive, id, payload: { ...payload!, file: join(archivesHome(), `${id}.tar.gz`) } }));
  }
  const pass = async () => { const { linked, pending, repaired, damaged } = await shareArchivePayloads({ limitBytes: bytes.byteLength }); return { linked, pending, repaired, damaged }; };
  // Room to read one payload a pass. The damaged one, first by name, takes the first pass's read, and never another.
  assert.deepEqual(await pass(), { linked: 0, pending: 3, repaired: 0, damaged: 1 });
  assert.deepEqual(await pass(), { linked: 0, pending: 2, repaired: 0, damaged: 1 }, "left unread, it does not hold up the next: that one is read and stored");
  // The bytes its record names are now stored, so the one read goes to proving that copy, and it is made whole from it.
  assert.deepEqual(await pass(), { linked: 0, pending: 2, repaired: 1, damaged: 0 });
  assert.deepEqual(await pass(), { linked: 1, pending: 1, repaired: 0, damaged: 0 });
  assert.deepEqual(await pass(), { linked: 1, pending: 0, repaired: 0, damaged: 0 });
  assert.deepEqual(await unsharedArchivePayloads(), { unchecked: 0, damaged: 0 });
  assert.equal(new Set(await Promise.all(["a-damaged", "b-whole-1", "b-whole-2", "b-whole-3"].map(async (id) => (await stat(join(archivesHome(), `${id}.tar.gz`))).ino))).size, 1);
  const restored = await restoreArchive("a-damaged", { name: "payload-bounded-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
});

test("a damaged stored copy is read once: it does not use up every bounded pass, and a whole payload takes its name", async () => {
  const f = await project();
  const workspace = await createWorkspace("payload-store-damaged", f.repo);
  await writeFile(join(workspace.workspacePath, ".gitignore"), ".env\n");
  await writeFile(join(workspace.workspacePath, ".env"), "TOKEN=store\n");
  const archived = await archiveWorkspace(workspace.workspacePath, { reason: "test" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  const { payload } = archived.archive;
  const bytes = await readFile(payload!.file);
  // As an older SlipJay left them, beside a stored copy that has since been damaged at the size it had.
  await rm(archivesHome(), { recursive: true, force: true });
  await mkdir(join(archivesHome(), "by-sha256"), { recursive: true });
  const stored = join(archivesHome(), "by-sha256", payload!.sha256);
  await writeFile(stored, Buffer.alloc(bytes.byteLength, 9));
  for (const id of ["a-damaged", "b-whole-1", "b-whole-2"]) {
    await writeFile(join(archivesHome(), `${id}.tar.gz`), id === "a-damaged" ? Buffer.alloc(bytes.byteLength, 7) : bytes);
    await writeFile(archivePath(id), JSON.stringify({ ...archived.archive, id, payload: { ...payload!, file: join(archivesHome(), `${id}.tar.gz`) } }));
  }
  const pass = async () => { const { linked, pending, repaired, damaged } = await shareArchivePayloads({ limitBytes: bytes.byteLength }); return { linked, pending, repaired, damaged }; };
  // Room to read one payload a pass. The first finds its own bytes wrong and the stored copy no better.
  assert.deepEqual(await pass(), { linked: 0, pending: 2, repaired: 0, damaged: 1 });
  // Neither is read again: the pass's one read goes to the next payload, which is whole and takes the store's name.
  assert.deepEqual(await pass(), { linked: 0, pending: 1, repaired: 0, damaged: 1 });
  assert.equal((await stat(stored)).ino, (await stat(join(archivesHome(), "b-whole-1.tar.gz"))).ino);
  // The stored copy is a new file now, so it is read, proved, and makes the damaged payload whole.
  assert.deepEqual(await pass(), { linked: 0, pending: 1, repaired: 1, damaged: 0 });
  assert.deepEqual(await pass(), { linked: 1, pending: 0, repaired: 0, damaged: 0 });
  assert.equal(new Set(await Promise.all(["a-damaged", "b-whole-1", "b-whole-2"].map(async (id) => (await stat(join(archivesHome(), `${id}.tar.gz`))).ino))).size, 1);
  assert.deepEqual(await unsharedArchivePayloads(), { unchecked: 0, damaged: 0 });
  const restored = await restoreArchive("a-damaged", { name: "payload-store-damaged-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=store\n");
});

test("the newest archive of a checkout is still the one resumed when its own payload file is lost and the stored copy is whole", async () => {
  const f = await project();
  const workspace = await createWorkspace("payload-latest", f.repo);
  const root = workspace.workspacePath;
  await writeFile(join(root, ".gitignore"), ".env\n");
  const archive = async (text: string) => {
    await writeFile(join(root, ".env"), text);
    const outcome = await archiveWorkspace(root, { reason: "test" });
    assert.ok("archive" in outcome, JSON.stringify(outcome));
    return outcome.archive;
  };
  const older = await archive("TOKEN=older\n");
  const newer = await archive("TOKEN=newer\n");
  await rm(newer.payload!.file);
  // By id it restores from the stored copy; asked for the latest, it must be the same archive, never the older work.
  assert.equal((await latestArchiveFor(root))?.id, newer.id);
  const restored = await restoreArchive((await latestArchiveFor(root))!.id, { name: "payload-latest-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=newer\n");
  // With the stored copy gone as well there is nothing of the newer to restore: the older, whole, is what is left.
  await rm(join(archivesHome(), "by-sha256", newer.payload!.sha256));
  assert.equal((await latestArchiveFor(root))?.id, older.id);
});

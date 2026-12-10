import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "vite-plus/test";
import { project } from "../support/workspace-project.ts";
import { createWorkspace } from "../../src/lib/workspace/workspace-create.ts";
import { readReleaseResult, releaseWorkspace } from "../../src/lib/workspace/workspace-release.ts";
import { archiveWorkspace, listArchives, restoreArchive, stillArchivedState } from "../../src/lib/workspace/workspace-archive.ts";
import { jj } from "../../src/lib/infra/workspace-jj.ts";

async function checkoutWithWork(f: Awaited<ReturnType<typeof project>>, task: string) {
  const created = await createWorkspace(task, f.repo);
  const root = created.workspacePath;
  const name = created.current.name;
  await writeFile(join(root, ".gitignore"), ".env\n");
  await writeFile(join(root, "notes.md"), `${task}\n`);
  await writeFile(join(root, ".env"), "TOKEN=keep\n");
  return { root, name };
}

test("releasing archives the checkout, retires it, and restores its ignored files", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-happy");

  const result = await releaseWorkspace(workspace.root, { operationId: "op-happy" });

  assert.equal(result.state, "retired", JSON.stringify(result));
  assert.equal(existsSync(workspace.root), false, "the checkout is gone");
  const recorded = await readReleaseResult("op-happy");
  assert.deepEqual(recorded, result, "the result is durable and answers a replay");

  const restored = await restoreArchive((result as { archiveId: string }).archiveId, { name: "release-happy-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".env"), "utf8"), "TOKEN=keep\n");
  assert.equal(await readFile(join(restored.workspacePath, "notes.md"), "utf8"), "release-happy\n");
});

test("a checkout whose conflict is inherited from its base retires", async () => {
  const f = await project();
  // Two divergent edits of one file join on the integration head before the checkout starts,
  // so the conflict is history's and the checkout owns no commit of its own.
  await jj(f.repo, ["new", "main", "-m", "one"]);
  await writeFile(join(f.repo, "notes.md"), "one\n");
  await jj(f.repo, ["commit", "-m", "one"]);
  const one = (await jj(f.repo, ["log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim();
  await jj(f.repo, ["new", "main", "-m", "two"]);
  await writeFile(join(f.repo, "notes.md"), "two\n");
  await jj(f.repo, ["commit", "-m", "two"]);
  const two = (await jj(f.repo, ["log", "-r", "@-", "--no-graph", "-T", "commit_id"])).trim();
  await jj(f.repo, ["new", one, two, "-m", "base conflict"]);
  await jj(f.repo, ["bookmark", "set", "main", "-r", "@"]);
  const created = await createWorkspace("release-inherited-conflict", f.repo);
  const workspace = { root: created.workspacePath, name: created.current.name };
  assert.match(await jj(workspace.root, ["resolve", "--list"]), /notes\.md/);

  const result = await releaseWorkspace(workspace.root, { operationId: "op-inherited-conflict" });

  assert.equal(result.state, "retired", JSON.stringify(result));
  assert.equal(existsSync(workspace.root), false, "the checkout is gone");
});

test("replaying an operation id answers the recorded result instead of releasing again", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-replay");
  const first = await releaseWorkspace(workspace.root, { operationId: "op-replay" });
  assert.equal(first.state, "retired");

  const second = await releaseWorkspace(workspace.root, { operationId: "op-replay" });

  assert.deepEqual(second, first, "the same id answers the same result, even though the path is gone");
});

test("a checkout a live process holds is refused and stays", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-held");
  const processes = [{ pid: process.pid, cwd: workspace.root, command: "bun test" }];

  const result = await releaseWorkspace(workspace.root, { operationId: "op-held", processes });

  assert.equal(result.state, "refused", JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /in use by a live process/);
  assert.equal(existsSync(workspace.root), true, "a held checkout is never released");
  assert.equal(existsSync(join(workspace.root, ".env")), true, "and keeps its ignored files");
});

test("an operation id that is not a plain name is refused before anything happens", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-badid");

  for (const operationId of ["../config", "a/b", "--operation", "", ".."]) {
    const result = await releaseWorkspace(workspace.root, { operationId });
    assert.equal(result.state, "refused", `${operationId} must be refused`);
  }
  assert.equal(existsSync(workspace.root), true);
});

test("an archive and a checkout that disagree on the commit, the names or the bytes are not the same state", () => {
  const archive = { commitId: "a".repeat(40), inventory: [".env", "notes.md"], inventoryDigests: { ".env": "h1", "notes.md": "h2" } };
  assert.equal(stillArchivedState(archive, { commitId: "a".repeat(40), inventory: ["notes.md", ".env"], inventoryDigests: { ".env": "h1", "notes.md": "h2" } }), true, "order does not matter");
  assert.equal(stillArchivedState(archive, { commitId: "b".repeat(40), inventory: [".env", "notes.md"], inventoryDigests: { ".env": "h1", "notes.md": "h2" } }), false, "a moved commit is not covered");
  assert.equal(stillArchivedState(archive, { commitId: "a".repeat(40), inventory: [".env"], inventoryDigests: { ".env": "h1" } }), false, "a lost ignored file is not covered");
  assert.equal(stillArchivedState(archive, { commitId: "a".repeat(40), inventory: [".env", "notes.md", "new.txt"], inventoryDigests: { ".env": "h1", "notes.md": "h2", "new.txt": "h3" } }), false, "a gained file is not covered");
  assert.equal(
    stillArchivedState(archive, { commitId: "a".repeat(40), inventory: [".env", "notes.md"], inventoryDigests: { ".env": "rewritten", "notes.md": "h2" } }),
    false,
    "a rewritten ignored file is not covered",
  );
  assert.equal(
    stillArchivedState(archive, { commitId: "a".repeat(40), inventory: [".env", "notes.md"] }),
    false,
    "without digests there is no proof, so the state is not equal",
  );
});

test("a teardown that writes an ignored file refuses the release and keeps the checkout", async () => {
  // The teardown runs inside retirement, after the archive was made: what it writes is not
  // in that archive, so the release must refuse rather than delete what it never kept.
  const f = await project({
    policy: {
      workspaceTeardown: {
        executable: "node",
        args: ["-e", "require('node:fs').appendFileSync('.env', 'written-by-teardown\\n')"],
      },
    },
  });
  const workspace = await checkoutWithWork(f, "release-teardown");

  const result = await releaseWorkspace(workspace.root, { operationId: "op-teardown" });

  assert.equal(result.state, "refused", JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /changed/);
  assert.equal(existsSync(workspace.root), true, "the checkout stays");
  assert.match(await readFile(join(workspace.root, ".env"), "utf8"), /written-by-teardown/, "with the file the teardown wrote");
});

test("an interrupted retirement reconciles from its intent instead of being lost", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-interrupted");
  // The archive a crash would have left behind, and the intent written before the removal.
  const archived = await archiveWorkspace(workspace.root, { reason: "interrupted" });
  assert.ok("archive" in archived, JSON.stringify(archived));
  const { retirementResultPath } = await import("../../src/lib/workspace/workspace-release.ts");
  const { mkdir, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-interrupted")), { recursive: true });
  await write(retirementResultPath("op-interrupted"), JSON.stringify({
    state: "retiring", operationId: "op-interrupted", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: archived.archive.id, commitId: archived.archive.commitId,
    at: new Date().toISOString(),
  }));
  // The removal happened; the result never did.
  await rm(workspace.root, { recursive: true, force: true });

  const result = await releaseWorkspace(workspace.root, { operationId: "op-interrupted" });

  assert.equal(result.state, "retired", JSON.stringify(result));
  assert.equal((result as { archiveId: string }).archiveId, archived.archive.id);
  const restored = await restoreArchive(archived.archive.id, { name: "release-interrupted-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
});

test("an intent whose checkout still exists acts on nothing and says to reconcile", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-pending");
  const { retirementResultPath } = await import("../../src/lib/workspace/workspace-release.ts");
  const { mkdir, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-pending")), { recursive: true });
  await write(retirementResultPath("op-pending"), JSON.stringify({
    state: "retiring", operationId: "op-pending", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: "missing-archive", commitId: "0".repeat(40),
    at: new Date().toISOString(),
  }));

  const result = await releaseWorkspace(workspace.root, { operationId: "op-pending" });

  assert.equal(result.state, "uncertain", JSON.stringify(result));
  assert.equal(existsSync(workspace.root), true, "nothing is removed while an attempt is unresolved");
});

test("an operation id already naming another workspace is answered without overwriting its record", async () => {
  const f = await project();
  const first = await checkoutWithWork(f, "release-first");
  const other = await checkoutWithWork(f, "release-other");
  const retired = await releaseWorkspace(first.root, { operationId: "op-one" });
  assert.equal(retired.state, "retired");

  const second = await releaseWorkspace(other.root, { operationId: "op-one" });

  assert.equal(second.state, "refused");
  assert.match((second as { reason: string }).reason, /already names/);
  const stillRecorded = await readReleaseResult("op-one");
  assert.equal(stillRecorded?.state, "retired", "the first result stays authoritative");
  assert.equal(existsSync(other.root), true, "the other checkout is untouched");
});

test("a refused operation stays refused under its own id, even at the same path", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-refused-terminal");
  const processes = [{ pid: process.pid, cwd: workspace.root, command: "bun test" }];
  const first = await releaseWorkspace(workspace.root, { operationId: "op-terminal", processes });
  assert.equal(first.state, "refused");

  // The holder is gone, but the id named one attempt: replaying it must not release what is
  // there now — a new attempt is a new operation.
  const second = await releaseWorkspace(workspace.root, { operationId: "op-terminal" });

  assert.equal(second.state, "refused");
  assert.equal(existsSync(workspace.root), true, "the checkout is untouched by the replay");
  assert.deepEqual(await readReleaseResult("op-terminal"), first);
});

test("reconciling an interrupted retirement also clears the workspace's own record", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-reconcile-meta");
  const archived = await archiveWorkspace(workspace.root, { reason: "interrupted" });
  assert.ok("archive" in archived);
  const { retirementResultPath } = await import("../../src/lib/workspace/workspace-release.ts");
  const { metadataPath } = await import("../../src/lib/workspace/workspace-state.ts");
  const { mkdir, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-meta")), { recursive: true });
  await write(retirementResultPath("op-meta"), JSON.stringify({
    state: "retiring", operationId: "op-meta", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: archived.archive.id, commitId: archived.archive.commitId,
    at: new Date().toISOString(),
  }));
  await rm(workspace.root, { recursive: true, force: true });

  const result = await releaseWorkspace(workspace.root, { operationId: "op-meta" });

  assert.equal(result.state, "retired", JSON.stringify(result));
  assert.equal(existsSync(metadataPath(workspace.name)), false, "the workspace record does not outlive the checkout");
});

test("a name reused by another checkout is never stripped by a stale replay", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-name-reuse");
  const archived = await archiveWorkspace(workspace.root, { reason: "crashed" });
  assert.ok("archive" in archived);
  const { retirementResultPath } = await import("../../src/lib/workspace/workspace-release.ts");
  const { metadataPath } = await import("../../src/lib/workspace/workspace-state.ts");
  const { mkdir, readFile: read, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-reuse")), { recursive: true });
  await write(retirementResultPath("op-reuse"), JSON.stringify({
    state: "retiring", operationId: "op-reuse", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: archived.archive.id, commitId: archived.archive.commitId,
    at: new Date().toISOString(),
  }));
  // The checkout goes, and the name is taken over by a different checkout.
  await rm(workspace.root, { recursive: true, force: true });
  const record = JSON.parse(await read(metadataPath(workspace.name), "utf8"));
  await write(metadataPath(workspace.name), JSON.stringify({ ...record, workspacePath: "/somewhere/else" }));

  const result = await releaseWorkspace(workspace.root, { operationId: "op-reuse" });

  assert.equal(result.state, "uncertain", JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /now belongs to/);
  assert.equal(existsSync(metadataPath(workspace.name)), true, "the live workspace keeps its record");
});

test("a record that cannot be read is not an absent one", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-unreadable");
  const archived = await archiveWorkspace(workspace.root, { reason: "crashed" });
  assert.ok("archive" in archived);
  const { retirementResultPath } = await import("../../src/lib/workspace/workspace-release.ts");
  const { metadataPath } = await import("../../src/lib/workspace/workspace-state.ts");
  const { mkdir, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-unreadable")), { recursive: true });
  await write(retirementResultPath("op-unreadable"), JSON.stringify({
    state: "retiring", operationId: "op-unreadable", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: archived.archive.id, commitId: archived.archive.commitId,
    at: new Date().toISOString(),
  }));
  await rm(workspace.root, { recursive: true, force: true });
  // A truncated record: it exists, so it is not evidence that nothing is owned here.
  await write(metadataPath(workspace.name), "{ not json");

  const result = await releaseWorkspace(workspace.root, { operationId: "op-unreadable" });

  assert.equal(result.state, "uncertain", JSON.stringify(result));
  assert.match((result as { reason: string }).reason, /unreadable/);
  assert.equal(existsSync(metadataPath(workspace.name)), true, "the record is left for someone to repair");
});

test("a resumed thread finds an unfinished release by its path", async () => {
  const f = await project();
  const workspace = await checkoutWithWork(f, "release-by-path");
  // An attempt that stopped half-way, recorded under an id nobody can recompute.
  const archived = await archiveWorkspace(workspace.root, { reason: "interrupted" });
  assert.ok("archive" in archived);
  const { retirementResultPath, latestReleaseFor } = await import("../../src/lib/workspace/workspace-release.ts");
  const { mkdir, writeFile: write } = await import("node:fs/promises");
  await mkdir(dirname(retirementResultPath("op-by-path")), { recursive: true });
  await write(retirementResultPath("op-by-path"), JSON.stringify({
    state: "uncertain", operationId: "op-by-path", workspacePath: workspace.root,
    workspaceName: workspace.name, archiveId: archived.archive.id, reason: "removal may have half-finished",
    at: new Date().toISOString(),
  }));

  const found = await latestReleaseFor(workspace.root);

  assert.equal(found?.state, "uncertain");
  assert.equal(found?.operationId, "op-by-path");
  assert.equal(await latestReleaseFor("/nowhere/at/all"), null);
});

/** SJ-331: on peach-box one workspace was released 257 times by disk-pressure passes, and archived 257 times. */
test("releases that archive a workspace and then cannot retire it write one archive while it is unchanged", async () => {
  const f = await project({ ignore: ".t3/\n", policy: { evidencePaths: [".t3/review"] } });
  const created = await createWorkspace("release-repeated", f.repo);
  const root = created.workspacePath;
  // More evidence than a retirement preserves: every release archives the checkout, then refuses to remove it.
  await mkdir(join(root, ".t3", "review"), { recursive: true });
  await writeFile(join(root, ".t3", "review", "big.bin"), "");
  await truncate(join(root, ".t3", "review", "big.bin"), 65 * 1024 * 1024);
  await writeFile(join(root, ".t3", "tool"), "a downloaded tool\n");
  const mine = async () => (await listArchives()).filter((archive) => archive.workspacePath === root);
  const release = async (operationId: string) => {
    const result = await releaseWorkspace(root, { operationId });
    assert.equal(result.state, "refused", JSON.stringify(result));
    assert.match((result as { reason: string }).reason, /65 MiB of evidence under evidencePaths, more than the 64 MiB retirement preserves/);
  };
  for (const pass of ["disk-1", "disk-2", "disk-3"]) await release(pass);
  const [only, ...rest] = await mine();
  assert.deepEqual(rest, [], "three refused releases, one archive");
  assert.equal(existsSync(root), true);

  // A file that changes between passes is archived again: the newest archive always holds the checkout as it is.
  await writeFile(join(root, ".t3", "tool"), "a newer tool\n");
  await release("disk-4");
  await release("disk-5");
  const archives = await mine();
  assert.equal(archives.length, 2);
  const restored = await restoreArchive(archives[1]!.id, { name: "release-repeated-restored" });
  assert.ok("workspacePath" in restored, JSON.stringify(restored));
  assert.equal(await readFile(join(restored.workspacePath, ".t3", "tool"), "utf8"), "a newer tool\n");
  const first = await restoreArchive(only!.id, { name: "release-repeated-first" });
  assert.ok("workspacePath" in first, JSON.stringify(first));
  assert.equal(await readFile(join(first.workspacePath, ".t3", "tool"), "utf8"), "a downloaded tool\n");
});

test("two workspaces holding the same files outside history store that payload once, and both restore", async () => {
  const f = await project({ ignore: ".t3/\n" });
  const when = new Date("2026-12-01T00:00:00Z");
  const withTool = async (task: string) => {
    const created = await createWorkspace(task, f.repo);
    await mkdir(join(created.workspacePath, ".t3"));
    await writeFile(join(created.workspacePath, ".t3", "tool"), "the same downloaded tool\n");
    for (const path of [join(created.workspacePath, ".t3", "tool"), join(created.workspacePath, ".t3")]) await utimes(path, when, when);
    const archived = await archiveWorkspace(created.workspacePath, { reason: "test" });
    assert.ok("archive" in archived, JSON.stringify(archived));
    return archived.archive;
  };
  const [one, two] = [await withTool("same-payload-one"), await withTool("same-payload-two")];
  assert.notEqual(one.id, two.id);
  assert.equal(one.payload!.sha256, two.payload!.sha256);
  const [a, b] = [await stat(one.payload!.file), await stat(two.payload!.file)];
  assert.equal(a.ino, b.ino, "one copy on disk under both archives' names");
  for (const [archive, name] of [[one, "same-payload-one-back"], [two, "same-payload-two-back"]] as const) {
    const restored = await restoreArchive(archive.id, { name });
    assert.ok("workspacePath" in restored, JSON.stringify(restored));
    assert.equal(await readFile(join(restored.workspacePath, ".t3", "tool"), "utf8"), "the same downloaded tool\n");
  }
});

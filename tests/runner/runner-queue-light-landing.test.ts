import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LightGatePreempted, RUNNER_CONTROL_ID } from "../../src/lib/runner/runner-contract.ts";
import { fixture, jj, test, until } from "./fixtures/runner-queue-fixture.ts";
import { events } from "./fixtures/screening-fixture.ts";
import { places } from "./fixtures/machine-place-fixture.ts";

const docs = ["docs/"];
async function setup(paths: string[] | undefined = docs, migrations = false, preemptedBy?: string) {
  const ordinary = places();
  const light = places();
  const lightPlace = preemptedBy ? { ...light.machine, async open(input: Parameters<typeof light.machine.open>[0]) {
    const attempt = await light.machine.open(input);
    return { ...attempt, async finish(): ReturnType<typeof attempt.finish> { throw new LightGatePreempted(preemptedBy); } };
  } } : light.machine;
  let stamps = 0;
  const f = await fixture(migrations, false, undefined, false, { screeningLanes: 1, workers: 3,
    lightLandingPaths: paths, postIntegrationReadByGate: false, gateMachine: "peach-box", verifier: "machine", machineVerifications: { "peach-box": ordinary.machine },
    machineLightVerifications: { "peach-box": lightPlace }, hostShell: () => async () => { stamps++; return ""; },
    prefixGate: (root) => `const fs=require('node:fs'); const p=${JSON.stringify(root)};
      for (const name of ['ahead', 'docs/light']) {
        const hold = p + '/hold-' + name.replace('/', '-');
        while (fs.existsSync(name) && fs.existsSync(hold)) await Bun.sleep(10);
        if (fs.existsSync(name) && fs.existsSync(hold + '-fail')) process.exit(1);
      }`,
  });
  const hold = (file: string) => writeFile(join(f.root, `hold-${file}`), "");
  const release = (file: string) => rm(join(f.root, `hold-${file}`), { force: true });
  const started = (id: string) => until(() => events(f, id).some((e) => e.type === "run_started" && e.purpose === "gate") || undefined);
  const close = async () => { await release("ahead"); await release("docs-light"); await f.dispose(); };
  return { f, ordinary, light, hold, release, started, close, stamps: () => stamps };
}

test("light checks start on the screening candidate, use their own place, and reuse the screen in publication order", async () => {
  const s = await setup();
  const { f } = s;
  try {
    await s.hold("ahead");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    const waiting = f.submit(await f.candidate("ordinary"));
    const light = f.submit(await f.candidate("docs/light"));
    const second = f.submit(await f.candidate("docs/next"));
    f.queue.wake(); await s.started(light);
    const prepared = events(f, ahead).find((e) => e.type === "attempt_prepared")!;
    const admitted = events(f, light).find((e) => e.type === "light_admitted")!;
    assert.equal(admitted.behind, ahead);
    assert.equal(admitted.base, prepared.candidate);
    assert.equal(s.ordinary.opens(), 1);
    assert.equal(s.light.opens(), 1);
    assert.equal(s.stamps(), 1, "light gate never stamps or requests the ordinary host budget");
    assert.ok(!f.result(light));
    assert.ok(!events(f, waiting).some((e) => e.type === "run_started"));
    assert.ok(!events(f, second).some((e) => e.type === "run_started"));
    await s.release("ahead");
    await f.queue.idle();
    assert.equal(f.result(light)?.type, "landed");
    assert.ok(events(f, light).some((e) => e.type === "screen_reused" && e.behind === ahead));
    const landed = f.log.events().filter(({ event }) => event.type === "landed").map(({ operationId }) => operationId);
    assert.deepEqual(landed, [ahead, light, waiting, second]);
    assert.ok(!events(f, waiting).some((e) => e.type === "attempt_invalidated" && e.cause?.kind === "landing" && e.cause.operationId === light));
  } finally { await s.close(); }
});

test("a failed prefix sends the light candidate back to screen on the tip without resubmission", async () => {
  const s = await setup();
  const { f } = s;
  try {
    await s.hold("ahead"); await s.hold("ahead-fail");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    const light = f.submit(await f.candidate("docs/light"));
    f.queue.wake(); await s.started(light);
    await s.release("ahead");
    await f.queue.idle();
    assert.equal(f.result(ahead)?.type, "failed");
    assert.equal(f.result(light)?.type, "landed", JSON.stringify(f.result(light)));
    assert.ok(events(f, light).some((e) => e.type === "attempt_invalidated" && e.cause?.kind === "landing" && e.cause.operationId === ahead));
    assert.equal(s.light.opens(), 1);
    assert.equal(s.ordinary.opens(), 2);
  } finally { await s.close(); }
});

test("a light screen reclaimed by another ordinary gate is not a failed verdict and re-enters the ordinary lane", async () => {
  const s = await setup(docs, false, "op_ordinary_elsewhere");
  const { f } = s;
  try {
    await s.hold("ahead");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    const light = f.submit(await f.candidate("docs/light"));
    f.queue.wake(); await s.started(light);
    await s.release("ahead");
    await f.queue.idle();
    assert.equal(f.result(ahead)?.type, "landed");
    assert.equal(f.result(light)?.type, "landed", JSON.stringify(f.result(light)));
    assert.ok(events(f, light).some((e) => e.type === "light_preempted" && e.by === "op_ordinary_elsewhere"));
    assert.ok(events(f, light).some((e) => e.type === "attempt_invalidated" && e.cause?.kind === "landing" && e.cause.operationId === "op_ordinary_elsewhere"));
    assert.ok(!events(f, ahead).some((e) => e.type === "attempt_invalidated"));
    assert.equal(s.ordinary.opens(), 2);
  } finally { await s.close(); }
});

test("a light failure after its prefix publishes never makes waiting ordinary work redo a gate", async () => {
  const s = await setup();
  const { f } = s;
  try {
    await s.hold("ahead"); await s.hold("docs-light"); await s.hold("docs-light-fail");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    const light = f.submit(await f.candidate("docs/light"));
    const waiting = f.submit(await f.candidate("ordinary"));
    f.queue.wake(); await s.started(light);
    await s.release("ahead");
    await until(() => f.result(ahead)?.type === "landed" || undefined);
    assert.ok(!events(f, waiting).some((e) => e.type === "run_started"));
    await s.release("docs-light");
    await f.queue.idle();
    assert.equal(f.result(light)?.type, "failed");
    assert.equal(f.result(waiting)?.type, "landed");
    assert.equal(events(f, waiting).filter((e) => e.type === "run_started" && e.purpose === "gate").length, 1);
  } finally { await s.close(); }
});

test("light does not pass a green ordinary screen held at publication during a pause", async () => {
  const s = await setup();
  const { f } = s;
  try {
    await s.hold("ahead");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    f.log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    const light = f.submit(await f.candidate("docs/light"));
    f.queue.wake(); await s.release("ahead");
    await until(() => events(f, ahead).some((e) => e.type === "stage" && e.stage === "waiting-for-predecessor") || undefined);
    assert.equal(s.light.opens(), 0);
    assert.ok(!f.result(ahead));
    f.log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "owner" });
    f.queue.wake(); await f.queue.idle();
    assert.equal(f.result(ahead)?.type, "landed");
    assert.equal(f.result(light)?.type, "landed");
    assert.equal(events(f, ahead).filter((e) => e.type === "run_started" && e.purpose === "gate").length, 1);
  } finally {
    if (f.log.paused()) f.log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "cleanup" });
    f.queue.wake(); await s.close();
  }
});

test("prioritizing an already-passed light screen while paused gives up its speculative attempt", async () => {
  const s = await setup();
  const { f } = s;
  try {
    await s.hold("ahead");
    const ahead = f.submit(await f.candidate("ahead"));
    f.queue.wake(); await s.started(ahead);
    const light = f.submit(await f.candidate("docs/light"));
    f.queue.wake(); await s.started(light);
    f.log.append(RUNNER_CONTROL_ID, { type: "paused", by: "owner" });
    await s.release("ahead");
    await until(() => [ahead, light].every((id) => events(f, id).some((e) => e.type === "stage" && e.stage === "waiting-for-predecessor")) || undefined);
    f.queue.prioritize(light, { whilePaused: true });
    await until(() => events(f, light).some((e) => e.type === "yielded") || undefined);
    assert.ok(!events(f, ahead).some((e) => e.type === "attempt_invalidated"));
    f.log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "owner" });
    f.queue.wake(); await f.queue.idle();
    assert.equal(f.result(ahead)?.type, "landed");
    assert.equal(f.result(light)?.type, "landed");
    assert.equal(s.light.opens(), 1);
    assert.equal(s.ordinary.opens(), 2);
  } finally {
    if (f.log.paused()) f.log.append(RUNNER_CONTROL_ID, { type: "resumed", by: "cleanup" });
    f.queue.wake(); await s.close();
  }
});

for (const reason of ["undeclared", "policy", "migration", "rename", "conflict", "exempt", "no declaration", "self declaration", "migration prefix", "policy prefix"] as const) {
  test(`${reason} does not start a light gate or force the prefix to verify twice`, async () => {
    const s = await setup(reason === "no declaration" || reason === "self declaration" ? [] : reason === "migration" ? [...docs, "schema/"] : docs, reason.startsWith("migration"));
    const { f } = s;
    try {
      // Make the rename's old path part of integration, not a newly added and then moved file.
      if (reason === "rename") await f.land(f.submit(await f.candidate("outside")));
      const policy = JSON.parse(await readFile(join(f.author, "slipjay.json"), "utf8"));
      await s.hold("ahead");
      const staged = async (title: string, files: Record<string, string>) => {
        jj(f.author, ["git", "fetch"]);
        jj(f.author, ["new", "-m", title, "main@origin"]);
        for (const [file, body] of Object.entries(files)) {
          await mkdir(join(f.author, file, ".."), { recursive: true });
          await writeFile(join(f.author, file), body);
        }
      };
      await staged("head", { ahead: "", ...(reason === "conflict" ? { "docs/light": "head" } : {}),
        ...(reason === "migration prefix" ? { "schema/table.sql": "migration" } : {}),
        ...(reason === "policy prefix" ? { "slipjay.json": JSON.stringify({ ...policy, example: true }) } : {}) });
      const ahead = f.submit(await f.push());
      f.queue.wake(); await s.started(ahead);
      await staged("next", { "docs/other": "doc", ...(reason === "conflict" ? { "docs/light": "conflict" } : {}),
        ...(reason === "undeclared" ? { outside: "not doc" } : {}),
        ...(reason === "migration" ? { "schema/table.sql": "migration" } : {}),
        ...(reason === "policy" || reason === "self declaration" ? { "slipjay.json": JSON.stringify({ ...policy, lightLandingPaths: ["docs/", "slipjay.json"] }) } : {}) });
      if (reason === "rename") await rename(join(f.author, "outside"), join(f.author, "docs/renamed"));
      const next = f.submit(await f.push());
      if (reason === "exempt") f.queue.prioritize(next, { whilePaused: true });
      f.queue.wake();
      const probes = ["undeclared", "policy", "migration", "rename", "conflict"].includes(reason);
      if (probes) await until(() => events(f, next).some((e) => e.type === "yielded") || undefined);
      assert.equal(s.light.opens(), 0);
      await s.release("ahead");
      await f.queue.idle();
      assert.equal(f.result(ahead)?.type, "landed", JSON.stringify(f.result(ahead)));
      assert.equal(events(f, ahead).filter((e) => e.type === "run_started" && e.purpose === "gate").length, 1);
      assert.ok(!events(f, next).some((e) => e.type === "light_admitted"));
      assert.equal(f.result(next)?.type, reason === "conflict" ? "failed" : "landed", JSON.stringify(f.result(next)));
    } finally { await s.close(); }
  });
}

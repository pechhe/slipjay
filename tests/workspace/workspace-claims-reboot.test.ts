import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vite-plus/test";
import type { ClaimController } from "../../src/lib/workspace/workspace-claim-identity.ts";
import { acquireWorkspaceClaim, workspaceClaimStatus } from "../../src/lib/workspace/workspace-claims.ts";
import { custodyRecordPath } from "./fixtures/workspace-fence.ts";

const host = vi.hoisted(() => ({ platform: "darwin", boot: "{ sec = 1796145843, usec = 866599 } Tue Dec  1 17:24:03 2026" }));
const currentBoot = host.boot;
const previousBoot = "{ sec = 1796059443, usec = 866599 } Mon Nov 30 17:24:03 2026";
vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), platform: () => host.platform }));
vi.mock("node:fs/promises", { spy: true });
vi.mock("../../src/lib/infra/workspace-jj.ts", async (original) => {
  const actual = await original<typeof import("../../src/lib/infra/workspace-jj.ts")>();
  return { ...actual, run: async (...args: Parameters<typeof actual.run>) => {
    if (args[0] === "sysctl") return { code: host.boot ? 0 : 1, stdout: host.boot, stderr: "" };
    if (args[0] === "ps") return { code: 0, stdout: "current start", stderr: "" };
    return actual.run(...args);
  } };
});
afterEach(() => {
  host.platform = "darwin";
  host.boot = currentBoot;
  vi.restoreAllMocks();
});

const controller = (boot: string): ClaimController => ({ platform: "darwin", pid: process.pid, boot, start: "current start" });
const input = (ownerId: string, identity: ClaimController | null) => ({ requestId: `acquire:${ownerId}`, ownerId,
  credential: `secret-${ownerId}-${"x".repeat(32)}`, controller: identity, obligationRef: `obligation:${ownerId}` });
type StoredClaim = { controller: ClaimController | null };
type StoredGeneration = { fingerprint: string; claims: [StoredClaim, ...StoredClaim[]]; retirement?: { id: string; reason: string; destructive: true } };
type StoredCustody = { generations: [StoredGeneration, ...StoredGeneration[]] };

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await fs.realpath(await fs.mkdtemp(join(homedir(), "custody-reboot-")));
  const file = custodyRecordPath(root);
  async function setup() {
    const before = input("before-reboot", controller(previousBoot));
    const acquire = (request: typeof before, expectedGeneration?: string) => acquireWorkspaceClaim(root, "fixture", "reboot", request, expectedGeneration);
    const claim = await acquire(before);
    const read = async () => JSON.parse(await fs.readFile(file, "utf8")) as StoredCustody;
    const write = (record: StoredCustody) => fs.writeFile(file, JSON.stringify(record));
    const record = await read();
    const info = await fs.stat(root, { bigint: true });
    const { dev, ino, birthtimeNs } = info;
    const fingerprint = record.generations[0].fingerprint;
    const previous = { dev: dev + 1n, ino, birthtimeNs };
    return { root, before, claim, acquire, read, write, record, fingerprint, info, previous };
  }
  try { await run(await setup()); }
  finally { await fs.rm(file, { force: true }); await fs.rm(root, { recursive: true, force: true }); }
}

const deviceFingerprint = ({ dev, ino, birthtimeNs }: { dev: bigint; ino: bigint; birthtimeNs: bigint }) => `${dev}:${ino}:${birthtimeNs}`;

test("a Darwin device-only shift across boots preserves retained custody and respects retirement fences", async () => {
  await fixture(async ({ root, before, claim, acquire, read, write, record, fingerprint, previous }) => {
    const generation = record.generations[0];
    generation.fingerprint = deviceFingerprint(previous);
    const fence = { id: "pending-retirement", reason: "retirement was interrupted", destructive: true } as const;
    generation.retirement = fence;
    await write(record);
    const after = input("after-reboot", controller(host.boot));
    await assert.rejects(acquire(after, claim.generation), { code: "CLAIM_RETIRING" });
    assert.deepEqual((await workspaceClaimStatus(root)).retirement, fence);
    assert.deepEqual(await read(), record);

    // Restore the unfenced fixture. The old receipt remains valid and can refresh the fingerprint.
    delete generation.retirement;
    await write(record);
    assert.deepEqual(await acquire(before), claim);
    assert.deepEqual(await read(), { ...record, generations: [{ ...generation, fingerprint }] });
    const next = await acquire(after, claim.generation);
    assert.equal(next.generation, claim.generation);
    const status = await workspaceClaimStatus(root);
    assert.equal(status.claims.find((entry) => entry.claimId === claim.claimId)?.state, "recovery-required");
    assert.equal(status.claims.find((entry) => entry.claimId === next.claimId)?.state, "active");
  });
});

test.each([
  "same boot", "same boot in different timezones", "mixed boots", "changed inode", "zero inodes", "changed birth time", "zero birth times",
  "unreadable boot", "malformed live boot", "malformed recorded boot", "no recorded controller", "an additional claim without a controller",
  "non-Darwin controller", "Linux host",
])("a device change fails closed with %s", async (scenario) => {
  await fixture(async ({ claim, acquire, read, write, record, info, previous }) => {
    let edited = record;
    if (scenario === "mixed boots") {
      await acquire(input("already-on-this-boot", controller(host.boot)), claim.generation);
      edited = await read();
    } else if (scenario === "an additional claim without a controller") {
      await acquire(input("unknown-controller", null), claim.generation);
      edited = await read();
    }
    const generation = edited.generations[0];
    if (scenario === "same boot") generation.claims[0].controller = controller(host.boot);
    if (scenario === "same boot in different timezones") {
      generation.claims[0].controller = controller("{ sec = 1796145843, usec = 866599 } Tue Dec  1 09:24:03 2026");
    }
    if (scenario === "no recorded controller") generation.claims[0].controller = null;
    if (scenario === "non-Darwin controller") generation.claims[0].controller = { ...controller(previousBoot), platform: "linux" };
    if (scenario === "unreadable boot") host.boot = "";
    if (scenario === "malformed live boot") host.boot = `unexpected prefix ${currentBoot}`;
    if (scenario === "malformed recorded boot") generation.claims[0].controller = controller("{ sec = 1796059443, usec = unknown }");
    if (scenario === "Linux host") host.platform = "linux";
    if (scenario === "changed inode") previous.ino += 1n;
    if (scenario === "zero inodes") {
      previous.ino = 0n;
      vi.mocked(fs.stat).mockImplementationOnce(async () => Object.assign(info, { ino: 0n }));
    }
    if (scenario === "changed birth time") previous.birthtimeNs += 1n;
    if (scenario === "zero birth times") {
      previous.birthtimeNs = 0n;
      vi.mocked(fs.stat).mockImplementationOnce(async () => Object.assign(info, { birthtimeNs: 0n }));
    }
    generation.fingerprint = deviceFingerprint(previous);
    await write(edited);
    await assert.rejects(acquire(input("blocked", null), claim.generation), { code: "CLAIM_GENERATION_CONFLICT" });
    if (scenario === "zero inodes") assert.equal(info.ino, 0n, "the fingerprint read a zero inode");
    if (scenario === "zero birth times") assert.equal(info.birthtimeNs, 0n, "the fingerprint read a zero birth time");
    assert.deepEqual(await read(), edited);
  });
});

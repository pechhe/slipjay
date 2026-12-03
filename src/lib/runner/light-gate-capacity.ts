import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capacityGroupEmpty, capacityGroupResidentMemory } from "./host-capacity-local.ts";

export const LIGHT_GATE_BYTES = 8 * 1024 ** 3;
export const LIGHT_GATE_SLICE = "slipjaylight";
export const LIGHT_PREEMPTED = "preempted";
export const LANDING_OPERATION_ID = /^op_[a-z0-9_]+$/;

/** Fence future scopes, kill only the current light holder, and report whether preview eviction must wait. */
export function reclaimLightGate(root: string, by: string, options: {
  uid?: number;
  kill?: (cgroup: string) => void;
  empty?: (cgroup: string | null) => boolean | null;
  resident?: (cgroup: string) => number | null;
  waitMs?: number;
} = {}): boolean {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return true;
  const parent = `/user.slice/user-${uid}.slice/user@${uid}.service/${LIGHT_GATE_SLICE}.slice`;
  let id: string;
  try { id = readFileSync(join(root, "holder/id"), "utf8").trim(); }
  catch (error) {
    // The holder and its child cgroup may be gone while the parent still carries charges.
    return (error as NodeJS.ErrnoException).code !== "ENOENT" || (options.resident ?? capacityGroupResidentMemory)(parent) !== 0;
  }
  if (!/^[a-f0-9]{32}$/.test(id) || !LANDING_OPERATION_ID.test(by)) return true;
  const marker = join(root, id, LIGHT_PREEMPTED);
  try { writeFileSync(marker, `${by}\n`, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    // Another ordinary landing may have fenced this holder already; preserve the first cause.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return true;
  }
  const group = `${parent}/${LIGHT_GATE_SLICE}-${id}.slice`;
  const empty = options.empty ?? capacityGroupEmpty;
  if (empty(group)) return true;
  try {
    const kill = options.kill ?? ((cgroup) => writeFileSync(`/sys/fs/cgroup${cgroup}/cgroup.kill`, "1"));
    kill(group);
  } catch { return true; }
  const deadline = performance.now() + (options.waitMs ?? 200);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!empty(group)) {
    const left = deadline - performance.now();
    if (left <= 0) break;
    Atomics.wait(pause, 0, 0, Math.min(10, left));
  }
  // Empty means the kill ended, not that memory is back. Always fence eviction on the poll that saw the holder.
  return true;
}

import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import { run } from "../infra/workspace-jj.ts";

export async function darwinClaimBoot(): Promise<string | null> {
  if (platform() !== "darwin") return null;
  try {
    const boot = await run("sysctl", ["-n", "kern.boottime"]);
    return boot.code ? null : boot.stdout.trim() || null;
  } catch { return null; }
}

/** The timeval is stable across timezones; the optional local-time rendering is not. */
export function darwinBootTimestamp(raw: string): string | null {
  const [, sec, usec] = /^\{ *sec *= *(\d+), *usec *= *(\d+) *\}(?: +[^\r\n]+)?$/.exec(raw.trim()) ?? [];
  return sec && usec ? `${BigInt(sec)}:${BigInt(usec)}` : null;
}

/** Liveness diagnostics only: identity loss never authorizes claim release. */
export type ClaimController = { platform: string; pid: number; boot: string; start: string };
export async function claimController(pid: number = process.pid): Promise<ClaimController | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (platform() === "linux") {
      const [boot, stat] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      if (!fields[19] || fields[0] === "Z") return null;
      return { platform: "linux", pid, boot: boot.trim(), start: fields[19] };
    }
    if (platform() === "darwin") {
      const [boot, start] = await Promise.all([darwinClaimBoot(), run("ps", ["-p", String(pid), "-o", "lstart="])]);
      if (!boot || start.code || !start.stdout.trim()) return null;
      return { platform: "darwin", pid, boot, start: start.stdout.trim() };
    }
  } catch { /* Unreadable means recovery-required, never dead custody. */ }
  return null;
}
export function sameClaimController(a: ClaimController | null, b: ClaimController | null): boolean {
  return Boolean(a && b && a.pid === b.pid && a.platform === b.platform && a.boot === b.boot && a.start === b.start);
}

/**
 * A short-lived cache of directory sizes for the host disk pass (SJ-226). `du` over run directories dominates a
 * pass. Workspace sizes and their budgets are report-only; df available blocks govern pressure. Evidence
 * sizes additionally feed its explicit archive budget and per-Issue cap flag. Unreadable or corrupt caches
 * are ignored; a minutes-old estimate is sufficient for these reports and evidence-budget planning.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const SIZE_CACHE_TTL_MS: number = 30 * 60_000;

type Entries = Record<string, { sizeBytes: number; at: number; id?: string | null }>;

/**
 * Which directory a path names now (SJ-331): its device, inode and creation time. A directory removed and made
 * again at the same path is a different one, and must not be judged on the size of the one it replaced.
 */
export async function directoryIdentity(path: string): Promise<string | null> {
  const info = await lstat(path, { bigint: true }).catch(() => null);
  return info ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : null;
}

/**
 * Wrap `measure` so each path is measured at most once per `ttlMs`, for as long as it names the same directory;
 * the cache is persisted at `file`.
 */
export function cachedSizeOf(
  measure: (path: string) => Promise<number | null>,
  file: string,
  options: { now?: () => number; ttlMs?: number; identity?: (path: string) => Promise<string | null>; readOnly?: boolean } = {},
): (path: string) => Promise<number | null> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SIZE_CACHE_TTL_MS;
  const identity = options.identity ?? directoryIdentity;
  let loaded: Promise<Entries> | undefined;
  let persist: Promise<void> = Promise.resolve();
  const load = (): Promise<Entries> => loaded ??= readFile(file, "utf8").then((text) => {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Entries : {};
  }, () => ({})).catch(() => ({}));
  return async (path) => {
    const entries = await load();
    const id = await identity(path);
    // An entry for another directory at this path is no estimate of this one, fresh or as a fallback.
    const hit = entries[path]?.id === id ? entries[path] : undefined;
    if (hit && typeof hit.sizeBytes === "number" && typeof hit.at === "number" && now() - hit.at >= 0 && now() - hit.at < ttlMs) return hit.sizeBytes;
    const sizeBytes = await measure(path);
    if (sizeBytes === null) return hit?.sizeBytes ?? null;
    entries[path] = { sizeBytes, at: now(), id };
    // A plan writes nothing: it reads what earlier passes kept, and what it measures lasts as long as it does.
    if (options.readOnly) return sizeBytes;
    for (const [key, entry] of Object.entries(entries)) if (now() - entry.at >= ttlMs) delete entries[key];
    persist = persist.then(async () => {
      try {
        await mkdir(dirname(file), { recursive: true });
        const temporary = `${file}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(entries));
        await rename(temporary, file);
      } catch { /* a cache that cannot be written only costs the next pass a measurement */ }
    });
    await persist;
    return sizeBytes;
  };
}

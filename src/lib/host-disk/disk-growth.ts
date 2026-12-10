/**
 * Each row's size by day (SJ-331), so a report can say what grew and not only what is large. An applying pass
 * records the sizes it planned on under the day it ran; a plan compares its own rows with the last day recorded
 * before today. A few days are kept: the question the file answers is "since yesterday".
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stateHome } from "../workspace/workspace-paths.ts";
import { REPORT_ONLY_CLASSES } from "./disk-plan.ts";
import type { DiskRow, RowClass } from "./disk-plan.ts";

/** Each day's rows by path: the size, and the class that says which passes read it. */
export type SizeDays = Record<string, Record<string, { sizeBytes: number; class: RowClass }>>;
export type Growth = { path: string; class: RowClass; grewBytes: number; sizeBytes: number; since: string };

const KEPT_DAYS = 8;
export const sizeDaysPath = (): string => join(stateHome(), "disk-sizes-by-day.json");
export const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10);

export async function readSizeDays(file: string = sizeDaysPath()): Promise<SizeDays> {
  const parsed = await readFile(file, "utf8").then((text) => JSON.parse(text) as unknown, () => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as SizeDays : {};
}

type Sized = Pick<DiskRow, "path" | "class" | "sizeBytes" | "aliasOf">;

/**
 * Keep today's size of every row the pass still holds. The day's record is what this pass read: a row that has
 * gone is dropped from it, so one made again tomorrow is not measured against the size of the one removed. Only
 * the report-only rows of a pass that did not read them (a routine pass on a healthy disk) keep the size the
 * day's last reading pass gave them.
 */
export async function recordSizes(rows: Sized[], now: number, options: { reportOnlyRead: boolean; file?: string }): Promise<void> {
  const file = options.file ?? sizeDaysPath();
  const days = await readSizeDays(file);
  const today: SizeDays[string] = {};
  if (!options.reportOnlyRead) for (const [path, entry] of Object.entries(days[dayOf(now)] ?? {})) if (REPORT_ONLY_CLASSES.has(entry.class)) today[path] = entry;
  for (const row of rows) if (row.sizeBytes > 0) today[row.path] = { sizeBytes: row.sizeBytes, class: row.class };
  days[dayOf(now)] = today;
  for (const day of Object.keys(days).sort().slice(0, -KEPT_DAYS)) delete days[day];
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(days));
  await rename(temporary, file);
}

/**
 * The named rows that grew most since the last day recorded before today; a row that day did not hold grew by all
 * of its size. Space no row explains is not a name: when it grew it is listed after them, never in place of one.
 */
export function growthOf(days: SizeDays, rows: Sized[], now: number, top: number = 3): Growth[] {
  const since = Object.keys(days).filter((day) => day < dayOf(now)).sort().at(-1);
  if (since === undefined) return [];
  const before = days[since]!;
  const grown = rows
    // Another name for a directory already listed is not a second directory that grew.
    .filter((row) => row.aliasOf === undefined)
    .map((row) => ({ path: row.path, class: row.class, sizeBytes: row.sizeBytes, grewBytes: row.sizeBytes - (before[row.path]?.sizeBytes ?? 0), since }))
    // The remainder has no size until a pass has read it once: with no earlier reading, nothing says it grew.
    .filter((row) => row.grewBytes > 0 && (row.class !== "unexplained" || before[row.path] !== undefined))
    .sort((a, b) => b.grewBytes - a.grewBytes || a.path.localeCompare(b.path));
  return [...grown.filter((row) => row.class !== "unexplained").slice(0, top), ...grown.filter((row) => row.class === "unexplained")];
}

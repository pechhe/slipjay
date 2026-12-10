import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { cachedSizeOf } from "../../src/lib/host-disk/size-cache.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "size-cache-"));
  return { file: join(dir, "sizes.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a size is measured once within the window, across passes, and again after it", async () => {
  const { file, done } = fixture();
  try {
    let clock = 0;
    let measured = 0;
    const measure = async () => { measured += 1; return 100 * measured; };
    const first = cachedSizeOf(measure, file, { now: () => clock, ttlMs: 1000 });
    assert.equal(await first("/a"), 100);
    assert.equal(await first("/a"), 100);
    clock = 500;
    assert.equal(await cachedSizeOf(measure, file, { now: () => clock, ttlMs: 1000 })("/a"), 100);
    assert.equal(measured, 1);
    clock = 1500;
    assert.equal(await cachedSizeOf(measure, file, { now: () => clock, ttlMs: 1000 })("/a"), 200);
  } finally { done(); }
});

test("150 parallel workspace sizes persist across passes without losing cache entries", async () => {
  const { file, done } = fixture();
  try {
    let measured = 0;
    const measure = async () => { measured++; return 100; };
    const paths = Array.from({ length: 150 }, (_, index) => `/workspace/${index}`);
    const first = cachedSizeOf(measure, file);
    await Promise.all(paths.map(first));
    assert.equal(measured, 150);
    const next = cachedSizeOf(measure, file);
    assert.deepEqual(await Promise.all(paths.map(next)), paths.map(() => 100));
    assert.equal(measured, 150);
  } finally { done(); }
});

test("an unreadable measurement is not cached, and a corrupt cache file is ignored", async () => {
  const { file, done } = fixture();
  try {
    writeFileSync(file, "{not json");
    let result: number | null = null;
    const sizeOf = cachedSizeOf(async () => result, file, { now: () => 0, ttlMs: 1000 });
    assert.equal(await sizeOf("/a"), null);
    result = 7;
    assert.equal(await sizeOf("/a"), 7);
  } finally { done(); }
});

test("a directory removed and made again at the same path is measured anew, never given the old one's size", async () => {
  const { file, done } = fixture();
  const path = join(mkdtempSync(join(tmpdir(), "size-cache-dir-")), "run");
  try {
    let size: number | null = 900;
    const sizeOf = () => cachedSizeOf(async () => size, file, { now: () => 0, ttlMs: 1000 });
    mkdirSync(path);
    assert.equal(await sizeOf()(path), 900);
    size = 5;
    assert.equal(await sizeOf()(path), 900, "the same directory keeps its cached size inside the window");
    rmSync(path, { recursive: true });
    mkdirSync(path);
    assert.equal(await sizeOf()(path), 5, "the directory now at that path is its own");
    // Nor is the old size a fallback when the new directory cannot be measured.
    rmSync(path, { recursive: true });
    mkdirSync(path);
    size = null;
    assert.equal(await sizeOf()(path), null);
  } finally { done(); rmSync(join(path, ".."), { recursive: true, force: true }); }
});

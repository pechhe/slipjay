#!/usr/bin/env bun
// The native lane: builds the Rust client and runner in native/ and runs their behavioural tests with warnings denied.
// test:landing runs it for every candidate and the nightly audit, so it is never skipped: a host without a Rust
// toolchain fails the gate. Cargo comes from PATH, else CARGO_HOME/bin, else ~/.cargo/bin (the runner service's PATH
// has no cargo). Cargo builds offline from the lockfile into .build/cargo, which is ignored and disposable.
import { spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const NATIVE = path.join(ROOT, "native");
export const TARGET = path.join(ROOT, ".build", "cargo");

const executable = (file: string) => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };

/** The cargo this host provides, or undefined. */
export function findCargo(env: NodeJS.ProcessEnv = process.env, isExecutable: (file: string) => boolean = executable): string | undefined {
  const onPath = (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, "cargo"));
  const homes = [env.CARGO_HOME && path.join(env.CARGO_HOME, "bin", "cargo"), env.HOME && path.join(env.HOME, ".cargo", "bin", "cargo")];
  return [...onPath, ...homes].find((file): file is string => !!file && path.isAbsolute(file) && isExecutable(file));
}

/** Why a test binary's output does not prove it ran: no tests, a failure, or ignored or filtered tests. */
export function unproven(output: string): string | undefined {
  const results = [...output.matchAll(/^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out/gm)];
  if (results.length !== 1) return `expected one test result, found ${results.length}`;
  const [, verdict, passed, failed, ignored, filtered] = results[0]!;
  if (verdict !== "ok" || failed !== "0") return `${failed} failed`;
  if (passed === "0") return "no tests ran";
  if (ignored !== "0" || filtered !== "0") return `${ignored} ignored and ${filtered} filtered out`;
  return undefined;
}

export function nativeTestFiles(root: string = NATIVE): string[] {
  return readdirSync(path.join(root, "tests"), { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".rs")).map((entry) => `tests/${entry.name}`).sort();
}

if (import.meta.main) {
  const cargo = findCargo();
  if (!cargo) {
    console.error("native lane: no cargo on PATH, in CARGO_HOME/bin or in ~/.cargo/bin. Install a Rust toolchain on this host; the lane is never skipped.");
    process.exit(1);
  }
  const env = { ...process.env, PATH: [path.dirname(cargo), process.env.PATH].filter(Boolean).join(path.delimiter), CARGO_TARGET_DIR: TARGET, RUSTFLAGS: "-D warnings", CARGO_TERM_COLOR: "never" };
  const run = (args: string[], capture = false) => spawnSync(args[0]!, args.slice(1), { cwd: NATIVE, env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", maxBuffer: 64 * 1024 * 1024 });
  for (const tool of [[cargo, "--version"], ["rustc", "--version"]]) {
    const version = run(tool, true);
    if (version.status !== 0) { console.error(`native lane: ${tool.join(" ")} failed: ${version.stderr || version.error}`); process.exit(1); }
    console.log(`native lane: ${version.stdout.trim()} (${tool[0] === cargo ? cargo : "rustc via cargo's PATH"})`);
  }
  const offline = ["--locked", "--offline"];
  console.log(`native lane: building with RUSTFLAGS=-D warnings into ${path.relative(ROOT, TARGET)}`);
  if (run([cargo, "build", ...offline, "--all-targets"]).status !== 0) process.exit(1);
  // One run per test binary, so each result line belongs to a known suite.
  const suites = [["--lib"], ...nativeTestFiles().map((file) => ["--test", path.basename(file, ".rs")])];
  let failed = false;
  for (const suite of suites) {
    console.log(`$ cargo test ${suite.join(" ")}`);
    const result = run([cargo, "test", ...offline, ...suite], true);
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    const reason = result.status === 0 ? unproven(result.stdout ?? "") : `exit ${result.status}`;
    if (reason) { console.error(`native lane: cargo test ${suite.join(" ")} is not proven: ${reason}`); failed = true; }
  }
  if (failed) process.exit(1);
  console.log(`native lane: ${suites.length} suites passed on ${process.platform} with jj unavailable to the native binaries`);
}

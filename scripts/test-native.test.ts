import assert from "node:assert/strict";
import path from "node:path";
import { test } from "bun:test";
import { findCargo, unproven } from "./test-native.ts";

test("finds cargo on PATH first, then in CARGO_HOME and ~/.cargo, and never a relative path", () => {
  const present = (...files: string[]) => (file: string) => files.includes(file);
  const env = { PATH: ["relative", "/usr/bin", "/opt/rust/bin"].join(path.delimiter), CARGO_HOME: "/srv/cargo", HOME: "/home/runner" };
  assert.equal(findCargo(env, present("relative/cargo", "/opt/rust/bin/cargo", "/srv/cargo/bin/cargo")), "/opt/rust/bin/cargo");
  assert.equal(findCargo(env, present("/srv/cargo/bin/cargo", "/home/runner/.cargo/bin/cargo")), "/srv/cargo/bin/cargo");
  // The runner service's PATH has no cargo; rustup's default home still finds it.
  assert.equal(findCargo({ PATH: "/usr/bin", HOME: "/home/runner" }, present("/home/runner/.cargo/bin/cargo")), "/home/runner/.cargo/bin/cargo");
  assert.equal(findCargo({ PATH: "/usr/bin", HOME: "/home/runner" }, present()), undefined);
});

test("a test binary proves nothing unless every one of its tests ran and passed", () => {
  const result = (passed: number, failed = 0, ignored = 0, filtered = 0) =>
    `running ${passed}\ntest result: ${failed ? "FAILED" : "ok"}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; ${filtered} filtered out; finished in 0.1s\n`;
  assert.equal(unproven(result(7)), undefined);
  assert.equal(unproven(result(0)), "no tests ran");
  assert.equal(unproven(result(6, 1)), "1 failed");
  assert.equal(unproven(result(6, 0, 1)), "1 ignored and 0 filtered out");
  assert.equal(unproven(result(6, 0, 0, 2)), "0 ignored and 2 filtered out");
  assert.equal(unproven(""), "expected one test result, found 0");
  assert.equal(unproven(result(1) + result(1)), "expected one test result, found 2");
});

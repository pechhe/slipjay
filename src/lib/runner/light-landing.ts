import { runBoundedProcess } from "../infra/bounded-process.ts";
import { EXECUTION_POLICY_PATH, type ExecutionPolicy } from "../policy/execution-policy.ts";

/** From the tree pair the runner will gate, not the submitter's preflight or the whole source branch. */
export async function exactGatePaths(checkout: string, base: string, candidate: string,
  git: { executable: string; directory: string }, abortSignal?: AbortSignal): Promise<string[] | null> {
  // With rename detection off, a rename is a delete plus an add. NUL records keep newlines, quotes and tabs literal.
  const result = await runBoundedProcess({ executable: git.executable, args: ["--git-dir", git.directory, "diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", base, candidate, "--"],
    cwd: checkout, env: process.env, timeoutMs: 30_000, maxOutputBytes: 64 * 1024, abortSignal });
  if (result.exitCode !== 0 || result.cancelled || result.timedOut || result.stdoutTruncated
    || (result.stdout && !result.stdout.endsWith("\0")) || result.stdout.includes("\uFFFD")) return null;
  return result.stdout ? result.stdout.slice(0, -1).split("\0") : [];
}

export function blocksLightScreen(paths: readonly string[], policy: Pick<ExecutionPolicy, "migrationFinalization">): boolean {
  const migration = policy.migrationFinalization;
  const excluded = [EXECUTION_POLICY_PATH, ...migration?.triggerPaths ?? [], ...migration?.artifactPaths ?? []];
  return paths.some((path) => !path || excluded.some((root) => path === root || path.startsWith(`${root}/`)));
}

export function lightLandingCandidate(paths: readonly string[] | null,
  tipPolicy: Pick<ExecutionPolicy, "lightLandingPaths" | "migrationFinalization" | "requiredLandingVerification">): boolean {
  const allowed = tipPolicy.lightLandingPaths;
  return Boolean(paths?.length && allowed?.length && tipPolicy.requiredLandingVerification.length
    && !blocksLightScreen(paths, tipPolicy)
    && paths.every((path) => allowed.some((root) => root.endsWith("/") ? path.startsWith(root) : path === root)));
}

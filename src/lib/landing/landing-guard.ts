/**
 * A Claude Code PreToolUse guard: in a repository governed by `slipjay.json`, the
 * integration branch moves and is published only through `slipjay land`, and a
 * declared release branch only through `slipjay promote`.
 * Pushing feature bookmarks for a pull request stays allowed.
 *
 * It also keeps work from being orphaned: in a secondary workspace of such a
 * repository, a command that moves `@` away from a non-empty, unintegrated commit
 * without a real description (`jj new`, `jj edit`, `jj workspace forget`, ...) is
 * refused until the work is described, abandoned or landed.
 */
import { existsSync } from "node:fs";
import { isUndescribed } from "../build/issue-references.ts";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { jjWorkspaceRoot, parseWorkspaceList, run } from "../infra/workspace-jj.ts";
import { workspaceMetadata } from "../workspace/workspace-state.ts";
import { EXECUTION_POLICY_PROBE_PATHS, parseExecutionPolicy, selectExecutionPolicyPath } from "../policy/execution-policy.ts";

type Governance = { branches: string[]; release: string | null };
type Violation = [reason: string, branch: string | null];
type Checkout = { cwd: string; target: string; byName?: string };
type HookInput = { tool_name?: unknown; tool_input?: { command?: unknown } | null; cwd?: string | null };
type HookOutput = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };

const LAND = "Use `slipjay land` (or `--direct` in a Direct checkout): it verifies, integrates and pushes.";
const RELEASE = "Use `slipjay promote`: it verifies the exact candidate and publishes the release after human approval.";

/** The raw `integrationBranch` of an unparseable or refused policy text, if it names one. */
const rawBranch = (raw: string): string | null => {
  try { const declared = (JSON.parse(raw) as { integrationBranch?: unknown } | null)?.integrationBranch; return typeof declared === "string" && declared ? declared : null; } catch { return null; }
};

/** Nearest canonical policy above `cwd` and its guarded branches. */
async function checkoutGovernance(cwd: string): Promise<Governance | null> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const texts = new Map<string, string>();
    for (const candidate of EXECUTION_POLICY_PROBE_PATHS) {
      const text = await readFile(join(dir, candidate), "utf8").catch(() => null);
      if (text !== null) texts.set(candidate, text);
    }
    const found = await selectExecutionPolicyPath(async (candidate: string) => texts.has(candidate));
    if (found !== null) {
      const raw = texts.get(found)!;
      let declared: string | null | undefined;
      let release: string | null = null;
      // An invalid policy still governs: keep guarding whatever branch it names.
      try {
        const policy = parseExecutionPolicy(raw, found);
        declared = policy.integrationBranch;
        release = policy.releaseBranch ?? null;
      } catch { declared = rawBranch(raw); }
      const integration = typeof declared === "string" && declared ? [declared] : ["main", "master"];
      return { branches: [...new Set([...integration, ...(release ? [release] : [])])], release };
    }
    if (dirname(dir) === dir) return null;
  }
}

/** A preserved checkout may predate the canonical policy filename. Its JJ
 * repository's primary checkout still supplies canonical branch governance. */
async function governance(cwd: string): Promise<Governance | null> {
  const local = await checkoutGovernance(cwd);
  if (local) return local;
  const root = await jjWorkspaceRoot(cwd);
  if (!root) return null;
  const listed = await run("jj", ["--color=never", "--ignore-working-copy", "workspace", "list", "-T",
    'name ++ "\\t" ++ root ++ "\\t" ++ target.change_id() ++ "\\t" ++ target.commit_id() ++ "\\n"'], { cwd: root, timeoutMs: 15_000 });
  const primary = listed.code === 0 ? parseWorkspaceList(listed.stdout).find((entry) => entry.name === "default") : null;
  return primary?.root && resolve(primary.root) !== resolve(root) ? checkoutGovernance(primary.root) : null;
}

/** Canonical checkout or primary-checkout governance; null when ungoverned. */
export async function governedBranches(cwd: string): Promise<string[] | null> {
  return (await governance(cwd))?.branches ?? null;
}

/**
 * Split a shell line into simple commands' words as written; quoting is honoured, expansion is
 * not attempted, and a quoted empty word (`""`) is kept.
 */
function rawCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quoted = false;
  let quote: string | null = null;
  const endWord = (): void => { if (word || quoted) words.push(word); word = ""; quoted = false; };
  const endCommand = (): void => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += char;
    } else if (char === "'" || char === '"') { quote = char; quoted = true; }
    else if (char === "\\" && i + 1 < line.length) word += line[++i];
    else if (char === "\n" || ";&|()`".includes(char) || (char === "$" && line[i + 1] === "(")) endCommand();
    else if (/\s/.test(char)) endWord();
    else word += char;
  }
  endCommand();
  return commands;
}

/** Leading environment assignments and wrappers do not change what runs. */
const WRAPPERS = ["env", "command", "builtin", "exec", "sudo", "nohup", "time"];
const unwrapped = (command: string[]): string[] => {
  let start = 0;
  while (start < command.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command[start]!) || WRAPPERS.includes(command[start]!))) start += 1;
  return command.slice(start);
};

/** Split a shell line into simple commands' words; quoting is honoured, expansion is not attempted. */
export function simpleCommands(line: string): string[][] {
  return rawCommands(line)
    .map((command) => unwrapped(command).filter((word) => word !== ""))
    .filter((command) => command.length);
}

/** Global options that take a value, per program. */
const VALUED: { git: string[]; jj: string[]; [name: string]: string[] } = {
  git: ["-C", "-c", "--git-dir", "--work-tree", "--namespace"],
  jj: ["-R", "--repository", "--config", "--config-file", "--at-op", "--at-operation", "--color"],
};

/** The subcommand and its arguments, past global options (and the values those options take). */
function subcommand(args: string[], valued: readonly string[]): string[] {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += valued.includes(args[i]!) ? 2 : 1;
  return args.slice(i);
}

const branchOf = (ref: string): string => ref.replace(/^\+/, "").split(":").pop()!.replace(/^refs\/heads\//, "");

/** A violation is `[reason, branch]`; the branch is null when the command is not specific to one. */
function gitViolation(args: string[], branches: readonly string[]): Violation | null {
  const [verb, ...rest] = subcommand(args, VALUED.git);
  if (verb === "push") {
    if (rest.some((arg) => ["--all", "--mirror", "--delete", "-d"].includes(arg))) return ["pushes every branch or deletes one", null];
    const refspecs = rest.filter((arg) => !arg.startsWith("-")).slice(1);
    if (!refspecs.length) return ["pushes the current branch, which may be the integration branch", null];
    const hit = refspecs.map(branchOf).find((branch) => branches.includes(branch));
    return hit ? [`pushes ${hit}`, hit] : null;
  }
  if (verb === "update-ref") {
    const hit = rest.map(branchOf).find((branch) => branches.includes(branch));
    return hit ? [`moves ${hit}`, hit] : null;
  }
  if (verb === "branch" && rest.some((arg) => /^-(?:f|D|m|M|-force|-delete|-move)/.test(arg))) {
    const hit = rest.find((arg) => branches.includes(arg));
    return hit ? [`rewrites ${hit}`, hit] : null;
  }
  return null;
}

const BOOKMARK_ACTIONS: Record<string, string> = { s: "set", set: "set", m: "move", move: "move", c: "create", create: "create",
  d: "delete", delete: "delete", f: "forget", forget: "forget", r: "rename", rename: "rename" };

function jjViolation(args: string[], branches: readonly string[]): Violation | null {
  const [verb, action, ...rest] = subcommand(args, VALUED.jj);
  if (verb === "git" && action === "push") {
    if (rest.some((arg) => ["--all", "--tracked", "--deleted"].includes(arg))) return ["pushes every tracked bookmark", null];
    const named: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (["-b", "--bookmark", "--named"].includes(arg)) named.push(rest[i + 1] ?? "");
      else if (/^--(?:bookmark|named)=/.test(arg)) named.push(arg.slice(arg.indexOf("=") + 1));
      else if (["-c", "--change", "-r", "--revisions"].includes(arg)) named.push("");
    }
    if (!named.length) return ["pushes tracked bookmarks, which include the integration branch", null];
    const hit = named.map((name) => name.split("=")[0]!).find((name) => branches.includes(name));
    return hit ? [`pushes ${hit}`, hit] : null;
  }
  const bookmarkAction = BOOKMARK_ACTIONS[action ?? ""];
  if ((verb === "bookmark" || verb === "b") && bookmarkAction) {
    const hit = rest.find((arg) => branches.includes(arg));
    return hit ? [`${bookmarkAction}s the ${hit} bookmark`, hit] : null;
  }
  return null;
}

/** Why one parsed command bypasses landing (or, for `releaseBranch`, release), or null. */
function commandBypass([program, ...args]: string[], branches: readonly string[], releaseBranch: string | null): string | null {
  const name = program!.split("/").pop();
  const violation: Violation | null = name === "git" ? gitViolation(args, branches)
    : name === "jj" ? jjViolation(args, branches)
    : name === "gh" && args[0] === "pr" && args[1] === "merge" ? ["merges a pull request into the integration branch", null]
    : null;
  return violation ? `This command ${violation[0]}. ${releaseBranch && violation[1] === releaseBranch ? RELEASE : LAND}` : null;
}

/**
 * Why this shell line bypasses landing (or, for `releaseBranch`, release) in a
 * repository guarding these branches, or null.
 */
export function landingBypass(line: string, branches: readonly string[], releaseBranch: string | null = null): string | null {
  for (const command of simpleCommands(line)) {
    const bypass = commandBypass(command, branches, releaseBranch);
    if (bypass) return bypass;
  }
  return null;
}

/** The option naming the repository a command runs against, per program. */
const TARGET: Record<string, string[]> = { git: ["-C"], jj: ["-R", "--repository"] };

/**
 * A path word the guard can resolve as written: plain path characters only
 * (no expansion, glob or redirection in bash or zsh), with `~` only as a leading `~` or `~/`.
 */
const literalPath = (word: string): boolean => /^[\w./~+@%,: -]+$/.test(word) && !word.slice(1).includes("~") && (!word.startsWith("~") || word === "~" || word.startsWith("~/"));

/** Whether a line sources a file, which could set git's repository variables unseen. */
const sourcesFile = (line: string): boolean => simpleCommands(line).some(([program]) => program === "." || program === "source");

/**
 * The directory a command runs against, or null when the guard cannot be sure:
 * git applies every `-C` before the subcommand in turn; jj takes its last `-R`
 * anywhere on the line (`-R <dir>`, `-R<dir>`, `--repository[=]<dir>`). A value
 * needing shell expansion, a git command that also names `--git-dir`,
 * `--work-tree` or a `GIT_*DIR`/`GIT_WORK_TREE` variable, and a line that sources
 * a file (which could set those) are unknown, and judged in every directory the line may reach.
 */
function targetDirectory(name: string, args: string[], cwd: string, line: string): string | null {
  const flags = TARGET[name];
  if (!flags) return cwd;
  if (name === "git" && (/\bGIT_(?:[A-Z_]*DIR|WORK_TREE)=/.test(line) || sourcesFile(line) || args.some((arg) => /^--(?:git-dir|work-tree)(?:=|$)/.test(arg)))) return null;
  const values: (string | undefined)[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (name === "git" && !arg.startsWith("-")) break;
    if (flags.includes(arg)) values.push(args[(i += 1)]);
    else if (arg.startsWith("--repository=") && name === "jj") values.push(arg.slice("--repository=".length));
    else if (name === "jj" && arg.startsWith("-R") && arg.length > 2) values.push(arg.slice(2));
    else if (!arg.includes("=") && VALUED[name]!.includes(arg)) i += 1;
  }
  if (!values.length) return cwd;
  if (values.some((value) => value === undefined || !literalPath(value))) return null;
  return name === "git"
    ? values.reduce<string>((dir, value) => resolve(dir, expandHome(value!)), cwd)
    : resolve(cwd, expandHome(values.at(-1)!));
}

const expandHome = (target: string): string => (target === "~" ? homedir() : target.startsWith("~/") ? join(homedir(), target.slice(2)) : target);

const ORPHAN_REMEDY = "Run `jj describe -m \"<what this change does>\"` to keep it, `jj abandon` to discard it, or `slipjay land` to ship it.";

/** The verbs that move `@` off its commit, in one place. */
const MOVING_VERBS: readonly (string | undefined)[] = ["new", "edit", "checkout", "co", "next", "prev"];

/**
 * The workspaces whose working copy a jj command would leave behind: `[]` for the
 * current one (`new`, `edit <rev>`, `checkout`, `next`/`prev`), the named ones for
 * `workspace forget` (the current one when none is named), null when it moves nothing.
 */
function abandonedWorkspaces(args: string[]): string[] | null {
  const [verb, ...rest] = subcommand(args, VALUED.jj);
  const operands = rest.filter((arg) => !arg.startsWith("-"));
  if (MOVING_VERBS.includes(verb)) return (verb === "new" && rest.includes("--no-edit")) || (verb === "edit" && operands.every((arg) => arg === "@")) ? null : [];
  if (verb === "workspace" && operands[0] === "forget") return operands.slice(1);
  return null;
}

/**
 * A deny reason when this jj command would abandon unfinished work in a SlipJay
 * workspace: `dir` is in a governed repository (a secondary workspace, unless the
 * command forgets named workspaces, which is judged from any checkout) and a workspace
 * the command leaves (or forgets) has a non-empty, unintegrated `@` that is undescribed
 * or still carries the description `start` generated. One jj query per workspace left,
 * run in that workspace's checkout so it snapshots its edits; fails open when jj cannot
 * be queried.
 */
async function orphanedWork(args: string[], dir: string, governed: Governance): Promise<string | null> {
  const leaves = abandonedWorkspaces(args);
  if (!leaves) return null;
  try {
    const root = await jjWorkspaceRoot(dir);
    // A secondary workspace's `.jj/repo` is a pointer file; the primary's is the repository directory.
    if (!root) return null;
    if (!leaves.length && !(await stat(join(root, ".jj", "repo"))).isFile()) return null;
    const integrated = governed.branches.map((branch) => `bookmarks(exact:${JSON.stringify(branch)})`).join(" | ");
    for (const { cwd, target, byName } of leaves.length ? await namedCheckouts(root, leaves) : [{ cwd: root, target: "@" }]) {
      let reason = await undescribedWork(cwd, target, integrated);
      // A checkout jj cannot read there (a stale working copy) is still judged by its last snapshot.
      if (reason === undefined && byName) reason = await undescribedWork(root, byName, integrated);
      if (reason) return reason;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Where to look at each named workspace's `@`: its own checkout, because edits made
 * there since its last snapshot are visible only to a jj command run inside it (which
 * snapshots it, as any jj command there would). A workspace without a checkout on
 * disk is read from `root` by name.
 */
async function namedCheckouts(root: string, names: string[]): Promise<Checkout[]> {
  const listed = await run("jj", ["--color=never", "--ignore-working-copy", "workspace", "list", "-T",
    'name ++ "\t" ++ root ++ "\t" ++ target.change_id() ++ "\t" ++ target.commit_id() ++ "\n"'], { cwd: root, timeoutMs: 15_000 });
  const workspaces = listed.code === 0 ? parseWorkspaceList(listed.stdout) : [];
  return names.map((name) => {
    const checkout = workspaces.find((entry) => entry.name === name)?.root;
    const byName = `${JSON.stringify(name)}@`;
    return checkout && existsSync(checkout) ? { cwd: checkout, target: "@", byName } : { cwd: root, target: byName };
  });
}

/** The deny reason when `target`, read from `cwd`, is unintegrated, non-empty and undescribed; null otherwise, undefined when jj fails. */
async function undescribedWork(cwd: string, target: string, integrated: string): Promise<string | null | undefined> {
  const queried = await run("jj", ["--color=never", "log", "-r", `(${target}) ~ ::(${integrated})`, "--no-graph", "-T",
    'working_copies ++ "\t" ++ empty ++ "\t" ++ description.first_line() ++ "\n"'], { cwd, timeoutMs: 15_000 });
  if (queried.code !== 0) return undefined;
  for (const row of queried.stdout.split("\n").filter(Boolean)) {
    const [copies, empty, description = ""] = row.split("\t");
    if (empty === "true") continue;
    const names = copies!.trim().split(/\s+/).filter((name) => name.endsWith("@")).map((name) => name.slice(0, -1));
    const generated = (await Promise.all(names.map(async (name) => (await workspaceMetadata(name))?.generatedDescription))).filter(Boolean);
    const placeholder = description.trim() !== "" && generated.includes(description.trim());
    if (!isUndescribed(description) && !placeholder) continue;
    return `Workspace ${names.join(", ") || "here"} has a working-copy commit with changes that are not integrated and ${placeholder ? "only the generated `wip:` description" : "no description"}, and this command would leave them behind as an orphan. ${ORPHAN_REMEDY}`;
  }
  return null;
}

/** Whether a line, outside quotes, uses shell syntax other than `&&` between simple commands. */
function hasOtherSyntax(line: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"') i += 1;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "\\") i += 1;
    else if (char === "&" && line[i + 1] === "&") i += 1;
    else if ("\n;&|()`<>".includes(char) || (char === "$" && line[i + 1] === "(")) return true;
  }
  return false;
}

/** Builtins that can change what a later `cd` does or where it goes. */
const UNSETTLING = /\b(?:eval|enable|alias|function|shopt|set|unset|declare|typeset|export|local|readonly|read|printf|trap|dirs)\b/;

/** The working-directory builtins `commandDirectories` follows. */
const MOVES = new Set(["cd", "pushd", "popd"]);

/**
 * The directories each simple command of `line` may run in, in `simpleCommands` order, and every
 * directory the line may reach. Only a plain `cd` or `cd <literal path>` moves the commands after it
 * to one known place: no prefix, option or empty word, a `/`, `.` or `~` path when `CDPATH` is set,
 * on a settled line (one naming no `HOME`, `CDPATH`, `$`, quoted `~`, sourced file or builtin that
 * can change what `cd` does). In a plain `&&` chain a failed `cd` stops the chain, so the commands
 * after it run exactly there; in any other shape (`;`, `||`, a subshell, a pipe, a redirection) the
 * move may not have happened, so it adds the place instead. Any other move (`cd -`, `pushd`, `popd`,
 * `cd -P <dir>`, `builtin cd <dir>`, `HOME=<dir> cd`, `cd ""`, an expanded path) may land anywhere
 * seen so far or any place the line's words or assignments name, and is judged in all of them. The
 * cwd stays a candidate until a plain move leaves it, so no line is judged more loosely than by its
 * cwd alone, as the guard did before it followed `cd`, except after a plain move.
 */
export function commandDirectories(line: string, cwd: string): { directories: string[][]; reached: string[] } {
  const sound = !hasOtherSyntax(line);
  // A line that may change where `cd` goes (HOME, CDPATH, eval, a sourced file, any `$` expansion,
  // checked in its words too so quotes and escapes cannot hide a name) or names a literal `~`
  // (quoted or escaped, so not the home directory) has no plain moves.
  const words = rawCommands(line).flat().join(" ");
  const settled =
    ![line, words].some((text) => /HOME|CDPATH|\$/.test(text) || UNSETTLING.test(text)) &&
    !sourcesFile(line) &&
    !/[\\"']~|~[\\"']/.test(line);
  const directories: string[][] = [];
  const seen = new Set([cwd]);
  let here: string[] = [cwd];
  const moved = (target: string): string[] => [...new Set(here.map((dir) => resolve(dir, expandHome(target))))];
  for (const raw of rawCommands(line)) {
    const command = unwrapped(raw).filter((word) => word !== "");
    if (!command.length) continue;
    directories.push(here);
    const [program] = command;
    if (!MOVES.has(program!)) continue;
    const [verb, target, ...extra] = raw;
    const relative = target !== undefined && !/^[/.~]/.test(target);
    const plain =
      settled &&
      verb === "cd" &&
      program === "cd" &&
      extra.length === 0 &&
      (target === undefined ||
        target !== "" && !target.startsWith("-") && literalPath(target) && !(relative && process.env.CDPATH));
    if (plain) {
      const next = target === undefined ? [homedir()] : moved(target);
      here = sound ? next : [...new Set([...here, ...next])];
    } else {
      const readable = (word: string): boolean => word !== "" && !word.startsWith("-") && literalPath(word);
      const assigned = rawCommands(line)
        .flat()
        .filter((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
        .flatMap((word) => word.slice(word.indexOf("=") + 1).split(":"))
        .concat((process.env.CDPATH ?? "").split(":"))
        .filter(readable)
        .flatMap((value) => here.map((dir) => resolve(dir, expandHome(value))));
      const bases = [...new Set([...seen, ...here, ...assigned])];
      const named = raw.filter((word) => !word.includes("=") && readable(word)).flatMap((word) => bases.map((dir) => resolve(dir, expandHome(word))));
      here = [...new Set([...bases, ...named])];
    }
    for (const dir of here) seen.add(dir);
  }
  return { directories, reached: [...seen] };
}

/**
 * Claude Code hook input → a deny decision, or null to let the call proceed.
 * Each command is judged by the repository it targets: `git -C <dir>` and
 * `jj -R <dir>` name it explicitly; otherwise it is the directory it runs in, which
 * follows a plain literal `cd` through an `&&` chain. Where that cannot be known
 * (`commandDirectories`, or a target `targetDirectory` cannot read), the command is
 * judged in every directory it might run in, and any governed one that refuses it
 * denies the call: fail closed.
 */
export async function landingGuardDecision(input: unknown): Promise<HookOutput | null> {
  const hook = input as HookInput | null | undefined;
  if (hook?.tool_name !== "Bash" || typeof hook.tool_input?.command !== "string") return null;
  const line = hook.tool_input.command;
  const cwd = hook.cwd ?? process.cwd();
  const { directories, reached } = commandDirectories(line, cwd);
  for (const [index, command] of simpleCommands(line).entries()) {
    const [program, ...args] = command;
    const name = program!.split("/").pop()!;
    const targets = new Set(directories[index]!.flatMap((dir) => targetDirectory(name, args, dir, line) ?? reached));
    for (const target of targets) {
      const governed = await governance(target);
      let reason = governed && commandBypass(command, governed.branches, governed.release);
      if (!reason && governed && name === "jj") reason = await orphanedWork(args, target, governed);
      if (reason) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
    }
  }
  return null;
}

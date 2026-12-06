import { submissionSourceResponse } from "../landing/submission-source-export.ts";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { identifyRetainedSources, readSubmissionManifest, retainSubmissionSource } from "../landing/submission-source.ts";
import { submissionProbe } from "../landing/submission-probe.ts";
import { readCommandArtifact } from "./command-artifact.ts";
import { pruneRetainedEvidence } from "./evidence-retention.ts";
import { createRunnerHandler } from "./runner-api.ts";
import { runnerAuditApi } from "./runner-api-audit.ts";
import { BUILD_TOKEN_ENV, buildAdmitter, buildReader, buildRoute } from "../build/build-admission.ts";
import { createBuildCheckAccess } from "../build/build-check-access.ts";
import { createPipelineRelay, localPipelineReader } from "../build/build-pipeline-relay.ts";
import { createReceiptDrain, deliveryState, receiptsOwedTo } from "../build/build-receipts.ts";
import { landingOutcome } from "../landing/landing-outcome.ts";
import { RUNNER_DEFAULT_PORT, RUNNER_TOKEN_ENV } from "./runner-env.ts";
import { RUNNER_JJ_DEFAULTS } from "./runner-contract.ts";
import { runnerConfigProblem } from "./runner-config.ts";
import type { Executor, RunnerConfig } from "./runner-types.ts";
import { serveRunner } from "./runner-http.ts";
import { openOperationLog } from "./runner-log.ts";
import { classifyEvent } from "./failure-classification.ts";
import { watchRepositoryProjection } from "./runner-watch-repositories.ts";
import { projectWatchOperation } from "./runner-watch-projection.ts";
import { shortRepositories } from "./pipeline-metrics.ts";
import { boatVerification } from "./boat-verifier.ts";
import { localExecutor } from "./local-executor.ts";
import { createRunnerQueue, runnerLogOptions } from "./runner-queue.ts";
import { deployCapability } from "./queue-deploy-capability.ts";
import { releaseCapability } from "./queue-release-capability.ts";
import { batchCapability } from "./queue-batch-capability.ts";
import { maintenanceCapability } from "./queue-maintenance-capability.ts";
import { verifierCapability } from "./queue-verifier-capability.ts";
import { hostShell } from "./host-budget.ts";
import { machineConnections, machineSshArgs } from "./machine-verifier.ts";
import { createRetention } from "./retention-loop.ts";

/** How long a submission's conflict probe may hold admission before the submission queues unchecked. */
const PROBE_BUDGET_MS = 30_000;

/** The runner's state directory: config, operation log, run logs and warm checkouts. */
export const runnerHome = (): string => join(homedir(), ".slipjay", "runner");

/**
 * The SSH command the runner's Git transport uses: every fetch, `ls-remote` and push to one host and account shares one
 * connection, as the machine places' commands do. Opening one to GitHub took about 1 s of each of the three or four a
 * landing makes (1.5 s against 0.5 s for an `ls-remote` from peach-live, SJ-223). `%C` names the host, port and account.
 */
export const gitSshCommand = (home: string): string => {
  const connections = join(home, "ssh");
  mkdirSync(connections, { recursive: true, mode: 0o700 });
  return `ssh -o ControlMaster=auto -o ControlPath=${join(connections, "git-%C")} -o ControlPersist=600`;
};

/**
 * Start the runner: recover what a previous process held, then serve the API on
 * loopback and process the queue. The token comes from the environment (the
 * systemd unit runs this under `bws run`).
 *
 * The API is served before recovery runs, and `recovered` settles after it: recovery reads the
 * ledger's whole history, so a restart that waited for it would keep health and admission
 * unanswered for as long as that history takes, and the queue admits no work until it is done.
 */
export async function startRunner(options: { home?: string; env?: NodeJS.ProcessEnv; port?: number; executor?: Executor } = {}): Promise<{ url: string; recovered: Promise<void>; close(): Promise<void>; drain(): Promise<void> }> {
  const home = options.home ?? runnerHome();
  const env = options.env ?? process.env;
  const token = env[RUNNER_TOKEN_ENV];
  if (!token) throw new Error(`${RUNNER_TOKEN_ENV} is not set; run the runner under \`bws run\``);
  const config = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as RunnerConfig;
  const problem = runnerConfigProblem(config);
  if (problem) throw new Error(`${problem}; rerun scripts/setup-runner.sh or add it to ${join(home, "config.json")}`);
  mkdirSync(home, { recursive: true });
  // An operator's own GIT_SSH_COMMAND stands; the runner's process environment is what its Git and jj commands inherit.
  if (!options.env && !process.env.GIT_SSH_COMMAND) process.env.GIT_SSH_COMMAND = gitSshCommand(home);
  // Tests whose subject is not containment run commands directly (tests/support/executor.ts).
  const executor = options.executor ?? localExecutor({ host: config.name ?? hostname(), env, ...config.limits ? { limits: config.limits } : {}, home });
  // The ledger records; these are the interpretations the runner reports from it, composed here.
  const log = openOperationLog(join(home, "operations.sqlite"), runnerLogOptions(config, executor),
    { classify: classifyEvent, landingOutcome, watch: projectWatchOperation, repositories: watchRepositoryProjection(config), deliveryState, shortRepositories });
  const buildToken = env[BUILD_TOKEN_ENV]?.trim();
  const build = config.build && buildToken ? buildRoute({ origin: config.build.origin, token: buildToken }) : undefined;
  // Landing checks read Build through this runner, each operation with its own short-lived token.
  const buildChecks = build ? createBuildCheckAccess() : undefined;
  const queue = createRunnerQueue({
    log, home, config, executor,
    capabilities: { deploy: deployCapability, release: releaseCapability, batch: batchCapability, maintenance: maintenanceCapability, verifiers: verifierCapability },
    environment: () => env,
    // An operator's switch, and what keeps a runner a test starts from reading the real host's budget under its own suite's load.
    ...process.env.SLIPJAY_HOST_BUDGET === "off" ? {} : { hostShell: (machine: string | null) => hostShell(machine ? machineSshArgs(config.machines![machine]!, machineConnections(home, machine, "host")) : undefined) },
    ...build ? { readBuild: buildReader(build), buildChecks, recordBatchCheck: (record) => build("recordBatchCheck", record) } : {},
    ...config.boat ? { remoteVerification: boatVerification({ ...config.boat, scratch: join(home, "scratch") }) } : {},
  });
  // Receipts go from the ledger to Build on their own schedule: publication never waits on HQ.
  // Admissions Build never answered are settled there too, and each answer may let queued work start.
  const receipts = build ? createReceiptDrain({ log, route: build, onAdmissionSettled: queue.wake }) : undefined;
  const configuredUrl = (name: string) => {
    const repository = Object.entries(config.repos).find(([repo]) => repo.toLowerCase() === name.toLowerCase())?.[1];
    if (!repository) throw new Error("Repository is not configured on this runner");
    return repository.url;
  };
  const server = await serveRunner(createRunnerHandler({
    log, token, runnerName: config.name ?? hostname(), audit: runnerAuditApi, readLog: queue.readLog, requestBatchCheck: queue.requestBatchCheck, onSubmitted: queue.wake, kill: queue.kill, onCancelled: queue.cancelled, prioritize: queue.prioritize, recoverHeld: queue.recoverHeld, releaseHeld: queue.releaseHeld,
    subscribe: log.subscribe,
    // Without both, Build-bound submissions are refused, never queued unadmitted.
    ...build ? { admitBuild: buildAdmitter(build), onAdmissionUnresolved: () => receipts?.wake(), readBuild: build, buildChecks } : {},
    async readSource(operation, signal) {
      const retained = log.events({ operationId: operation.id }).find((row) => row.event.type === "source_retained")?.event;
      if (retained?.type !== "source_retained") throw new Error("No retained submission");
      return submissionSourceResponse({ home, repo: operation.repo, operationId: operation.id, retained, executor, env, signal,
        gitExecutable: config.jj?.["git.executable-path"] });
    },
    async readManifest(operation) {
      const retained = log.events({ operationId: operation.id }).find((row) => row.event.type === "source_retained")?.event;
      if (retained?.type !== "source_retained") throw new Error("No retained submission");
      return readSubmissionManifest(home, operation.repo, operation.id, retained);
    },
    readArtifact: (operationId, runId, reference, offset, limit) => readCommandArtifact(home, operationId, runId, reference, offset, limit),
    probeSubmission: submissionProbe({ home, url: configuredUrl, jjConfig: { ...RUNNER_JJ_DEFAULTS, ...config.jj }, budgetMs: PROBE_BUDGET_MS,
      onSkipped: (repo, reason) => console.error(`[probe] ${repo}: submission queued without a conflict check: ${reason}`) }),
    async retainSubmission(operationId, request) {
      return retainSubmissionSource({ home, operationId, request, url: configuredUrl(request.repo), executor, env, gitExecutable: config.jj?.["git.executable-path"] });
    },
  }), { host: config.listen?.host ?? "127.0.0.1", port: options.port ?? config.listen?.port ?? RUNNER_DEFAULT_PORT });
  buildChecks?.serve(server.url);
  // The metrics export goes to HQ shortly after each new event and on its own timer, reading this runner's API like any
  // client. Release state comes from the same ledger-only snapshot as watch; it shares nothing with the receipt drain.
  const relay = config.build && buildToken
    ? createPipelineRelay({ origin: config.build.origin, token: buildToken, readPage: localPipelineReader({ baseUrl: server.url, token }),
      readReleaseState: () => log.releaseState(),
      subscribe: log.subscribe }) : undefined;
  relay?.start();
  // Retained evidence is bounded: expire it at start and every six hours. One pass at a time. The ledger follows it,
  // so an attempt's evidence is recorded expired before the events explaining it go, and the WAL returns its pages then.
  // A pass that fails is journalled, and the next interval runs it again.
  const retention = createRetention({
    async pass() {
      // Before anything expires: a source's identity is what tells a later reader whether a failure's source landed.
      await identifyRetainedSources({ home, log, executor, env, gitExecutable: config.jj?.["git.executable-path"] })
        .catch((error: unknown) => console.error(`[retention] source identities: ${error instanceof Error ? error.message : String(error)}`));
      const { unfinished } = await pruneRetainedEvidence({ home, log, executor, env, gitExecutable: config.jj?.["git.executable-path"] });
      // What no reader has finished with stays whole: an attempt whose files a cut-short deletion left behind (it must
      // be found again to finish), and one whose receipts Build has not taken (the history is what says what to send).
      // Owning a receipt is a fact of the ledger, not of this process's connection: a runner restarted without one still
      // protects it.
      const owed = receiptsOwedTo(log);
      const forgotten = log.forgetHistory(new Date(), new Set([...unfinished, ...owed]));
      if (forgotten.events) console.error(`[retention] forgot ${forgotten.events} ledger event(s) across ${forgotten.operations} operation(s)`);
      log.checkpoint();
    },
  });
  // A busy ledger's WAL would otherwise sit at its high-water mark until the next retention pass.
  const journal = setInterval(() => log.checkpoint(), 5 * 60 * 1000);
  journal.unref();
  // Recovery settles what a previous process left half-done; the queue starts nothing until it has, so queued work
  // from before the restart resumes here, once. A recovery that fails leaves the commands of that process unaccounted
  // for, so the runner keeps answering, and retention keeps its schedule, while nothing new starts.
  let startHeld = false;
  const recovered = queue.recover()
    .catch((error) => {
      startHeld = true;
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[recovery] could not finish, and the runner will start nothing until it restarts: ${reason}`);
      queue.hold(reason);
    })
    .then(() => { if (!startHeld) { queue.wake(); receipts?.wake(); } void retention.retain(); });
  return { url: server.url, recovered, drain: queue.drain, close: async () => { retention.close(); clearInterval(journal); await recovered; await retention.idle(); relay?.close(); await relay?.idle(); await server.close(); receipts?.close(); await receipts?.idle(); queue.close(); await queue.idle(); log.close(); } };
}
